/**
 * The user scope's session routes (#951 S1/S3).
 * Each route needs the control key AND the owner: an owner delegate (X-DSH-Owner-Delegate) or the browser login. A caller with
 * only the control key is refused 401, a bad, revoked or expired delegate 403. For read, prompt, and stop (#951 S3), both
 * accepted calls and content/runtime refusals (4xx/5xx) write a structured audit line (who, target when valid, server-generated
 * or validated request_id, outcome/code, never transcript text or prompt body or credentials); an accepted call commits its
 * audit line before serving or delivering and refuses 503 if the audit cannot be written.
 * @module @nelsonlongxiang/dsh-open-a2a-net/faces/user-sessions
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type WebServer from '@deepseek-ai/dsh-host-webserver'
import { browserOwnerProof, type DeferredOwnerProof } from '../superagent/host/owner-proof.ts'
import { readSessionPage, SESSION_ID_SHAPE, TranscriptCache, WINDOW_EXCEEDED_NEXT } from '../session-log-page.ts'
import { OwnerReleases, releaseFile, RELEASE_POLL_MS } from '../user-session-release.ts'
import { bindOwnerCancel, stopOwnerSession } from '../user-session-stop.ts'
import type { OwnerDelegates } from '../superagent/host/owner-delegate.ts'
import { TRANSCRIPT_DEFAULT_LIMIT, TRANSCRIPT_ENTRY_TEXT_CAP, TRANSCRIPT_MAX_LIMIT, TRANSCRIPT_PAGE_CHARS_MAX } from '../session-transcript.ts'
import { listUserSessions, newOwnerAuditRequestId, OWNER_PROMPT_BODY_MAX_BYTES, OWNER_REQUEST_ID, OWNER_REQUEST_ID_HEADER, PromptIdempotency, ownerLiveSeat, ownerSeatState, prepareOwnerPrompt, type PromptAgent, type SeatRole } from '../user-sessions.ts'
import { registerFace } from './route-policy.ts'

export interface UserSessionFaceDeps {
  readonly ctx: Context
  readonly controlRoute: (handler: (req: IncomingMessage, res: ServerResponse) => void) => (req: IncomingMessage, res: ServerResponse) => void
  readonly readJsonBody: (req: IncomingMessage, res: ServerResponse, use: (body: { readonly id?: unknown; readonly name?: unknown; readonly action?: unknown }) => void, maxBytes?: number) => void
  /** The host's live sessions. */
  readonly liveSessions: { has(id: string): boolean; get(id: string): unknown; keys(): Iterable<string> }
  readonly joinedSessions: { has(id: string): boolean; list(): readonly string[] }
  readonly archived: (id: string) => boolean
  readonly sessionLogRoots: () => readonly string[]
  readonly transcriptCache?: TranscriptCache
  readonly scanSessionLogList: () => Array<{ id: string; mtimeMs: number }>
  readonly nameOf: (agent: unknown) => string
  readonly teamOf: (agent: unknown) => string
  /** The name and team of a session the host unloaded for being idle. */
  readonly asleepRow?: (id: string) => { readonly name?: string | undefined; readonly team: string } | undefined
  readonly roleOf: (id: string) => SeatRole
  readonly memberAccept?: { get(id: string): boolean | undefined; set(id: string, accepting: boolean): void }
  /** Mark a live session as holding text from beyond this host. */
  readonly taint: (id: string) => void
  /** #1281: see UserSessionsDeps. */
  readonly ticketNotice?: (id: string, text: string) => string | undefined
  readonly prompted?: (id: string, text: string) => void
  readonly idem?: PromptIdempotency
  /** Load the seat first when it is joined and not running. */
  readonly awaken?: (id: string) => Promise<void>
  /** Ask a joined seat awake without waiting for it. */
  readonly wake?: (id: string) => void
  readonly releasePath?: string
  readonly ownerDelegates?: Pick<OwnerDelegates, 'scheduledDelegateActive' | 'auditReleaseTimer'>
  readonly warn?: (message: string) => void
}

