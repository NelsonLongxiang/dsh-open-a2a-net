/**
 * `a2a-net user serve` (#951 S2): local-only loopback HTTP daemon exposing registered `user nodes`
 * actions under `/nodes/<name>/...` without spawning a new CLI process per call.
 *
 * Security invariants:
 * - Binds strictly to `127.0.0.1` (never exposes to LAN / 0.0.0.0).
 * - Generates a fresh one-time bearer token on startup and writes it atomically with mode `0600` to
 *   `--token-file` (default `<A2A_CLI_HOME>/user-serve.token`); every request without a matching
 *   `Authorization: Bearer <token>` is refused with `401`.
 * - Resolves nodes strictly by saved name in `owner-delegates.json` (`user nodes`) and forwards only
 *   allowlisted routes; never accepts arbitrary URLs and never follows upstream redirects (`redirect: 'manual'`).
 * - Keeps owner-delegate tokens and control keys strictly in the CLI store: never puts them in URLs,
 *   and redacts them from responses, error messages, and log lines.
 * - Stamps every upstream call with `X-DSH-Owner-Caller: user-serve:<instance>` (#951 S3).
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname } from 'node:path'
import { createUserServeEventPool } from './user-serve-events.mjs'

export const USER_SERVE_USAGE = 'usage: a2a-net user serve [--port 0..65535] [--token-file PATH]'
export const USER_SERVE_BODY_LIMIT = 65_536
/** Longer than the 30 seconds a host may take to load a sleeping seat before it answers what was said to it. */
export const USER_SERVE_TIMEOUT_MS = 45_000

const OWNER_DELEGATE_HEADER = 'X-DSH-Owner-Delegate'
const OWNER_DELEGATE_CALLER_HEADER = 'X-DSH-Owner-Caller'
const ON_BEHALF_OF_HEADER = 'x-dsh-on-behalf-of'

const sha256Buf = (text) => createHash('sha256').update(String(text), 'utf8').digest()

/** Constant-time bearer token comparison against a precomputed SHA-256 digest. */
export function bearerMatches(headerValue, expectedDigest) {
  if (typeof headerValue !== 'string') return false
  const m = /^Bearer\s+(\S+)$/i.exec(headerValue.trim())
  if (m === null) return false
  return timingSafeEqual(sha256Buf(m[1]), expectedDigest)
}

/** Validate a registered node base URL: http(s) origin without embedded userinfo. */
function normalizeBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') return undefined
  try {
    const u = new URL(rawUrl)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined
    if (u.username !== '' || u.password !== '') return undefined
    return rawUrl.replace(/\/+$/, '')
  } catch {
    return undefined
  }
}

/** List registered nodes from the delegate book without exposing tokens, keys, or raw credentials. */
export function listRegisteredNodes(book) {
  const homes = book !== null && typeof book === 'object' && book.homes !== null && typeof book.homes === 'object' ? book.homes : {}
  const out = []
  for (const [url, row] of Object.entries(homes)) {
    if (row === null || typeof row !== 'object') continue
    if (normalizeBaseUrl(url) === undefined) continue
    if (typeof row.token !== 'string' || row.token === '') continue
    if (typeof row.name !== 'string' || row.name.trim() === '') continue
    out.push({ name: row.name, expiresAt: row.expiresAt ?? null })
  }
  out.sort((a, b) => a.name.localeCompare(b.name, 'en-US'))
  return out
}

/** Resolve one `/nodes/<name>` segment strictly against `owner-delegates.json`. Never accepts arbitrary URLs. */
export function resolveRegisteredNode(book, rawName) {
  if (typeof rawName !== 'string' || rawName === '' || rawName.length > 128
    || rawName.includes('://') || rawName.includes('/') || rawName.includes('\\')
    || rawName.includes('..') || /[\x00-\x1f\x7f\s]/.test(rawName)) {
    return { ok: false, status: 400, code: 'bad-node-name', error: 'node name must be a registered user-nodes name, never a URL or path' }
  }
  const homes = book !== null && typeof book === 'object' && book.homes !== null && typeof book.homes === 'object' ? book.homes : {}
  const matches = []
  for (const [url, row] of Object.entries(homes)) {
    if (row === null || typeof row !== 'object') continue
    const baseUrl = normalizeBaseUrl(url)
    if (baseUrl === undefined || typeof row.token !== 'string' || row.token === '') continue
    if (row.name === rawName) {
      matches.push({
        name: row.name,
        baseUrl,
        token: row.token,
        key: typeof row.key === 'string' && row.key !== '' ? row.key : undefined,
        expiresAt: row.expiresAt ?? null,
      })
    }
  }
  if (matches.length === 0) {
    return { ok: false, status: 404, code: 'unknown-node', error: `node "${rawName}" is not registered in user nodes` }
  }
  if (matches.length > 1) {
    return { ok: false, status: 409, code: 'ambiguous-node', error: `multiple saved nodes share the name "${rawName}"; give each saved node a unique name` }
  }
  return { ok: true, node: matches[0] }
}

