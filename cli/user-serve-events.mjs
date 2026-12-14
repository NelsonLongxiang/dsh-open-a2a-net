/**
 * `#951 S5`: Multi-node seat status event stream (SSE & long-poll) for `a2a-net user serve`.
 *
 * Aggregates `GET /__dsh_a2a/user/sessions` across one or more registered `user nodes`
 * (`owner-delegates.json`), detecting and streaming:
 * - `seat.running` / `seat.idle` (seat start/idle transitions)
 * - `seat.queue-backlog` / `seat.queue-cleared` (queued count crossing `queueThreshold`)
 * - `team.stalled` / `team.resumed` (all live joined seats of a team idle for >= `stallMs`)
 * - `node.error` / `node.recovered` (per-node reachability isolation without dropping healthy nodes)
 *
 * Security invariants:
 * - Always served behind `user serve`'s 127.0.0.1 loopback + one-time 0600 bearer gate.
 * - Polls only registered nodes resolved from `readBook()` (never accepts arbitrary URLs),
 *   refuses upstream redirects (`redirect: 'manual'`), stamps `X-DSH-Owner-Caller`, and scrubs
 *   all saved tokens/keys and local bearer from snapshots, events, and error logs.
 * - Reads only session status/queue metadata (never transcript text or prompt bodies).
 */

export const DEFAULT_EVENTS_INTERVAL_MS = 5_000
export const MIN_EVENTS_INTERVAL_MS = 200
export const MAX_EVENTS_INTERVAL_MS = 60_000
export const DEFAULT_QUEUE_THRESHOLD = 3
export const MAX_QUEUE_THRESHOLD = 1_000
export const DEFAULT_STALL_MS = 300_000
export const MAX_STALL_MS = 86_400_000
export const DEFAULT_POLL_TIMEOUT_MS = 25_000
export const MAX_POLL_TIMEOUT_MS = 60_000
export const DEFAULT_HEARTBEAT_MS = 15_000
export const MIN_HEARTBEAT_MS = 1_000
export const MAX_HEARTBEAT_MS = 60_000
export const EVENT_RING_MAX = 512
export const HUB_POOL_MAX = 16
export const HUB_SUBSCRIBERS_MAX = 64
export const HUB_IDLE_TTL_MS = 60_000
export const UPSTREAM_CONCURRENCY = 8

const OWNER_DELEGATE_HEADER = 'X-DSH-Owner-Delegate'
const OWNER_DELEGATE_CALLER_HEADER = 'X-DSH-Owner-Caller'
const ON_BEHALF_OF_HEADER = 'x-dsh-on-behalf-of'

function parseBoundedInt(raw, name, min, max, fallback) {
  if (raw === null || raw === undefined || raw === '') return { ok: true, value: fallback }
  if (!/^\d+$/.test(String(raw))) {
    return { ok: false, status: 400, code: 'bad-param', error: `${name} must be an integer between ${String(min)} and ${String(max)}` }
  }
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    return { ok: false, status: 400, code: 'bad-param', error: `${name} must be an integer between ${String(min)} and ${String(max)}` }
  }
  return { ok: true, value: n }
}

function isValidNodeName(name) {
  return typeof name === 'string' && name !== '' && name.length <= 128
    && !name.includes('://') && !name.includes('/') && !name.includes('\\')
    && !name.includes('..') && !/[\x00-\x1f\x7f\s]/.test(name)
}

/**
 * Parse and validate query parameters for `GET /events` and `GET /nodes/<name>/events`.
 * @param {URLSearchParams} searchParams
 * @param {string | null} routeNodeName - non-null for `/nodes/<name>/events`, null for `/events`
 * @param {object} [opts]
 * @param {string | undefined} [opts.lastEventId]
 * @param {number} [opts.minIntervalMs]
 * @param {number} [opts.minHeartbeatMs]
 */
