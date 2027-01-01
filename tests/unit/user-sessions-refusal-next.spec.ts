// @vitest-environment node
/**
 * #282 S1 continuation: every refusal across all 8 routes in `src/faces/user-sessions.ts` includes a
 * concrete, actionable `next` step mapped via `userSessionRefusalNext(code)`, preserving existing
 * refusal status/code/error fields and leaking no tokens or local file paths.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerUserSessionFaces, userSessionRefusalNext } from '../../src/faces/user-sessions.ts'
import { TRANSCRIPT_MAX_FILE_BYTES } from '../../src/session-transcript.ts'
import { OWNER_DELEGATE_HEADER, OwnerDelegates, issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import { configureOwnerDelegates } from '../../src/superagent/host/owner-proof.ts'

const LIVE = 'session-0123456789abcdef'
const COLD = 'session-aaaaaaaaaaaaaaaa'
const UNJOINED = 'session-bbbbbbbbbbbbbbbb'
const ARCHIVED = 'session-cccccccccccccccc'
const UNKNOWN = 'session-dddddddddddddddd'

function expectRefusal(res: { status: number; json: Record<string, unknown> }, status: number, code: string): void {
  expect(res.status).toBe(status)
  expect(res.json.ok).toBe(false)
  expect(res.json.code).toBe(code)
  expect(typeof res.json.error).toBe('string')
  expect(String(res.json.error).length).toBeGreaterThan(0)
  expect(res.json.next).toBe(userSessionRefusalNext(code))
  expect(res.json.next).not.toBe(userSessionRefusalNext('__unknown_fallback__'))
  expect(typeof res.json.next).toBe('string')
  expect(String(res.json.next).trim().length).toBeGreaterThan(10)
  expect(String(res.json.next)).not.toMatch(/dshod_|\/Users\/|C:\\|SECRET/i)
}

describe('userSessionRefusalNext (#282 S1)', () => {
  it('returns distinct actionable next steps for every known refusal code and a safe fallback for unknown codes', () => {
    const knownCodes = [
      'method', 'owner-auth-unavailable', 'owner-delegate', 'owner-delegate-scope', 'on-behalf-of', 'owner-proof', 'audit',
      'id', 'before', 'limit', 'chars', 'no-log', 'too-large', 'window-exceeded', 'unreadable',
      'unknown-session', 'archived', 'not-joined', 'not-live', 'no-model-api',
      'not-saved', 'action', 'then', 'expires', 'when', 'full', 'no-release', 'not-armed',
      'mode', 'text', 'text-too-long', 'request-id', 'request-id-conflict', 'busy',
      'no-idle-signal', 'state-unavailable', 'no-cancel-api', 'stop-unconfirmed', 'no-stop', 'deliver-failed',
      'report', 'machines-full', 'machine', 'not-readable', 'machine-silent',
      'skip', 'key', 'taken', 'ticket', 'no-queue-api', 'withdraw-failed',
      'queue-full', 'speaker', 'speaker-not-open', 'owner-voice-required', 'owner-deputy-required', 'owner-deputy-not-open', 'deputy-goal', 'time-zone',
      'queue', 'queued', 'resetting', 'unfinished', 'not-resettable', 'no-reset-plugin',
      'session', 'name', 'in-window',
      'path', 'at', 'no-folder', 'not-found', 'outside', 'sealed', 'not-a-file', 'range',
      'model', 'effort', 'models', 'model-unavailable', 'model-failed',
      'answers', 'gone', 'no-template-plugin', 'after', 'browser', 'browser-asks', 'browser-refused', 'command', 'window',
      'not-held', 'option', 'unknown-machine', 'harness', 'not-signed-in', 'folder', 'workspace', 'preset', 'open-failed', 'no-open-api', 'failed',
      'ambiguous-session',
      'images', 'no-images', 'image-gone', 'image-sending', 'image-lost',
      'no-schedules', 'schedules-failed',
      'older', 'no-rename-api', 'rename-failed', 'rename-unconfirmed',
    ]
    const fallback = userSessionRefusalNext('some-future-code')
    expect(fallback.length).toBeGreaterThan(10)
    const mapped = new Set<string>()
    for (const code of knownCodes) {
      const next = userSessionRefusalNext(code)
      expect(next.length).toBeGreaterThan(10)
      expect(next).not.toBe(fallback)
      mapped.add(next)
    }
    expect(mapped.size).toBe(knownCodes.length)
    expect(userSessionRefusalNext('no-schedules', 'version')).not.toBe(userSessionRefusalNext('no-schedules', 'absent'))
    expect(userSessionRefusalNext('no-schedules', 'version')).not.toBe(fallback)
    expect(new Set(['older', 'no-server', 'no-entry'].map(why => userSessionRefusalNext('no-stop', why))).size).toBe(3)
  })
})

describe('/__dsh_a2a/user/session* refusal next coverage (#282 S1)', () => {
  let server: Server
  let base = ''
  let dir = ''
  let token = ''
  let scopedToken = ''
  let voiceToken = ''
  let routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
  let effects: Array<() => unknown> = []
  let agent: { steer: ReturnType<typeof vi.fn>; followup: ReturnType<typeof vi.fn>; status: string; inbox: { nextTurn: unknown[]; nextStep: unknown[] } }
  let auditFails = false
  let logRoots: string[] = []

  async function call(method: string, path: string, headers: Record<string, string> = { [OWNER_DELEGATE_HEADER]: token }, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await fetch(base + path, {
      method,
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const text = await res.text()
    return { status: res.status, json: (text === '' ? {} : JSON.parse(text)) as Record<string, unknown> }
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'user-sess-next-'))
    const emptySessions = join(dir, 'empty-sessions')
    mkdirSync(emptySessions, { recursive: true })
    logRoots = [emptySessions]
    const store = join(dir, 'delegates.json')
    const auditPath = join(dir, 'audit.jsonl')
    token = issueOwnerDelegate(store, 'mentor', 30, {
      read: () => undefined,
      write: (p, t) => writeFileSync(p, t),
      random: () => ({ token: 'dshod_user-sessions-next-token', id: 'd-next' }),
      now: () => new Date(),
    }).token
    scopedToken = issueOwnerDelegate(store, 'list-only', 30, {
      read: p => { try { return readFileSync(p, 'utf8') } catch { return undefined } },
      write: (p, t) => writeFileSync(p, t),
      random: () => ({ token: 'dshod_user-sessions-scoped-token', id: 'd-scoped' }),
      now: () => new Date(),
    }, ['session.list']).token
    voiceToken = issueOwnerDelegate(store, 'voice', 30, {
      read: p => { try { return readFileSync(p, 'utf8') } catch { return undefined } },
      write: (p, t) => writeFileSync(p, t),
      random: () => ({ token: 'dshod_user-sessions-voice-token', id: 'd-voice' }),
      now: () => new Date(),
    }, ['session.owner-voice']).token
    const delegates = new OwnerDelegates(store, auditPath)
    const origAudit = delegates.audit.bind(delegates)
    delegates.audit = (...args) => (auditFails ? false : origAudit(...args))
    configureOwnerDelegates(delegates)
    auditFails = false
    effects = []
    routes = new Map()
    agent = { steer: vi.fn(), followup: vi.fn(), status: 'running', inbox: { nextTurn: [], nextStep: [] } }
    const webServer = {
      register: (r: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) => {
        routes.set(r.path, r.handler)
        return () => undefined
      },
    }
    const connection = {
      browserPeer: { id: 'owner' },
      admit: () => ({ rejection: 401 as const }),
    }
    registerUserSessionFaces(webServer as never, {
      ctx: {
        effect: (fn: () => () => unknown) => effects.push(fn()),
        on: () => undefined,
        get: (key: string) => (key === 'connection' ? connection : undefined),
      } as never,
      ownerDelegates: delegates,
      releasePath: join(dir, 'releases.json'),
      controlRoute: handler => handler,
      readJsonBody: (req, _res, use) => {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          use((text ? JSON.parse(text) : {}) as { readonly id?: unknown })
        })
      },
      liveSessions: {
        has: id => [LIVE, UNJOINED, ARCHIVED].includes(id),
        get: id => ([LIVE, UNJOINED, ARCHIVED].includes(id) ? agent : undefined),
        keys: () => [LIVE, UNJOINED, ARCHIVED],
      },
      joinedSessions: {
        has: id => [LIVE, COLD, ARCHIVED].includes(id),
        list: () => [LIVE, COLD, ARCHIVED],
      },
      archived: id => id === ARCHIVED,
      sessionLogRoots: () => logRoots,
      scanSessionLogList: () => [],
      nameOf: () => 'Seat',
      teamOf: () => 'ops',
      roleOf: () => 'member',
      taint: vi.fn(),
    })
    server = createServer((req, res) => {
      const handler = routes.get(new URL(req.url ?? '/', 'http://x').pathname)
      if (handler === undefined) { res.writeHead(404); res.end(); return }
      handler(req, res)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`
  })

  afterEach(async () => {
    effects.forEach(dispose => dispose())
    configureOwnerDelegates(undefined)
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  it('adds next to method, auth, audit, and GET read/state/releases refusals', async () => {
    // Method refusals across GET & POST routes
    expectRefusal(await call('POST', '/__dsh_a2a/user/sessions'), 405, 'method')
    expectRefusal(await call('POST', `/__dsh_a2a/user/session?id=${LIVE}`), 405, 'method')
    expectRefusal(await call('POST', `/__dsh_a2a/user/session/state?id=${LIVE}`), 405, 'method')
    expectRefusal(await call('PUT', '/__dsh_a2a/user/session/model'), 405, 'method')
    expectRefusal(await call('POST', '/__dsh_a2a/user/session/releases'), 405, 'method')
    expectRefusal(await call('GET', '/__dsh_a2a/user/session/release'), 405, 'method')
    expectRefusal(await call('GET', '/__dsh_a2a/user/session/stop'), 405, 'method')
    expectRefusal(await call('GET', '/__dsh_a2a/user/session/prompt'), 405, 'method')

    // Auth refusals (including scoped owner delegate lacking action permission -> 403 owner-delegate-scope)
    expectRefusal(await call('GET', '/__dsh_a2a/user/sessions', {}), 401, 'owner-proof')
    expectRefusal(await call('GET', '/__dsh_a2a/user/sessions', { [OWNER_DELEGATE_HEADER]: 'dshod_bad' }), 403, 'owner-delegate')
    expectRefusal(await call('GET', `/__dsh_a2a/user/session/state?id=${LIVE}`, { [OWNER_DELEGATE_HEADER]: scopedToken }), 403, 'owner-delegate-scope')
    expectRefusal(await call('POST', '/__dsh_a2a/user/session/prompt', { [OWNER_DELEGATE_HEADER]: scopedToken }, { id: LIVE, mode: 'steer', text: 'hi' }), 403, 'owner-delegate-scope')

    // Audit refusal on sessions list
    auditFails = true
    expectRefusal(await call('GET', '/__dsh_a2a/user/sessions'), 503, 'audit')
    auditFails = false

    // GET /session parameter & no-log refusals
    expectRefusal(await call('GET', '/__dsh_a2a/user/session?id=bad'), 400, 'id')
    expectRefusal(await call('GET', `/__dsh_a2a/user/session?id=${LIVE}&before=-1`), 400, 'before')
    expectRefusal(await call('GET', `/__dsh_a2a/user/session?id=${LIVE}&limit=0`), 400, 'limit')
    expectRefusal(await call('GET', `/__dsh_a2a/user/session?id=${LIVE}&chars=0`), 400, 'chars')
    expectRefusal(await call('GET', `/__dsh_a2a/user/session?id=${LIVE}`), 404, 'no-log')
    logRoots = [join(dir, 'missing-sessions-root')]
    expectRefusal(await call('GET', `/__dsh_a2a/user/session?id=${LIVE}`), 500, 'unreadable')

    // #1369: GET /session with --before outside the bounded trailing window on a >64 MiB log -> 416 window-exceeded + next
    const overCapRoot = join(dir, 'overcap-sessions')
    const overCapDir = join(overCapRoot, 'b1', LIVE)
    mkdirSync(overCapDir, { recursive: true })
    const overCapPath = join(overCapDir, 'session.jsonl')
    const tailPayload = Buffer.from(
      '\n'
      + JSON.stringify({ type: 'user/message', time: 1, data: { content: [{ type: 'text', text: 'tail-a' }] } }) + '\n'
      + JSON.stringify({ type: 'assistant/message', time: 2, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'tail-b' }] } } }) + '\n',
      'utf8',
    )
    const fd = openSync(overCapPath, 'w')
    try { writeSync(fd, tailPayload, 0, tailPayload.length, TRANSCRIPT_MAX_FILE_BYTES + 1024) } finally { closeSync(fd) }
    logRoots = [overCapRoot]
    expectRefusal(await call('GET', `/__dsh_a2a/user/session?id=${LIVE}&before=0`), 416, 'window-exceeded')
    logRoots = [join(dir, 'empty-sessions')]

    // GET /session/state refusals
    expectRefusal(await call('GET', '/__dsh_a2a/user/session/state?id=bad'), 400, 'id')
    expectRefusal(await call('GET', `/__dsh_a2a/user/session/state?id=${UNKNOWN}`), 404, 'unknown-session')

    // GET /session/releases bad id
    expectRefusal(await call('GET', '/__dsh_a2a/user/session/releases?id=bad'), 400, 'id')
  })

  it('adds next to POST model, release, stop, and prompt refusals', async () => {
    // POST /session/model
    expectRefusal(await call('POST', '/__dsh_a2a/user/session/model', undefined, { id: LIVE }), 400, 'model')
    expectRefusal(await call('POST', '/__dsh_a2a/user/session/model', undefined, { id: LIVE, provider: 'p', model: 'm', effort: '' }), 400, 'effort')
    expectRefusal(await call('POST', '/__dsh_a2a/user/session/model', undefined, { id: UNKNOWN, provider: 'p', model: 'm' }), 404, 'unknown-session')
    expectRefusal(await call('POST', '/__dsh_a2a/user/session/model', undefined, { id: LIVE, provider: 'p', model: 'm' }), 501, 'no-model-api')

    // POST /session/release
    expectRefusal(await call('POST', '/__dsh_a2a/user/session/release', undefined, { action: 'bogus' }), 400, 'action')
    expectRefusal(await call('POST', '/__dsh_a2a/user/session/release', undefined, { action: 'withdraw', release: 'rel-missing' }), 404, 'no-release')
    expectRefusal(await call('POST', '/__dsh_a2a/user/session/release', undefined, { action: 'arm', id: LIVE, then: 'nope', text: 'go', when: 'idle:10', expires_hours: 1 }), 400, 'then')
    expectRefusal(await call('POST', '/__dsh_a2a/user/session/release', undefined, { action: 'arm', id: LIVE, then: 'queue', text: 'go', when: 'idle:10', expires_hours: 999 }), 400, 'expires')
    expectRefusal(await call('POST', '/__dsh_a2a/user/session/release', undefined, { action: 'arm', id: LIVE, then: 'queue', text: 'go', when: 'idle:1', expires_hours: 1 }), 400, 'when')

    // POST /session/stop
    expectRefusal(await call('POST', '/__dsh_a2a/user/session/stop', undefined, { id: LIVE, request_id: 'bad id!' }), 400, 'request-id')
    expectRefusal(await call('POST', '/__dsh_a2a/user/session/stop', undefined, { id: LIVE }), 501, 'no-cancel-api')

    // POST /session/rename
    const ownerSpeaker = { kind: 'owner', id: 'u-1', name: 'Owner' }, voice = { [OWNER_DELEGATE_HEADER]: voiceToken }
    expectRefusal(await call('POST', '/__dsh_a2a/user/session/rename', voice, { id: LIVE, name: 'x', speaker: ownerSpeaker, request_id: 'bad id!' }), 400, 'request-id')
    expectRefusal(await call('POST', '/__dsh_a2a/user/session/rename', undefined, { id: LIVE, name: 'x', speaker: ownerSpeaker }), 403, 'owner-voice-required')
    expectRefusal(await call('POST', '/__dsh_a2a/user/session/rename', voice, { id: LIVE, name: '   \n\u202e', speaker: ownerSpeaker }), 400, 'name')
    expectRefusal(await call('POST', '/__dsh_a2a/user/session/rename', voice, { id: 'bad', name: 'ok', speaker: ownerSpeaker }), 400, 'id')
    expectRefusal(await call('POST', '/__dsh_a2a/user/session/rename', voice, { id: UNKNOWN, name: 'ok', speaker: ownerSpeaker }), 404, 'unknown-session')
    expectRefusal(await call('POST', '/__dsh_a2a/user/session/rename', voice, { id: LIVE, name: 'ok', speaker: ownerSpeaker }), 501, 'no-rename-api')

    // POST /session/prompt
    expectRefusal(await call('POST', '/__dsh_a2a/user/session/prompt', undefined, { id: 'bad', mode: 'steer', text: 'hi' }), 400, 'id')
    expectRefusal(await call('POST', '/__dsh_a2a/user/session/prompt', undefined, { id: UNKNOWN, mode: 'steer', text: 'hi' }), 404, 'unknown-session')
    expectRefusal(await call('POST', '/__dsh_a2a/user/session/prompt', undefined, { id: ARCHIVED, mode: 'steer', text: 'hi' }), 409, 'archived')
    expectRefusal(await call('POST', '/__dsh_a2a/user/session/prompt', undefined, { id: UNJOINED, mode: 'steer', text: 'hi' }), 409, 'not-joined')
    expectRefusal(await call('POST', '/__dsh_a2a/user/session/prompt', undefined, { id: COLD, mode: 'steer', text: 'hi' }), 409, 'not-live')
    expectRefusal(await call('POST', '/__dsh_a2a/user/session/prompt', undefined, { id: LIVE, mode: 'bad', text: 'hi' }), 400, 'mode')
    expectRefusal(await call('POST', '/__dsh_a2a/user/session/prompt', undefined, { id: LIVE, mode: 'steer', text: '   ' }), 400, 'text')
    expectRefusal(await call('POST', '/__dsh_a2a/user/session/prompt', undefined, { id: LIVE, mode: 'trigger', text: 'hi' }), 409, 'busy')
    expectRefusal(await call('POST', '/__dsh_a2a/user/session/prompt', undefined, { id: LIVE, mode: 'steer', text: 'hi', speaker: { kind: 'owner', id: 'u-1', name: 'Owner', via: { id: 'd-1', name: 'Deputy' } } }), 403, 'owner-deputy-required')
    expect(userSessionRefusalNext('owner-deputy-not-open')).not.toBe(userSessionRefusalNext('__unknown_fallback__'))

    // Delivery failure on prompt
    agent.steer.mockImplementationOnce(() => { throw new Error('boom') })
    expectRefusal(await call('POST', '/__dsh_a2a/user/session/prompt', undefined, { id: LIVE, mode: 'steer', text: 'hi' }), 500, 'deliver-failed')
  })
})