/** Scrub saved tokens, keys, and local bearer (raw and percent-encoded) from strings and JSON values. */
export function redactSecrets(value, secrets) {
  const needles = []
  for (const s of secrets) {
    if (typeof s !== 'string' || s === '') continue
    needles.push(s)
    const encoded = encodeURIComponent(s)
    if (encoded !== s) needles.push(encoded)
  }
  if (needles.length === 0) return value
  const scrubString = (text) => {
    let out = text
    for (const needle of needles) {
      if (out.includes(needle)) out = out.split(needle).join('[REDACTED]')
    }
    return out
  }
  const walk = (item) => {
    if (typeof item === 'string') return scrubString(item)
    if (Array.isArray(item)) return item.map(walk)
    if (item !== null && typeof item === 'object') {
      const next = {}
      for (const [k, v] of Object.entries(item)) next[scrubString(k)] = walk(v)
      return next
    }
    return item
  }
  return walk(value)
}

function decodeSegment(segment) {
  try {
    return decodeURIComponent(segment)
  } catch {
    return undefined
  }
}

function copyParams(searchParams, names) {
  const q = new URLSearchParams()
  for (const name of names) {
    const value = searchParams.get(name)
    if (value !== null) q.set(name, value)
  }
  const str = q.toString()
  return str === '' ? '' : `?${str}`
}

/**
 * Map one local `/nodes/<name>/...` request onto the allowlisted upstream control route.
 * Returns `{ kind: 'nodes-list' }`, `{ kind: 'upstream', nodeName, method, path, body?, projectResponse? }`,
 * or `{ kind: 'error', status, code, error }`.
 */