export function parseEventsQuery(searchParams, routeNodeName, opts = {}) {
  const minIntervalMs = opts.minIntervalMs ?? MIN_EVENTS_INTERVAL_MS
  const minHeartbeatMs = opts.minHeartbeatMs ?? MIN_HEARTBEAT_MS

  const rawMode = searchParams.get('mode')
  const mode = rawMode === null || rawMode === '' ? 'sse' : rawMode
  if (mode !== 'sse' && mode !== 'poll') {
    return { ok: false, status: 400, code: 'bad-param', error: 'mode must be "sse" or "poll"' }
  }

  let requestedNodes = null
  const nodeParams = searchParams.getAll('node')
  const nodesParams = searchParams.getAll('nodes')
  if (routeNodeName !== null) {
    if (nodeParams.length > 0 || nodesParams.length > 0) {
      return { ok: false, status: 400, code: 'bad-param', error: 'node/nodes query parameters are not allowed on /nodes/<name>/events' }
    }
    requestedNodes = [routeNodeName]
  } else if (nodeParams.length > 0 || nodesParams.length > 0) {
    const collected = []
    for (const v of nodeParams) collected.push(v)
    for (const v of nodesParams) {
      for (const part of v.split(',')) collected.push(part)
    }
    const unique = new Set()
    for (const raw of collected) {
      const name = raw.trim()
      if (!isValidNodeName(name)) {
        return { ok: false, status: 400, code: 'bad-node-name', error: 'node name must be a registered user-nodes name, never a URL or path' }
      }
      unique.add(name)
    }
    if (unique.size === 0) {
      return { ok: false, status: 400, code: 'bad-node-name', error: 'node filter must include at least one registered node name' }
    }
    requestedNodes = [...unique].sort((a, b) => a.localeCompare(b, 'en-US'))
  }

  const rawTeam = searchParams.get('team')
  let team = null
  if (rawTeam !== null && rawTeam !== '') {
    const trimmed = rawTeam.trim()
    if (trimmed === '' || trimmed.length > 128 || /[\x00-\x1f\x7f]/.test(trimmed)) {
      return { ok: false, status: 400, code: 'bad-param', error: 'team must be a non-empty string without control characters' }
    }
    team = trimmed
  }

  const intervalRes = parseBoundedInt(
    searchParams.get('intervalMs') ?? searchParams.get('pollMs'),
    'intervalMs',
    minIntervalMs,
    MAX_EVENTS_INTERVAL_MS,
    DEFAULT_EVENTS_INTERVAL_MS,
  )
  if (!intervalRes.ok) return intervalRes

  const queueRes = parseBoundedInt(
    searchParams.get('queueThreshold'),
    'queueThreshold',
    1,
    MAX_QUEUE_THRESHOLD,
    DEFAULT_QUEUE_THRESHOLD,
  )
  if (!queueRes.ok) return queueRes

  const stallRes = parseBoundedInt(
    searchParams.get('stallMs'),
    'stallMs',
    0,
    MAX_STALL_MS,
    DEFAULT_STALL_MS,
  )
  if (!stallRes.ok) return stallRes

  const rawCursor = searchParams.get('cursor') ?? searchParams.get('since')
    ?? (mode === 'sse' && typeof opts.lastEventId === 'string' && opts.lastEventId.trim() !== '' ? opts.lastEventId.trim() : null)
  let cursor = null
  if (rawCursor !== null && rawCursor !== '') {
    const cursorRes = parseBoundedInt(rawCursor, 'cursor', 0, Number.MAX_SAFE_INTEGER, 0)
    if (!cursorRes.ok) return cursorRes
    cursor = cursorRes.value
  }

  const timeoutRes = parseBoundedInt(
    searchParams.get('timeoutMs') ?? searchParams.get('wait'),
    'timeoutMs',
    0,
    MAX_POLL_TIMEOUT_MS,
    DEFAULT_POLL_TIMEOUT_MS,
  )
  if (!timeoutRes.ok) return timeoutRes

  const heartbeatRes = parseBoundedInt(
    searchParams.get('heartbeatMs'),
    'heartbeatMs',
    minHeartbeatMs,
    MAX_HEARTBEAT_MS,
    DEFAULT_HEARTBEAT_MS,
  )
  if (!heartbeatRes.ok) return heartbeatRes

  return {
    ok: true,
    query: {
      mode,
      requestedNodes,
      team,
      intervalMs: intervalRes.value,
      queueThreshold: queueRes.value,
      stallMs: stallRes.value,
      cursor,
      timeoutMs: timeoutRes.value,
      heartbeatMs: heartbeatRes.value,
    },
  }
}

