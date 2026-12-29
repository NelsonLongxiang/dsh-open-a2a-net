// @vitest-environment node
/**
 * #951 S3: verify that user-scope coaching routes (`read`, `prompt-steer`, `prompt-queue`, `stop`)
 * always emit complete audit fields (`id`/`name`/`caller`/`onBehalfOf`, `target`, `request_id`, `outcome`)
 * across BOTH success and failure/refusal paths (generating a server-side `request_id` when the caller
 * sends a malformed one), and never log session content, prompt text, or credentials.
 */
import { closeSync, mkdirSync, openSync, readFileSync, truncateSync, writeFileSync, writeSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { registerUserSessionFaces } from '../../src/faces/user-sessions.ts'
import {
  issueOwnerDelegate,
  OWNER_DELEGATE_CALLER_HEADER,
  OWNER_DELEGATE_HEADER,
  OwnerDelegates,
  readOwnerDelegateAudit,
} from '../../src/superagent/host/owner-delegate.ts'
import { ON_BEHALF_OF_HEADER } from '../../src/superagent/host/owner-delegate-scope.ts'
import { configureOwnerDelegates } from '../../src/superagent/host/owner-proof.ts'
import { OWNER_PROMPT_BODY_MAX_BYTES, OWNER_REQUEST_ID_HEADER } from '../../src/user-sessions.ts'
import { TRANSCRIPT_MAX_FILE_BYTES } from '../../src/session-transcript.ts'

const LIVE = 'session-0123456789abcdef'
const SESSION_SECRET_LINE = 'PRIVATE_TRANSCRIPT_SECRET_XYZ_9981'
const PROMPT_SECRET_TEXT = 'PRIVATE_COACH_MESSAGE_ABC_7742'
const DELEGATE_TOKEN = 'dshod_s3_audit_secret_token_do_not_log'
const API_KEY_SECRET = 'sk_control_api_secret_do_not_log'

let server: Server
let base = ''
let dir = ''
let auditPath = ''
let agent: { session?: { id: string }; steer: ReturnType<typeof vi.fn>; followup: ReturnType<typeof vi.fn>; status: string; inbox: { nextTurn: unknown[]; nextStep: unknown[] } }
let cancelImpl: ReturnType<typeof vi.fn>
let renameImpl: ReturnType<typeof vi.fn>
let effects: Array<() => unknown>

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'user-sessions-s3-audit-'))
  auditPath = join(dir, 'owner-delegates-audit.jsonl')
  const store = join(dir, 'delegates.json')
  issueOwnerDelegate(store, '带教席', 30, {
    read: () => undefined,
    write: (p, t) => writeFileSync(p, t),
    random: () => ({ token: DELEGATE_TOKEN, id: 'del-coach-1' }),
    now: () => new Date(),
  })
  const delegates = new OwnerDelegates(store, auditPath)
  configureOwnerDelegates(delegates)
  effects = []

  mkdirSync(join(dir, 'sessions', 'b1', LIVE), { recursive: true })
  writeFileSync(
    join(dir, 'sessions', 'b1', LIVE, 'session.jsonl'),
    [
      JSON.stringify({ type: 'user/message', time: 1000, data: { content: [{ type: 'text', text: SESSION_SECRET_LINE }] } }),
      JSON.stringify({ type: 'assistant/message', time: 1001, data: { message: { content: [{ type: 'text', text: 'ack' }] } } }),
    ].join('\n') + '\n',
  )

  agent = { session: { id: LIVE }, steer: vi.fn(), followup: vi.fn(), status: 'running', inbox: { nextTurn: [], nextStep: [] } }
  cancelImpl = vi.fn(() => { agent.status = 'idle'; return { accepted: true } })
  renameImpl = vi.fn((_session: unknown, title: string) => ({ title }))
  const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
  const webServer = {
    register: (r: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) => {
      routes.set(r.path, r.handler)
      return () => { routes.delete(r.path) }
    },
  }
  const connection = {
    browserPeer: { id: 'owner' },
    admit: (req: Pick<IncomingMessage, 'headers'>) => (req.headers.cookie === 'login=ok' ? { peer: { id: 'owner' } } : { rejection: 401 as const }),
  }

  registerUserSessionFaces(webServer as never, {
    ctx: {
      effect: (fn: () => () => unknown) => effects.push(fn()),
      on: () => undefined,
      get: (key: string) => key === 'connection' ? connection : key === 'sessionController' ? { cancel: cancelImpl } : key === 'sessionTitle' ? { rename: renameImpl } : undefined,
    } as never,
    ownerDelegates: delegates,
    controlRoute: handler => handler,
    readJsonBody: (req, res, use, maxBytes) => {
      const limit = maxBytes ?? 65_536
      const chunks: Buffer[] = []
      let size = 0
      let over = false
      req.on('data', (c: Buffer) => {
        size += c.length
        if (size > limit) over = true
        else chunks.push(c)
      })
      req.on('end', () => {
        if (over) { res.writeHead(413, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, code: 'body-too-large' })); return }
        let parsed: unknown
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, code: 'bad-body' })); return
        }
        // As the plugin's own reader does with text its sender garbled.
        if (JSON.stringify(parsed).includes('\uFFFD')) { res.writeHead(422, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, code: 'text-corrupted' })); return }
        use(parsed as Record<string, unknown>)
      })
    },
    liveSessions: { has: id => id === LIVE, get: id => id === LIVE ? agent : undefined, keys: () => [LIVE] },
    joinedSessions: { has: id => id === LIVE, list: () => [LIVE] },
    archived: () => false,
    sessionLogRoots: () => [join(dir, 'sessions')],
    scanSessionLogList: () => [{ id: LIVE, mtimeMs: 1001 }],
    nameOf: () => '席位一',
    teamOf: () => 'ops',
    roleOf: () => 'member',
    taint: vi.fn(),
  })

  server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    const handler = routes.get(pathname)
    if (handler === undefined) { res.writeHead(404); res.end('{}'); return }
    handler(req, res)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
})