export function mapUserServeRoute(method, pathname, searchParams, body) {
  const rawSegments = pathname.split('/').filter(s => s !== '')
  const segments = []
  for (const s of rawSegments) {
    const decoded = decodeSegment(s)
    if (decoded === undefined) return { kind: 'error', status: 400, code: 'bad-path', error: 'malformed percent-encoding in path' }
    segments.push(decoded)
  }

  if (segments.length === 1 && segments[0] === 'nodes') {
    if (method !== 'GET') return { kind: 'error', status: 405, code: 'method-not-allowed', error: `${method} /nodes is not allowed` }
    return { kind: 'nodes-list' }
  }

  // /events (#951 S5): multi-node aggregated seat status stream (SSE or long-poll)
  if (segments.length === 1 && segments[0] === 'events') {
    if (method !== 'GET') return { kind: 'error', status: 405, code: 'method-not-allowed', error: `${method} /events is not allowed` }
    return { kind: 'events', nodeName: null, pathname, searchParams }
  }

  if (segments[0] !== 'nodes' || segments.length < 3) {
    return { kind: 'error', status: 404, code: 'not-found', error: 'unknown user-serve route' }
  }

  const nodeName = segments[1]
  const rest = segments.slice(2)

  // /nodes/<name>/sessions
  if (rest.length === 1 && rest[0] === 'sessions') {
    if (method !== 'GET') return { kind: 'error', status: 405, code: 'method-not-allowed', error: `${method} /sessions is not allowed` }
    return { kind: 'upstream', nodeName, method: 'GET', path: `/__dsh_a2a/user/sessions${copyParams(searchParams, ['team'])}` }
  }

  // /nodes/<name>/sessions/<id>
  if (rest.length === 2 && rest[0] === 'sessions' && rest[1] !== '') {
    if (method !== 'GET') return { kind: 'error', status: 405, code: 'method-not-allowed', error: `${method} /sessions/<id> is not allowed` }
    const q = new URLSearchParams({ id: rest[1] })
    for (const k of ['before', 'limit', 'chars', 'request_id']) {
      const v = searchParams.get(k)
      if (v !== null) q.set(k, v)
    }
    return { kind: 'upstream', nodeName, method: 'GET', path: `/__dsh_a2a/user/session?${q.toString()}` }
  }

  // /nodes/<name>/sessions/<id>/state
  if (rest.length === 3 && rest[0] === 'sessions' && rest[1] !== '' && rest[2] === 'state') {
    if (method !== 'GET') return { kind: 'error', status: 405, code: 'method-not-allowed', error: `${method} /sessions/<id>/state is not allowed` }
    return { kind: 'upstream', nodeName, method: 'GET', path: `/__dsh_a2a/user/session/state?id=${encodeURIComponent(rest[1])}` }
  }

  // /nodes/<name>/sessions/<id>/prompt
  if (rest.length === 3 && rest[0] === 'sessions' && rest[1] !== '' && rest[2] === 'prompt') {
    if (method !== 'POST') return { kind: 'error', status: 405, code: 'method-not-allowed', error: `${method} /sessions/<id>/prompt is not allowed` }
    return { kind: 'upstream', nodeName, method: 'POST', path: '/__dsh_a2a/user/session/prompt', body: { ...(body ?? {}), id: rest[1] } }
  }

  // /nodes/<name>/sessions/<id>/stop
  if (rest.length === 3 && rest[0] === 'sessions' && rest[1] !== '' && rest[2] === 'stop') {
    if (method !== 'POST') return { kind: 'error', status: 405, code: 'method-not-allowed', error: `${method} /sessions/<id>/stop is not allowed` }
    return { kind: 'upstream', nodeName, method: 'POST', path: '/__dsh_a2a/user/session/stop', body: { ...(body ?? {}), id: rest[1] } }
  }

  // /nodes/<name>/session-releases
  if (rest.length === 1 && rest[0] === 'session-releases') {
    if (method !== 'GET') return { kind: 'error', status: 405, code: 'method-not-allowed', error: `${method} /session-releases is not allowed` }
    return { kind: 'upstream', nodeName, method: 'GET', path: `/__dsh_a2a/user/session/releases${copyParams(searchParams, ['id'])}` }
  }

  // /nodes/<name>/decisions
  if (rest.length === 1 && rest[0] === 'decisions') {
    if (method === 'GET') return { kind: 'upstream', nodeName, method: 'GET', path: '/__dsh_a2a/superagent/decisions' }
    if (method === 'POST') return { kind: 'upstream', nodeName, method: 'POST', path: '/__dsh_a2a/superagent/decisions', body: { ...(body ?? {}) } }
    return { kind: 'error', status: 405, code: 'method-not-allowed', error: `${method} /decisions is not allowed` }
  }

  // /nodes/<name>/decisions/<id>
  if (rest.length === 2 && rest[0] === 'decisions' && rest[1] !== '') {
    if (method !== 'POST') return { kind: 'error', status: 405, code: 'method-not-allowed', error: `${method} /decisions/<id> is not allowed` }
    return { kind: 'upstream', nodeName, method: 'POST', path: '/__dsh_a2a/superagent/decisions', body: { ...(body ?? {}), id: rest[1] } }
  }

  // /nodes/<name>/teams
  if (rest.length === 1 && rest[0] === 'teams') {
    if (method !== 'GET') return { kind: 'error', status: 405, code: 'method-not-allowed', error: `${method} /teams is not allowed` }
    return { kind: 'upstream', nodeName, method: 'GET', path: '/__dsh_a2a/superagent/teams' }
  }

  // /nodes/<name>/teams/<teamId>/state
  if (rest.length === 3 && rest[0] === 'teams' && rest[1] !== '' && rest[2] === 'state') {
    if (method !== 'GET') return { kind: 'error', status: 405, code: 'method-not-allowed', error: `${method} /teams/<id>/state is not allowed` }
    const effective = rest[1] === 'primary' ? '' : rest[1]
    const q = new URLSearchParams()
    if (effective !== '') q.set('teamId', effective)
    for (const v of searchParams.getAll('only')) q.append('only', v)
    for (const k of ['open', 'summaryMax', 'summary']) {
      const v = searchParams.get(k)
      if (v !== null) q.set(k, v)
    }
    const qs = q.toString() === '' ? '' : `?${q.toString()}`
    return { kind: 'upstream', nodeName, method: 'GET', path: `/__dsh_a2a/superagent${qs}` }
  }

  // /nodes/<name>/teams/<teamId>/settings
  if (rest.length === 3 && rest[0] === 'teams' && rest[1] !== '' && rest[2] === 'settings') {
    const effective = rest[1] === 'primary' ? '' : rest[1]
    if (method === 'GET') {
      const q = new URLSearchParams()
      if (effective !== '') q.set('teamId', effective)
      q.set('only', 'settings')
      return {
        kind: 'upstream',
        nodeName,
        method: 'GET',
        path: `/__dsh_a2a/superagent?${q.toString()}`,
        projectResponse: (out) => (out !== null && typeof out === 'object' && out.ok === false
          ? out
          : { ok: true, teamId: rest[1], settings: out?.settings ?? null }),
      }
    }
    if (method === 'POST') {
      const raw = body ?? {}
      const settings = raw.settings !== undefined && raw.settings !== null && typeof raw.settings === 'object' && !Array.isArray(raw.settings)
        ? raw.settings
        : raw
      return {
        kind: 'upstream',
        nodeName,
        method: 'POST',
        path: '/__dsh_a2a/superagent',
        body: { action: 'settings', teamId: effective, settings },
      }
    }
    return { kind: 'error', status: 405, code: 'method-not-allowed', error: `${method} /teams/<id>/settings is not allowed` }
  }

  // /nodes/<name>/lessons/<sessionId> (#951 S6): dsh-prompt-templates' read-only per-seat summary (#95); the plugin verifies the delegate
  if (rest.length === 2 && rest[0] === 'lessons' && rest[1] !== '') {
    if (method !== 'GET') return { kind: 'error', status: 405, code: 'method-not-allowed', error: `${method} /lessons/<id> is not allowed` }
    const q = new URLSearchParams({ session_id: rest[1] })
    const limit = searchParams.get('limit')
    if (limit !== null) q.set('limit', limit)
    return { kind: 'upstream', nodeName, method: 'GET', path: `/plugins/dsh-prompt-templates/lessons/summary?${q.toString()}` }
  }

  // /nodes/<name>/delegates/audit (#951 S3): the host serves the audit on its delegate listing; only the rows are answered.
  if (rest.length === 2 && rest[0] === 'delegates' && rest[1] === 'audit') {
    if (method !== 'GET') return { kind: 'error', status: 405, code: 'method-not-allowed', error: `${method} /delegates/audit is not allowed` }
    const q = new URLSearchParams({ audit: '1' })
    // `delegate_id` was this route's earlier spelling; the host's is `delegate`.
    const delegate = searchParams.get('delegate') ?? searchParams.get('delegate_id')
    if (delegate !== null) q.set('delegate', delegate)
    const limit = searchParams.get('limit')
    if (limit !== null) q.set('limit', limit)
    return {
      kind: 'upstream',
      nodeName,
      method: 'GET',
      path: `/__dsh_a2a/owner-delegates?${q.toString()}`,
      projectResponse: (out) => (out !== null && typeof out === 'object' && out.ok === false ? out
        : Array.isArray(out?.audit) ? { ok: true, audit: out.audit }
          : { ok: false, code: 'audit-unsupported', error: 'the node answered without audit rows' }),
    }
  }

  // /nodes/<name>/events (#951 S5): single-node seat status stream (SSE or long-poll)
  if (rest.length === 1 && rest[0] === 'events') {
    if (method !== 'GET') return { kind: 'error', status: 405, code: 'method-not-allowed', error: `${method} /events is not allowed` }
    return { kind: 'events', nodeName, pathname, searchParams }
  }

  return { kind: 'error', status: 404, code: 'not-found', error: 'unknown user-serve route' }
}