/** Create an empty per-node tracker. */
export function createNodeTracker() {
  return {
    initialized: false,
    status: 'pending',
    error: null,
    updatedAt: null,
    seats: new Map(),
    teams: new Map(),
  }
}

function normalizeSessionRow(row) {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return null
  if (typeof row.id !== 'string' || row.id === '') return null
  const queued = typeof row.queued === 'number' && Number.isFinite(row.queued) && row.queued >= 0
    ? row.queued
    : undefined
  return {
    id: row.id,
    name: typeof row.name === 'string' && row.name !== '' ? row.name : row.id,
    team: typeof row.team === 'string' && row.team !== '' ? row.team : null,
    role: typeof row.role === 'string' ? row.role : null,
    joined: row.joined === true,
    live: row.live === true,
    archived: row.archived === true,
    status: typeof row.status === 'string' && row.status !== '' ? row.status : undefined,
    queued,
  }
}

/**
 * Pure transition engine: diffs one node's fresh `sessions` list against its previous tracker,
 * returning `{ tracker, events }`.
 *
 * Baseline (`!prev.initialized`) establishes initial state without emitting synthetic
 * `seat.running` / `seat.idle` / `seat.queue-backlog` bursts (those are surfaced in the initial
 * snapshot), while initializing `idleSince` for any already-all-idle team so `team.stalled`
 * fires once `stallMs` elapses.
 */