/**
 * #282 S1: map a user-session control-face refusal code to one concrete next step the caller can take.
 * Never leaks tokens, credentials, or internal file paths.
 */
export function userSessionRefusalNext(code: string): string {
  switch (code) {
    case 'method':
      return 'use the documented HTTP method (GET for sessions/session/state/releases; POST for model/release/stop/prompt)'
    case 'owner-auth-unavailable':
      return 'restore or upgrade the host DSH browser owner auth service, then retry'
    case 'owner-delegate':
      return 'pass a valid X-DSH-Owner-Delegate token (or retry as the logged-in DSH browser owner) and ensure delegate audit storage is writable'
    case 'owner-delegate-scope':
      return 'use an owner-delegate token whose scope includes this user-session action, or retry from a logged-in DSH browser owner session'
    case 'on-behalf-of':
      return 'pass a valid on-behalf-of header containing both id and name, then retry'
    case 'owner-proof':
      return 'retry with an authorized X-DSH-Owner-Delegate token or from a logged-in DSH browser owner session'
    case 'audit':
      return 'check host owner-delegate audit storage permissions and disk space, then retry'
    case 'member-accept':
      return 'check the host member acceptance store permissions and readability, then retry'
    case 'id':
      return 'pass a valid session id (session-…) from GET /__dsh_a2a/user/sessions and retry'
    case 'before':
      return 'pass before as a non-negative integer within range (or omit before) and retry'
    case 'limit':
      return `pass limit as an integer between 1 and ${String(TRANSCRIPT_MAX_LIMIT)} and retry`
    case 'chars':
      return `pass chars as an integer between 1 and ${String(TRANSCRIPT_PAGE_CHARS_MAX)} and retry`
    case 'no-log':
      return 'verify the session id with GET /__dsh_a2a/user/sessions or check live state via GET /__dsh_a2a/user/session/state?id=<id>'
    case 'too-large':
      return 'use GET /__dsh_a2a/user/session/state?id=<id> (or narrow limit/chars) instead of pulling the oversized log'
    case 'window-exceeded':
      return WINDOW_EXCEEDED_NEXT
    case 'unreadable':
      return 'check session state via GET /__dsh_a2a/user/session/state?id=<id> and inspect host log readability before retrying'
    case 'unknown-session':
      return 'run GET /__dsh_a2a/user/sessions to list live or joined session ids on this host, then retry'
    case 'archived':
      return 'restore the session from the workspace archive and send again, or target an active (unarchived) joined session from GET /__dsh_a2a/user/sessions'
    case 'not-joined':
      return 'have the session join the A2A network before sending an owner prompt or stop'
    case 'not-live':
      return 'open the session in the host, then retry; when this host could not wake it, its log says why'
    case 'no-model-api':
      return 'change the session model in the DSH host UI until per-session model selection is exposed on this host'
    case 'not-saved':
      return 'configure and check write permissions for the host release store, then retry'
    case 'action':
      return 'pass action: "arm" or "withdraw" in the POST /__dsh_a2a/user/session/release JSON body'
    case 'then':
      return 'pass then: "steer", "queue", or "trigger" when arming a release'
    case 'expires':
      return 'pass expires_hours > 0 and <= 168 when arming a release'
    case 'when':
      return 'pass when as idle:10..1440 or an ISO at: timestamp 5 minutes to 7 days ahead and before expiry'
    case 'full':
      return 'withdraw an armed release via POST /__dsh_a2a/user/session/release { action: "withdraw", release } before arming another'
    case 'no-release':
      return 'run GET /__dsh_a2a/user/session/releases to list existing release ids, then retry'
    case 'not-armed':
      return 'inspect GET /__dsh_a2a/user/session/releases — only armed releases can be withdrawn'
    case 'mode':
      return 'pass mode: "steer", "queue", or "trigger" in the prompt body and retry'
    case 'text':
      return 'pass a non-empty text string in the JSON body and retry'
    case 'text-too-long':
      return 'shorten text to stay within the owner prompt character cap and retry'
    case 'request-id':
      return 'pass request_id matching 1..64 characters of letters, digits, or . _ : - (or omit request_id)'
    case 'request-id-conflict':
      return 'generate a fresh request_id for new payload content (or resend the identical request to replay)'
    case 'busy':
      return 'wait for the session to become idle (check GET /__dsh_a2a/user/session/state?id=<id>) or use mode "steer"/"queue"'
    case 'no-idle-signal':
      return 'check GET /__dsh_a2a/user/session/state?id=<id> or use mode "steer"/"queue" instead of "trigger"'
    case 'state-unavailable':
      return 'wait briefly and inspect GET /__dsh_a2a/user/session/state?id=<id> before retrying stop'
    case 'no-cancel-api':
      return 'stop the running session directly in the DSH host UI (this host does not expose per-session cancellation)'
    case 'stop-unconfirmed':
      return 'check GET /__dsh_a2a/user/session/state?id=<id> to verify whether the session stopped before retrying with a new request_id'
    case 'deliver-failed':
      return 'inspect GET /__dsh_a2a/user/session/state?id=<id> and retry with a fresh request_id once the session is healthy'
    default:
      return 'inspect the error above and retry with valid user-session parameters'
  }
}