function readJsonBody(req, limit = USER_SERVE_BODY_LIMIT) {
  return new Promise((resolve) => {
    const chunks = []
    let bytes = 0
    let tooLarge = false
    req.on('data', (chunk) => {
      if (tooLarge) return
      bytes += chunk.length
      if (bytes > limit) {
        tooLarge = true
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (tooLarge) { resolve({ ok: false, status: 413, code: 'payload-too-large', error: `request body exceeds ${String(limit)} bytes` }); return }
      if (chunks.length === 0) { resolve({ ok: true, body: {} }); return }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          resolve({ ok: false, status: 400, code: 'bad-json', error: 'request body must be a JSON object' })
          return
        }
        resolve({ ok: true, body: parsed })
      } catch {
        resolve({ ok: false, status: 400, code: 'bad-json', error: 'malformed JSON request body' })
      }
    })
    req.on('error', () => resolve({ ok: false, status: 400, code: 'bad-body', error: 'request stream failed' }))
  })
}

function writeTokenFileAtomic(tokenFile, token) {
  mkdirSync(dirname(tokenFile), { recursive: true })
  const tmp = `${tokenFile}.${String(process.pid)}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tmp, `${token}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, tokenFile)
}

function userServeRefusalNext(code) {
  switch (code) {
    case 'unauthorized':
      return 'Read the 0600 bearer token from --token-file (default <A2A_CLI_HOME>/user-serve.token) and pass `Authorization: Bearer <token>`.'
    case 'bad-url':
    case 'bad-path':
      return 'Use a valid percent-encoded local path such as `GET /nodes`, `GET /events`, or `GET /nodes/<name>/sessions`.'
    case 'method-not-allowed':
      return 'Check the allowed HTTP method for this route (GET for read/events routes; POST for prompt/stop/decisions/settings writes) and retry.'
    case 'not-found':
      return 'Call `GET /nodes` to list registered nodes, or use an allowlisted `/nodes/<name>/...` or `/events` route.'
    case 'bad-node-name':
      return 'Pass a registered node name from `GET /nodes` (never a raw URL or path segment).'
    case 'unknown-node':
      return 'Call `GET /nodes` to list registered names, or save this node first with `a2a-net user pair --home <url> --name <name>`.'
    case 'ambiguous-node':
      return 'Give each saved node in `owner-delegates.json` a unique name (check `a2a-net user nodes`) and retry.'
    case 'payload-too-large':
      return `Reduce the JSON request body to at most ${String(USER_SERVE_BODY_LIMIT)} bytes and retry.`
    case 'bad-json':
    case 'bad-body':
      return 'Send a valid JSON object body with `Content-Type: application/json` and retry.'
    case 'audit-unsupported':
      return 'Upgrade the target node to a host version supporting delegate audit (`#951 S3`) before querying `/delegates/audit`.'
    case 'upstream-unreachable':
      return 'Verify the upstream node is running and reachable from this machine (`a2a-net user nodes` / `a2a-net status`), then retry.'
    case 'upstream-redirect':
      return 'Update the saved node URL in `owner-delegates.json` to its direct final URL (redirects are refused to protect credentials).'
    case 'upstream-read-failed':
    case 'upstream-bad-reply':
      return 'Check the upstream node health/logs (`a2a-net status --home <url>`) and retry once it serves valid JSON.'
    default:
      return 'Fix the error above (call `GET /nodes` to check registered nodes) and retry.'
  }
}

