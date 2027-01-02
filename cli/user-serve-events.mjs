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

import { createHash } from 'node:crypto'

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

function nodeAuthFingerprint(node) {
  return createHash('sha256')
    .update(JSON.stringify([node.name, node.baseUrl, node.token, node.key ?? '', node.expiresAt ?? null]), 'utf8')
    .digest('hex')
}

function isNodeExpired(node, nowMs) {
  if (typeof node.expiresAt !== 'string' || node.expiresAt.trim() === '') return false
  const parsed = Date.parse(node.expiresAt)
  return Number.isFinite(parsed) && parsed <= nowMs
}

/**
 * Fixed local error descriptions for `node.error`, snapshots, and logs (#1367 review #2).
 * Never forwards upstream HTTP response bodies, non-JSON snippets, upstream `error` strings,
 * or raw transport exception text.
 */
function formatLocalNodeError(nodeName, code, status) {
  switch (code) {
    case 'upstream-timeout':
      return `upstream node "${nodeName}" request timed out`
    case 'upstream-unreachable':
      return `upstream node "${nodeName}" is unreachable`
    case 'upstream-redirect':
      return `upstream node "${nodeName}" returned a redirect; redirects are refused`
    case 'upstream-read-failed':
      return `failed to read response from upstream node "${nodeName}"`
    case 'upstream-bad-reply':
      return `upstream node "${nodeName}" returned a malformed response (HTTP ${String(status ?? 0)})`
    case 'upstream-unauthorized':
      return `upstream node "${nodeName}" refused authentication (HTTP 401)`
    case 'upstream-forbidden':
      return `upstream node "${nodeName}" refused authorization (HTTP 403)`
    case 'upstream-bad-shape':
      return `upstream node "${nodeName}" returned an unexpected sessions payload`
    case 'unknown-node':
      return `node "${nodeName}" is not registered in user nodes`
    case 'ambiguous-node':
      return `multiple saved nodes share the name "${nodeName}"`
    case 'node-expired':
      return `delegate registration for node "${nodeName}" has expired`
    default:
      if (typeof status === 'number' && Number.isFinite(status)) {
        return `upstream node "${nodeName}" returned HTTP ${String(status)}`
      }
      return `upstream node "${nodeName}" poll failed`
  }
}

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

function userServeEventsRefusalNext(code) {
  switch (code) {
    case 'bad-param':
      return 'Check query parameter bounds (`mode=sse|poll`, `intervalMs`, `timeoutMs`, `queueThreshold`, `stallMs`, `heartbeatMs`, `team`) and retry.'
    case 'bad-node-name':
      return 'Pass registered node name(s) from `GET /nodes` (never URLs or paths) in the path or `node`/`nodes` query parameter.'
    case 'unknown-node':
      return 'Call `GET /nodes` to list registered names, or pair the node first with `a2a-net user pair --home <url> --name <name>`.'
    case 'ambiguous-node':
      return 'Give each saved node in `owner-delegates.json` a unique name (`a2a-net user nodes`) and retry.'
    case 'node-expired':
      return 'Re-pair or reissue the owner delegate for this node (`a2a-net user pair --home <url>`) and reconnect.'
    case 'shutting-down':
      return 'Restart `a2a-net user serve` and reconnect with the new bearer token from `--token-file`.'
    case 'too-many-streams':
      return 'Close idle event streams/subscribers or share one aggregated `GET /events` stream, then retry.'
    case 'poll-timeout':
      return 'Retry with a larger `timeoutMs` or check upstream node reachability (`GET /nodes` and `a2a-net status`).'
    case 'poll-failed':
      return 'Check upstream node health and delegate credentials (`a2a-net user state`), then retry the event request.'
    default:
      return 'Fix the error above and retry the event stream request.'
  }
}