function withRefusalNext(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
  const record = value as Record<string, unknown>
  if (record.ok !== false) return value
  if (typeof record.next === 'string' && record.next.trim() !== '') return value
  const code = typeof record.code === 'string' ? record.code : ''
  return { ...record, next: userSessionRefusalNext(code) }
}

const sendJson = (res: ServerResponse, status: number, value: unknown, extraHeaders?: Record<string, string>): void => {
  const payload = JSON.stringify(withRefusalNext(value))
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...extraHeaders })
  res.end(payload)
}

/** Resolve an optional caller-provided request_id from explicit field or X-DSH-Request-Id header (#951 S3). */
function resolveHeaderRequestId(rawHeader: string | string[] | undefined): { readonly ok: true; readonly value: string | undefined } | { readonly ok: false } {
  if (rawHeader === undefined) return { ok: true, value: undefined }
  if (typeof rawHeader !== 'string' || !OWNER_REQUEST_ID.test(rawHeader)) return { ok: false }
  return { ok: true, value: rawHeader }
}

function resolveRequestIdForAction(
  explicitRaw: unknown,
  headerRaw: string | string[] | undefined,
): { readonly ok: true; readonly auditRequestId: string; readonly clientRequestId?: string } | { readonly ok: false; readonly auditRequestId: string } {
  if (explicitRaw !== undefined && explicitRaw !== null) {
    if (typeof explicitRaw === 'string' && OWNER_REQUEST_ID.test(explicitRaw)) {
      return { ok: true, auditRequestId: explicitRaw, clientRequestId: explicitRaw }
    }
    return { ok: false, auditRequestId: newOwnerAuditRequestId() }
  }
  const hdr = resolveHeaderRequestId(headerRaw)
  if (!hdr.ok) return { ok: false, auditRequestId: newOwnerAuditRequestId() }
  return { ok: true, auditRequestId: hdr.value ?? newOwnerAuditRequestId(), ...(hdr.value !== undefined ? { clientRequestId: hdr.value } : {}) }
}

function auditRefusal(
  proof: DeferredOwnerProof,
  action: string,
  target: unknown,
  requestId: string,
  code: string,
): void {
  proof.commit({
    action,
    ...(typeof target === 'string' && SESSION_ID_SHAPE.test(target) ? { target } : {}),
    request_id: requestId,
    outcome: 'refused',
    code,
  })
}

/** A whole number in range from a query value; undefined when absent, null when present but wrong. */
function intParam(value: string | null, min: number, max: number): number | undefined | null {
  if (value === null) return undefined
  if (!/^\d{1,9}$/.test(value)) return null
  const n = Number(value)
  return n >= min && n <= max ? n : null
}