afterEach(async () => {
  for (const stop of effects) if (typeof stop === 'function') stop()
  await new Promise<void>(resolve => server.close(() => resolve()))
})

async function call(method: string, path: string, headers: Record<string, string>, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'X-API-Key': API_KEY_SECRET,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  return { status: res.status, headers: res.headers, json: await res.json() as Record<string, unknown> }
}

const delegateHeaders = (extra: Record<string, string> = {}): Record<string, string> => ({
  [OWNER_DELEGATE_HEADER]: DELEGATE_TOKEN,
  [OWNER_DELEGATE_CALLER_HEADER]: 'user-serve:inst-951',
  [ON_BEHALF_OF_HEADER]: JSON.stringify({ id: 'person-42', name: 'Owner' }),
  ...extra,
})

const rawAuditText = (): string => {
  try { return readFileSync(auditPath, 'utf8') } catch { return '' }
}

const auditRows = (): Array<Record<string, unknown>> =>
  rawAuditText().trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)

describe('#951 S3 user-scope coaching audit fields (read / steer / queue / stop)', () => {
  it('audits who, target session, request_id, and outcome for all four actions without leaking text or credentials', async () => {
    // 1. read with explicit query request_id
    const readExplicit = await call('GET', `/__dsh_a2a/user/session?id=${LIVE}&request_id=req-read-1`, delegateHeaders())
    expect(readExplicit.status).toBe(200)
    expect(readExplicit.headers.get('x-dsh-request-id')).toBe('req-read-1')

    // 2. read with no request_id -> host generates req_<16 hex>
    const readAuto = await call('GET', `/__dsh_a2a/user/session?id=${LIVE}`, delegateHeaders())
    expect(readAuto.status).toBe(200)
    const autoReadReqId = readAuto.headers.get('x-dsh-request-id') ?? ''
    expect(autoReadReqId).toMatch(/^req_[0-9a-f]{16}$/)

    // 3. steer with header X-DSH-Request-Id (no body request_id)
    const steer = await call(
      'POST',
      '/__dsh_a2a/user/session/prompt',
      delegateHeaders({ [OWNER_REQUEST_ID_HEADER]: 'req-steer-hdr' }),
      { id: LIVE, mode: 'steer', text: PROMPT_SECRET_TEXT },
    )
    expect(steer.status).toBe(200)
    expect(steer.headers.get('x-dsh-request-id')).toBe('req-steer-hdr')

    // 4. queue with omitted request_id -> host generates req_<16 hex>
    const queue = await call(
      'POST',
      '/__dsh_a2a/user/session/prompt',
      delegateHeaders(),
      { id: LIVE, mode: 'queue', text: PROMPT_SECRET_TEXT },
    )
    expect(queue.status).toBe(200)
    const autoQueueReqId = queue.headers.get('x-dsh-request-id') ?? ''
    expect(autoQueueReqId).toMatch(/^req_[0-9a-f]{16}$/)

    // 5. stop while running -> outcome: 'stopped'
    const stopRunning = await call(
      'POST',
      '/__dsh_a2a/user/session/stop',
      delegateHeaders(),
      { id: LIVE, request_id: 'req-stop-run' },
    )
    expect(stopRunning.status).toBe(200)
    expect(stopRunning.json).toMatchObject({ ok: true, stopped: true })
    expect(stopRunning.headers.get('x-dsh-request-id')).toBe('req-stop-run')

    // 6. stop while already idle (browser-owner, omitted request_id) -> outcome: 'already-idle' + generated request_id
    const stopIdle = await call(
      'POST',
      '/__dsh_a2a/user/session/stop',
      { cookie: 'login=ok' },
      { id: LIVE },
    )
    expect(stopIdle.status).toBe(200)
    expect(stopIdle.json).toMatchObject({ ok: true, stopped: false })
    const autoStopReqId = stopIdle.headers.get('x-dsh-request-id') ?? ''
    expect(autoStopReqId).toMatch(/^req_[0-9a-f]{16}$/)

    const rows = auditRows()
    expect(rows).toHaveLength(6)
    expect(rows[0]).toMatchObject({
      id: 'del-coach-1', name: '带教席', caller: 'user-serve:inst-951', onBehalfOf: { id: 'person-42', name: 'Owner' },
      action: 'read', target: LIVE, request_id: 'req-read-1', outcome: 'ok', entries: 2, total: 2, stale: false,
    })
    expect(rows[1]).toMatchObject({
      id: 'del-coach-1', name: '带教席', action: 'read', target: LIVE, request_id: autoReadReqId, outcome: 'ok',
    })
    expect(rows[2]).toMatchObject({
      id: 'del-coach-1', name: '带教席', caller: 'user-serve:inst-951',
      action: 'prompt-steer', target: LIVE, request_id: 'req-steer-hdr', phase: 'accepted', outcome: 'steered',
    })
    expect(rows[3]).toMatchObject({
      id: 'del-coach-1', name: '带教席', caller: 'user-serve:inst-951',
      action: 'prompt-queue', target: LIVE, request_id: autoQueueReqId, phase: 'accepted', outcome: 'queued',
    })
    expect(rows[4]).toMatchObject({
      id: 'del-coach-1', name: '带教席', caller: 'user-serve:inst-951',
      action: 'stop', target: LIVE, request_id: 'req-stop-run', phase: 'accepted', outcome: 'stopped',
    })
    expect(rows[5]).toMatchObject({
      id: null, name: 'browser-owner',
      action: 'stop', target: LIVE, request_id: autoStopReqId, phase: 'accepted', outcome: 'already-idle',
    })

    // Zero session transcript text, prompt text, delegate token, or control API key in the audit log.
    const raw = rawAuditText()
    expect(raw).not.toContain(SESSION_SECRET_LINE)
    expect(raw).not.toContain(PROMPT_SECRET_TEXT)
    expect(raw).not.toContain(DELEGATE_TOKEN)
    expect(raw).not.toContain('dshod_')
    expect(raw).not.toContain(API_KEY_SECRET)

    // Readable through readOwnerDelegateAudit with typed request_id & outcome fields.
    const byDelegate = readOwnerDelegateAudit(auditPath, { delegateId: 'del-coach-1' })
    expect(byDelegate).toHaveLength(5)
    expect(byDelegate.every(r => typeof r.request_id === 'string' && typeof r.outcome === 'string')).toBe(true)
    const byOwner = readOwnerDelegateAudit(auditPath, { delegateId: 'browser-owner' })
    expect(byOwner).toEqual([expect.objectContaining({ action: 'stop', target: LIVE, request_id: autoStopReqId, outcome: 'already-idle' })])
  })

  it('correlates delivery-failed and stop-unconfirmed failure rows via the exact same request_id and outcome', async () => {
    agent.steer.mockImplementationOnce(() => { throw new Error('transport down') })
    const failedPrompt = await call(
      'POST',
      '/__dsh_a2a/user/session/prompt',
      delegateHeaders(),
      { id: LIVE, mode: 'steer', text: PROMPT_SECRET_TEXT },
    )
    expect(failedPrompt.status).toBe(500)

    cancelImpl.mockImplementationOnce(() => { throw new Error('cancel refused') })
    const failedStop = await call(
      'POST',
      '/__dsh_a2a/user/session/stop',
      delegateHeaders({ [OWNER_REQUEST_ID_HEADER]: 'req-stop-fail-1' }),
      { id: LIVE },
    )
    expect(failedStop.status).toBe(503)

    const rows = auditRows()
    expect(rows).toHaveLength(4)
    expect(rows[0]!.request_id).toMatch(/^req_[0-9a-f]{16}$/)
    expect(rows[1]).toMatchObject({
      action: 'prompt-steer', target: LIVE, request_id: rows[0]!.request_id, phase: 'delivery-failed', outcome: 'delivery-failed', code: 'deliver-failed',
    })
    expect(rows[2]).toMatchObject({
      action: 'stop', target: LIVE, request_id: 'req-stop-fail-1', phase: 'accepted', outcome: 'stopped',
    })
    expect(rows[3]).toMatchObject({
      action: 'stop', target: LIVE, request_id: 'req-stop-fail-1', phase: 'stop-unconfirmed', outcome: 'stop-unconfirmed',
    })
    expect(rawAuditText()).not.toContain(PROMPT_SECRET_TEXT)
  })

  it('audits malformed request_id with a server-generated request_id and audits every 4xx/5xx refusal on read/prompt/stop without leaking content', async () => {
    const UNKNOWN = 'session-dddddddddddddddd'
    const HUGE = 'session-eeeeeeeeeeeeeeee'
    const WINDOWED = 'session-cccccccccccccccc'
    const UNREADABLE = 'session-ffffffffffffffff'
    mkdirSync(join(dir, 'sessions', 'b1', HUGE), { recursive: true })
    const hugePath = join(dir, 'sessions', 'b1', HUGE, 'session.jsonl')
    writeFileSync(hugePath, '')
    truncateSync(hugePath, TRANSCRIPT_MAX_FILE_BYTES + 1)
    mkdirSync(join(dir, 'sessions', 'b1', WINDOWED), { recursive: true })
    const windowedPath = join(dir, 'sessions', 'b1', WINDOWED, 'session.jsonl')
    const windowedTail = Buffer.from(
      '\n' + JSON.stringify({ type: 'user/message', time: 1, data: { content: [{ type: 'text', text: SESSION_SECRET_LINE }] } }) + '\n',
      'utf8',
    )
    const winFd = openSync(windowedPath, 'w')
    try { writeSync(winFd, windowedTail, 0, windowedTail.length, TRANSCRIPT_MAX_FILE_BYTES + 1024) } finally { closeSync(winFd) }
    mkdirSync(join(dir, 'sessions', 'b1', UNREADABLE, 'session.jsonl'), { recursive: true })

    // 1. Malformed request_id on read (query & header), prompt, and stop -> 400 + server-generated req_<16hex> echoed and audited.
    const badReadQuery = await call('GET', `/__dsh_a2a/user/session?id=${LIVE}&request_id=bad%20id`, delegateHeaders())
    expect(badReadQuery.status).toBe(400)
    expect(badReadQuery.headers.get('x-dsh-request-id')).toMatch(/^req_[0-9a-f]{16}$/)

    const badReadHdr = await call('GET', `/__dsh_a2a/user/session?id=${LIVE}`, delegateHeaders({ [OWNER_REQUEST_ID_HEADER]: 'bad id!' }))
    expect(badReadHdr.status).toBe(400)
    expect(badReadHdr.headers.get('x-dsh-request-id')).toMatch(/^req_[0-9a-f]{16}$/)

    const badPromptReqId = await call('POST', '/__dsh_a2a/user/session/prompt', delegateHeaders({ [OWNER_REQUEST_ID_HEADER]: 'bad/id' }), { id: LIVE, mode: 'steer', text: PROMPT_SECRET_TEXT })
    expect(badPromptReqId.status).toBe(400)
    expect(badPromptReqId.headers.get('x-dsh-request-id')).toMatch(/^req_[0-9a-f]{16}$/)

    const badStopReqId = await call('POST', '/__dsh_a2a/user/session/stop', delegateHeaders({ [OWNER_REQUEST_ID_HEADER]: 'bad/id' }), { id: LIVE })
    expect(badStopReqId.status).toBe(400)
    expect(badStopReqId.headers.get('x-dsh-request-id')).toMatch(/^req_[0-9a-f]{16}$/)

    // 2. Read failures: pagination out-of-range (400), bad id (400), no-log (404), too-large (413), window-exceeded (416), unreadable (500).
    expect((await call('GET', `/__dsh_a2a/user/session?id=${LIVE}&limit=0&request_id=req-bad-limit`, delegateHeaders())).status).toBe(400)
    expect((await call('GET', '/__dsh_a2a/user/session?id=not-a-session&request_id=req-bad-id', delegateHeaders())).status).toBe(400)
    expect((await call('GET', `/__dsh_a2a/user/session?id=${UNKNOWN}&request_id=req-no-log`, delegateHeaders())).status).toBe(404)
    expect((await call('GET', `/__dsh_a2a/user/session?id=${HUGE}&request_id=req-too-large`, delegateHeaders())).status).toBe(413)
    const winExceeded = await call('GET', `/__dsh_a2a/user/session?id=${WINDOWED}&before=0&request_id=req-window-exceeded`, delegateHeaders())
    expect(winExceeded.status).toBe(416)
    expect(winExceeded.headers.get('x-dsh-request-id')).toBe('req-window-exceeded')
    expect(winExceeded.json.code).toBe('window-exceeded')
    expect((await call('GET', `/__dsh_a2a/user/session?id=${UNREADABLE}&request_id=req-unreadable`, delegateHeaders())).status).toBe(500)

    // 3. Prompt failures: malformed JSON body (400), oversized body (413), unknown session (404), overlong text (400).
    const rawBadJson = await fetch(`${base}/__dsh_a2a/user/session/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...delegateHeaders({ [OWNER_REQUEST_ID_HEADER]: 'req-prompt-bad-json' }) },
      body: '{invalid-json',
    })
    expect(rawBadJson.status).toBe(400)
    const rawTooBig = await fetch(`${base}/__dsh_a2a/user/session/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...delegateHeaders({ [OWNER_REQUEST_ID_HEADER]: 'req-prompt-huge' }) },
      body: JSON.stringify({ id: LIVE, mode: 'steer', text: 'x'.repeat(OWNER_PROMPT_BODY_MAX_BYTES + 16) }),
    })
    expect(rawTooBig.status).toBe(413)
    expect((await call('POST', '/__dsh_a2a/user/session/prompt', delegateHeaders(), { id: UNKNOWN, mode: 'queue', text: PROMPT_SECRET_TEXT, request_id: 'req-prompt-missing' })).status).toBe(404)
    expect((await call('POST', '/__dsh_a2a/user/session/prompt', delegateHeaders(), { id: LIVE, mode: 'steer', text: 'z'.repeat(8001), request_id: 'req-prompt-long' })).status).toBe(400)

    // 4. Stop failures: malformed JSON body (400), unknown session (404).
    const rawStopBadJson = await fetch(`${base}/__dsh_a2a/user/session/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...delegateHeaders({ [OWNER_REQUEST_ID_HEADER]: 'req-stop-bad-json' }) },
      body: '{bad',
    })
    expect(rawStopBadJson.status).toBe(400)
    expect((await call('POST', '/__dsh_a2a/user/session/stop', delegateHeaders(), { id: UNKNOWN, request_id: 'req-stop-missing' })).status).toBe(404)

    // 5. A prompt whose text its sender garbled (422) is a bad body, not a lost owner proof.
    expect((await call('POST', '/__dsh_a2a/user/session/prompt', delegateHeaders({ [OWNER_REQUEST_ID_HEADER]: 'req-prompt-garbled' }), { id: LIVE, mode: 'steer', text: '\uFFFD' })).status).toBe(422)

    const rows = auditRows()
    expect(rows).toHaveLength(17)
    expect(rows[0]).toMatchObject({ id: 'del-coach-1', action: 'read', target: LIVE, request_id: badReadQuery.headers.get('x-dsh-request-id'), outcome: 'refused', code: 'request-id' })
    expect(rows[1]).toMatchObject({ id: 'del-coach-1', action: 'read', target: LIVE, request_id: badReadHdr.headers.get('x-dsh-request-id'), outcome: 'refused', code: 'request-id' })
    expect(rows[2]).toMatchObject({ id: 'del-coach-1', action: 'prompt-steer', target: LIVE, request_id: badPromptReqId.headers.get('x-dsh-request-id'), outcome: 'refused', code: 'request-id' })
    expect(rows[3]).toMatchObject({ id: 'del-coach-1', action: 'stop', target: LIVE, request_id: badStopReqId.headers.get('x-dsh-request-id'), outcome: 'refused', code: 'request-id' })
    expect(rows[4]).toMatchObject({ action: 'read', target: LIVE, request_id: 'req-bad-limit', outcome: 'refused', code: 'limit' })
    expect(rows[5]).toMatchObject({ action: 'read', request_id: 'req-bad-id', outcome: 'refused', code: 'id' })
    expect(rows[6]).toMatchObject({ action: 'read', target: UNKNOWN, request_id: 'req-no-log', outcome: 'refused', code: 'no-log' })
    expect(rows[7]).toMatchObject({ action: 'read', target: HUGE, request_id: 'req-too-large', outcome: 'refused', code: 'too-large' })
    expect(rows[8]).toMatchObject({ action: 'read', target: WINDOWED, request_id: 'req-window-exceeded', outcome: 'refused', code: 'window-exceeded' })
    expect(rows[9]).toMatchObject({ action: 'read', target: UNREADABLE, request_id: 'req-unreadable', outcome: 'refused', code: 'unreadable' })
    expect(rows[10]).toMatchObject({ action: 'prompt', request_id: 'req-prompt-bad-json', outcome: 'refused', code: 'bad-body' })
    expect(rows[11]).toMatchObject({ action: 'prompt', request_id: 'req-prompt-huge', outcome: 'refused', code: 'body-too-large' })
    expect(rows[12]).toMatchObject({ action: 'prompt-queue', target: UNKNOWN, request_id: 'req-prompt-missing', outcome: 'refused', code: 'unknown-session' })
    expect(rows[13]).toMatchObject({ action: 'prompt-steer', target: LIVE, request_id: 'req-prompt-long', outcome: 'refused', code: 'text-too-long' })
    expect(rows[14]).toMatchObject({ action: 'stop', request_id: 'req-stop-bad-json', outcome: 'refused', code: 'bad-body' })
    expect(rows[15]).toMatchObject({ action: 'stop', target: UNKNOWN, request_id: 'req-stop-missing', outcome: 'refused', code: 'unknown-session' })
    expect(rows[16]).toMatchObject({ action: 'prompt', request_id: 'req-prompt-garbled', outcome: 'refused', code: 'bad-body' })

    // Strict privacy: malformed caller request_id values, session lines, prompt bodies, and credentials must NEVER appear in the audit log.
    const raw = rawAuditText()
    expect(raw).not.toContain('bad id!')
    expect(raw).not.toContain('bad/id')
    expect(raw).not.toContain(SESSION_SECRET_LINE)
    expect(raw).not.toContain(PROMPT_SECRET_TEXT)
    expect(raw).not.toContain(DELEGATE_TOKEN)
    expect(raw).not.toContain(API_KEY_SECRET)
  })

  it('audits POST /user/session/rename with length only and never logs the name text on success or failure', async () => {
    const SECRET_NAME = 'SECRET_RENAME_TITLE_9911'
    const ownerSpeaker = { kind: 'owner', id: 'person-42', name: 'Owner' }
    const ok = await call('POST', '/__dsh_a2a/user/session/rename', { cookie: 'login=ok' }, { id: LIVE, name: SECRET_NAME, speaker: ownerSpeaker, request_id: 'req-rename-1' })
    expect(ok.status).toBe(200)
    expect(ok.headers.get('x-dsh-request-id')).toBe('req-rename-1')
    expect(ok.json).toMatchObject({ ok: true, id: LIVE, name: SECRET_NAME, shows: 'now', request_id: 'req-rename-1' })

    renameImpl.mockImplementationOnce(() => { throw new Error('disk full') })
    const failed = await call('POST', '/__dsh_a2a/user/session/rename', { cookie: 'login=ok' }, { id: LIVE, name: SECRET_NAME, speaker: ownerSpeaker, request_id: 'req-rename-fail' })
    expect(failed.status).toBe(500)

    const rows = auditRows()
    expect(rows).toEqual([
      expect.objectContaining({ id: null, name: 'browser-owner', action: 'rename', target: LIVE, chars: SECRET_NAME.length, request_id: 'req-rename-1', phase: 'accepted', outcome: 'renamed' }),
      expect.objectContaining({ action: 'rename', target: LIVE, chars: SECRET_NAME.length, request_id: 'req-rename-fail', phase: 'accepted', outcome: 'renamed' }),
      expect.objectContaining({ action: 'rename', target: LIVE, chars: SECRET_NAME.length, request_id: 'req-rename-fail', phase: 'delivery-failed', outcome: 'delivery-failed', code: 'rename-failed' }),
    ])
    expect(rawAuditText()).not.toContain(SECRET_NAME)
  })
})