function writeJson(res, status, payload, extraHeaders = {}) {
  const enriched = payload !== null && typeof payload === 'object' && !Array.isArray(payload) && payload.ok === false
    && (typeof payload.next !== 'string' || payload.next.trim() === '')
    ? { ...payload, next: userServeEventsRefusalNext(typeof payload.code === 'string' ? payload.code : '') }
    : payload
  const text = JSON.stringify(enriched)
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
    maxSubscribers = HUB_SUBSCRIBERS_MAX,
  } = options

  const subscriberCap = Math.max(1, Math.floor(maxSubscribers))
  const hubs = new Map()
  const revokedEpochByCredential = new Map()
  let revocationEpoch = 0
  let closed = false

  function credentialKey(nodeName, fingerprint) {
    return `${nodeName}\0${fingerprint}`
  }

  function recordCredentialRevocation(nodeName, fingerprint) {
    revocationEpoch += 1
    const key = credentialKey(nodeName, fingerprint)
    revokedEpochByCredential.delete(key)
    revokedEpochByCredential.set(key, revocationEpoch)
    while (revokedEpochByCredential.size > 256) {
      revokedEpochByCredential.delete(revokedEpochByCredential.keys().next().value)
    }
    return revocationEpoch
  }

  /**
   * Propagate an upstream HTTP 401/403 authorization denial for `(nodeName, fingerprint)` across all
   * active hubs sharing that credential (#1367 round-2 review) so no other query hub can serve stale
   * cached seats, teams, or replay events after revocation.
   */
  function propagateAuthDenial(sourceHub, nodeName, fingerprint, code, safeErr, isoAt, latestBook, pollAt, secrets) {
    const errKey = `${code}:${safeErr}`
    for (const otherHub of hubs.values()) {
      if (otherHub === sourceHub || otherHub.disposed) continue
      const trackedFp = otherHub.nodeFingerprints.get(nodeName) ?? otherHub.polledFingerprints.get(nodeName)
      let matches = trackedFp === fingerprint
      if (!matches && otherHub.nodes.has(nodeName)) {
        const entry = otherHub.resolveBookTargets(latestBook, pollAt).active.get(nodeName)
        matches = entry !== undefined && entry.fingerprint === fingerprint
      }
      if (!matches) continue
      const changed = otherHub.lastEmittedError.get(nodeName) !== errKey
      otherHub.purgeNodeRing(nodeName, true)
      otherHub.clearNodeTracker(nodeName, { remove: false, status: 'error', error: safeErr, updatedAt: isoAt })
      otherHub.nodeFingerprints.set(nodeName, fingerprint)
      otherHub.polledFingerprints.set(nodeName, fingerprint)
      const propagated = []
      if (changed) {
        otherHub.lastEmittedError.set(nodeName, errKey)
        propagated.push(otherHub.pushEvent({ type: 'node.error', node: nodeName, code, error: safeErr, at: isoAt }, secrets))
      }
      if (propagated.length > 0) {
        for (const sub of [...otherHub.subscribers]) sub.push(propagated)
      }
      for (const waiter of [...otherHub.waiters]) waiter.notify()
    }
  }

  function totalSubscribers() {
    let count = 0
    for (const hub of hubs.values()) count += hub.pending.size + hub.subscribers.size + hub.waiters.size
    return count
  }

  function evictOneIdleHub() {
    for (const [key, hub] of hubs) {
      if (!hub.isBusy()) {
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
      purgedSeq: 0,
      ring: [],
      nodes: new Map(),
      nodeFingerprints: new Map(),
      polledFingerprints: new Map(),
      lastEmittedError: new Map(),
      inFlightFingerprints: null,
      pending: new Set(),
      subscribers: new Set(),
      waiters: new Set(),
      hasPolled: false,
      inFlight: null,
      pollTimer: null,
      idleTimer: null,
      disposed: false,

      isBusy() {
        return this.pending.size > 0 || this.subscribers.size > 0 || this.waiters.size > 0
      },

      oldestSeq() {
        return this.ring.length === 0 ? this.seq + 1 : this.ring[0].seq
      },

      purgeNodeRing(nodeName, forceReset = false) {
        let removed = false
        if (this.ring.length > 0) {
          const kept = this.ring.filter(ev => ev.node !== nodeName)
          if (kept.length !== this.ring.length) {
            this.ring = kept
            removed = true
          }
        }
        if (removed || forceReset) {
          this.seq += 1
          this.purgedSeq = this.seq
        }
        return removed
      },

      clearNodeTracker(nodeName, { remove = false, status = 'error', error = null, updatedAt = null } = {}) {
        if (remove) {
          this.nodes.delete(nodeName)
          this.nodeFingerprints.delete(nodeName)
          this.polledFingerprints.delete(nodeName)
          this.lastEmittedError.delete(nodeName)
          return
        }
        this.nodes.set(nodeName, {
          initialized: false,
          status,
          error,
          updatedAt,
          seats: new Map(),
          teams: new Map(),
        })
      },

      resolveBookTargets(book, nowMs) {
        const active = new Map()
        const missing = new Map()
        if (this.query.requestedNodes === null) {
          for (const item of listRegisteredNodes(book)) {
            const resolved = resolveRegisteredNode(book, item.name)
            if (!resolved.ok) continue
            if (isNodeExpired(resolved.node, nowMs)) continue
            active.set(resolved.node.name, {
              node: resolved.node,
              fingerprint: nodeAuthFingerprint(resolved.node),
            })
          }
        } else {
          for (const name of this.query.requestedNodes) {
            const resolved = resolveRegisteredNode(book, name)
            if (!resolved.ok) {
              missing.set(name, {
                code: resolved.code,
                status: resolved.status,
                error: formatLocalNodeError(name, resolved.code),
              })
            } else if (isNodeExpired(resolved.node, nowMs)) {
              missing.set(name, {
                code: 'node-expired',
                status: 403,
                error: formatLocalNodeError(name, 'node-expired'),
              })
            } else {
              active.set(resolved.node.name, {
                node: resolved.node,
                fingerprint: nodeAuthFingerprint(resolved.node),
              })
            }
          }
        }
        return { active, missing }
      },

      /**
       * Reconcile cached trackers and replay ring against the current `owner-delegates.json` registration
       * and credentials (#1367 review #1). Any removed, expired, or re-registered node has its cached
       * seats/teams and buffered replay events purged immediately.
       */
      reconcileBook(book, nowMs) {
        const { active, missing } = this.resolveBookTargets(book, nowMs)
        let invalidated = false
        let needsFreshPoll = false
        let credentialsChanged = false
        const knownNames = new Set([...this.nodeFingerprints.keys(), ...this.nodes.keys()])
        for (const name of knownNames) {
          const entry = active.get(name)
          if (entry === undefined) {
            const hadState = this.nodes.has(name) || this.nodeFingerprints.has(name)
            this.purgeNodeRing(name, hadState)
            if (this.query.requestedNodes === null) {
              this.clearNodeTracker(name, { remove: true })
            } else {
              const miss = missing.get(name)
              this.nodeFingerprints.delete(name)
              this.polledFingerprints.delete(name)
              const prev = this.nodes.get(name)
              if (prev === undefined || prev.seats.size > 0 || prev.teams.size > 0 || prev.status !== 'error' || (miss !== undefined && prev.error !== miss.error)) {
                this.clearNodeTracker(name, {
                  remove: false,
                  status: 'error',
                  error: miss?.error ?? formatLocalNodeError(name, 'unknown-node'),
                  updatedAt: new Date(nowMs).toISOString(),
                })
              }
            }
            if (hadState) invalidated = true
            continue
          }
          const prevFp = this.nodeFingerprints.get(name)
          if (prevFp !== undefined && prevFp !== entry.fingerprint) {
            this.purgeNodeRing(name, true)
            this.nodes.set(name, createNodeTracker())
            this.nodeFingerprints.set(name, entry.fingerprint)
            this.polledFingerprints.delete(name)
            this.lastEmittedError.delete(name)
            invalidated = true
            needsFreshPoll = true
            credentialsChanged = true
          }
        }
        for (const [name, entry] of active.entries()) {
          if (this.polledFingerprints.get(name) !== entry.fingerprint) {
            needsFreshPoll = true
            if (this.inFlight !== null && this.inFlightFingerprints?.get(name) !== entry.fingerprint) {
              credentialsChanged = true
            }
          }
        }
        return { active, missing, invalidated, needsFreshPoll, credentialsChanged }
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
        if (this.disposed || this.isBusy()) return
        this.cancelIdleTimer()
        this.idleTimer = setTimeout(() => {
          this.idleTimer = null
          if (!this.isBusy()) {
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

      async pollNode(node) {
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
          const code = error?.name === 'TimeoutError' ? 'upstream-timeout' : 'upstream-unreachable'
          return { ok: false, authDenied: false, code, error: formatLocalNodeError(node.name, code) }
        }
        if (res.status >= 300 && res.status < 400) {
          void res.body?.cancel?.().catch(() => {})
          return { ok: false, authDenied: false, code: 'upstream-redirect', error: formatLocalNodeError(node.name, 'upstream-redirect') }
        }
        if (res.status < 200 || res.status >= 300) {
          void res.body?.cancel?.().catch(() => {})
          if (res.status === 401) {
            return { ok: false, authDenied: true, code: 'upstream-unauthorized', status: 401, error: formatLocalNodeError(node.name, 'upstream-unauthorized', 401) }
          }
          if (res.status === 403) {
            return { ok: false, authDenied: true, code: 'upstream-forbidden', status: 403, error: formatLocalNodeError(node.name, 'upstream-forbidden', 403) }
          }
          const code = `upstream-http-${String(res.status)}`
          return { ok: false, authDenied: false, code, status: res.status, error: formatLocalNodeError(node.name, code, res.status) }
        }
        let rawText
        try {
          rawText = await res.text()
        } catch {
          if (this.abort.signal.aborted) return { aborted: true }
          return { ok: false, authDenied: false, code: 'upstream-read-failed', error: formatLocalNodeError(node.name, 'upstream-read-failed') }
        }
        let payload
        try {
          payload = JSON.parse(rawText)
        } catch {
          return { ok: false, authDenied: false, code: 'upstream-bad-reply', status: res.status, error: formatLocalNodeError(node.name, 'upstream-bad-reply', res.status) }
        }
        if (!Array.isArray(payload?.sessions)) {
          return { ok: false, authDenied: false, code: 'upstream-bad-shape', error: formatLocalNodeError(node.name, 'upstream-bad-shape') }
        }
        return { ok: true, sessions: payload.sessions }
      },

      pollOnce(pollOpts = {}) {
        if (this.inFlight !== null) {
          if (pollOpts.forceFresh === true) {
            return this.inFlight.then(() => (this.disposed ? undefined : this.pollOnce()))
          }
          return this.inFlight
        }
        const run = (async () => {
          if (this.disposed) return
          const startNow = now()
          const pollStartEpoch = revocationEpoch
          const startBook = readBook()
          const startSync = this.reconcileBook(startBook, startNow)
          const targets = [...startSync.active.values()]
          this.inFlightFingerprints = new Map(targets.map(t => [t.node.name, t.fingerprint]))

          const pollResults = await runWithConcurrency(targets, UPSTREAM_CONCURRENCY, async ({ node, fingerprint }) => ({
            node,
            fingerprint,
            result: await this.pollNode(node),
          }))
          if (this.disposed) return

          // Post-await authorization & registration check (#1367 review #1): discard results whose
          // registration was removed, expired, or rotated while the upstream request was in flight.
          const pollAt = now()
          const isoAt = new Date(pollAt).toISOString()
          const latestBook = readBook()
          const secrets = collectBookSecrets(latestBook, bearer)
          const latestSync = this.reconcileBook(latestBook, pollAt)
          const emitted = []

          for (const [missingName, info] of latestSync.missing.entries()) {
            const errKey = `${info.code}:${info.error}`
            const changed = this.lastEmittedError.get(missingName) !== errKey
            this.purgeNodeRing(missingName, true)
            this.nodeFingerprints.delete(missingName)
            this.polledFingerprints.delete(missingName)
            this.clearNodeTracker(missingName, { remove: false, status: 'error', error: info.error, updatedAt: isoAt })
            if (changed) {
              this.lastEmittedError.set(missingName, errKey)
              emitted.push(this.pushEvent({ type: 'node.error', node: missingName, code: info.code, error: info.error, at: isoAt }, secrets))
            }
          }

          for (const { node, fingerprint, result } of pollResults) {
            if (result.aborted) continue
            const currentEntry = latestSync.active.get(node.name)
            if (currentEntry === undefined || currentEntry.fingerprint !== fingerprint) {
              // Registration vanished or credentials changed mid-flight; never publish stale data.
              continue
            }
            const prev = this.nodes.get(node.name) ?? createNodeTracker()
            if (!result.ok) {
              const safeErr = formatLocalNodeError(node.name, result.code, result.status)
              const errKey = `${result.code}:${safeErr}`
              const changed = this.lastEmittedError.get(node.name) !== errKey
              if (result.authDenied === true) {
                recordCredentialRevocation(node.name, fingerprint)
                this.purgeNodeRing(node.name, true)
              }
              this.clearNodeTracker(node.name, { remove: false, status: 'error', error: safeErr, updatedAt: isoAt })
              this.nodeFingerprints.set(node.name, fingerprint)
              this.polledFingerprints.set(node.name, fingerprint)
              if (changed) {
                this.lastEmittedError.set(node.name, errKey)
                log(`[user-serve:${instance}] events node.error ${node.name} (${result.code})`)
                emitted.push(this.pushEvent({ type: 'node.error', node: node.name, code: result.code, error: safeErr, at: isoAt }, secrets))
              }
              if (result.authDenied === true) {
                propagateAuthDenial(this, node.name, fingerprint, result.code, safeErr, isoAt, latestBook, pollAt, secrets)
              }
              continue
            }
            const credKey = credentialKey(node.name, fingerprint)
            const revokedEpoch = revokedEpochByCredential.get(credKey)
            if (revokedEpoch !== undefined) {
              if (revokedEpoch > pollStartEpoch) {
                // Another hub observed HTTP 401/403 for this credential after our poll began; discard stale 200.
                continue
              }
              revokedEpochByCredential.delete(credKey)
            }
            this.lastEmittedError.delete(node.name)
            const diffed = diffNodeSessions(prev, result.sessions, {
              node: node.name,
              now: pollAt,
              queueThreshold: this.query.queueThreshold,
              stallMs: this.query.stallMs,
            })
            this.nodes.set(node.name, diffed.tracker)
            this.nodeFingerprints.set(node.name, fingerprint)
            this.polledFingerprints.set(node.name, fingerprint)
            for (const rawEv of diffed.events) {
              emitted.push(this.pushEvent(rawEv, secrets))
            }
          }

          this.hasPolled = true

          if (emitted.length > 0 || latestSync.invalidated) {
            if (emitted.length > 0) {
              for (const sub of [...this.subscribers]) {
                sub.push(emitted)
              }
            }
            for (const waiter of [...this.waiters]) {
              waiter.notify()
            }
          }
        })().finally(() => {
          this.inFlight = null
          this.inFlightFingerprints = null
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
        for (const p of [...this.pending]) p.abort()
        this.pending.clear()
        for (const sub of [...this.subscribers]) sub.close()
        this.subscribers.clear()
        for (const waiter of [...this.waiters]) waiter.close()
        this.waiters.clear()
      },
    }
    return hub
  }

  function validateRequestedNodes(book, requestedNodes, nowMs) {
    if (requestedNodes === null) return { ok: true }
    for (const name of requestedNodes) {
      const resolved = resolveRegisteredNode(book, name)
      if (!resolved.ok) {
        return { ok: false, status: resolved.status, code: resolved.code, error: formatLocalNodeError(name, resolved.code) }
      }
      if (isNodeExpired(resolved.node, nowMs)) {
        return { ok: false, status: 403, code: 'node-expired', error: formatLocalNodeError(name, 'node-expired') }
      }
    }
    return { ok: true }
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
    const initialBook = readBook()
    const initialCheck = validateRequestedNodes(initialBook, query.requestedNodes, now())
    if (!initialCheck.ok) {
      log(`[user-serve:${instance}] ${String(initialCheck.status)} GET ${mapped.pathname} (${initialCheck.code})`)
      writeJson(res, initialCheck.status, { ok: false, code: initialCheck.code, error: initialCheck.error })
      return
    }

    // Reserve subscriber slot synchronously BEFORE any `await` (#1367 review #3) so concurrent
    // connections during initial upstream polling cannot bypass `subscriberCap` and disconnects
    // release the slot immediately.
    if (totalSubscribers() >= subscriberCap) {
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

    let pendingReleased = false
    let resolveAborted
    const abortedPromise = new Promise((r) => { resolveAborted = r })
    const pendingSlot = {
      aborted: false,
      abort: () => {
        if (pendingSlot.aborted) return
        pendingSlot.aborted = true
        releasePending()
        resolveAborted('aborted')
      },
    }
    const onPendingResClose = () => {
      if (!res.writableFinished) pendingSlot.abort()
    }
    const onPendingError = () => pendingSlot.abort()
    const detachPendingListeners = () => {
      req.off('aborted', onPendingError)
      req.off('error', onPendingError)
      res.off('close', onPendingResClose)
      res.off('error', onPendingError)
    }
    const releasePending = () => {
      if (pendingReleased) return
      pendingReleased = true
      detachPendingListeners()
      hub.pending.delete(pendingSlot)
      hub.scheduleIdleIfEmpty()
    }

    hub.pending.add(pendingSlot)
    req.on('aborted', onPendingError)
    req.on('error', onPendingError)
    res.on('close', onPendingResClose)
    res.on('error', onPendingError)

    try {
      const preSync = hub.reconcileBook(initialBook, now())
      if (!hub.hasPolled || preSync.needsFreshPoll) {
        const pollPromise = hub.pollOnce({ forceFresh: preSync.credentialsChanged })
          .then(() => ({ kind: 'polled' }), () => ({ kind: 'poll-failed' }))
        let initialTimer = null
        const races = [pollPromise, abortedPromise.then(() => ({ kind: 'aborted' }))]
        if (query.mode === 'poll' && query.timeoutMs > 0) {
          races.push(new Promise((r) => {
            initialTimer = setTimeout(() => r({ kind: 'timeout' }), query.timeoutMs)
          }))
        }
        let outcome
        try {
          outcome = await Promise.race(races)
        } finally {
          if (initialTimer !== null) { clearTimeout(initialTimer); initialTimer = null }
        }
        if (pendingSlot.aborted || outcome.kind === 'aborted' || closed || hub.disposed || res.destroyed || res.writableEnded) {
          return
        }
        if (outcome.kind === 'timeout') {
          writeJson(res, 504, { ok: false, code: 'poll-timeout', error: 'initial upstream poll timed out' })
          return
        }
        if (outcome.kind === 'poll-failed') {
          writeJson(res, 502, { ok: false, code: 'poll-failed', error: 'event stream poll failed' })
          return
        }
      }

      // Pre-publish authorization check (#1367 review #1): verify registration & credentials
      // are still valid right before sending snapshot or replay.
      const sendBook = readBook()
      const sendNow = now()
      const postCheck = validateRequestedNodes(sendBook, query.requestedNodes, sendNow)
      if (!postCheck.ok) {
        hub.reconcileBook(sendBook, sendNow)
        log(`[user-serve:${instance}] ${String(postCheck.status)} GET ${mapped.pathname} (${postCheck.code})`)
        writeJson(res, postCheck.status, { ok: false, code: postCheck.code, error: postCheck.error })
        return
      }
      const postSync = hub.reconcileBook(sendBook, sendNow)
      if (postSync.needsFreshPoll) {
        const freshOutcome = await Promise.race([
          hub.pollOnce({ forceFresh: postSync.credentialsChanged }).then(() => ({ kind: 'polled' }), () => ({ kind: 'poll-failed' })),
          abortedPromise.then(() => ({ kind: 'aborted' })),
        ])
        if (pendingSlot.aborted || freshOutcome.kind === 'aborted' || closed || hub.disposed || res.destroyed || res.writableEnded) {
          return
        }
        if (freshOutcome.kind === 'poll-failed') {
          writeJson(res, 502, { ok: false, code: 'poll-failed', error: 'event stream poll failed' })
          return
        }
        const recheckBook = readBook()
        const recheck = validateRequestedNodes(recheckBook, query.requestedNodes, now())
        if (!recheck.ok) {
          hub.reconcileBook(recheckBook, now())
          writeJson(res, recheck.status, { ok: false, code: recheck.code, error: recheck.error })
          return
        }
        hub.reconcileBook(recheckBook, now())
      }

      hub.scheduleNextPoll()
      const secrets = collectBookSecrets(readBook(), bearer)

      const oldest = hub.oldestSeq()
      const needsSnapshot = query.cursor === null
        || query.cursor > hub.seq
        || query.cursor < hub.purgedSeq
        || (hub.ring.length > 0 && query.cursor < oldest - 1)

      if (query.mode === 'poll') {
        if (needsSnapshot) {
          const snapshot = hub.buildSnapshot(secrets)
          log(`[user-serve:${instance}] 200 GET ${mapped.pathname} (poll snapshot seq=${String(hub.seq)})`)
          writeJson(res, 200, { ok: true, mode: 'poll', cursor: hub.seq, reset: true, snapshot, events: [] })
          return
        }

        const immediate = hub.ring.filter(ev => ev.seq > query.cursor)
        if (immediate.length > 0 || query.timeoutMs === 0) {
          const cursor = immediate.length > 0 ? immediate[immediate.length - 1].seq : hub.seq
          log(`[user-serve:${instance}] 200 GET ${mapped.pathname} (poll events=${String(immediate.length)})`)
          writeJson(res, 200, { ok: true, mode: 'poll', cursor, reset: false, events: immediate })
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
            req.off('aborted', onDisconnect)
            req.off('error', onDisconnect)
            res.off('close', onResClose)
            res.off('error', onDisconnect)
            if (send && !res.destroyed && !res.writableEnded) {
              const latestBook = readBook()
              const checkNow = now()
              const stillValid = validateRequestedNodes(latestBook, query.requestedNodes, checkNow)
              if (!stillValid.ok) {
                hub.reconcileBook(latestBook, checkNow)
                writeJson(res, stillValid.status, { ok: false, code: stillValid.code, error: stillValid.error })
              } else {
                hub.reconcileBook(latestBook, checkNow)
                const latestSecrets = collectBookSecrets(latestBook, bearer)
                if (query.cursor < hub.purgedSeq) {
                  const snapshot = hub.buildSnapshot(latestSecrets)
                  writeJson(res, 200, { ok: true, mode: 'poll', cursor: hub.seq, reset: true, snapshot, events: [] })
                } else {
                  const batch = hub.ring.filter(ev => ev.seq > query.cursor)
                  const cursor = batch.length > 0 ? batch[batch.length - 1].seq : hub.seq
                  writeJson(res, 200, { ok: true, mode: 'poll', cursor, reset: false, events: batch })
                }
              }
            }
            hub.scheduleIdleIfEmpty()
            resolveWait()
          }
          const onDisconnect = () => finish(false)
          const onResClose = () => { if (!res.writableFinished) finish(false) }
          const waiter = {
            notify: () => {
              if (query.cursor < hub.purgedSeq || hub.ring.some(ev => ev.seq > query.cursor)) finish(true)
            },
            close: () => finish(true),
          }
          // Atomic handoff from `hub.pending` to `hub.waiters` inside the same synchronous turn.
          hub.waiters.add(waiter)
          pendingReleased = true
          detachPendingListeners()
          hub.pending.delete(pendingSlot)
          req.on('aborted', onDisconnect)
          req.on('error', onDisconnect)
          res.on('close', onResClose)
          res.on('error', onDisconnect)
          timer = setTimeout(() => finish(true), query.timeoutMs)
        })
        return
      }

      // SSE mode: atomic handoff from `hub.pending` to `hub.subscribers` before writing headers.
      let cleaned = false
      let heartbeatTimer = null
      let lastSentSeq = 0
      const cleanup = (endResponse) => {
        if (cleaned) return
        cleaned = true
        if (heartbeatTimer !== null) { clearInterval(heartbeatTimer); heartbeatTimer = null }
        hub.subscribers.delete(subscriber)
        req.off('aborted', onClose)
        req.off('error', onClose)
        res.off('close', onClose)
        res.off('error', onClose)
        if (endResponse && !res.destroyed && !res.writableEnded) res.end()
        hub.scheduleIdleIfEmpty()
      }
      const onClose = () => cleanup(false)

      const subscriber = {
        push: (events) => {
          if (cleaned || res.destroyed || res.writableEnded) return
          for (const ev of events) {
            if (ev.seq <= lastSentSeq) continue
            res.write(formatSseEvent(ev))
            lastSentSeq = ev.seq
          }
        },
        close: () => cleanup(true),
      }

      hub.subscribers.add(subscriber)
      pendingReleased = true
      detachPendingListeners()
      hub.pending.delete(pendingSlot)
      req.on('aborted', onClose)
      req.on('error', onClose)
      res.on('close', onClose)
      res.on('error', onClose)

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
      res.flushHeaders?.()
      log(`[user-serve:${instance}] 200 GET ${mapped.pathname} (sse connected seq=${String(hub.seq)})`)

      if (needsSnapshot) {
        const snapshot = hub.buildSnapshot(secrets)
        if (query.cursor !== null && (query.cursor < oldest - 1 || query.cursor < hub.purgedSeq)) snapshot.reset = true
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

      heartbeatTimer = setInterval(() => {
        if (cleaned || res.destroyed || res.writableEnded) { cleanup(false); return }
        res.write(': heartbeat\n\n')
      }, query.heartbeatMs)
    } finally {
      releasePending()
    }
  }

  function close() {
    closed = true
    for (const hub of hubs.values()) hub.dispose()
    hubs.clear()
  }

  return { handle, close, hubs }
}