export function diffNodeSessions(prev, rawSessions, { node, now, queueThreshold, stallMs }) {
  const at = new Date(now).toISOString()
  const events = []
  const nextSeats = new Map()
  const nextTeams = new Map()
  const wasInitialized = prev.initialized === true

  if (prev.status === 'error') {
    events.push({ type: 'node.recovered', node, at })
  }

  const activeRows = []
  for (const raw of rawSessions) {
    const row = normalizeSessionRow(raw)
    if (row === null || row.archived || !row.live) continue
    activeRows.push(row)
  }
  activeRows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

  const seenIds = new Set()
  for (const row of activeRows) {
    seenIds.add(row.id)
    const before = prev.seats.get(row.id)
    const prevBacklogged = before?.backlogged === true
    let backlogged
    if (row.queued !== undefined) {
      backlogged = row.queued >= queueThreshold
    } else {
      // Fail-closed: if the host omits queue counts on a live seat, preserve prior backlog state.
      backlogged = prevBacklogged
    }

    if (wasInitialized) {
      if (row.status === 'running' && before?.status !== 'running') {
        events.push({
          type: 'seat.running',
          node,
          session: row.id,
          name: row.name,
          team: row.team,
          role: row.role,
          status: 'running',
          prevStatus: before?.status ?? null,
          ...(row.queued !== undefined ? { queued: row.queued } : {}),
          at,
        })
      } else if (row.status === 'idle' && (before === undefined || before.status !== 'idle')) {
        events.push({
          type: 'seat.idle',
          node,
          session: row.id,
          name: row.name,
          team: row.team,
          role: row.role,
          status: 'idle',
          prevStatus: before?.status ?? null,
          live: true,
          ...(row.queued !== undefined ? { queued: row.queued } : {}),
          at,
        })
      }

      if (!prevBacklogged && backlogged) {
        events.push({
          type: 'seat.queue-backlog',
          node,
          session: row.id,
          name: row.name,
          team: row.team,
          role: row.role,
          queued: row.queued,
          threshold: queueThreshold,
          status: row.status ?? null,
          at,
        })
      } else if (prevBacklogged && !backlogged) {
        events.push({
          type: 'seat.queue-cleared',
          node,
          session: row.id,
          name: row.name,
          team: row.team,
          role: row.role,
          queued: row.queued ?? 0,
          threshold: queueThreshold,
          status: row.status ?? null,
          live: true,
          at,
        })
      }
    }

    nextSeats.set(row.id, {
      id: row.id,
      name: row.name,
      team: row.team,
      role: row.role,
      joined: row.joined,
      status: row.status ?? null,
      queued: row.queued ?? null,
      backlogged,
    })
  }

  // Handle seats that left the live set (disposed or archived).
  if (wasInitialized) {
    const vanished = [...prev.seats.values()]
      .filter(s => !seenIds.has(s.id))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    for (const old of vanished) {
      if (old.status === 'running') {
        events.push({
          type: 'seat.idle',
          node,
          session: old.id,
          name: old.name,
          team: old.team,
          role: old.role,
          status: 'offline',
          prevStatus: old.status,
          live: false,
          at,
        })
      }
      if (old.backlogged) {
        events.push({
          type: 'seat.queue-cleared',
          node,
          session: old.id,
          name: old.name,
          team: old.team,
          role: old.role,
          queued: 0,
          threshold: queueThreshold,
          status: 'offline',
          live: false,
          at,
        })
      }
    }
  }

  // Group live joined seats by team to evaluate whole-team stall (`team.stalled` / `team.resumed`).
  const byTeam = new Map()
  for (const seat of nextSeats.values()) {
    if (!seat.joined || seat.team === null) continue
    let list = byTeam.get(seat.team)
    if (list === undefined) { list = []; byTeam.set(seat.team, list) }
    list.push(seat)
  }

  const teamNames = [...byTeam.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  for (const team of teamNames) {
    const group = byTeam.get(team)
    const seatCount = group.length
    let runningCount = 0
    let idleCount = 0
    let unknownCount = 0
    let queuedTotal = 0
    for (const s of group) {
      if (s.status === 'running') runningCount += 1
      else if (s.status === 'idle') idleCount += 1
      else unknownCount += 1
      if (typeof s.queued === 'number') queuedTotal += s.queued
    }
    const prevTeam = prev.teams.get(team)
    // Fail-closed: every live joined seat must explicitly report `idle` to classify the team as all-idle.
    const allIdle = seatCount > 0 && runningCount === 0 && unknownCount === 0
    if (allIdle) {
      const idleSince = prevTeam?.idleSince ?? now
      const elapsedMs = Math.max(0, now - idleSince)
      let stalled = prevTeam?.stalled === true
      if (!wasInitialized) {
        // On baseline with stallMs === 0, reflect stalled directly in snapshot without duplicate event.
        stalled = elapsedMs >= stallMs
      } else if (!stalled && elapsedMs >= stallMs) {
        stalled = true
        events.push({
          type: 'team.stalled',
          node,
          team,
          seatCount,
          idleCount,
          queuedTotal,
          idleSince: new Date(idleSince).toISOString(),
          stalledMs: elapsedMs,
          seats: group.map(s => ({ id: s.id, name: s.name, role: s.role, queued: s.queued })),
          at,
        })
      }
      nextTeams.set(team, { team, seatCount, runningCount, idleCount, queuedTotal, idleSince, stalled })
    } else {
      if (wasInitialized && prevTeam?.stalled === true && runningCount > 0) {
        events.push({
          type: 'team.resumed',
          node,
          team,
          seatCount,
          runningCount,
          idleCount,
          queuedTotal,
          at,
        })
      }
      nextTeams.set(team, { team, seatCount, runningCount, idleCount, queuedTotal, idleSince: null, stalled: false })
    }
  }

  return {
    tracker: {
      initialized: true,
      status: 'ok',
      error: null,
      updatedAt: at,
      seats: nextSeats,
      teams: nextTeams,
    },
    events,
  }
}

/** Format one event object as an SSE frame (`id`, `event`, `data`). */
export function formatSseEvent(event) {
  const safeType = String(event.type ?? 'message').replace(/[\r\n]/g, '')
  const safeId = event.seq !== undefined && event.seq !== null ? String(event.seq).replace(/[\r\n]/g, '') : ''
  const lines = []
  if (safeId !== '') lines.push(`id: ${safeId}`)
  lines.push(`event: ${safeType}`)
  lines.push(`data: ${JSON.stringify(event)}`)
  return `${lines.join('\n')}\n\n`
}

function writeJson(res, status, payload, extraHeaders = {}) {
  const text = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': String(Buffer.byteLength(text)),
    ...extraHeaders,
  })
  res.end(text)
}

function collectBookSecrets(book, bearer) {
  const out = [bearer]
  const homes = book !== null && typeof book === 'object' && book.homes !== null && typeof book.homes === 'object' ? book.homes : {}
  for (const row of Object.values(homes)) {
    if (row === null || typeof row !== 'object') continue
    if (typeof row.token === 'string' && row.token !== '') out.push(row.token)
    if (typeof row.key === 'string' && row.key !== '') out.push(row.key)
  }
  return out
}

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length)
  let nextIndex = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++
      results[idx] = await worker(items[idx], idx)
    }
  })
  await Promise.all(workers)
  return results
}