/**
 * Register the owner session routes.
 * @param webServer - the host's web server.
 * @param d - what they need from the host.
 * @returns whether an owner release is armed for a session.
 */
export function registerUserSessionFaces(webServer: WebServer, d: UserSessionFaceDeps): (id: string) => boolean {
  const cache = d.transcriptCache ?? new TranscriptCache()
  const idem = d.idem ?? new PromptIdempotency()
  const hostDeps = {
    live: (id: string) => d.liveSessions.has(id),
    joined: (id: string) => d.joinedSessions.has(id),
    archived: d.archived,
    agent: (id: string) => d.liveSessions.get(id) as PromptAgent | undefined,
    role: d.roleOf,
    taint: d.taint,
    ticketNotice: (id: string, text: string) => d.ticketNotice?.(id, text),
    prompted: (id: string, text: string) => { d.prompted?.(id, text) },
    idem,
  }
  const stopDeps = { ...hostDeps, idem: new PromptIdempotency() }
  const releases = d.releasePath === undefined ? undefined : new OwnerReleases(releaseFile(d.releasePath), {
    deps: hostDeps,
    delegateActive: id => d.ownerDelegates?.scheduledDelegateActive(id) === true,
    wake: d.wake,
    auditTimer: fields => d.ownerDelegates?.auditReleaseTimer(fields) === true,
    warn: message => d.warn?.(message),
  })
  if (releases !== undefined) {
    d.ctx.on('agent/status', ({ agent }) => releases.noteStatus(String(agent.id)))
    d.ctx.on('agent/disposed', ({ agent }) => releases.noteStatus(String(agent.id)))
    d.ctx.effect(() => {
      const timer = setInterval(() => releases.tick(), RELEASE_POLL_MS)
      return () => clearInterval(timer)
    }, 'a2a: user session release timer')
  }
  const prove = (req: IncomingMessage, res: ServerResponse): DeferredOwnerProof | undefined => {
    let connection: unknown
    try { connection = d.ctx.get('connection') } catch { /* an inactive provider: the proof below refuses */ }
    const proof = browserOwnerProof(connection, req, { deferAudit: true })
    if (!proof.ok) { sendJson(res, proof.status, proof); return undefined }
    return proof
  }
  /** Read the body of a request that says something to one seat; a seat that sleeps is loaded before `use` runs, and as that may take half a minute, the owner is proved again. */
  const readSeatBody: UserSessionFaceDeps['readJsonBody'] = (req, res, use, maxBytes) => d.readJsonBody(req, res, body => {
    if (typeof body.id !== 'string' || d.awaken === undefined) { use(body); return }
    void d.awaken(body.id).then(() => { if (prove(req, res) !== undefined) use(body) }).catch((error: unknown) => {
      d.warn?.(`a2a: a session request failed: ${String(error)}`)
      if (!res.headersSent) sendJson(res, 500, { ok: false, code: 'deliver-failed', error: 'the request failed on this host' })
    })
  }, maxBytes)
  const auditRefused = (res: ServerResponse): void => sendJson(res, 503, { ok: false, code: 'audit', error: '审计记录写不进去，未执行操作。' })

  d.ctx.effect(() => registerFace(webServer, {
    kind: 'exact',
    path: '/__dsh_a2a/user/sessions',
    handler: d.controlRoute((req, res) => {
      if (req.method !== 'GET') { sendJson(res, 405, { ok: false, code: 'method', error: 'GET only' }); return }
      const proof = prove(req, res); if (proof === undefined) return
      const team = new URL(req.url ?? '/', 'http://x').searchParams.get('team') ?? undefined
      const mtimes = new Map(d.scanSessionLogList().map(row => [row.id, row.mtimeMs]))
      const listed = listUserSessions({
        ...hostDeps,
        accepting: id => d.memberAccept?.get(id),
        ids: () => [...new Set([...d.liveSessions.keys(), ...d.joinedSessions.list()])],
        name: id => { const agent = d.liveSessions.get(id); return agent === undefined ? d.asleepRow?.(id)?.name ?? id : d.nameOf(agent) },
        team: id => { const agent = d.liveSessions.get(id); return agent === undefined ? d.asleepRow?.(id)?.team ?? null : d.teamOf(agent) },
        mtimeMs: id => mtimes.get(id),
      }, team === undefined ? {} : { team })
      if (!proof.commit({ action: 'sessions', ...(team !== undefined ? { target: team } : {}) })) { auditRefused(res); return }
      sendJson(res, 200, { ok: true, count: listed.sessions.length, truncated: listed.truncated, sessions: listed.sessions })
    }),
  }), 'a2a: user sessions route')

  d.ctx.effect(() => registerFace(webServer, {
    kind: 'exact',
    path: '/__dsh_a2a/user/member/accept',
    handler: d.controlRoute((req, res) => {
      if (req.method !== 'POST') { sendJson(res, 405, { ok: false, code: 'method', error: 'POST only' }); return }
      const proof = prove(req, res); if (proof === undefined) return
      d.readJsonBody(req, res, body => {
        const id = body.id
        const action = body.action
        if (typeof id !== 'string' || !SESSION_ID_SHAPE.test(id) || (action !== 'on' && action !== 'off')) { sendJson(res, 400, { ok: false, code: 'id', error: 'specify a session id and action on or off' }); return }
        if (d.memberAccept?.get(id) === undefined || d.archived(id)) { sendJson(res, 404, { ok: false, code: 'unknown-session', error: 'select a local superagent member' }); return }
        if (!proof.commit({ action: 'member.accept', target: id, accepting: action === 'on' })) { auditRefused(res); return }
        try { d.memberAccept.set(id, action === 'on') } catch { sendJson(res, 503, { ok: false, code: 'member-accept', error: 'member acceptance state could not be saved' }); return }
        sendJson(res, 200, { ok: true, id, accepting: action === 'on' })
      })
    }),
  }), 'a2a: user member accept route')

  const warnedLargeLogs = new Set<string>()
  const onLargeLog = (notice: { readonly id: string; readonly sizeBytes: number; readonly thresholdBytes: number; readonly mode: string }): void => {
    const key = `${notice.id}|${notice.mode}`
    if (warnedLargeLogs.has(key)) return
    if (warnedLargeLogs.size >= 128) warnedLargeLogs.clear()
    warnedLargeLogs.add(key)
    d.warn?.(`superagent: session log ${notice.id} is ${String(notice.sizeBytes)} bytes (> ${String(notice.thresholdBytes)} threshold); served via ${notice.mode}`)
  }

  d.ctx.effect(() => registerFace(webServer, {
    kind: 'exact',
    path: '/__dsh_a2a/user/session',
    handler: d.controlRoute((req, res) => {
      if (req.method !== 'GET') { sendJson(res, 405, { ok: false, code: 'method', error: 'GET only' }); return }
      const proof = prove(req, res); if (proof === undefined) return
      const params = new URL(req.url ?? '/', 'http://x').searchParams
      const id = params.get('id') ?? ''
      const reqId = resolveRequestIdForAction(params.get('request_id'), req.headers[OWNER_REQUEST_ID_HEADER])
      if (!reqId.ok) {
        auditRefusal(proof, 'read', id, reqId.auditRequestId, 'request-id')
        sendJson(res, 400, { ok: false, code: 'request-id', error: 'request_id must be 1 to 64 of letters, digits, . _ : -' }, { 'X-DSH-Request-Id': reqId.auditRequestId })
        return
      }
      const auditRequestId = reqId.auditRequestId
      if (!SESSION_ID_SHAPE.test(id)) {
        auditRefusal(proof, 'read', undefined, auditRequestId, 'id')
        sendJson(res, 400, { ok: false, code: 'id', error: 'id must be a session id (session-…)' }, { 'X-DSH-Request-Id': auditRequestId })
        return
      }
      const before = intParam(params.get('before'), 0, 999_999_999)
      const limit = intParam(params.get('limit'), 1, TRANSCRIPT_MAX_LIMIT)
      const chars = intParam(params.get('chars'), 1, TRANSCRIPT_PAGE_CHARS_MAX)
      const wrong = before === null ? 'before' : limit === null ? 'limit' : chars === null ? 'chars' : undefined
      if (wrong !== undefined) {
        auditRefusal(proof, 'read', id, auditRequestId, wrong)
        sendJson(res, 400, { ok: false, code: wrong, error: `${wrong} is out of range` }, { 'X-DSH-Request-Id': auditRequestId })
        return
      }
      const lines = params.get('lines') === 'keep' ? { lines: 'keep' as const } : {}
      const page = readSessionPage({ roots: d.sessionLogRoots, cache, onLargeLog }, id, { ...(before !== undefined && before !== null ? { before } : {}), limit: limit ?? TRANSCRIPT_DEFAULT_LIMIT, entryCap: chars ?? TRANSCRIPT_ENTRY_TEXT_CAP, ...lines })
      if (!page.ok) {
        const status = page.code === 'no-log' ? 404
          : page.code === 'too-large' ? 413
          : page.code === 'window-exceeded' ? 416
          : 500
        auditRefusal(proof, 'read', id, auditRequestId, page.code)
        sendJson(res, status, page, { 'X-DSH-Request-Id': auditRequestId })
        return
      }
      if (!proof.commit({ action: 'read', target: id, request_id: auditRequestId, outcome: 'ok', entries: page.entries.length, from: page.from, to: page.to, total: page.total, stale: page.stale })) { auditRefused(res); return }
      // The page says that its texts keep their line breaks: a host of an older version does not know `lines`.
      sendJson(res, 200, { ...page, ...lines }, { 'X-DSH-Request-Id': auditRequestId })
    }),
  }), 'a2a: user session read route')

  d.ctx.effect(() => registerFace(webServer, {
    kind: 'exact',
    path: '/__dsh_a2a/user/session/state',
    handler: d.controlRoute((req, res) => {
      if (req.method !== 'GET') { sendJson(res, 405, { ok: false, code: 'method', error: 'GET only' }); return }
      const proof = prove(req, res); if (proof === undefined) return
      const id = new URL(req.url ?? '/', 'http://x').searchParams.get('id') ?? ''
      if (!SESSION_ID_SHAPE.test(id)) { sendJson(res, 400, { ok: false, code: 'id', error: 'id must be a session id (session-…)' }); return }
      const live = hostDeps.live(id)
      if (!live && !hostDeps.joined(id)) { sendJson(res, 404, { ok: false, code: 'unknown-session', error: 'no such session on this host' }); return }
      const state = ownerSeatState(live ? d.liveSessions.get(id) : undefined)
      if (!proof.commit({ action: 'state', target: id })) { auditRefused(res); return }
      sendJson(res, 200, { ok: true, id, live, ...state })
    }),
  }), 'a2a: user session state route')

  d.ctx.effect(() => registerFace(webServer, {
    kind: 'exact',
    path: '/__dsh_a2a/user/session/model',
    handler: d.controlRoute((req, res) => {
      if (req.method !== 'POST') { sendJson(res, 405, { ok: false, code: 'method', error: 'POST only' }); return }
      const proof = prove(req, res); if (proof === undefined) return
      d.readJsonBody(req, res, body => {
        const target = ownerLiveSeat(hostDeps, body.id)
        if (!target.ok) { sendJson(res, target.status, target); return }
        // #951 v3: enabling writes requires a public host capability sharing image admission's sequence.
        sendJson(res, 501, { ok: false, code: 'no-model-api', error: 'per-session model selection is unavailable' })
      })
    }),
  }), 'a2a: user session model route')

  d.ctx.effect(() => registerFace(webServer, {
    kind: 'exact',
    path: '/__dsh_a2a/user/session/releases',
    handler: d.controlRoute((req, res) => {
      if (req.method !== 'GET') { sendJson(res, 405, { ok: false, code: 'method', error: 'GET only' }); return }
      const proof = prove(req, res); if (proof === undefined) return
      const id = new URL(req.url ?? '/', 'http://x').searchParams.get('id') ?? undefined
      if (id !== undefined && !SESSION_ID_SHAPE.test(id)) { sendJson(res, 400, { ok: false, code: 'id', error: 'id must be a session id (session-…)' }); return }
      const result = releases?.list(id)
      if (result === undefined) { sendJson(res, 503, { ok: false, code: 'not-saved', error: 'release store is unavailable' }); return }
      if (!result.ok) { sendJson(res, result.status, result); return }
      if (!proof.commit({ action: 'release-list', ...(id === undefined ? {} : { target: id }) })) { auditRefused(res); return }
      sendJson(res, 200, result)
    }),
  }), 'a2a: user session releases route')

  d.ctx.effect(() => registerFace(webServer, {
    kind: 'exact',
    path: '/__dsh_a2a/user/session/release',
    handler: d.controlRoute((req, res) => {
      if (req.method !== 'POST') { sendJson(res, 405, { ok: false, code: 'method', error: 'POST only' }); return }
      const proof = prove(req, res); if (proof === undefined) return
      if (releases === undefined) { sendJson(res, 503, { ok: false, code: 'not-saved', error: 'release store is unavailable' }); return }
      readSeatBody(req, res, body => {
        const fields = body as Record<string, unknown>
        const actor = proof.delegate ?? { id: null, name: 'browser-owner' }
        const result = fields.action === 'arm' ? releases.arm(fields, actor, '', proof.commit)
          : fields.action === 'withdraw' ? releases.withdraw(fields.release, actor, proof.commit) : undefined
        if (result === undefined) { sendJson(res, 400, { ok: false, code: 'action', error: 'use arm or withdraw' }); return }
        sendJson(res, result.ok ? 200 : result.status, result)
      }, OWNER_PROMPT_BODY_MAX_BYTES)
    }),
  }), 'a2a: user session release route')

  d.ctx.effect(() => registerFace(webServer, {
    kind: 'exact',
    path: '/__dsh_a2a/user/session/stop',
    handler: d.controlRoute((req, res) => {
      if (req.method !== 'POST') { sendJson(res, 405, { ok: false, code: 'method', error: 'POST only' }); return }
      const proof = prove(req, res); if (proof === undefined) return
      const preBodyHdr = resolveHeaderRequestId(req.headers[OWNER_REQUEST_ID_HEADER])
      const preBodyReqId = preBodyHdr.ok && preBodyHdr.value !== undefined ? preBodyHdr.value : newOwnerAuditRequestId()
      let bodyReached = false
      res.once('finish', () => {
        if (bodyReached) return
        auditRefusal(proof, 'stop', undefined, preBodyReqId, res.statusCode === 413 ? 'body-too-large' : 'bad-body')
      })
      d.readJsonBody(req, res, body => {
        bodyReached = true
        const fields = body as Record<string, unknown>
        const reqId = resolveRequestIdForAction(fields.request_id, req.headers[OWNER_REQUEST_ID_HEADER])
        if (!reqId.ok) {
          auditRefusal(proof, 'stop', fields.id, reqId.auditRequestId, 'request-id')
          sendJson(res, 400, { ok: false, code: 'request-id', error: 'request_id must be 1 to 64 of letters, digits, . _ : -' }, { 'X-DSH-Request-Id': reqId.auditRequestId })
          return
        }
        let cancel: ReturnType<typeof bindOwnerCancel>
        try { cancel = bindOwnerCancel(d.ctx.get('sessionController' as never)) } catch { /* Unavailable on some hosts. */ }
        let auditedRequestId: string | undefined
        let stopCommitted = false
        const commitStop = (auditFields: Readonly<Record<string, unknown>>): boolean => {
          if (typeof auditFields.request_id === 'string') auditedRequestId = auditFields.request_id
          stopCommitted = true
          return proof.commit(auditFields)
        }
        const result = stopOwnerSession(stopDeps, { id: fields.id, requestId: reqId.clientRequestId, delegateId: proof.delegate?.id ?? null, onBehalfOf: proof.onBehalfOf }, cancel, commitStop)
        if (result.status >= 400 && !stopCommitted && result.response.code !== 'audit') {
          auditRefusal(proof, 'stop', fields.id, reqId.auditRequestId, String(result.response.code ?? 'error'))
          auditedRequestId = reqId.auditRequestId
        }
        sendJson(res, result.status, result.response, { 'X-DSH-Request-Id': auditedRequestId ?? reqId.auditRequestId })
      })
    }),
  }), 'a2a: user session stop route')

  d.ctx.effect(() => registerFace(webServer, {
    kind: 'exact',
    path: '/__dsh_a2a/user/session/prompt',
    handler: d.controlRoute((req, res) => {
      if (req.method !== 'POST') { sendJson(res, 405, { ok: false, code: 'method', error: 'POST only' }); return }
      // The owner is proved before the body is read: nothing is buffered for a caller that is not the owner.
      const proof = prove(req, res); if (proof === undefined) return
      const preBodyHdr = resolveHeaderRequestId(req.headers[OWNER_REQUEST_ID_HEADER])
      const preBodyReqId = preBodyHdr.ok && preBodyHdr.value !== undefined ? preBodyHdr.value : newOwnerAuditRequestId()
      let bodyReached = false
      res.once('finish', () => {
        if (bodyReached) return
        auditRefusal(proof, 'prompt', undefined, preBodyReqId, res.statusCode === 413 ? 'body-too-large' : res.statusCode === 500 ? 'deliver-failed' : [401, 403, 503].includes(res.statusCode) ? 'owner-proof' : 'bad-body')
      })
      readSeatBody(req, res, (body) => {
        bodyReached = true
        const fields = body as Record<string, unknown>
        const action = fields.mode === 'queue' ? 'prompt-queue' : fields.mode === 'steer' ? 'prompt-steer' : fields.mode === 'trigger' ? 'prompt-trigger' : 'prompt'
        const reqId = resolveRequestIdForAction(fields.request_id, req.headers[OWNER_REQUEST_ID_HEADER])
        if (!reqId.ok) {
          auditRefusal(proof, action, fields.id, reqId.auditRequestId, 'request-id')
          sendJson(res, 400, { ok: false, code: 'request-id', error: 'request_id must be 1 to 64 of letters, digits, . _ : -' }, { 'X-DSH-Request-Id': reqId.auditRequestId })
          return
        }
        const prepared = prepareOwnerPrompt(hostDeps, {
          id: fields.id, mode: fields.mode, text: fields.text, requestId: reqId.clientRequestId,
          callerTaint: '', delegate: proof.delegate ?? { id: null, name: 'browser-owner' }, onBehalfOf: proof.onBehalfOf,
        })
        if (!prepared.ok) {
          auditRefusal(proof, action, fields.id, reqId.auditRequestId, prepared.code)
          sendJson(res, prepared.status, prepared, { 'X-DSH-Request-Id': reqId.auditRequestId })
          return
        }
        if (prepared.replay !== undefined) { sendJson(res, 200, prepared.replay, { 'X-DSH-Request-Id': reqId.auditRequestId }); return }
        if (!proof.commit(prepared.audit)) { auditRefused(res); return }
        const done = prepared.deliver()
        if (!done.ok) {
          proof.commit({ ...prepared.audit, phase: 'delivery-failed', outcome: 'delivery-failed', code: done.code })
          sendJson(res, done.status, done, { 'X-DSH-Request-Id': String(prepared.audit.request_id) })
          return
        }
        sendJson(res, 200, done.response, { 'X-DSH-Request-Id': String(prepared.audit.request_id) })
      }, OWNER_PROMPT_BODY_MAX_BYTES)
    }),
  }), 'a2a: user session prompt route')
  return id => releases?.armed(id) === true
}