function writeJson(res, status, payload, extraHeaders = {}) {
  const enriched = payload !== null && typeof payload === 'object' && !Array.isArray(payload) && payload.ok === false
    && (typeof payload.next !== 'string' || payload.next.trim() === '')
    ? { ...payload, next: userServeRefusalNext(typeof payload.code === 'string' ? payload.code : '') }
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

/**
 * Start the local loopback `a2a-net user serve` HTTP daemon.
 * @param {object} options
 * @param {number} [options.port=0] - loopback TCP port (0 picks an ephemeral port)
 * @param {string} options.tokenFile - path to write the one-time 0600 bearer token
 * @param {() => { homes?: Record<string, any> }} options.readBook - reads `owner-delegates.json`
 * @param {typeof fetch} [options.fetchImpl=globalThis.fetch] - injectable fetch for tests
 * @param {(line: string) => void} [options.log] - optional logger (never receives secrets)
 */
export async function startUserServe(options) {
  const port = options.port ?? 0
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('--port must be an integer 0-65535')
  }
  if (typeof options.tokenFile !== 'string' || options.tokenFile.trim() === '') {
    throw new Error('--token-file must be a non-empty file path')
  }

  const instance = randomBytes(4).toString('hex')
  const bearer = `dshus_${randomBytes(32).toString('base64url')}`
  const expectedDigest = sha256Buf(bearer)
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const log = typeof options.log === 'function' ? options.log : () => {}
  const eventPool = createUserServeEventPool({
    instance,
    bearer,
    readBook: options.readBook,
    resolveRegisteredNode,
    listRegisteredNodes,
    redactSecrets,
    fetchImpl,
    log,
    timeoutMs: USER_SERVE_TIMEOUT_MS,
    ...(typeof options.now === 'function' ? { now: options.now } : {}),
    ...(typeof options.eventsMinIntervalMs === 'number' ? { minIntervalMs: options.eventsMinIntervalMs } : {}),
    ...(typeof options.eventsMinHeartbeatMs === 'number' ? { minHeartbeatMs: options.eventsMinHeartbeatMs } : {}),
    ...(typeof options.eventsHubIdleTtlMs === 'number' ? { hubIdleTtlMs: options.eventsHubIdleTtlMs } : {}),
    ...(typeof options.eventsMaxSubscribers === 'number' ? { maxSubscribers: options.eventsMaxSubscribers } : {}),
  })

  writeTokenFileAtomic(options.tokenFile, bearer)

  const server = createServer(async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const rawUrl = req.url ?? '/'
    let parsedUrl
    try {
      parsedUrl = new URL(rawUrl, 'http://127.0.0.1')
    } catch {
      writeJson(res, 400, { ok: false, code: 'bad-url', error: 'malformed request URL' })
      return
    }

    if (!bearerMatches(req.headers.authorization, expectedDigest)) {
      log(`[user-serve:${instance}] 401 ${method} ${parsedUrl.pathname}`)
      writeJson(res, 401, { ok: false, code: 'unauthorized', error: 'missing or invalid local bearer token' }, { 'WWW-Authenticate': 'Bearer' })
      return
    }

    let body
    if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
      const read = await readJsonBody(req)
      if (!read.ok) {
        writeJson(res, read.status, { ok: false, code: read.code, error: read.error })
        return
      }
      body = read.body
    }

    const mapped = mapUserServeRoute(method, parsedUrl.pathname, parsedUrl.searchParams, body)
    if (mapped.kind === 'error') {
      writeJson(res, mapped.status, { ok: false, code: mapped.code, error: mapped.error })
      return
    }

    const book = options.readBook()
    if (mapped.kind === 'nodes-list') {
      log(`[user-serve:${instance}] 200 GET /nodes`)
      writeJson(res, 200, { ok: true, instance, nodes: listRegisteredNodes(book) })
      return
    }

    if (mapped.kind === 'events') {
      await eventPool.handle(req, res, mapped)
      return
    }

    const resolved = resolveRegisteredNode(book, mapped.nodeName)
    if (!resolved.ok) {
      log(`[user-serve:${instance}] ${String(resolved.status)} ${method} ${parsedUrl.pathname} (${resolved.code})`)
      writeJson(res, resolved.status, { ok: false, code: resolved.code, error: resolved.error })
      return
    }

    const { node } = resolved
    const secrets = [bearer, node.token, node.key]
    const upstreamHeaders = {
      [OWNER_DELEGATE_HEADER]: node.token,
      [OWNER_DELEGATE_CALLER_HEADER]: `user-serve:${instance}`,
      ...(node.key !== undefined ? { 'X-API-Key': node.key } : {}),
      ...(mapped.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(typeof req.headers[ON_BEHALF_OF_HEADER] === 'string' ? { [ON_BEHALF_OF_HEADER]: req.headers[ON_BEHALF_OF_HEADER] } : {}),
      ...(typeof req.headers['x-dsh-request-id'] === 'string' ? { 'X-DSH-Request-Id': req.headers['x-dsh-request-id'] } : {}),
    }

    const upstreamUrl = `${node.baseUrl}${mapped.path}`
    let upstreamRes
    try {
      upstreamRes = await fetchImpl(upstreamUrl, {
        method: mapped.method,
        headers: upstreamHeaders,
        ...(mapped.body !== undefined ? { body: JSON.stringify(mapped.body) } : {}),
        redirect: 'manual',
        signal: AbortSignal.timeout(USER_SERVE_TIMEOUT_MS),
      })
    } catch (error) {
      const safeMessage = redactSecrets(error instanceof Error ? error.message : String(error), secrets)
      log(`[user-serve:${instance}] 502 ${method} ${parsedUrl.pathname} upstream-error: ${safeMessage}`)
      writeJson(res, 502, { ok: false, code: 'upstream-unreachable', error: `upstream node "${node.name}" unreachable: ${safeMessage}` })
      return
    }

    if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
      void upstreamRes.body?.cancel?.().catch(() => {})
      log(`[user-serve:${instance}] 502 ${method} ${parsedUrl.pathname} upstream-redirect`)
      writeJson(res, 502, { ok: false, code: 'upstream-redirect', error: `upstream node "${node.name}" returned a redirect; redirects are refused` })
      return
    }

    let rawText
    try {
      rawText = await upstreamRes.text()
    } catch {
      log(`[user-serve:${instance}] 502 ${method} ${parsedUrl.pathname} upstream-read-failed`)
      writeJson(res, 502, { ok: false, code: 'upstream-read-failed', error: `failed to read reply from upstream node "${node.name}"` })
      return
    }

    let payload
    try {
      payload = JSON.parse(rawText)
    } catch {
      const safeSnippet = redactSecrets(rawText.slice(0, 200), secrets)
      log(`[user-serve:${instance}] 502 ${method} ${parsedUrl.pathname} upstream-non-json`)
      writeJson(res, 502, { ok: false, code: 'upstream-bad-reply', status: upstreamRes.status, error: `upstream node "${node.name}" returned non-JSON (${String(upstreamRes.status)}): ${safeSnippet}` })
      return
    }

    const projected = typeof mapped.projectResponse === 'function' && upstreamRes.status >= 200 && upstreamRes.status < 300
      ? mapped.projectResponse(payload)
      : payload
    const safePayload = redactSecrets(projected, secrets)
    log(`[user-serve:${instance}] ${String(upstreamRes.status)} ${method} ${parsedUrl.pathname} -> ${node.name}`)
    writeJson(res, upstreamRes.status, safePayload)
  })

  const openSockets = new Set()
  const activeRequestsPerSocket = new WeakMap()
  let serverClosing = false
  server.on('connection', (socket) => {
    if (serverClosing) {
      socket.destroy()
      return
    }
    openSockets.add(socket)
    activeRequestsPerSocket.set(socket, 0)
    socket.on('close', () => { openSockets.delete(socket) })
  })
  server.prependListener('request', (req, res) => {
    const socket = req.socket
    activeRequestsPerSocket.set(socket, (activeRequestsPerSocket.get(socket) ?? 0) + 1)
    let settled = false
    const onSettled = () => {
      if (settled) return
      settled = true
      const remaining = Math.max(0, (activeRequestsPerSocket.get(socket) ?? 1) - 1)
      activeRequestsPerSocket.set(socket, remaining)
      if (serverClosing && remaining === 0 && !socket.destroyed) socket.end()
    }
    res.once('finish', onSettled)
    res.once('close', onSettled)
  })

  await new Promise((resolve, reject) => {
    const onError = (err) => { server.off('listening', onListening); reject(err) }
    const onListening = () => { server.off('error', onError); resolve() }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, '127.0.0.1')
  })

  const addr = server.address()
  const boundPort = typeof addr === 'object' && addr !== null ? addr.port : port
  const boundHost = typeof addr === 'object' && addr !== null ? addr.address : '127.0.0.1'
  const url = `http://${boundHost}:${String(boundPort)}`

  let closePromise = null
  const close = () => {
    if (closePromise !== null) return closePromise
    closePromise = (async () => {
      serverClosing = true
      eventPool.close()
      const closing = new Promise((resolve) => server.close(() => resolve()))
      server.closeIdleConnections?.()
      // Node's closeIdleConnections() skips freshly accepted pre-request sockets (e.g. undici
      // keep-alive replacement sockets opened after an SSE abort), which otherwise stall
      // server.close() for the client's 4 s keep-alive timeout. Destroy zero-request sockets
      // immediately while letting in-flight responses finish and end cleanly via onSettled.
      for (const socket of openSockets) {
        if ((activeRequestsPerSocket.get(socket) ?? 0) === 0 && !socket.destroyed) socket.destroy()
      }
      await closing
      try {
        if (readFileSync(options.tokenFile, 'utf8').trim() === bearer) rmSync(options.tokenFile, { force: true })
      } catch { /* already gone */ }
    })()
    return closePromise
  }

  return { url, port: boundPort, host: boundHost, instance, tokenFile: options.tokenFile, server, close }
}