/**
 * Create a bounded pool of multi-node event hubs bound to one `startUserServe` instance.
 */
export function createUserServeEventPool(options) {
  const {
    instance,
    bearer,
    readBook,
    resolveRegisteredNode,
    listRegisteredNodes,
    redactSecrets,
    fetchImpl,
    log,
    timeoutMs: upstreamTimeoutMs,
    now = Date.now,
    minIntervalMs = MIN_EVENTS_INTERVAL_MS,
    minHeartbeatMs = MIN_HEARTBEAT_MS,
    hubIdleTtlMs = HUB_IDLE_TTL_MS,
  } = options

  const hubs = new Map()
  let closed = false

  function totalSubscribers() {
    let count = 0
    for (const hub of hubs.values()) count += hub.subscribers.size + hub.waiters.size
    return count
  }

  function evictOneIdleHub() {
    for (const [key, hub] of hubs) {
      if (hub.subscribers.size === 0 && hub.waiters.size === 0) {
        hub.dispose()
        hubs.delete(key)
        return true
      }
    }
    return false
  }

  function makeHubKey(query, onBehalfOf) {
    const scope = query.requestedNodes === null ? '*' : query.requestedNodes.join(',')
    return JSON.stringify([scope, query.team ?? '', query.intervalMs, query.queueThreshold, query.stallMs, onBehalfOf ?? ''])
  }

  function createHub(key, query, onBehalfOf) {
    const abort = new AbortController()
    const hub = {
      key,
      query,
      onBehalfOf,
      abort,
      seq: 0,
      ring: [],
      nodes: new Map(),
      subscribers: new Set(),
      waiters: new Set(),
      hasPolled: false,
      inFlight: null,
      pollTimer: null,
      idleTimer: null,
      disposed: false,

      oldestSeq() {
        return this.ring.length === 0 ? this.seq + 1 : this.ring[0].seq
      },

      pushEvent(rawEvent, secrets) {
        this.seq += 1
        const event = redactSecrets({ ...rawEvent, seq: this.seq }, secrets)
        this.ring.push(event)
        if (this.ring.length > EVENT_RING_MAX) {
          this.ring.splice(0, this.ring.length - EVENT_RING_MAX)
        }
        return event
      },

      buildSnapshot(secrets) {
        const nodeList = [...this.nodes.entries()]
          .sort((a, b) => a[0].localeCompare(b[0], 'en-US'))
          .map(([node, tracker]) => ({
            node,
            status: tracker.status,
            ...(tracker.error !== null ? { error: tracker.error } : {}),
            updatedAt: tracker.updatedAt,
            seats: [...tracker.seats.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
            teams: [...tracker.teams.values()]
              .sort((a, b) => (a.team < b.team ? -1 : a.team > b.team ? 1 : 0))
              .map(t => ({
                team: t.team,
                seatCount: t.seatCount,
                runningCount: t.runningCount,
                idleCount: t.idleCount,
                queuedTotal: t.queuedTotal,
                state: t.stalled ? 'stalled' : t.idleSince !== null ? 'all-idle' : 'active',
                idleSince: t.idleSince !== null ? new Date(t.idleSince).toISOString() : null,
              })),
          }))
        return redactSecrets({
          type: 'snapshot',
          seq: this.seq,
          at: new Date(now()).toISOString(),
          nodes: nodeList,
        }, secrets)
      },

      cancelIdleTimer() {
        if (this.idleTimer !== null) {
          clearTimeout(this.idleTimer)
          this.idleTimer = null
        }
      },

      scheduleIdleIfEmpty() {
        if (this.disposed || this.subscribers.size > 0 || this.waiters.size > 0) return
        this.cancelIdleTimer()
        this.idleTimer = setTimeout(() => {
          this.idleTimer = null
          if (this.subscribers.size === 0 && this.waiters.size === 0) {
            this.dispose()
            hubs.delete(this.key)
          }
        }, hubIdleTtlMs)
      },

      scheduleNextPoll() {
        if (this.disposed || this.pollTimer !== null) return
        this.pollTimer = setTimeout(() => {
          this.pollTimer = null
          if (this.disposed) return
          void this.pollOnce().finally(() => {
            if (!this.disposed) this.scheduleNextPoll()
          })
        }, this.query.intervalMs)
      },

      async pollNode(node, secrets) {
        const teamQuery = this.query.team !== null ? `?team=${encodeURIComponent(this.query.team)}` : ''
        const url = `${node.baseUrl}/__dsh_a2a/user/sessions${teamQuery}`
        const headers = {
          [OWNER_DELEGATE_HEADER]: node.token,
          [OWNER_DELEGATE_CALLER_HEADER]: `user-serve:${instance}`,
          ...(node.key !== undefined ? { 'X-API-Key': node.key } : {}),
          ...(typeof this.onBehalfOf === 'string' && this.onBehalfOf !== '' ? { [ON_BEHALF_OF_HEADER]: this.onBehalfOf } : {}),
        }
        let res
        try {
          res = await fetchImpl(url, {
            method: 'GET',
            headers,
            redirect: 'manual',
            signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(upstreamTimeoutMs)]),
          })
        } catch (error) {
          if (this.abort.signal.aborted) return { aborted: true }
          const msg = redactSecrets(error instanceof Error ? error.message : String(error), secrets)
          return { ok: false, code: 'upstream-unreachable', error: `upstream node "${node.name}" unreachable: ${msg}` }
        }
        if (res.status >= 300 && res.status < 400) {
          void res.body?.cancel?.().catch(() => {})
          return { ok: false, code: 'upstream-redirect', error: `upstream node "${node.name}" returned a redirect; redirects are refused` }
        }
        let rawText
        try {
          rawText = await res.text()
        } catch {
          if (this.abort.signal.aborted) return { aborted: true }
          return { ok: false, code: 'upstream-read-failed', error: `failed to read reply from upstream node "${node.name}"` }
        }
        let payload
        try {
          payload = JSON.parse(rawText)
        } catch {
          const snippet = redactSecrets(rawText.slice(0, 120), secrets)
          return { ok: false, code: 'upstream-bad-reply', error: `upstream node "${node.name}" returned non-JSON (${String(res.status)}): ${snippet}` }
        }
        if (res.status < 200 || res.status >= 300) {
          const errText = typeof payload?.error === 'string' ? redactSecrets(payload.error, secrets) : `HTTP ${String(res.status)}`
          return { ok: false, code: `upstream-http-${String(res.status)}`, error: errText }
        }
        if (!Array.isArray(payload?.sessions)) {
          return { ok: false, code: 'upstream-bad-shape', error: `upstream node "${node.name}" answered without a sessions array` }
        }
        return { ok: true, sessions: payload.sessions }
      },

      pollOnce() {
        if (this.inFlight !== null) return this.inFlight
        const run = (async () => {
          if (this.disposed) return
          const book = readBook()
          const secrets = collectBookSecrets(book, bearer)
          const targets = []
          const missingNames = []

          if (this.query.requestedNodes === null) {
            for (const item of listRegisteredNodes(book)) {
              const resolved = resolveRegisteredNode(book, item.name)
              if (resolved.ok) targets.push(resolved.node)
            }
            const activeNames = new Set(targets.map(n => n.name))
            for (const existing of [...this.nodes.keys()]) {
              if (!activeNames.has(existing)) this.nodes.delete(existing)
            }
          } else {
            for (const name of this.query.requestedNodes) {
              const resolved = resolveRegisteredNode(book, name)
              if (resolved.ok) targets.push(resolved.node)
              else missingNames.push({ name, code: resolved.code, error: resolved.error })
            }
          }

          const pollResults = await runWithConcurrency(targets, UPSTREAM_CONCURRENCY, async (node) => ({
            node,
            result: await this.pollNode(node, secrets),
          }))
          if (this.disposed) return

          const pollAt = now()
          const isoAt = new Date(pollAt).toISOString()
          const emitted = []

          for (const missing of missingNames) {
            const prev = this.nodes.get(missing.name) ?? createNodeTracker()
            const safeErr = redactSecrets(missing.error, secrets)
            const changed = prev.status !== 'error' || prev.error !== safeErr
            this.nodes.set(missing.name, { ...prev, status: 'error', error: safeErr, updatedAt: isoAt })
            if (changed) {
              emitted.push(this.pushEvent({ type: 'node.error', node: missing.name, code: missing.code, error: safeErr, at: isoAt }, secrets))
            }
          }

          for (const { node, result } of pollResults) {
            if (result.aborted) continue
            const prev = this.nodes.get(node.name) ?? createNodeTracker()
            if (!result.ok) {
              const safeErr = redactSecrets(result.error, secrets)
              const changed = prev.status !== 'error' || prev.error !== safeErr
              this.nodes.set(node.name, { ...prev, status: 'error', error: safeErr, updatedAt: isoAt })
              if (changed) {
                log(`[user-serve:${instance}] events node.error ${node.name}: ${safeErr}`)
                emitted.push(this.pushEvent({ type: 'node.error', node: node.name, code: result.code, error: safeErr, at: isoAt }, secrets))
              }
              continue
            }
            const diffed = diffNodeSessions(prev, result.sessions, {
              node: node.name,
              now: pollAt,
              queueThreshold: this.query.queueThreshold,
              stallMs: this.query.stallMs,
            })
            this.nodes.set(node.name, diffed.tracker)
            for (const rawEv of diffed.events) {
              emitted.push(this.pushEvent(rawEv, secrets))
            }
          }

          this.hasPolled = true

          if (emitted.length > 0) {
            for (const sub of [...this.subscribers]) {
              sub.push(emitted)
            }
            for (const waiter of [...this.waiters]) {
              waiter.notify()
            }
          }
        })().finally(() => {
          this.inFlight = null
        })
        this.inFlight = run
        return run
      },

      dispose() {
        if (this.disposed) return
        this.disposed = true
        this.abort.abort()
        if (this.pollTimer !== null) { clearTimeout(this.pollTimer); this.pollTimer = null }
        this.cancelIdleTimer()
        for (const sub of [...this.subscribers]) sub.close()
        this.subscribers.clear()
        for (const waiter of [...this.waiters]) waiter.close()
        this.waiters.clear()
      },
    }
    return hub
  }

  async function handle(req, res, mapped) {
    if (closed) {
      writeJson(res, 503, { ok: false, code: 'shutting-down', error: 'user-serve is shutting down' })
      return
    }
    const lastEventId = typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'] : undefined
    const parsed = parseEventsQuery(mapped.searchParams, mapped.nodeName, {
      lastEventId,
      minIntervalMs,
      minHeartbeatMs,
    })
    if (!parsed.ok) {
      writeJson(res, parsed.status, { ok: false, code: parsed.code, error: parsed.error })
      return
    }
    const { query } = parsed
    const book = readBook()
    if (query.requestedNodes !== null) {
      for (const name of query.requestedNodes) {
        const resolved = resolveRegisteredNode(book, name)
        if (!resolved.ok) {
          log(`[user-serve:${instance}] ${String(resolved.status)} GET ${mapped.pathname} (${resolved.code})`)
          writeJson(res, resolved.status, { ok: false, code: resolved.code, error: resolved.error })
          return
        }
      }
    }

    if (totalSubscribers() >= HUB_SUBSCRIBERS_MAX) {
      writeJson(res, 429, { ok: false, code: 'too-many-streams', error: 'maximum concurrent event subscribers reached' })
      return
    }

    const onBehalfOf = typeof req.headers[ON_BEHALF_OF_HEADER] === 'string' ? req.headers[ON_BEHALF_OF_HEADER] : ''
    const hubKey = makeHubKey(query, onBehalfOf)
    let hub = hubs.get(hubKey)
    if (hub === undefined) {
      if (hubs.size >= HUB_POOL_MAX && !evictOneIdleHub()) {
        writeJson(res, 429, { ok: false, code: 'too-many-streams', error: 'maximum active event streams reached' })
        return
      }
      hub = createHub(hubKey, query, onBehalfOf)
      hubs.set(hubKey, hub)
    }
    hub.cancelIdleTimer()

    if (!hub.hasPolled) {
      await hub.pollOnce()
      if (closed || hub.disposed || res.writableEnded) return
    }
    hub.scheduleNextPoll()

    const secrets = collectBookSecrets(readBook(), bearer)

    if (query.mode === 'poll') {
      const oldest = hub.oldestSeq()
      const needsSnapshot = query.cursor === null
        || query.cursor > hub.seq
        || (hub.ring.length > 0 && query.cursor < oldest - 1)
      if (needsSnapshot) {
        const snapshot = hub.buildSnapshot(secrets)
        log(`[user-serve:${instance}] 200 GET ${mapped.pathname} (poll snapshot seq=${String(hub.seq)})`)
        writeJson(res, 200, { ok: true, mode: 'poll', cursor: hub.seq, reset: true, snapshot, events: [] })
        hub.scheduleIdleIfEmpty()
        return
      }

      const immediate = hub.ring.filter(ev => ev.seq > query.cursor)
      if (immediate.length > 0 || query.timeoutMs === 0) {
        const cursor = immediate.length > 0 ? immediate[immediate.length - 1].seq : hub.seq
        log(`[user-serve:${instance}] 200 GET ${mapped.pathname} (poll events=${String(immediate.length)})`)
        writeJson(res, 200, { ok: true, mode: 'poll', cursor, reset: false, events: immediate })
        hub.scheduleIdleIfEmpty()
        return
      }

      await new Promise((resolveWait) => {
        let done = false
        let timer = null
        const finish = (send) => {
          if (done) return
          done = true
          if (timer !== null) { clearTimeout(timer); timer = null }
          hub.waiters.delete(waiter)
          req.off('close', onDisconnect)
          if (send && !res.writableEnded) {
            const batch = hub.ring.filter(ev => ev.seq > query.cursor)
            const cursor = batch.length > 0 ? batch[batch.length - 1].seq : hub.seq
            writeJson(res, 200, { ok: true, mode: 'poll', cursor, reset: false, events: batch })
          }
          hub.scheduleIdleIfEmpty()
          resolveWait()
        }
        const onDisconnect = () => finish(false)
        const waiter = {
          notify: () => {
            if (hub.ring.some(ev => ev.seq > query.cursor)) finish(true)
          },
          close: () => finish(true),
        }
        hub.waiters.add(waiter)
        req.on('close', onDisconnect)
        timer = setTimeout(() => finish(true), query.timeoutMs)
      })
      return
    }

    // SSE mode
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    res.flushHeaders?.()
    log(`[user-serve:${instance}] 200 GET ${mapped.pathname} (sse connected seq=${String(hub.seq)})`)

    let lastSentSeq = 0
    const oldest = hub.oldestSeq()
    const needsSnapshot = query.cursor === null
      || query.cursor > hub.seq
      || (hub.ring.length > 0 && query.cursor < oldest - 1)
    if (needsSnapshot) {
      const snapshot = hub.buildSnapshot(secrets)
      if (query.cursor !== null && query.cursor < oldest - 1) snapshot.reset = true
      res.write(formatSseEvent(snapshot))
      lastSentSeq = hub.seq
    } else {
      const replay = hub.ring.filter(ev => ev.seq > query.cursor)
      for (const ev of replay) {
        res.write(formatSseEvent(ev))
        lastSentSeq = ev.seq
      }
      if (lastSentSeq === 0) lastSentSeq = query.cursor
    }

    let cleaned = false
    let heartbeatTimer = null
    const cleanup = (endResponse) => {
      if (cleaned) return
      cleaned = true
      if (heartbeatTimer !== null) { clearInterval(heartbeatTimer); heartbeatTimer = null }
      hub.subscribers.delete(subscriber)
      req.off('close', onClose)
      res.off('close', onClose)
      if (endResponse && !res.writableEnded) res.end()
      hub.scheduleIdleIfEmpty()
    }
    const onClose = () => cleanup(false)

    const subscriber = {
      push: (events) => {
        if (cleaned || res.writableEnded) return
        for (const ev of events) {
          if (ev.seq <= lastSentSeq) continue
          res.write(formatSseEvent(ev))
          lastSentSeq = ev.seq
        }
      },
      close: () => cleanup(true),
    }

    hub.subscribers.add(subscriber)
    req.on('close', onClose)
    res.on('close', onClose)
    heartbeatTimer = setInterval(() => {
      if (cleaned || res.writableEnded) { cleanup(false); return }
      res.write(': heartbeat\n\n')
    }, query.heartbeatMs)
  }

  function close() {
    closed = true
    for (const hub of hubs.values()) hub.dispose()
    hubs.clear()
  }

  return { handle, close, hubs }
}
