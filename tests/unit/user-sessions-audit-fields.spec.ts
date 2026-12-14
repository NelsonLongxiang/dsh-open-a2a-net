// @vitest-environment node
/**
 * #951 S3: verify that user-scope coaching routes (`read`, `prompt-steer`, `prompt-queue`, `stop`)
 * always emit complete audit fields (`id`/`name`/`caller`/`onBehalfOf`, `target`, `request_id`, `outcome`)
 * across success and failure paths, never log session content or credentials, and reject malformed `request_id`
 * without writing any audit line.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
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
import { OWNER_REQUEST_ID_HEADER } from '../../src/user-sessions.ts'

const LIVE = 'session-0123456789abcdef'
const SESSION_SECRET_LINE = 'PRIVATE_TRANSCRIPT_SECRET_XYZ_9981'
const PROMPT_SECRET_TEXT = 'PRIVATE_COACH_MESSAGE_ABC_7742'
const DELEGATE_TOKEN = 'dshod_s3_audit_secret_token_do_not_log'
const API_KEY_SECRET = 'sk_control_api_secret_do_not_log'

let server: Server
let base = ''
let dir = ''
let auditPath = ''
let agent: { steer: ReturnType<typeof vi.fn>; followup: ReturnType<typeof vi.fn>; status: string; inbox: { nextTurn: unknown[]; nextStep: unknown[] } }
let cancelImpl: ReturnType<typeof vi.fn>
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

  agent = { steer: vi.fn(), followup: vi.fn(), status: 'running', inbox: { nextTurn: [], nextStep: [] } }
  cancelImpl = vi.fn(() => { agent.status = 'idle'; return { accepted: true } })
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
      get: (key: string) => key === 'connection' ? connection : key === 'sessionController' ? { cancel: cancelImpl } : undefined,
    } as never,
    ownerDelegates: delegates,
    controlRoute: handler => handler,
    readJsonBody: (req, res, use) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => { use(JSON.parse(Buffer.concat(chunks).toString('utf8'))) })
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

  it('rejects malformed request_id on read/prompt/stop with 400 and writes zero audit lines', async () => {
    expect((await call('GET', `/__dsh_a2a/user/session?id=${LIVE}&request_id=bad%20id`, delegateHeaders())).status).toBe(400)
    expect((await call('GET', `/__dsh_a2a/user/session?id=${LIVE}`, delegateHeaders({ [OWNER_REQUEST_ID_HEADER]: 'bad id!' }))).status).toBe(400)
    expect((await call('POST', '/__dsh_a2a/user/session/prompt', delegateHeaders({ [OWNER_REQUEST_ID_HEADER]: 'bad/id' }), { id: LIVE, mode: 'steer', text: 'hi' })).status).toBe(400)
    expect((await call('POST', '/__dsh_a2a/user/session/stop', delegateHeaders({ [OWNER_REQUEST_ID_HEADER]: 'bad/id' }), { id: LIVE })).status).toBe(400)
    expect(auditRows()).toEqual([])
  })
})
