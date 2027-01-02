// @vitest-environment node
/** #951 S1: the three user routes over real HTTP, with a real delegate book and audit file. */
import { mkdtempSync } from '../temp-dirs.ts'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { appendFileSync, mkdirSync, readFileSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerUserSessionFaces } from '../../src/faces/user-sessions.ts'
import { OWNER_DELEGATE_HEADER, OwnerDelegates, issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import { configureOwnerDelegates } from '../../src/superagent/host/owner-proof.ts'
import { MemberAcceptBook } from '../../src/member-accept.ts'
import { OWNER_PROMPT_BODY_MAX_BYTES } from '../../src/user-sessions.ts'
import { TRANSCRIPT_MAX_STREAMING_TAIL_BYTES } from '../../src/session-transcript.ts'

const LIVE = 'session-0123456789abcdef', COLD = 'session-aaaaaaaaaaaaaaaa', UNJOINED = 'session-bbbbbbbbbbbbbbbb', ARCHIVED = 'session-cccccccccccccccc', UNKNOWN = 'session-dddddddddddddddd'

let server: Server, base = '', dir = '', auditPath = '', token = '', routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>(), maxBytesSeen: number[] = []
let agent: { session?: { events: unknown[] }; steer: ReturnType<typeof vi.fn>; followup: ReturnType<typeof vi.fn>; status: string; inbox: { nextTurn: unknown[]; nextStep: unknown[] }; model?: { current: ReturnType<typeof vi.fn>; select: ReturnType<typeof vi.fn> } }
let taint: ReturnType<typeof vi.fn>
let catalog: unknown
let controllerSelect: ReturnType<typeof vi.fn>
let titleRename: ReturnType<typeof vi.fn> | undefined
/** What a newer host lists its models with; an error while its provider is inactive. */
let newer: unknown
const given = (service: unknown): unknown => { if (service instanceof Error) throw service; return service }
let effects: Array<() => unknown>
let acceptBook: MemberAcceptBook | undefined
let live: string[]
let logs: Map<string, number>
let awaken: ReturnType<typeof vi.fn>
/** What the host holds of a loaded session, and what its list says of one that rests. */
let held: Record<string, unknown> | undefined
let rests: Map<string, { team: string; choice?: { provider: string; model: string; reasoningEffort?: string } | null }>
let armed: (id: string) => boolean
let warned: string[]
/** When a piece of an answer last came in for the loaded one. */
let heardAt: number | undefined
let asked: Array<{ what: string; since: number; call?: string }> = []
/** One the host has loaded, although nothing may be said to it now. */
let apart: string | undefined

const event = (i: number): string => JSON.stringify(i % 2 === 0 ? { type: 'user/message', time: 1000 + i, data: { content: [{ type: 'text', text: `问 ${String(i)}` }] } } : { type: 'assistant/message', time: 1000 + i, data: { message: { content: [{ type: 'text', text: `答 ${String(i)} ${'长'.repeat(i === 3 ? 900 : 1)}` }] } } })

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'user-sessions-'))
  auditPath = join(dir, 'audit.jsonl')
  const store = join(dir, 'delegates.json')
  token = issueOwnerDelegate(store, '带教', 30, { read: () => undefined, write: (p, t) => writeFileSync(p, t), random: () => ({ token: 'dshod_fixture-token', id: 'd-1' }), now: () => new Date() }).token
  const delegates = new OwnerDelegates(store, auditPath)
  configureOwnerDelegates(delegates)
  effects = []
  acceptBook = undefined
  live = [LIVE, UNJOINED, ARCHIVED]
  logs = new Map([[LIVE, 50]])
  awaken = vi.fn(async () => undefined); held = undefined; rests = new Map(); heardAt = undefined; asked = []; apart = undefined; warned = []
  mkdirSync(join(dir, 'sessions', 'b1', LIVE), { recursive: true })
  writeFileSync(join(dir, 'sessions', 'b1', LIVE, 'session.jsonl'), Array.from({ length: 45 }, (_, i) => event(i)).join('\n') + '\n')
  agent = { session: { events: [] }, steer: vi.fn(), followup: vi.fn(), status: 'running', inbox: { nextTurn: [1], nextStep: [] } }
  taint = vi.fn()
  catalog = { groups: [{ id: 'provider', models: [{ id: 'model', reasoning: { efforts: [{ id: 'low' }] } }] }] }
  controllerSelect = vi.fn(); newer = undefined; titleRename = undefined
  routes = new Map(); maxBytesSeen = []
  const webServer = { register: (r: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) => { routes.set(r.path, r.handler); return () => undefined } }
  const connection = { browserPeer: { id: 'owner' }, admit: (req: Pick<IncomingMessage, 'headers'>) => (req.headers.cookie === 'login=ok' ? { peer: { id: 'owner' } } : { rejection: 401 as const }) }
  armed = registerUserSessionFaces(webServer as never, {
    ctx: { effect: (fn: () => () => unknown) => effects.push(fn()), on: () => undefined, get: (key: string) => key === 'connection'
      ? connection : key === 'sessionProjections' ? held && { snapshot: (session: unknown, keys: string[]) => ({ values: session === agent.session ? Object.fromEntries(keys.map(name => [name, held![name]])) : {} }) } : key === 'agents' ? { get: (id: string) => live.includes(id) || id === apart ? agent : undefined } : key === 'modelController' ? given(newer) : key === 'sessionTitle' ? (titleRename === undefined ? undefined : { rename: titleRename }) : { ...(catalog === undefined ? {} : { modelCatalog: async () => catalog }), selectModel: controllerSelect } } as never,
    memberAccept: { get: id => id === LIVE ? acceptBook?.accepting(id) : undefined, set: (id, accepting) => acceptBook!.set(id, accepting) },
    ownerDelegates: delegates, releasePath: join(dir, 'releases.json'), warn: message => { warned.push(message) },
    controlRoute: handler => handler,
    readJsonBody: (req, res, use, maxBytes) => {
      maxBytesSeen.push(maxBytes ?? 10_000)
      const chunks: Buffer[] = []; let size = 0, over = false
      req.on('data', (c: Buffer) => { size += c.length; if (size > (maxBytes ?? 10_000)) over = true; else chunks.push(c) })
      req.on('end', () => { if (over) { res.writeHead(413); res.end('{}'); return } use(JSON.parse(Buffer.concat(chunks).toString('utf8'))) })
    },
    liveSessions: { has: id => live.includes(id), get: id => (live.includes(id) ? agent : undefined), keys: () => live }, awaken: id => awaken(id), asleepRow: id => rests.get(id),
    joinedSessions: { has: id => [LIVE, COLD, ARCHIVED].includes(id), list: () => [LIVE, COLD, ARCHIVED] },
    archived: id => id === ARCHIVED, sessionLogRoots: () => [join(dir, 'sessions')], scanSessionLogList: () => [...logs].map(([id, mtimeMs]) => ({ id, mtimeMs })),
    nameOf: () => '席位一', teamOf: () => 'ops', roleOf: id => (id === LIVE ? 'member' : null), taint, heardAt: id => id === LIVE ? heardAt : undefined, asked: id => id === LIVE ? asked : [],
  })
  server = createServer((req, res) => { const handler = routes.get(new URL(req.url ?? '/', 'http://x').pathname); if (handler === undefined) { res.writeHead(404); res.end(); return } handler(req, res) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`
})
afterEach(async () => { effects.forEach(dispose => dispose()); configureOwnerDelegates(undefined); await new Promise<void>(resolve => server.close(() => resolve())) })

const owner = (extra: Record<string, string> = {}): Record<string, string> => ({ [OWNER_DELEGATE_HEADER]: token, ...extra })
const call = async (method: string, path: string, headers: Record<string, string> = owner(), body?: unknown): Promise<{ status: number; json: Record<string, any> }> => {
  const res = await fetch(base + path, { method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers }, ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}) })
  const text = await res.text()
  return { status: res.status, json: text === '' ? {} : JSON.parse(text) }
}
const audit = (): Array<Record<string, any>> => { try { return readFileSync(auditPath, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) } catch { return [] } }
const prompt = (over: Record<string, unknown> = {}, headers?: Record<string, string>) => call('POST', '/__dsh_a2a/user/session/prompt', headers, { id: LIVE, mode: 'steer', text: '看一下 #12', ...over })

describe('who may call: the control key alone is not the owner', () => {
  it.each([['GET', '/__dsh_a2a/user/sessions'], ['GET', `/__dsh_a2a/user/session?id=${LIVE}`], ['POST', '/__dsh_a2a/user/session/prompt']])('%s %s: no delegate and no login is 401, a bad delegate 403, a login is accepted; session-log is untouched', async (method, path) => {
    const body = method === 'POST' ? { id: LIVE, mode: 'steer', text: 'x' } : undefined
    expect((await call(method, path, {}, body)).status).toBe(401)
    expect((await call(method, path, { [OWNER_DELEGATE_HEADER]: 'dshod_wrong' }, body)).status).toBe(403)
    expect((await call(method, path, { cookie: 'login=ok' }, body)).status).toBe(200)
    expect((await call(method, path, owner(), body)).status).toBe(200)
  })
  it('a revoked or expired delegate is 403 and writes nothing; the wrong method is 405', async () => {
    const store = join(dir, 'delegates.json')
    const rows = JSON.parse(readFileSync(store, 'utf8')) as { delegates: Array<Record<string, unknown>> }
    rows.delegates[0]!.revokedAt = new Date().toISOString(); writeFileSync(store, JSON.stringify(rows))
    expect((await call('GET', '/__dsh_a2a/user/sessions')).status).toBe(403)
    expect(audit()).toEqual([])
    expect((await call('POST', '/__dsh_a2a/user/sessions', {}, {})).status).toBe(405)
    expect((await call('GET', '/__dsh_a2a/user/session/prompt', {})).status).toBe(405)
  })
})

describe('#1472 owner acceptance switch', () => {
  it('requires owner proof, lists the result, and preserves owner queue and steer', async () => {
    acceptBook = new MemberAcceptBook(join(dir, 'member-accept.json'))
    const path = '/__dsh_a2a/user/member/accept'
    expect((await call('POST', path, {}, { id: LIVE, action: 'off' })).status).toBe(401)
    expect(acceptBook.accepting(LIVE)).toBe(true)
    const queuedBefore = [{ source: { kind: 'user' }, content: 'already queued work' }]
    agent.inbox.nextTurn = queuedBefore.slice()
    expect(await call('POST', path, owner(), { id: LIVE, action: 'off' })).toEqual({ status: 200, json: { ok: true, id: LIVE, accepting: false } })
    expect(audit()).toContainEqual(expect.objectContaining({ action: 'member.accept', target: LIVE, accepting: false }))
    expect((await call('GET', '/__dsh_a2a/user/sessions')).json.sessions).toContainEqual(expect.objectContaining({ id: LIVE, accepting: false }))
    expect((await prompt({ mode: 'queue' })).status).toBe(200)
    expect((await prompt({ mode: 'steer' }, { cookie: 'login=ok' })).status).toBe(200)
    expect(agent.followup).toHaveBeenCalledTimes(1)
    expect(agent.steer).toHaveBeenCalledTimes(1)
    expect((await call('POST', path, { cookie: 'login=ok' }, { id: LIVE, action: 'on' })).status).toBe(200)
    expect(acceptBook.accepting(LIVE)).toBe(true)
    expect(agent.inbox.nextTurn).toEqual(queuedBefore)
  })
})

describe('session state', () => {
  it('returns counts and kinds, with independent unknown fields and no message data', async () => {
    agent.inbox.nextTurn = [{ source: { kind: 'user', person: 'private identity' }, content: 'private queue text' }]
    agent.inbox.nextStep = [{ source: { kind: 'user' } }, { source: { kind: '__proto__' } }]
    const res = await call('GET', '/__dsh_a2a/user/session/state?id=' + LIVE)
    expect(res).toEqual({ status: 200, json: {
      ok: true, id: LIVE, live: true, status: 'running',
      inbox: { nextTurn: 1, nextStep: 2, total: 3, kinds: { user: 2, ['__proto__']: 1 } },
    } })
    expect(audit()).toEqual([expect.objectContaining({ action: 'state', target: LIVE })])
    Object.defineProperty(agent.inbox, 'nextStep', { get() { throw new Error('not exposed') } })
    const partial = await call('GET', '/__dsh_a2a/user/session/state?id=' + LIVE)
    expect(partial.json).toEqual({ ok: true, id: LIVE, live: true, status: 'running', inbox: { nextTurn: 1 }, available: false })
    const cold = await call('GET', '/__dsh_a2a/user/session/state?id=' + COLD)
    expect(cold.json).toEqual({ ok: true, id: COLD, live: false, inbox: {}, available: false })
  })

  it('requires owner proof and rejects unknown IDs without a successful audit', async () => {
    expect((await call('GET', '/__dsh_a2a/user/session/state?id=' + LIVE, {})).status).toBe(401)
    expect((await call('GET', '/__dsh_a2a/user/session/state?id=' + UNKNOWN)).status).toBe(404)
    expect(audit()).toEqual([])
  })
})

describe('session model', () => {
  const path = '/__dsh_a2a/user/session/model', HAD = { provider: 'near', model: 'm-1', effort: 'high' }
  const look = (id = LIVE) => call('GET', `${path}?id=${id}`), choose = (fields: Record<string, unknown> = {}, headers?: Record<string, string>) => call('POST', path, headers, { id: LIVE, provider: 'near', model: 'm-2', effort: 'low', ...fields })
  let has: Record<string, unknown>
  beforeEach(() => {
    catalog = {
      default: { provider: 'near', model: 'm-1' }, routableProviders: ['near', 'far'],
      groups: [
        { id: 'near', name: 'Near', models: [
          { id: 'm-1', name: 'One', description: 'slow and thorough', badge: 'new', reasoning: { efforts: [{ id: 'low', name: 'Low', description: 'short' }, { id: 'high', name: 'High' }], defaultEffort: 'high' } },
          { id: 'm-2', name: 'Two', reasoning: { efforts: [{ id: 'low', name: 'Low' }] } },
        ] },
        { id: 'far', name: 'Far', models: [{ id: 'm-1', name: 'One, elsewhere' }] },
      ],
      failures: [{ id: 'shut', name: 'Shut', message: 'GET https://models.example/v1?key=made-up failed' }],
    }
    has = { provider: 'near', model: 'm-1', reasoningEffort: 'high' }
    agent.model = { current: vi.fn(() => has), select: vi.fn() }
    controllerSelect.mockImplementation(async ({ sessionId: _, ...choice }: Record<string, unknown>) => { has = choice })
  })

  it('lists what a session can run on, in one list, and what it runs on now', async () => {
    expect(await look()).toEqual({ status: 200, json: { ok: true, id: LIVE, current: HAD, models: [
      { provider: 'near', id: 'm-1', name: 'One', note: 'slow and thorough', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' },
      { provider: 'near', id: 'm-2', name: 'Two', efforts: [{ id: 'low', name: 'Low' }] },
      { provider: 'far', id: 'm-1', name: 'One, elsewhere', efforts: [] },
    ], unlisted: ['Shut'] } })
    expect(audit()).toEqual([expect.objectContaining({ action: 'model-look', target: LIVE })])
    // One that rests is not loaded for it: the host's list says what it has.
    rests.set(COLD, { team: 'ops', choice: { provider: 'near', model: 'm-2' } })
    expect((await look(COLD)).json).toMatchObject({ id: COLD, current: { provider: 'near', model: 'm-2' }, models: { length: 3 } }); expect(awaken).not.toHaveBeenCalled()
    rests.set(COLD, { team: 'ops', choice: null }); expect((await look(COLD)).json).not.toHaveProperty('current')
  })

  it('asks the service a newer host has for its models', async () => {
    newer = { catalog: async () => ({ groups: [{ id: 'near', models: [{ id: 'm-9' }] }] }) }
    expect((await look()).json).toEqual({ ok: true, id: LIVE, current: HAD, models: [{ provider: 'near', id: 'm-9', name: 'm-9', efforts: [] }] })
    newer = new Error('its provider is inactive'); expect((await look()).json.models).toHaveLength(3)
  })

  it('gives a session another model, and writes down first what it had', async () => {
    let written: unknown
    controllerSelect.mockImplementationOnce(async (asked: Record<string, unknown>) => { written = audit(); has = { provider: asked.provider, model: asked.model, reasoningEffort: asked.reasoningEffort } })
    expect(await choose()).toEqual({ status: 200, json: { ok: true, id: LIVE, was: HAD, current: { provider: 'near', model: 'm-2', effort: 'low' } } })
    expect(controllerSelect.mock.calls).toEqual([[{ sessionId: LIVE, provider: 'near', model: 'm-2', reasoningEffort: 'low' }]])
    expect(written).toEqual([expect.objectContaining({ action: 'model', target: LIVE, id: 'd-1', model: { provider: 'near', model: 'm-2', effort: 'low' }, was: HAD, phase: 'accepted', outcome: 'chosen', request_id: expect.any(String) })])
    expect(audit()).toHaveLength(1); expect(agent.steer).not.toHaveBeenCalled(); expect(agent.followup).not.toHaveBeenCalled()
    // Without an effort the model does what it does by itself: the one that was chosen for the model before does not stay.
    expect((await choose({ provider: 'far', model: 'm-1', effort: undefined })).json).toMatchObject({ was: { model: 'm-2', effort: 'low' }, current: { provider: 'far', model: 'm-1' } })
    expect(controllerSelect.mock.lastCall).toStrictEqual([{ sessionId: LIVE, provider: 'far', model: 'm-1' }])
  })

  it('does it once for a request that comes again', async () => {
    await choose({ request_id: 'r-1' }); has = { provider: 'far', model: 'm-1' }
    expect(await choose({ request_id: 'r-1' })).toEqual({ status: 200, json: { ok: true, id: LIVE, was: HAD, current: { provider: 'far', model: 'm-1' }, replayed: true } })
    live.push(COLD)
    for (const other of [{ model: 'm-1' }, { effort: undefined }, { id: COLD }]) expect(await choose({ request_id: 'r-1', ...other })).toMatchObject({ status: 409, json: { code: 'request-id-conflict' } })
    for (const by of [{ cookie: 'login=ok' }, { ...owner(), 'x-dsh-on-behalf-of': JSON.stringify({ id: 'p-1', name: 'Somebody' }) }]) expect(await choose({ request_id: 'r-1' }, by)).toMatchObject({ status: 409, json: { code: 'request-id-conflict' } })
    expect(controllerSelect).toHaveBeenCalledTimes(1); expect(audit().map(line => [line.outcome, line.code])).toEqual([['chosen', undefined], ...Array(5).fill(['refused', 'request-id-conflict'])])
  })

  it('does it once for a request that comes again while the host is at it, and anew once the host has said no', async () => {
    const real = controllerSelect.getMockImplementation()!, one = { request_id: 'r-1' }, had = { provider: 'near', model: 'm-2', effort: 'low' }, lines = (): unknown[] => audit().map(line => [line.outcome, line.code])
    let go!: (error?: Error) => void; const gate = (): void => { controllerSelect.mockImplementationOnce(async (asked: Record<string, unknown>) => { await new Promise<void>((resolve, reject) => { go = error => { if (error === undefined) resolve(); else reject(error) } }); await real(asked) }) }
    gate(); const first = choose(one); await vi.waitFor(() => { expect(controllerSelect).toHaveBeenCalledTimes(1) })
    const again = choose(one); expect(await choose({ ...one, model: 'm-1' })).toMatchObject({ status: 409, json: { code: 'request-id-conflict' } }); go()
    expect(await first).toEqual({ status: 200, json: { ok: true, id: LIVE, was: HAD, current: had } }); expect(await again).toEqual({ status: 200, json: { ok: true, id: LIVE, was: HAD, current: had, replayed: true } })
    expect(controllerSelect).toHaveBeenCalledTimes(1); expect(lines()).toEqual([['chosen', undefined], ['refused', 'request-id-conflict']])
    // The host says no: so hears whoever asked again, and the next one with that number is tried.
    gate(); const two = { request_id: 'r-2', model: 'm-1' }, no = [choose(two)]; await vi.waitFor(() => { expect(controllerSelect).toHaveBeenCalledTimes(2) }); no.push(choose(two)); await look(); go(new Error('not now'))
    for (const answer of await Promise.all(no)) expect(answer).toMatchObject({ status: 500, json: { code: 'model-failed' } }); expect(controllerSelect).toHaveBeenCalledTimes(2)
    const then = await choose(two); expect(then).toMatchObject({ status: 200, json: { current: { model: 'm-1' } } }); expect(then.json).not.toHaveProperty('replayed'); expect(controllerSelect).toHaveBeenCalledTimes(3)
  })

  it.each([['the host took it', async (): Promise<void> => {}], ['the host failed at it', async (): Promise<void> => { throw Object.assign(new Error('it is closed'), { code: 'session/model-unavailable' }) }]])('is not said to be done for one that was taken out of memory meanwhile: %s', async (_, ends) => {
    // Loaded anew by a reset, and put to sleep.
    for (const taken of [() => { agent = { ...agent } }, () => { live.splice(live.indexOf(LIVE), 1) }]) {
      controllerSelect.mockImplementationOnce(async () => { taken(); await ends() })
      expect(await choose({ request_id: 'r-1' })).toMatchObject({ status: 500, json: { code: 'model-failed', error: expect.stringContaining('put to sleep or reset') } }); expect(audit().slice(-2).map(line => [line.outcome, line.code])).toEqual([['chosen', undefined], ['refused', 'model-failed']])
    }
    live.push(LIVE); expect((await choose({ request_id: 'r-1' })).json).toMatchObject({ ok: true, current: { model: 'm-2' } })
  })

  it('loads one that sleeps for it, and proves the owner again when that is done', async () => {
    awaken.mockImplementationOnce(async () => { live.push(COLD) })
    expect(await choose({ id: COLD })).toMatchObject({ status: 200, json: { id: COLD, current: { model: 'm-2' } } }); expect(awaken.mock.calls).toEqual([[COLD]])
    awaken.mockImplementationOnce(async () => { const store = join(dir, 'delegates.json'), rows = JSON.parse(readFileSync(store, 'utf8')) as { delegates: Array<Record<string, unknown>> }; rows.delegates[0]!.revokedAt = new Date().toISOString(); writeFileSync(store, JSON.stringify(rows)) })
    expect(await choose()).toMatchObject({ status: 403, json: { code: 'owner-delegate' } }); expect(controllerSelect).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => { expect(audit().at(-1)).toMatchObject({ action: 'model', outcome: 'refused', code: 'owner-proof' }) })
  })

  it('says of one that could not be loaded why', async () => {
    awaken.mockResolvedValueOnce({ why: 'memory', error: 'no room for it' }); expect(await choose({ id: COLD })).toMatchObject({ status: 409, json: { code: 'not-live', why: 'memory', error: 'no room for it', next: expect.stringContaining('memory') } })
  })

  it('says why it is not done, and the session keeps what it has', async () => {
    const said = async (fields: Record<string, unknown>): Promise<unknown[]> => { const { status, json } = await choose(fields); return [status, json.code] }
    for (const [id, status, code] of [['bad-id', 400, 'id'], [UNKNOWN, 404, 'unknown-session'], [COLD, 409, 'not-live'], [UNJOINED, 409, 'not-joined'], [ARCHIVED, 409, 'archived']] as const) expect(await said({ id })).toEqual([status, code])
    // Nothing that can be chosen: no session is loaded for it.
    awaken.mockClear(); for (const model of [undefined, '', 7, 'a\nb', 'x'.repeat(201)]) { expect(await said({ model })).toEqual([400, 'model']); expect(await said({ provider: model })).toEqual([400, 'model']) }
    for (const effort of ['', 7, null, 'a\nb']) expect(await said({ effort })).toEqual([400, 'effort'])
    expect(await said({ request_id: 'not one!' })).toEqual([400, 'request-id']); expect(awaken).not.toHaveBeenCalled()
    expect(controllerSelect).not.toHaveBeenCalled(); expect(audit()).toHaveLength(20); for (const line of audit()) expect(line).toMatchObject({ action: 'model', outcome: 'refused', code: expect.any(String) })
    // What the host says about it may hold an address or a key.
    for (const [error, status, code] of [[Object.assign(new Error('https://models.example?key=made-up'), { code: 'session/model-unavailable' }), 409, 'model-unavailable'], [new Error('https://models.example?key=made-up'), 500, 'model-failed']] as const) {
      controllerSelect.mockRejectedValueOnce(error); const answer = await choose()
      expect(answer).toMatchObject({ status, json: { ok: false, code, next: expect.any(String) } }); expect(JSON.stringify(answer)).not.toContain('made-up'); expect(warned.length).toBe(code === 'model-failed' ? 1 : 0)
      expect(audit().slice(-2)).toEqual([expect.objectContaining({ phase: 'accepted', outcome: 'chosen' }), expect.objectContaining({ phase: 'refused', outcome: 'refused', code, was: HAD })])
    }
    for (const [id, status, code] of [['bad-id', 400, 'id'], [UNKNOWN, 404, 'unknown-session'], [UNJOINED, 409, 'not-joined'], [ARCHIVED, 409, 'archived']] as const) { expect(await look(id)).toMatchObject({ status, json: { ok: false, code } }); expect(audit().at(-1)).toMatchObject({ action: 'model-look', outcome: 'refused', code }) }
    expect(warned).toEqual([expect.stringMatching(new RegExp(`${LIVE}.*made-up`))])
    catalog = Promise.reject(new Error('https://models.example?key=made-up')); (catalog as Promise<unknown>).catch(() => {})
    const list = await look(); expect(list).toMatchObject({ status: 500, json: { code: 'models' } }); expect(JSON.stringify(list)).not.toContain('made-up'); expect(has).toMatchObject({ model: 'm-1' })
  })

  it('does nothing that it cannot write down', async () => {
    configureOwnerDelegates(new OwnerDelegates(join(dir, 'delegates.json'), join(dir, 'missing', 'audit.jsonl')))
    expect(await choose()).toMatchObject({ status: 503, json: { code: 'audit' } }); expect(await look()).toMatchObject({ status: 503, json: { code: 'audit' } }); expect(controllerSelect).not.toHaveBeenCalled()
  })

  it('is offered where the host lets it be done, and by the owner only', async () => {
    const can = async (): Promise<Record<string, string[]>> => Object.fromEntries((await call('GET', '/__dsh_a2a/user/sessions')).json.sessions.map((row: Record<string, any>) => [row.id, row.can]))
    expect(await can()).toMatchObject({ [LIVE]: expect.arrayContaining(['model']), [COLD]: expect.arrayContaining(['model']) }); for (const id of [UNJOINED, ARCHIVED]) expect((await can())[id]).not.toContain('model')
    controllerSelect = undefined as never; expect((await can())[LIVE]).not.toContain('model'); expect(await choose()).toMatchObject({ status: 501, json: { code: 'no-model-api' } }); expect((await look()).status).toBe(200)
    catalog = undefined; expect(await look()).toMatchObject({ status: 501, json: { code: 'no-model-api' } })
    for (const [headers, status] of [[{}, 401], [{ cookie: 'login=ok', [OWNER_DELEGATE_HEADER]: 'invalid' }, 403]] as const) for (const [method, body] of [['GET', undefined], ['POST', { id: LIVE }]] as const) expect((await call(method, `${path}?id=${LIVE}`, headers, body)).status).toBe(status)
    expect((await call('PUT', path)).status).toBe(405)
  })
})

describe('trigger and release', () => {
  const path = '/__dsh_a2a/user/session/release'

  it('uses steer only for an idle trigger and replays the original wake observation', async () => {
    expect(await prompt({ mode: 'trigger' })).toMatchObject({ status: 409, json: { code: 'busy' } })
    agent.status = 'unknown'
    expect(await prompt({ mode: 'trigger' })).toMatchObject({ status: 409, json: { code: 'no-idle-signal' } })
    expect(audit()).toEqual([
      expect.objectContaining({ action: 'prompt-trigger', target: LIVE, outcome: 'refused', code: 'busy' }),
      expect.objectContaining({ action: 'prompt-trigger', target: LIVE, outcome: 'refused', code: 'no-idle-signal' }),
    ])
    agent.status = 'idle'
    expect(await prompt({ mode: 'trigger' })).toMatchObject({ status: 200, json: { woken: false } })
    agent.steer.mockImplementationOnce(() => { agent.status = 'running' })
    const fields = { mode: 'trigger', request_id: 'trigger-once' }
    expect(await prompt(fields)).toMatchObject({ status: 200, json: { woken: true } })
    expect(await prompt(fields)).toMatchObject({ status: 200, json: { woken: true, replayed: true } })
    expect(agent.steer).toHaveBeenCalledTimes(2)
    expect(agent.steer).toHaveBeenLastCalledWith(expect.objectContaining({ source: expect.objectContaining({ kind: 'a2a-owner-proxy', mode: 'trigger' }) }))
    expect(agent.followup).not.toHaveBeenCalled()
    expect(audit().filter(row => row.phase === 'accepted').map(row => row.action)).toEqual(['prompt-trigger', 'prompt-trigger'])
  })

  it('guards release routes, accepts a full prompt and lists only metadata', async () => {
    const fields = { action: 'arm', id: LIVE, then: 'queue', when: 'idle:10', request_id: 'release-once', text: '世'.repeat(8000) }
    expect((await call('POST', path, {}, fields)).status).toBe(401)
    const armed = await call('POST', path, owner(), fields)
    expect(armed).toMatchObject({ status: 200, json: { state: 'armed', chars: 8000 } })
    const repeated = await call('POST', path, owner(), fields)
    expect(repeated.json).toMatchObject({ release: armed.json.release, replayed: true })
    const listed = await call('GET', '/__dsh_a2a/user/session/releases?id=' + LIVE)
    expect(listed.json.releases).toEqual([expect.objectContaining({ release: armed.json.release, state: 'armed' })])
    expect(listed.json.releases[0]).not.toHaveProperty('text')
    expect(audit().filter(row => row.action === 'release-arm')).toEqual([expect.objectContaining({
      actor: { id: 'd-1', name: '带教' }, armedBy: { id: 'd-1', name: '带教' },
    })])
    const cleared = await call('POST', path, { cookie: 'login=ok' }, { action: 'withdraw', release: armed.json.release })
    expect(cleared.json.state).toBe('withdrawn')
    expect(audit().at(-1)).toMatchObject({ action: 'release-withdraw', actor: { id: null, name: 'browser-owner' }, armedBy: { id: 'd-1', name: '带教' } })
    expect(JSON.stringify(audit())).not.toContain(fields.text)
  })
})

describe('a seat that sleeps', () => {
  const wakes = (): void => { awaken.mockImplementation(async (id: string) => { live.push(id) }) }
  it('is loaded before the prompt goes in, once', async () => {
    wakes()
    expect(await prompt({ id: COLD })).toMatchObject({ status: 200, json: { ok: true, delivered: 'steered' } })
    expect(awaken.mock.calls).toEqual([[COLD]])
    expect(agent.steer).toHaveBeenCalledTimes(1)
    expect(audit()).toEqual([expect.objectContaining({ action: 'prompt-steer', target: COLD, phase: 'accepted' })])
  })
  it('is loaded before a release is armed for it, and the release is told from then until it ends', async () => {
    wakes()
    const path = '/__dsh_a2a/user/session/release'
    expect(armed(COLD)).toBe(false)
    const done = await call('POST', path, owner(), { action: 'arm', id: COLD, then: 'queue', when: 'idle:10', text: '稍后看' })
    expect(done).toMatchObject({ status: 200, json: { state: 'armed' } })
    expect(awaken.mock.calls).toEqual([[COLD]])
    expect([armed(COLD), armed(LIVE)]).toEqual([true, false])
    await call('POST', path, owner(), { action: 'withdraw', release: done.json.release })
    expect(awaken).toHaveBeenCalledTimes(1)
    expect(armed(COLD)).toBe(false)
  })
  it('gets nothing when it could not be loaded: whoever spoke hears why, and what to do about that', async () => {
    const arm = { action: 'arm', id: COLD, then: 'queue', when: 'idle:10', text: '稍后看' }, nexts = new Set<string>()
    for (const why of ['memory', 'excluded', 'loading', 'reset', 'failed']) {
      awaken.mockResolvedValue({ why, error: `this is ${why}` })
      const { status, json } = await prompt({ id: COLD })
      expect([status, json]).toEqual([409, { ok: false, status: 409, code: 'not-live', why, error: `this is ${why}`, next: expect.any(String) }])
      expect(await call('POST', '/__dsh_a2a/user/session/release', owner(), arm)).toEqual({ status, json })
      nexts.add(json.next as string)
    }
    // Nobody is sent to open one in order to stop it.
    const stop = async (id: string): Promise<unknown> => (await call('POST', '/__dsh_a2a/user/session/stop', owner(), { id })).json.next
    expect([await stop(COLD), await stop(ARCHIVED)]).toEqual([expect.stringContaining('nothing to stop'), expect.stringContaining('restore')])
    // This plugin may not speak to it now, and the host has it loaded: its turn is one to stop.
    apart = COLD; expect((await call('POST', '/__dsh_a2a/user/session/stop', owner(), { id: COLD })).json.code).toBe('no-cancel-api')
    // Where nothing is known of a wake there is nothing to tell of it.
    awaken.mockResolvedValue(undefined)
    const { json } = await prompt({ id: COLD })
    expect(json).toEqual({ ok: false, status: 409, code: 'not-live', error: expect.any(String), next: expect.any(String) })
    expect(nexts.add(json.next as string).size).toBe(6)
    expect(agent.steer).not.toHaveBeenCalled()
  })
  it('gets what was said once it is there, under the same request id; another refusal says nothing of the wake', async () => {
    awaken.mockResolvedValue({ why: 'loading', error: 'not there yet' })
    const again = { id: COLD, request_id: 'r1' }
    expect(await prompt(again)).toMatchObject({ status: 409, json: { why: 'loading' } })
    live.push(COLD)
    const { status, json } = await prompt({ ...again, mode: 'shout' })
    expect([status, json.code, json.why]).toEqual([400, 'mode', undefined])
    expect((await prompt(again)).json).toMatchObject({ ok: true, delivered: 'steered' })
    expect(agent.steer).toHaveBeenCalledTimes(1)
  })
  it('gets nothing when the wake breaks: a 500, and the audit line says why', async () => {
    awaken.mockRejectedValueOnce(new Error('no wake'))
    expect(await prompt({ id: COLD })).toMatchObject({ status: 500, json: { ok: false, code: 'deliver-failed' } })
    expect(agent.steer).not.toHaveBeenCalled()
    expect(audit()).toEqual([expect.objectContaining({ action: 'prompt', outcome: 'refused', code: 'deliver-failed' })])
  })
  it('gets nothing, and has no release armed for it, from a delegate revoked while it was being loaded', async () => {
    const store = join(dir, 'delegates.json')
    awaken.mockImplementation(async (id: string) => {
      live.push(id)
      const rows = JSON.parse(readFileSync(store, 'utf8')) as { delegates: Array<Record<string, unknown>> }
      rows.delegates[0]!.revokedAt = new Date().toISOString(); writeFileSync(store, JSON.stringify(rows))
    })
    const arm = { action: 'arm', id: COLD, then: 'queue', when: 'idle:10', text: '稍后看' }
    const kept = readFileSync(store, 'utf8')
    expect(await prompt({ id: COLD })).toMatchObject({ status: 403, json: { ok: false, code: 'owner-delegate' } })
    writeFileSync(store, kept)
    expect(await call('POST', '/__dsh_a2a/user/session/release', owner(), arm)).toMatchObject({ status: 403, json: { ok: false, code: 'owner-delegate' } })
    expect(agent.steer).not.toHaveBeenCalled()
    expect(armed(COLD)).toBe(false)
    expect(audit()).toEqual([expect.objectContaining({ action: 'prompt', outcome: 'refused', code: 'owner-proof' })])
  })
})

describe('sessions and read', () => {
  it('lists the sessions with joined, live and the seat state, audits one line, and never prints the delegate token', async () => {
    const res = await call('GET', '/__dsh_a2a/user/sessions?team=ops')
    expect(res.status).toBe(200)
    expect(res.json.sessions.map((s: { id: string }) => s.id)).toEqual([LIVE, UNJOINED, ARCHIVED, COLD].sort((a, b) => (a === LIVE ? -1 : b === LIVE ? 1 : 0)).filter(id => id !== COLD))
    expect(res.json.sessions[0]).toMatchObject({ id: LIVE, name: '席位一', joined: true, live: true, status: 'running', queued: 1, role: 'member' })
    expect(JSON.stringify(res.json)).not.toContain('dshod_')
    expect(audit()).toEqual([expect.objectContaining({ id: 'd-1', name: '带教', method: 'GET', path: '/__dsh_a2a/user/sessions', action: 'sessions', target: 'ops' })])
  })
  it('a row says what can be done with its session: only one with a log can be read, and its files seen, only one that joined hears a word, only one that is loaded can be stopped', async () => {
    const can = async (): Promise<unknown> => { const { json } = await call('GET', '/__dsh_a2a/user/sessions'); return Object.fromEntries((json.sessions as Array<{ id: string; can: string[] }>).map(row => [row.id, row.can])) }
    expect(await can()).toEqual({ [LIVE]: ['read', 'files', 'say', 'stop', 'model'], [COLD]: ['say', 'model'], [UNJOINED]: [], [ARCHIVED]: [] })
    for (const id of [COLD, UNJOINED, ARCHIVED]) logs.set(id, 5)
    expect(await can()).toEqual({ [LIVE]: ['read', 'files', 'say', 'stop', 'model'], [COLD]: ['read', 'files', 'say', 'model'], [UNJOINED]: ['read', 'files'], [ARCHIVED]: ['read', 'files'] })
  })

  it('says what each session said last: a loaded one from its events, another from its log, which is read again only when it was written to', async () => {
    const says = (text: string): object => ({ type: 'assistant/message', time: 2000, data: { message: { content: [{ type: 'text', text }] } } })
    const log = (id: string, text: string, at: number): void => { mkdirSync(join(dir, 'sessions', 'b1', id), { recursive: true }); writeFileSync(join(dir, 'sessions', 'b1', id, 'session.jsonl'), `${JSON.stringify(says(text))}\n`); logs.set(id, at) }
    const last = async (): Promise<unknown> => { const { json } = await call('GET', '/__dsh_a2a/user/sessions'); return Object.fromEntries(json.sessions.map((row: { id: string; said?: { text: string; at: number } }) => [row.id, row.said === undefined ? undefined : row.said.text + String(row.said.at)])) }
    live = [LIVE]; agent.session = { events: [says('at hand')] }
    log(LIVE, 'behind', 50); log(COLD, 'one', 10)
    expect(await last()).toEqual({ [LIVE]: 'at hand2000', [COLD]: 'one2000', [ARCHIVED]: undefined })
    log(COLD, 'two', 10); expect(await last()).toMatchObject({ [COLD]: 'one2000' })
    logs.set(COLD, 11); expect(await last()).toMatchObject({ [COLD]: 'two2000' })
    // It goes to sleep, and what it says no more stands in its log. A log that cannot be read takes nothing from the others.
    live = []; mkdirSync(join(dir, 'sessions', 'b1', ARCHIVED, 'session.jsonl'), { recursive: true }); logs.set(ARCHIVED, 60)
    expect(await last()).toEqual({ [LIVE]: 'behind2000', [COLD]: 'two2000', [ARCHIVED]: undefined })
    // Reading takes long: the newest first, and one more at each list. Until then a row has what was known.
    log(LIVE, 'a', 70); log(COLD, 'b', 80); let clock = Date.now()
    const slow = vi.spyOn(Date, 'now').mockImplementation(() => clock += 60)
    try {
      expect(await last()).toMatchObject({ [LIVE]: 'behind2000', [COLD]: 'b2000' }); expect(await last()).toMatchObject({ [LIVE]: 'a2000', [COLD]: 'b2000' })
      // One log is not looked through for long either: its row has no last words then, until it is written to again.
      log(COLD, 'far back', 90); appendFileSync(join(dir, 'sessions', 'b1', COLD, 'session.jsonl'), '{}\n'.repeat(20)); expect(await last()).toMatchObject({ [COLD]: undefined })
      log(COLD, 'b', 91); expect(await last()).toMatchObject({ [COLD]: 'b2000' })
    } finally { slow.mockRestore() }
    logs.clear(); expect(await last()).toMatchObject({ [LIVE]: 'a2000', [COLD]: 'b2000' })
  })

  it('read pages backward without overlap or gap; before past the end is stale and gives the newest page; chars cuts each entry', async () => {
    const newest = (await call('GET', `/__dsh_a2a/user/session?id=${LIVE}&limit=20`)).json
    expect(newest).toMatchObject({ ok: true, total: 45, from: 25, to: 45, stale: false }); expect(newest.entries[0].i).toBe(25); expect(newest.entries.at(-1).i).toBe(44)
    const middle = (await call('GET', `/__dsh_a2a/user/session?id=${LIVE}&limit=20&before=25`)).json
    expect([middle.from, middle.to]).toEqual([5, 25])
    const oldest = (await call('GET', `/__dsh_a2a/user/session?id=${LIVE}&limit=20&before=5`)).json
    expect([oldest.from, oldest.to, oldest.entries.length]).toEqual([0, 5, 5])
    const all = [...oldest.entries, ...middle.entries, ...newest.entries].map((e: { i: number }) => e.i)
    expect(all).toEqual(Array.from({ length: 45 }, (_, i) => i))
    expect((await call('GET', `/__dsh_a2a/user/session?id=${LIVE}&limit=5&before=9999`)).json).toMatchObject({ stale: true, to: 45, from: 40 })
    const long = (await call('GET', `/__dsh_a2a/user/session?id=${LIVE}&limit=5&before=6&chars=50`)).json.entries.find((e: { i: number }) => e.i === 3)
    expect([long.text.length, long.cut]).toEqual([51, true])
    const wide = (await call('GET', `/__dsh_a2a/user/session?id=${LIVE}&limit=5&before=6&chars=4000`)).json.entries.find((e: { i: number }) => e.i === 3)
    expect(wide.text.length).toBeGreaterThan(500); expect(wide).not.toHaveProperty('cut')
    expect((await call('GET', `/__dsh_a2a/user/session?id=${LIVE}&limit=5&before=6`)).json.entries.find((e: { i: number }) => e.i === 3).text.length).toBe(501)
  })
  it('read keeps the line breaks of the texts when asked to, and the page says so', async () => {
    const said = '| a | b |\n|---|---|\n  - x', flat = '| a | b | |---|---| - x'
    appendFileSync(join(dir, 'sessions', 'b1', LIVE, 'session.jsonl'), JSON.stringify({ type: 'user/message', time: 99, data: { content: [{ type: 'text', text: said }] } }) + '\n')
    const newest = async (query: string) => { const page = (await call('GET', `/__dsh_a2a/user/session?id=${LIVE}&limit=1${query}`)).json; return [page.lines, page.entries[0].text] }
    expect([await newest('&lines=keep'), await newest(''), await newest('&lines=1')]).toEqual([['keep', said], [undefined, flat], [undefined, flat]])
  })
  it('read says which text it cut and where that stands, and goes on in it', async () => {
    const said = `第一行\n${'字'.repeat(5000)}😀完`, line = (seq: number, type: string, data: object): string => `${JSON.stringify({ type, seq, data })}\n`, words = [{ type: 'text', text: said }]
    writeFileSync(join(dir, 'sessions', 'b1', LIVE, 'session.v4.jsonl'), line(7, 'user/message', { content: [{ type: 'text', text: '说全' }] }) + line(8, 'assistant/message', { message: { role: 'assistant', content: words } }) + line(9, 'user/message', { content: [{ type: 'text', text: '好' }] }))
    const { entries } = (await call('GET', `/__dsh_a2a/user/session?id=${LIVE}&lines=keep&chars=4000`)).json
    expect(entries.map((entry: Record<string, unknown>) => [entry.seq, entry.cut])).toEqual([[7, undefined], [8, true], [9, undefined]])
    const read = (query: string): ReturnType<typeof call> => call('GET', `/__dsh_a2a/user/session?id=${LIVE}${query}`)
    let whole = ''
    for (let more = true; more;) {
      const [piece] = (await read(`&format=events&before=${String(entries[1].seq + 1)}&limit=1&skip=${String(whole.length)}&chars=4000`)).json.events[0].data.message.content
      expect([piece.skip, piece.total]).toEqual([whole.length, said.length]); whole += piece.text; more = piece.cut === true
    }
    expect(whole).toBe(said)
    expect(audit().map(row => [row.action, row.entries])).toEqual([['read', 3], ['read', 1], ['read', 1]])
    // The text page has no pieces: it says so in place of beginning anew.
    for (const query of ['&skip=0', '&format=events&skip=-1', '&format=events&skip=x']) expect(await read(query), query).toMatchObject({ status: 400, json: { code: 'skip', next: expect.stringContaining('format=events') } })
  })
  it.each([['limit=0', 'limit'], ['limit=101', 'limit'], ['before=-1', 'before'], ['before=x', 'before'], ['chars=4001', 'chars'], ['chars=0', 'chars']])('read %s is a 400 and records a refused audit row', async (query, code) => {
    expect((await call('GET', `/__dsh_a2a/user/session?id=${LIVE}&${query}`)).status).toBe(400)
    expect(audit()).toEqual([expect.objectContaining({ action: 'read', target: LIVE, outcome: 'refused', code })])
  })
  it('read shows the steps between the words as events, page by page, with one audit line each', async () => {
    const log = (seq: number, type: string, data: object): string => `${JSON.stringify({ type, seq, time: seq, data })}\n`, text = (words: string): object => ({ type: 'text', text: words })
    writeFileSync(join(dir, 'sessions', 'b1', LIVE, 'session.v4.jsonl'), log(1, 'user/message', { content: [text('数一下\n  箱子')], source: { kind: 'user' } }) + log(2, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'count', arguments: '{}' }] } })
      + log(3, 'tool/result', { message: { role: 'tool', toolCallId: 'c1', content: [text('three')] } }) + log(4_000_000_000, 'assistant/message', { message: { role: 'assistant', content: [text('三个')] } }))
    const read = (query = ''): ReturnType<typeof call> => call('GET', `/__dsh_a2a/user/session?id=${LIVE}&format=events${query}`), first = await read('&limit=2')
    expect(first).toMatchObject({ status: 200, json: { ok: true, id: LIVE, format: 'events', next: 3, events: [{ seq: 3, type: 'tool/result' }, { seq: 4_000_000_000 }] } })
    expect((await read(`&before=${String(first.json.next)}`)).json).toEqual({ ok: true, id: LIVE, format: 'events', events: [
      { type: 'user/message', seq: 1, time: 1, data: { content: [text('数一下\n  箱子')], source: { kind: 'user' } } },
      { type: 'assistant/message', seq: 2, time: 2, data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'count', arguments: '{}' }] } } }] })
    expect((await read('&before=4000000000&steps=none')).json.events).toEqual([expect.objectContaining({ seq: 1, steps: 1 })])
    expect(audit().map(line => [line.action, line.entries, line.from, line.to])).toEqual([['read', 2, 3, 4_000_000_000], ['read', 2, 1, 2], ['read', 1, 1, 1]])
    // Whoever has the newest events already gets what came after them.
    expect((await read('&after=3')).json.events).toEqual(first.json.events.slice(1)); expect((await read('&after=4000000000')).json).toEqual({ ...first.json, events: [], next: undefined }); expect((await read('&after=7')).json).toMatchObject({ anew: true, events: [{ seq: 1 }, {}, {}, {}] })
    for (const query of ['&after=x', '&after=-1', '&after=3&before=9']) expect(await read(query), query).toMatchObject({ status: 400, json: { code: 'after', next: expect.stringMatching(/^pass after with format=events and without before/) } })
    expect(await call('GET', `/__dsh_a2a/user/session?id=${LIVE}&after=3`)).toMatchObject({ status: 400, json: { code: 'after' } })
    expect(await call('GET', `/__dsh_a2a/user/session?id=${UNKNOWN}&format=events`)).toMatchObject({ status: 404, json: { code: 'no-log' } })
    expect(await read('&limit=101')).toMatchObject({ status: 400, json: { code: 'limit' } })
    const large = join(dir, 'sessions', 'b1', COLD, 'session.jsonl.zstd'); mkdirSync(join(large, '..'), { recursive: true }); writeFileSync(large, ''); truncateSync(large, TRANSCRIPT_MAX_STREAMING_TAIL_BYTES + 1)
    expect(await call('GET', `/__dsh_a2a/user/session?id=${COLD}&format=events`)).toMatchObject({ status: 200, json: { ok: true, events: [] } })
    // Without the word for it a page is what it was; a session of another machine has events only.
    expect((await call('GET', `/__dsh_a2a/user/session?id=${LIVE}`)).json).toMatchObject({ entries: [{ role: 'user' }, { role: 'assistant' }] })
    expect(await call('GET', '/__dsh_a2a/user/session?id=claude-code:x')).toMatchObject({ status: 400, json: { code: 'id', next: expect.stringContaining('format=events') } })
    expect(await call('GET', '/__dsh_a2a/user/session?id=claude-code:x&format=events')).toMatchObject({ status: 404, json: { code: 'unknown-session' } })
    expect(audit().at(-1)).toMatchObject({ target: 'claude-code:x', outcome: 'refused', code: 'unknown-session' })
  })

  it('the newest page of events says how the session stands, and the list since when one is at work: a loaded one as the host holds it, one that rests by its log and by the host\'s list', async () => {
    const TODO = { content: '左边', status: 'pending' }, choice = { provider: 'p', model: 'm-1', reasoningEffort: 'high' }
    const log = (id: string, ...rows: Array<[string, object]>): void => { mkdirSync(join(dir, 'sessions', 'b1', id), { recursive: true }); logs.set(id, 60); writeFileSync(join(dir, 'sessions', 'b1', id, 'session.v4.jsonl'), rows.map(([type, data], seq) => `${JSON.stringify({ type, seq, time: 100 + seq, data })}\n`).join('')) }
    const now = async (id: string, query = ''): Promise<unknown> => (await call('GET', `/__dsh_a2a/user/session?id=${id}&format=events${query}`)).json.now, row = async (id: string): Promise<Record<string, unknown>> => (await call('GET', '/__dsh_a2a/user/sessions')).json.sessions.find((s: { id: string }) => s.id === id)
    const said = (text: string): object => ({ message: { role: 'assistant', content: [{ type: 'text', text }] }, usage: { inputTokens: 40, outputTokens: 2 } }), behind: Array<[string, object]> = [['model/selection', { provider: 'p', model: 'm-0', reasoningEffort: 'low' }], ['request/context', { contextWindow: 90 }], ['todo/write', { todos: [TODO] }], ['assistant/message', said('三个')]]
    log(LIVE, ...behind); log(COLD, ...behind)
    // What it is at began with its last turn. Its host's word counts, not its log's: nothing is left to do, and the model was changed.
    agent.session = { events: [{ type: 'turn/start', time: 5 }, { type: 'turn/end', time: 6 }, { type: 'turn/start', time: 7 }, { type: 'user/message', time: 8 }] }; agent.model = { current: () => choice }
    held = { contextPressure: { pressureTokens: 50, projectedTokens: 60, contextWindow: 100 }, todos: null }
    expect(await now(LIVE)).toEqual({ state: 'working', since: 7, activeAt: 8, model: 'm-1', effort: 'high', context: { used: 60, window: 100 } }); expect(await row(LIVE)).toMatchObject({ state: 'working', since: 7, activeAt: 8 })
    // Its log has an answer when it is whole. Until then the pieces that come in say that it is not stuck.
    heardAt = 20; expect(await now(LIVE)).toMatchObject({ since: 7, activeAt: 20 }); expect(await row(LIVE)).toMatchObject({ since: 7, activeAt: 20 }); heardAt = 3; expect(await now(LIVE)).toMatchObject({ activeAt: 8 })
    held = { contextPressure: { pressureTokens: 50 }, todos: [TODO] }; agent.model = { current: () => ({ provider: 'p', model: 'm-2' }) }; expect(await now(LIVE)).toEqual({ state: 'working', since: 7, activeAt: 8, model: 'm-2', context: { used: 50 }, todos: [TODO] })
    // Before its first request nothing is known of the conversation's size.
    held = { contextPressure: {}, todos: null }; expect(await now(LIVE)).toEqual({ state: 'working', since: 7, activeAt: 8, model: 'm-2' })
    agent.status = 'idle'; agent.session.events.push({ type: 'turn/end', time: 9 }); expect(await now(LIVE)).toEqual({ state: 'idle', model: 'm-2' }); for (const at of ['since', 'activeAt']) expect(await row(LIVE)).not.toHaveProperty(at)
    // At work between two turns: since when is not known. An older page says nothing of it.
    agent.status = 'running'; expect(await now(LIVE)).toEqual({ state: 'working', activeAt: 9, model: 'm-2' }); expect(await now(LIVE, '&before=99')).toBeUndefined()
    // A host without the service and the name for the model: the log says what it can.
    held = undefined; agent.model = undefined; const told = { model: 'm-0', effort: 'low', context: { used: 42, window: 90 }, todos: [TODO] }, plain = { state: 'working', activeAt: 9, ...told }; expect(await now(LIVE)).toEqual(plain)
    // The same when it has them and they fail: the page is there all the same.
    held = { get todos() { throw new Error('not now') } }; agent.model = { current: () => { throw new Error('not now') } }; expect(await now(LIVE)).toEqual(plain); held = undefined
    // One that rests. The host's list names the model where the page does not go back far enough, with its own effort.
    rests.set(COLD, { team: 'ops', choice }); expect(await now(COLD)).toEqual({ state: 'idle', ...told }); expect(await now(COLD, '&limit=1')).toEqual({ state: 'idle', model: 'm-1', effort: 'high', context: { used: 42 } })
    rests.set(COLD, { team: 'ops', choice: null }); expect(await now(COLD, '&limit=1')).toEqual({ state: 'idle', context: { used: 42 } }); expect(await row(COLD)).toMatchObject({ state: 'idle' })
  })

  it('one whose turn waits for a person has stopped, and one whose last turn broke off too: the list says for what and how, and neither says since when it was at work', async () => {
    const log = (id: string, ...rows: Array<[string, object]>): void => { mkdirSync(join(dir, 'sessions', 'b1', id), { recursive: true }); logs.set(id, (logs.get(id) ?? 50) + 1); writeFileSync(join(dir, 'sessions', 'b1', id, 'session.v4.jsonl'), rows.map(([type, data], seq) => `${JSON.stringify({ type, seq, time: 100 + seq, data })}\n`).join('')) }
    /** What the list says of it, and the newest page. */
    const stands = async (id: string): Promise<unknown[]> => {
      const { state, why, since, activeAt, waiting, failed } = (await call('GET', '/__dsh_a2a/user/sessions')).json.sessions.find((s: { id: string }) => s.id === id)
      return [{ state, why, since, activeAt, waiting, failed }, (await call('GET', `/__dsh_a2a/user/session?id=${id}&format=events`)).json.now]
    }
    log(LIVE); agent.status = 'running'; agent.session = { events: [{ type: 'turn/start', seq: 0, time: 7 }, { type: 'user/message', seq: 1, time: 8 }] }
    const works = { state: 'working', since: 7, activeAt: 8 }; expect(await stands(LIVE)).toEqual([works, works])
    asked = [{ what: '左边还是右边？', since: 9 }]; expect(await stands(LIVE)).toEqual([{ state: 'stopped', why: 'dialog', waiting: asked }, { state: 'stopped', why: 'dialog' }])
    asked = []; expect(await stands(LIVE)).toEqual([works, works])
    // It went on and broke off. A question it had asked may stay open for an answer that comes later: it has stopped all the same, and not for that.
    agent.status = 'idle'; agent.session.events.push({ type: 'turn/end', seq: 2, time: 9, data: { reason: { kind: 'error', error: { code: 'QUOTA', message: 'the key 1234 was refused' } } } })
    const failed = { code: 'QUOTA', at: 9, after: 1 }; expect(await stands(LIVE)).toEqual([{ state: 'stopped', why: 'error', failed }, { state: 'stopped', why: 'error' }])
    asked = [{ what: '左边还是右边？', since: 9 }]; expect(await stands(LIVE)).toEqual([{ state: 'stopped', why: 'error', failed, waiting: asked }, { state: 'stopped', why: 'error' }])
    agent.session.events.push({ type: 'turn/start', seq: 3, time: 10 }, { type: 'turn/end', seq: 4, time: 11, data: { reason: { kind: 'completed' } } }); expect(await stands(LIVE)).toEqual([{ state: 'idle', waiting: asked }, { state: 'idle' }])
    // One that is not loaded, by its log: it was in the middle of a turn when the host went down. The list reads the log again only when it was written to.
    const cut: Array<[string, object]> = [['turn/start', {}], ['user/message', { content: [{ type: 'text', text: '数一数' }], source: { kind: 'user' } }]]
    log(COLD, ...cut); const interrupted = [{ state: 'stopped', why: 'error', failed: { code: 'interrupted', at: 101, after: 1 } }, { state: 'stopped', why: 'error' }]
    for (const time of ['first', 'second']) expect(await stands(COLD), time).toEqual(interrupted)
    // The host has it loaded, although nothing may be said to it now, and it goes on there: nothing was broken off.
    apart = COLD; agent.status = 'running'; agent.session = { events: [{ type: 'turn/start', seq: 0, time: 100 }] }; log(COLD, ...cut); expect(await stands(COLD)).toEqual([{ state: 'idle' }, { state: 'working', since: 100, activeAt: 100 }]); apart = undefined
    log(COLD, ...cut, ['turn/end', { reason: { kind: 'completed' } }]); expect(await stands(COLD)).toEqual([{ state: 'idle' }, { state: 'idle' }])
  })

  it('names the words after which a loaded session broke off as its pages do, also when its log was cut', async () => {
    const lines = (...rows: Array<[string, object?]>): Array<Record<string, any>> => rows.map(([type, data = {}], seq) => ({ type, seq, time: 100 + seq, data })), text = (rows: object[]): string => rows.map(row => `${JSON.stringify(row)}\n`).join('')
    const said = (words: string): [string, object] => ['user/message', { content: [{ type: 'text', text: words }], source: { kind: 'user' } }], summary: [string, object] = ['compaction/summary', { compactionId: 'k1' }]
    const before = text(lines(['turn/start'], said('first'), ['turn/end'], ['turn/start'], summary, ['turn/end'])), copy = join(dir, 'session-cut-backups', LIVE, 'session.jsonl.1-ab')
    const events = lines(said('first'), summary, ['turn/end'], ['turn/start'], said('go on'), ['turn/end', { reason: { kind: 'error', error: { code: 'SERVER' } } }])
    mkdirSync(join(copy, '..'), { recursive: true }); writeFileSync(`${copy}.bak`, before); writeFileSync(`${copy}.meta.json`, JSON.stringify({ beforeEvents: 6, afterEvents: 3, beforeBytes: Buffer.byteLength(before) }))
    writeFileSync(join(dir, 'sessions', 'b1', LIVE, 'session.jsonl'), text(events)); agent.status = 'idle'; agent.session = { events }
    const { failed } = (await call('GET', '/__dsh_a2a/user/sessions')).json.sessions.find((s: { id: string }) => s.id === LIVE), page = (await call('GET', `/__dsh_a2a/user/session?id=${LIVE}&format=events&steps=none`)).json
    expect(page.events.map((e: { seq: number; data: { content: Array<{ text: string }> } }) => [e.seq, e.data.content[0]!.text])).toEqual([[1, 'first'], [7, 'go on']]); expect(failed).toEqual({ code: 'SERVER', at: 105, after: 7 })
  })

  it('read refuses a bad id 400 and an id with no log 404 with refused audit rows; a cold joined session with a log is readable', async () => {
    expect((await call('GET', '/__dsh_a2a/user/session?id=..%2Fsession-0123456789abcdef')).status).toBe(400)
    expect((await call('GET', `/__dsh_a2a/user/session?id=${UNKNOWN}`)).json).toMatchObject({ code: 'no-log' })
    expect(audit()).toEqual([
      expect.objectContaining({ action: 'read', outcome: 'refused', code: 'id' }),
      expect.objectContaining({ action: 'read', target: UNKNOWN, outcome: 'refused', code: 'no-log' }),
    ])
  })
})

describe('prompt', () => {
  it('delivers a steer and a queue to the right agent method with the marker, and writes one accepted line with sizes and a digest but not the text', async () => {
    const steer = await prompt({ text: '请先看 #12 的评审' })
    expect(steer).toMatchObject({ status: 200, json: { ok: true, delivered: 'steered', role: 'member' } })
    expect(agent.steer.mock.calls[0]![0].content[0].text).toBe('[来源：属主授权的运维 CLI · 带教 · steer]\n请先看 #12 的评审')
    const queued = await prompt({ mode: 'queue', text: '稍后' })
    expect(queued.json.delivered).toBe('queued'); expect(agent.followup).toHaveBeenCalledTimes(1); expect(agent.steer).toHaveBeenCalledTimes(1)
    const lines = audit()
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({ id: 'd-1', name: '带教', method: 'POST', path: '/__dsh_a2a/user/session/prompt', action: 'prompt-steer', target: LIVE, phase: 'accepted', chars: 11, bytes: 23 })
    expect(JSON.stringify(lines)).not.toContain('评审'); expect(JSON.stringify(lines)).not.toContain('dshod_')
    expect(taint).not.toHaveBeenCalled()
  })
  it('a browser owner is audited as browser-owner with a null id and the marker says so', async () => {
    expect((await prompt({}, { cookie: 'login=ok' })).status).toBe(200)
    expect(audit()[0]).toMatchObject({ id: null, name: 'browser-owner', action: 'prompt-steer' })
    expect(agent.steer.mock.calls[0]![0].source).toMatchObject({ delegateName: 'browser-owner' }); expect(agent.steer.mock.calls[0]![0].source).not.toHaveProperty('delegateId')
    expect(agent.steer.mock.calls[0]![0].content[0].text).toBe('[来源：属主浏览器登录 · browser-owner · steer]\n看一下 #12')
  })
  it.each([
    ['unknown', { id: UNKNOWN }, 404, 'unknown-session'], ['archived', { id: ARCHIVED }, 409, 'archived'], ['live not joined', { id: UNJOINED }, 409, 'not-joined'], ['cold', { id: COLD }, 409, 'not-live'],
    ['bad id', { id: 'x' }, 400, 'id'], ['bad mode', { mode: 'now' }, 400, 'mode'], ['empty text', { text: '' }, 400, 'text'], ['too long', { text: 'a'.repeat(8001) }, 400, 'text-too-long'],
  ])('%s is %j -> %i with a refused audit line and nothing delivered', async (_name, over, status, code) => {
    expect((await prompt(over)).status).toBe(status)
    expect(audit()).toEqual([expect.objectContaining({ outcome: 'refused', code })])
    expect(agent.steer).not.toHaveBeenCalled(); expect(agent.followup).not.toHaveBeenCalled()
  })
  it('an audit that cannot be written is 503 and nothing is delivered', async () => {
    const store = join(dir, 'delegates.json')
    configureOwnerDelegates(new OwnerDelegates(store, join(dir, 'missing', 'audit.jsonl')))
    expect(await prompt()).toMatchObject({ status: 503, json: { code: 'audit' } })
    expect(agent.steer).not.toHaveBeenCalled()
    expect((await call('GET', '/__dsh_a2a/user/sessions')).status).toBe(503)
    // a read is not served either when its line cannot be written
    const read = await call('GET', `/__dsh_a2a/user/session?id=${LIVE}`)
    expect(read.status).toBe(503); expect(read.json.entries).toBeUndefined()
  })
  it('a delivery that throws is 500 with a second delivery-failed line; the request id can be retried', async () => {
    agent.steer.mockImplementationOnce(() => { throw new Error('host refused') })
    expect(await prompt({ request_id: 'r-1' })).toMatchObject({ status: 500, json: { code: 'deliver-failed' } })
    expect(audit().map(l => l.phase)).toEqual(['accepted', 'delivery-failed'])
    expect((await prompt({ request_id: 'r-1' })).status).toBe(200)
  })
  it('a repeated request id is a replay with no second delivery or audit line; other content under it is 409 with a refused audit line', async () => {
    expect((await prompt({ request_id: 'r-2' })).json.replayed).toBeUndefined()
    expect(await prompt({ request_id: 'r-2' })).toMatchObject({ status: 200, json: { replayed: true } })
    expect(audit()).toHaveLength(1)
    expect((await prompt({ request_id: 'r-2', text: '别的' })).status).toBe(409)
    expect(agent.steer).toHaveBeenCalledTimes(1)
    expect(audit()).toEqual([
      expect.objectContaining({ action: 'prompt-steer', target: LIVE, request_id: 'r-2', phase: 'accepted', outcome: 'steered' }),
      expect.objectContaining({ action: 'prompt-steer', target: LIVE, request_id: 'r-2', outcome: 'refused', code: 'request-id-conflict' }),
    ])
  })
  it('the body limit lets a full 8000-character text through in any JSON spelling and refuses a larger body with 413', async () => {
    expect(maxBytesSeen).toEqual([]); await prompt()
    expect(maxBytesSeen).toEqual([OWNER_PROMPT_BODY_MAX_BYTES])
    const escapedCjk = JSON.stringify({ id: LIVE, mode: 'steer', text: '中'.repeat(8000) }).replace(/[\u0080-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
    const escapedEmoji = JSON.stringify({ id: LIVE, mode: 'steer', text: '😀'.repeat(8000) }).replace(/[\u0080-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
    expect(Buffer.byteLength(escapedCjk)).toBeGreaterThan(40_000); expect(Buffer.byteLength(escapedEmoji)).toBeLessThan(OWNER_PROMPT_BODY_MAX_BYTES)
    for (const raw of [escapedCjk, escapedEmoji, JSON.stringify({ id: LIVE, mode: 'steer', text: '中'.repeat(8000) })]) expect((await call('POST', '/__dsh_a2a/user/session/prompt', owner(), raw)).status).toBe(200)
    expect((await call('POST', '/__dsh_a2a/user/session/prompt', owner(), JSON.stringify({ id: LIVE, mode: 'steer', text: 'a'.repeat(OWNER_PROMPT_BODY_MAX_BYTES) }))).status).toBe(413)
  })
  it('a prompt is audited before it is delivered', async () => {
    agent.steer.mockImplementationOnce(() => { expect(audit().map(l => l.phase)).toEqual(['accepted']) })
    expect((await prompt()).status).toBe(200)
  })
})

describe('session rename', () => {
  const path = '/__dsh_a2a/user/session/rename', SPEAKER = { kind: 'owner', id: 'u-1', name: 'Owner' }
  const rename = (fields: Record<string, unknown> = {}, headers: Record<string, string> = { cookie: 'login=ok' }) =>
    call('POST', path, headers, { id: LIVE, name: 'Harbor ledger', speaker: SPEAKER, request_id: 'rn-1', ...fields })

  it('advertises rename in can only when sessionTitle is mounted, wakes sleeping seats, returns truncated stored name, and enforces owner-voice & idempotency', async () => {
    const can = async (): Promise<Record<string, string[]>> => Object.fromEntries((await call('GET', '/__dsh_a2a/user/sessions')).json.sessions.map((row: Record<string, any>) => [row.id, row.can]))
    expect((await can())[LIVE]).not.toContain('rename')
    expect(await rename()).toMatchObject({ status: 501, json: { code: 'no-rename-api' } })

    titleRename = vi.fn((_session: unknown, title: string) => ({ title: Buffer.from(title, 'utf8').subarray(0, 80).toString('utf8') }))
    expect(await can()).toMatchObject({ [LIVE]: expect.arrayContaining(['rename']), [COLD]: expect.arrayContaining(['rename']) })
    for (const id of [UNJOINED, ARCHIVED]) expect((await can())[id]).not.toContain('rename')

    // Unscoped delegate & deputy are refused 403; wrong method is 405
    expect(await rename({}, owner())).toMatchObject({ status: 403, json: { code: 'owner-voice-required' } })
    expect(await rename({ speaker: { ...SPEAKER, via: { id: 'd-1', name: 'Deputy' } } })).toMatchObject({ status: 403, json: { code: 'owner-voice-required' } })
    expect((await call('GET', path, { cookie: 'login=ok' })).status).toBe(405)

    // Sanitizes control/line-break/bidi chars, truncates to host's stored title, replays on same request_id, conflicts on different name
    const longAscii = 'A'.repeat(90)
    const r1 = await rename({ name: `  \u202e${longAscii}\r\n  `, request_id: 'rn-long' })
    expect(r1).toEqual({ status: 200, json: { ok: true, id: LIVE, name: 'A'.repeat(80), shows: 'now', request_id: 'rn-long' } })
    expect(titleRename).toHaveBeenCalledTimes(1)
    expect(await rename({ name: longAscii, request_id: 'rn-long' })).toEqual({ status: 200, json: { ok: true, id: LIVE, name: 'A'.repeat(80), shows: 'now', request_id: 'rn-long', replayed: true } })
    expect(await rename({ name: 'Other name', request_id: 'rn-long' })).toMatchObject({ status: 409, json: { code: 'request-id-conflict' } })
    expect(titleRename).toHaveBeenCalledTimes(1)

    // Sleeping seat is woken before renaming, and not woken when name is invalid
    expect(await rename({ id: COLD, name: '   ', request_id: 'rn-bad' })).toMatchObject({ status: 400, json: { code: 'name' } })
    expect(awaken).not.toHaveBeenCalled()
    awaken.mockImplementationOnce(async (id: string) => { live.push(id) })
    const woke = await rename({ id: COLD, name: 'Woken harbor', request_id: 'rn-cold' })
    expect(woke).toEqual({ status: 200, json: { ok: true, id: COLD, name: 'Woken harbor', shows: 'now', request_id: 'rn-cold' } })
    expect(awaken.mock.calls).toEqual([[COLD]])
    expect(JSON.stringify(audit())).not.toContain('Woken harbor')
  })
})
