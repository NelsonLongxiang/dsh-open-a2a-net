// @vitest-environment node
/**
 * Unit & HTTP route tests for owner images on local DSH sessions:
 * `can` gating, model vision checks (`409 no-images` `why: 'model'`), upload limits, `steer`/`queue`/`trigger`,
 * image-only prompts, `/goal` 422, `speaker.via`/proxy 403, `AttachmentError` mapping, per-session FIFO ordering,
 * concurrent duplicate `request_id` dedup, post-await liveness/agent-swap/trigger checks, sleeping wake, and `{ type: 'image' }` readback.
 */
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerUserSessionFaces, userSessionRefusalNext } from '../../src/faces/user-sessions.ts'
import { SessionImages } from '../../src/session-images.ts'
import { dshEventsPage } from '../../src/session-events-page.ts'
import { OWNER_DELEGATE_HEADER, OwnerDelegates, issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import { configureOwnerDelegates } from '../../src/superagent/host/owner-proof.ts'
import { listUserSessions, prepareOwnerPrompt, PromptIdempotency, type HostAttachments, type UserSessionsDeps } from '../../src/user-sessions.ts'
import { mkdtempSync } from '../temp-dirs.ts'

const PNG1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x01, 0x02, 0x03, 0x04])
const PNG2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x05, 0x06, 0x07, 0x08])
const JPEG1 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x01, 0x02])
const SEAT = 'session-1111222233334444', SLEEPING = 'session-5555666677778888', ARCHIVED = 'session-9999aaaabbbbcccc', UNJOINED = 'session-ddddeeeeffff0000'
const SPEAKER = { kind: 'owner' as const, id: 'owner-1', name: 'Owner' }

class FakeAttachmentError extends Error {
  constructor(message: string, readonly code: string) { super(message); this.name = 'AttachmentError' }
}

/** Realistic fake DSH `ctx.get('attachments')` matching DSH `AttachmentStore` fields. */
function fakeAttachments(opts: { maxImageBytes?: number; onAdmit?: (parts: readonly unknown[]) => Promise<readonly unknown[]> | readonly unknown[] } = {}) {
  const calls: Array<readonly unknown[]> = []
  const admit = (parts: readonly unknown[]) => parts.map(part => {
    const rec = part as Record<string, unknown>
    if (rec.type !== 'image') return part
    const buf = Buffer.from(String(rec.data), 'base64')
    return { type: 'image', attachment: { attachmentId: `att_${createHash('sha256').update(buf).digest('hex').slice(0, 16)}`, mediaType: rec.mediaType, bytes: buf.length, width: 16, height: 16 } }
  })
  const service: HostAttachments = {
    imageLimits: { maxImageBytes: opts.maxImageBytes ?? 50 * 1024 * 1024 },
    admitPromptContent: async content => { calls.push(content); return opts.onAdmit ? await opts.onAdmit(content) : admit(content) },
  }
  return { service, calls, admit }
}

describe('listUserSessions & prepareOwnerPrompt with DSH images', () => {
  it('adds image to DSH can only when host has attachments and seat is joined & unarchived', () => {
    const base = {
      live: (id: string) => id === SEAT || id === UNJOINED, joined: (id: string) => id !== UNJOINED, archived: (id: string) => id === ARCHIVED,
      agent: () => ({ steer: vi.fn(), followup: vi.fn() }), role: () => 'member' as const, taint: vi.fn(), idem: new PromptIdempotency(),
      ids: () => [SEAT, SLEEPING, ARCHIVED, UNJOINED], name: (id: string) => id, team: () => 'dsh/t1', mtimeMs: () => Date.now(),
    }
    const on = listUserSessions({ ...base, images: true }).sessions, off = listUserSessions({ ...base, images: false }).sessions
    expect(on.find(s => s.id === SEAT)?.can).toContain('image')
    expect(on.find(s => s.id === SLEEPING)?.can).toContain('image')
    expect(on.find(s => s.id === ARCHIVED)?.can).not.toContain('image')
    expect(on.find(s => s.id === UNJOINED)?.can).not.toContain('image')
    expect(off.find(s => s.id === SEAT)?.can).not.toContain('image')
  })

  it('delivers text+images and image-only across steer/queue/trigger, enforces refusal gates, and hashes images in idempotency key', async () => {
    const store = new SessionImages(), put1 = store.put(PNG1), put2 = store.put(JPEG1)
    if (!put1.ok || !put2.ok) throw new Error('put')
    const att = fakeAttachments(), steered: unknown[] = [], queued: unknown[] = []
    let status = 'idle', cmdRan = 0
    const agent = { get status() { return status }, inbox: { nextTurn: [], nextStep: [] }, steer: vi.fn((m: unknown) => { steered.push(m); status = 'running' }), followup: vi.fn((m: unknown) => { queued.push(m) }) }
    const deps: UserSessionsDeps = {
      live: id => id === SEAT, joined: id => id === SEAT, archived: () => false, agent: id => id === SEAT ? agent : undefined,
      role: () => 'member', taint: vi.fn(), command: (_id, text) => text.startsWith('/goal') ? async () => { cmdRan += 1; return { kind: 'success' } } : undefined,
      promptImages: { images: store, store: att.service, lines: new Map() }, idem: new PromptIdempotency(),
    }
    const base = { id: SEAT, mode: 'steer', text: 'look', images: [put1.image], requestId: 'r-1', speaker: SPEAKER, callerTaint: '', delegate: { id: 'd1', name: 'page' }, scope: ['session.owner-voice' as const] }

    expect(prepareOwnerPrompt(deps, { ...base, text: '/goal pause', requestId: 'r-goal' })).toMatchObject({ ok: false, status: 422, code: 'command' })
    expect(prepareOwnerPrompt(deps, { ...base, requestId: 'r-via', speaker: { ...SPEAKER, via: { id: 'a1', name: 'Helper' } }, scope: ['session.owner-deputy'] })).toMatchObject({ ok: false, status: 403 })
    expect(prepareOwnerPrompt(deps, { ...base, requestId: 'r-proxy', speaker: undefined, scope: ['session.prompt'] })).toMatchObject({ ok: false, status: 403, code: 'owner-voice-required' })
    expect(prepareOwnerPrompt(deps, { ...base, requestId: 'r-gone', images: [put1.image, 'f'.repeat(32)] })).toMatchObject({ ok: false, status: 409, code: 'image-gone', images: ['f'.repeat(32)] })
    expect(cmdRan).toBe(0); expect(att.calls).toHaveLength(0)

    const pTrig = prepareOwnerPrompt(deps, { ...base, mode: 'trigger', text: 'two', images: [put1.image, put2.image], requestId: 'r-trig' })
    if (!pTrig.ok || pTrig.replay !== undefined || pTrig.run === undefined) throw new Error('trig')
    expect(pTrig.audit).toMatchObject({ imageCount: 2, imageBytes: PNG1.length + JPEG1.length })
    expect(await pTrig.run()).toMatchObject({ ok: true, response: { delivered: 'steered', woken: true, request_id: 'r-trig' } })
    expect(steered[0]).toMatchObject({
      role: 'user',
      content: [{ type: 'text', text: 'two' }, { type: 'image', attachment: { mediaType: 'image/png', bytes: PNG1.length } }, { type: 'image', attachment: { mediaType: 'image/jpeg', bytes: JPEG1.length } }],
      source: { kind: 'user', speaker: SPEAKER, delegateId: 'd1', delegateName: 'page', requestId: 'r-trig' },
    })

    const pOnly = prepareOwnerPrompt(deps, { ...base, mode: 'queue', text: '', images: [put1.image], requestId: 'r-only' })
    if (!pOnly.ok || pOnly.replay !== undefined || pOnly.run === undefined) throw new Error('only')
    expect(await pOnly.run()).toMatchObject({ ok: true, response: { delivered: 'queued', request_id: 'r-only' } })
    expect((queued[0] as { content: unknown[] }).content).toEqual([{ type: 'image', attachment: expect.objectContaining({ mediaType: 'image/png' }) }])

    // Idempotency key includes images
    expect(prepareOwnerPrompt(deps, { ...base, mode: 'trigger', text: 'two', images: [put1.image, put2.image], requestId: 'r-trig' })).toMatchObject({ ok: true, replay: { replayed: true } })
    expect(prepareOwnerPrompt(deps, { ...base, mode: 'trigger', text: 'two', images: [put2.image, put1.image], requestId: 'r-trig' })).toMatchObject({ ok: false, status: 409, code: 'request-id-conflict' })
    expect(prepareOwnerPrompt(deps, { ...base, mode: 'trigger', text: 'two', images: undefined, requestId: 'r-trig' })).toMatchObject({ ok: false, status: 409, code: 'request-id-conflict' })
  })

  it('serializes image prompts per session, deduplicates concurrent same request_id, delivers after agent swap, and catches unload/busy/AttachmentError', async () => {
    const store = new SessionImages(), put1 = store.put(PNG1), put2 = store.put(PNG2)
    if (!put1.ok || !put2.ok) throw new Error('put')
    const gates: Array<() => void> = []
    let nextErr: Error | undefined
    const att = fakeAttachments({
      onAdmit: async parts => {
        if (nextErr !== undefined) throw nextErr
        await new Promise<void>(r => { gates.push(r) })
        return att.admit(parts)
      },
    })
    let status = 'idle'
    const makeAgent = () => ({ get status() { return status }, inbox: { nextTurn: [], nextStep: [] }, steer: vi.fn(), followup: vi.fn() })
    let currentAgent: ReturnType<typeof makeAgent> | undefined = makeAgent()
    const deps: UserSessionsDeps = {
      live: id => id === SEAT && currentAgent !== undefined, joined: id => id === SEAT, archived: () => false,
      agent: id => id === SEAT ? currentAgent : undefined, role: () => 'member', taint: vi.fn(),
      promptImages: { images: store, store: att.service, lines: new Map() }, idem: new PromptIdempotency(),
    }
    const base = { id: SEAT, mode: 'steer', text: 'one', images: [put1.image], speaker: SPEAKER, callerTaint: '', delegate: { id: null, name: 'browser-owner' } }
    const start = (over: Record<string, unknown>) => {
      const p = prepareOwnerPrompt(deps, { ...base, ...over })
      if (!p.ok || p.replay !== undefined || p.run === undefined) throw new Error(`unexpected: ${JSON.stringify(p)}`)
      return p.run()
    }

    const tick = () => new Promise<void>(r => { setImmediate(r) })
    // 1. Concurrent same request_id + same key: runs admit once, delivers once, second gets replayed: true
    const c1 = start({ requestId: 'r-conc' }), c2 = start({ requestId: 'r-conc' }), c3 = start({ requestId: 'r-conc', images: [put2.image] })
    await tick(); expect(gates).toHaveLength(1)
    gates.shift()!()
    const [rc1, rc2, rc3] = await Promise.all([c1, c2, c3])
    expect(rc1).toMatchObject({ ok: true, response: { delivered: 'steered' } })
    expect(rc2).toMatchObject({ ok: true, response: { delivered: 'steered', replayed: true } })
    expect(rc3).toMatchObject({ ok: false, status: 409, code: 'request-id-conflict' })
    expect(att.calls).toHaveLength(1); expect(currentAgent.steer).toHaveBeenCalledTimes(1)

    // 2. Two image prompts back-to-back stay in strict arrival order (first slow, second fast)
    const o1 = start({ text: 'front', images: [put1.image], requestId: 'r-ord-1' })
    const o2 = start({ text: 'back', images: [put2.image], requestId: 'r-ord-2' })
    await tick(); expect(gates).toHaveLength(1) // second has NOT entered admit yet
    gates.shift()!(); await o1
    await tick(); expect(gates).toHaveLength(1)
    gates.shift()!(); await o2
    const seenTexts = currentAgent.steer.mock.calls.slice(1).map(c => (c[0] as { content: Array<{ text?: string }> }).content[0]?.text)
    expect(seenTexts).toEqual(['front', 'back'])

    // 3. Agent swapped while awaiting admit -> delivers cleanly to the new live agent
    const swapRun = start({ text: 'after-swap', requestId: 'r-swap' })
    await tick()
    const swappedAgent = makeAgent(); currentAgent = swappedAgent
    gates.shift()!()
    expect(await swapRun).toMatchObject({ ok: true, response: { delivered: 'steered' } })
    expect(swappedAgent.steer).toHaveBeenCalledTimes(1)

    // 4. Session unloaded while awaiting admit -> 409 not-live; trigger becomes busy -> 409 busy
    const goneRun = start({ mode: 'trigger', requestId: 'r-gone' })
    await tick(); currentAgent = undefined; gates.shift()!()
    expect(await goneRun).toMatchObject({ ok: false, status: 409, code: 'not-live' })

    currentAgent = swappedAgent; status = 'idle'
    const busyRun = start({ mode: 'trigger', requestId: 'r-busy' })
    await tick(); status = 'running'; gates.shift()!()
    expect(await busyRun).toMatchObject({ ok: false, status: 409, code: 'busy' })

    // 5. AttachmentError mapping (table -> 400 images; storage fault -> 500) without poisoning idempotency
    for (const [code, expected] of [['IMAGE_TOO_MANY_PIXELS', { status: 400, code: 'images', why: 'size' }], ['TOO_MANY_IMAGES', { status: 400, code: 'images', why: 'number' }], ['INVALID_IMAGE', { status: 400, code: 'images', why: 'type' }], ['ATTACHMENT_WRITE_FAILED', { status: 500, code: 'deliver-failed' }]] as const) {
      nextErr = new FakeAttachmentError('bad', code)
      expect(await start({ requestId: 'r-err' })).toMatchObject({ ok: false, ...expected })
    }
    nextErr = undefined
    const retry = start({ requestId: 'r-err' })
    await tick(); gates.shift()!()
    expect(await retry).toMatchObject({ ok: true, response: { delivered: 'steered' } })
  })

  it('asks again, once the image is in the store, what it had asked before: whether the session takes it, and whose the number is', async () => {
    const scene = () => {
      let open: () => void = () => {}, archived = false, fails = false
      const store = new SessionImages(), kept = store.put(PNG1), gate = new Promise<void>(go => { open = go })
      if (!kept.ok) throw new Error('put')
      const att = fakeAttachments({ onAdmit: async parts => { await gate; if (fails) throw new Error('disk full'); return att.admit(parts) } })
      const agent = { status: 'idle', inbox: { nextTurn: [], nextStep: [] }, steer: vi.fn(), followup: vi.fn() }
      const deps: UserSessionsDeps = {
        live: id => id === SEAT, joined: id => id === SEAT, archived: () => archived, agent: () => agent, role: () => 'member', taint: vi.fn(), idem: new PromptIdempotency(),
        promptImages: { images: store, store: att.service, lines: new Map() },
      }
      const ask = (over: Record<string, unknown> = {}) => prepareOwnerPrompt(deps, { id: SEAT, mode: 'steer', text: 'look', images: [kept.image], requestId: 'r-1', speaker: SPEAKER, callerTaint: '', delegate: { id: null, name: 'browser-owner' }, ...over })
      /** Under way: the store has been asked, and has not answered. */
      const goes = async () => {
        const one = ask()
        if (!one.ok || one.replay !== undefined || one.run === undefined) throw new Error(JSON.stringify(one))
        const done = one.run()
        await vi.waitFor(() => { expect(att.calls).toHaveLength(1) })
        return { done }
      }
      const plain = () => { const one = ask({ images: undefined, text: 'plain' }); if (!one.ok || one.replay !== undefined) throw new Error(JSON.stringify(one)); return one.deliver() }
      return { agent, ask, goes, plain, open, archive: () => { archived = true }, fail: () => { fails = true } }
    }
    // The host goes on taking messages for an archived session that is still loaded, and answers none of them.
    const put = scene(), late = await put.goes()
    put.archive(); put.open()
    expect(await late.done).toMatchObject({ ok: false, status: 409, code: 'archived' }); expect(put.agent.steer).not.toHaveBeenCalled()

    // Other words went in under the same number meanwhile: those stay the ones it stands for.
    const twice = scene(), behind = await twice.goes()
    expect(twice.plain()).toMatchObject({ ok: true }); twice.open()
    expect(await behind.done).toMatchObject({ ok: false, status: 409, code: 'request-id-conflict' }); expect(twice.agent.steer).toHaveBeenCalledTimes(1)

    // Also when the store fails.
    const broken = scene(), fails = await broken.goes()
    expect(broken.plain()).toMatchObject({ ok: true }); broken.fail(); broken.open()
    expect(await fails.done).toMatchObject({ ok: false, status: 500, code: 'deliver-failed' })
    expect(broken.ask({ images: undefined, text: 'plain' })).toMatchObject({ ok: true, replay: { replayed: true } })
  })

  it('holds up nobody else, keeps nothing held or in line, and tells of an image that went while it waited', async () => {
    let at = 0, broken = false
    const OTHER = 'session-eeeeffff00001111', store = new SessionImages(() => at), kept = store.put(PNG1), gates: Array<() => void> = [], lines = new Map<string, Promise<unknown>>()
    if (!kept.ok) throw new Error('put')
    const att = fakeAttachments({ onAdmit: async parts => { await new Promise<void>(go => { gates.push(go) }); return att.admit(parts) } })
    const agents = new Map([SEAT, OTHER].map(id => [id, { status: 'idle', inbox: { nextTurn: [], nextStep: [] }, steer: vi.fn(), followup: vi.fn() }]))
    const deps: UserSessionsDeps = {
      live: id => agents.has(id), joined: id => agents.has(id), archived: () => false, agent: id => agents.get(id), role: () => 'member', taint: vi.fn(), idem: new PromptIdempotency(),
      promptImages: { images: { pin: ids => { if (broken) throw new Error('made up'); return store.pin(ids) }, dataOf: id => store.dataOf(id) }, store: att.service, lines },
    }
    const prepared = (id: string, over: Record<string, unknown> = {}) => prepareOwnerPrompt(deps, { id, mode: 'steer', text: 'look', images: [kept.image], speaker: SPEAKER, callerTaint: '', delegate: { id: null, name: 'browser-owner' }, ...over })
    const ready = (id: string) => { const one = prepared(id); if (!one.ok || one.replay !== undefined || one.run === undefined) throw new Error(JSON.stringify(one)); return one.run }
    const tick = () => new Promise<void>(go => { setImmediate(go) })

    // While the first session's image is on its way into the store, another session gets its own.
    const slow = ready(SEAT)(), quick = ready(OTHER)()
    await tick(); expect(gates).toHaveLength(2)
    gates[1]!(); expect(await quick).toMatchObject({ ok: true }); expect(agents.get(SEAT)!.steer).not.toHaveBeenCalled()

    // One that throws does not stop the one behind it.
    const bad = ready(SEAT), behind = ready(SEAT)
    broken = true; const fails = bad(); const failed = expect(fails).rejects.toThrow('made up')
    gates[0]!(); expect(await slow).toMatchObject({ ok: true }); await failed; broken = false
    const last = behind(); await tick(); gates[2]!(); expect(await last).toMatchObject({ ok: true })
    expect(agents.get(SEAT)!.steer).toHaveBeenCalledTimes(2)
    await tick(); expect(lines.size).toBe(0)

    // Its time is over before it is its turn: nothing holds it, and the page brings it again.
    const late = ready(SEAT)
    at += 11 * 60_000; expect(store.sizeBytes()).toBe(0)
    expect(await late()).toMatchObject({ ok: false, status: 409, code: 'image-gone', images: [kept.image] })

    expect(prepared(SEAT, { images: [] })).toMatchObject({ ok: false, status: 400, code: 'images', why: 'number' })
    expect(prepared(SEAT, { images: 'one' })).toMatchObject({ ok: false, status: 400, code: 'images', why: 'form' })
    const { promptImages: _, ...none } = deps
    expect(prepareOwnerPrompt(none, { id: SEAT, mode: 'steer', text: 'look', images: [kept.image], speaker: SPEAKER, callerTaint: '', delegate: { id: null, name: 'browser-owner' } })).toMatchObject({ ok: false, status: 409, code: 'no-images' })
  })
})

describe('HTTP routes for DSH session images', () => {
  let server: Server, base = '', dir = '', logDir = '', voiceTok = '', deputyTok = ''
  let routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
  let liveMap = new Map<string, { status: string; model: { current: () => { provider: string; model: string } | undefined }; inbox: { nextTurn: unknown[]; nextStep: unknown[] }; steer: ReturnType<typeof vi.fn>; followup: ReturnType<typeof vi.fn> }>()
  let services: Record<string, unknown> = {}, asleepModel: { provider: string; model: string } | undefined, awakenCalls: string[] = [], listed = true
  const modalByModel: Record<string, readonly string[] | undefined> = { 'vision-m': ['text', 'image'], 'text-only-m': ['text'], 'unknown-mod-m': undefined }
  const makeLive = (model: { provider: string; model: string } | undefined = { provider: 'p', model: 'vision-m' }) => ({ status: 'idle', model: { current: () => model }, inbox: { nextTurn: [], nextStep: [] }, steer: vi.fn(), followup: vi.fn() })

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'dsh-img-face-')); logDir = join(dir, 'sessions'); mkdirSync(logDir, { recursive: true })
    const store = join(dir, 'delegates.json'), auditPath = join(dir, 'audit.jsonl')
    voiceTok = issueOwnerDelegate(store, 'voice', 30, { read: () => undefined, write: (p, t) => writeFileSync(p, t), random: () => ({ token: 'dshod_dsh_img_voice', id: 'd-voice' }), now: () => new Date() }, ['session.owner-voice', 'session.list', 'session.read']).token
    deputyTok = issueOwnerDelegate(store, 'dep', 30, { read: p => { try { return readFileSync(p, 'utf8') } catch { return undefined } }, write: (p, t) => writeFileSync(p, t), random: () => ({ token: 'dshod_dsh_img_dep', id: 'd-dep' }), now: () => new Date() }, ['session.owner-deputy']).token
    configureOwnerDelegates(new OwnerDelegates(store, auditPath))
    routes = new Map(); liveMap = new Map([[SEAT, makeLive()], [UNJOINED, makeLive()]]); asleepModel = { provider: 'p', model: 'vision-m' }; awakenCalls = []; listed = true
    services = {
      attachments: fakeAttachments().service,
      agents: { get: (id: string) => liveMap.get(id) },
      llm: { resolveModelInfo: async (_p: string, m: string) => { if (m === 'boom-m') throw new Error('NO_ADAPTER'); return { id: m, ...(modalByModel[m] !== undefined ? { inputModalities: modalByModel[m] } : {}) } } },
    }
    registerUserSessionFaces({ register: (r: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) => { routes.set(r.path, r.handler); return () => { routes.delete(r.path) } } } as never, {
      ctx: { get: (n: string) => services[n], on: () => () => {}, effect: (fn: () => unknown) => { fn(); return () => {} } } as never,
      controlRoute: h => h,
      readJsonBody: (req, _res, use) => { const c: Buffer[] = []; req.on('data', b => c.push(b as Buffer)); req.on('end', () => { void use(JSON.parse(Buffer.concat(c).toString('utf8') || '{}')) }) },
      liveSessions: liveMap, joinedSessions: { has: id => id !== UNJOINED, list: () => [SEAT, SLEEPING, ARCHIVED] }, archived: id => id === ARCHIVED,
      sessionLogRoots: () => [logDir], scanSessionLogList: () => [{ id: SEAT, mtimeMs: Date.now() }, { id: SLEEPING, mtimeMs: Date.now() - 1000 }],
      nameOf: () => 'seat', teamOf: () => 'dsh/t1', readStored: async () => { listed = true }, asleepRow: id => id === SLEEPING && listed ? { name: 'asleep', team: 'dsh/t1', choice: asleepModel } : undefined,
      roleOf: () => 'member', taint: vi.fn(),
      machineReports: { sessions: () => [{ id: 'claude-code:twice', harness: 'claude-code', name: 'twice', state: 'idle', machine: { id: 'm', name: 'Laptop' }, say: true, images: true, ambiguous: true }] } as never,
      awaken: async id => { awakenCalls.push(id); if (id === SLEEPING && !liveMap.has(SLEEPING)) liveMap.set(SLEEPING, makeLive(asleepModel)); return undefined },
    })
    server = createServer((req, res) => { const h = routes.get(new URL(req.url ?? '/', 'http://x').pathname); if (!h) { res.writeHead(404); res.end(); return } h(req, res) })
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
    base = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`
  })
  afterEach(async () => { await new Promise<void>(r => server.close(() => r())) })

  it('enforces can, model vision checks on upload & prompt, seat gates, maxImageBytes, sleeping wake, and { type: "image" } readback', async () => {
    const up = (id: string, body = PNG1, tok = voiceTok) => fetch(`${base}/__dsh_a2a/user/session/image?id=${id}`, { method: 'POST', headers: { [OWNER_DELEGATE_HEADER]: tok }, body })
    const say = (body: object, tok = voiceTok) => fetch(`${base}/__dsh_a2a/user/session/prompt`, { method: 'POST', headers: { 'Content-Type': 'application/json', [OWNER_DELEGATE_HEADER]: tok }, body: JSON.stringify(body) })

    // `can` advertises `image` when attachments exist
    const list1 = await (await fetch(`${base}/__dsh_a2a/user/sessions`, { headers: { [OWNER_DELEGATE_HEADER]: voiceTok } })).json() as { sessions: Array<{ id: string; can: string[] }> }
    expect(list1.sessions.find(s => s.id === SEAT)?.can).toContain('image')
    expect(list1.sessions.find(s => s.id === SLEEPING)?.can).toContain('image')

    // Upload succeeds on vision / unknown-modalities / resolve-error models; refuses archived / unjoined
    const { image: imgId } = await (await up(SEAT)).json() as { image: string }
    for (const m of ['unknown-mod-m', 'boom-m']) { liveMap.set(SEAT, makeLive({ provider: 'p', model: m })); expect((await up(SEAT)).status).toBe(200) }
    expect((await up(ARCHIVED)).status).toBe(409); expect((await up(UNJOINED)).status).toBe(409)
    expect(await (await up('claude-code:twice')).json()).toMatchObject({ ok: false, code: 'ambiguous-session' })

    // Text-only model refused 409 why=model on upload, prompt (without writing accepted audit), and sleeping upload (without waking)
    liveMap.set(SEAT, makeLive({ provider: 'p', model: 'text-only-m' }))
    expect(await (await up(SEAT)).json()).toMatchObject({ ok: false, code: 'no-images', why: 'model', next: userSessionRefusalNext('no-images', 'model') })
    const pNoVis = await say({ id: SEAT, mode: 'steer', text: 'see', images: [imgId], speaker: SPEAKER, request_id: 'no-vis-1' })
    expect(pNoVis.status).toBe(409)
    expect(await pNoVis.json()).toMatchObject({ code: 'no-images', why: 'model', next: userSessionRefusalNext('no-images', 'model') })
    const noVisAudit = readFileSync(join(dir, 'audit.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>).filter(r => r.request_id === 'no-vis-1')
    expect(noVisAudit).toHaveLength(1); expect(noVisAudit[0]).toMatchObject({ outcome: 'refused', code: 'no-images' })

    asleepModel = { provider: 'p', model: 'text-only-m' }
    expect(await (await up(SLEEPING)).json()).toMatchObject({ code: 'no-images', why: 'model' })
    listed = false // the host has not read yet which sessions it keeps
    expect(await (await up(SLEEPING)).json()).toMatchObject({ code: 'no-images', why: 'model' })
    expect(awakenCalls).not.toContain(SLEEPING)

    // Sleeping session with vision model wakes on prompt, delivers admitted content, and projects { type: 'image' }
    asleepModel = { provider: 'p', model: 'vision-m' }
    expect((await up(SLEEPING)).status).toBe(200); expect(awakenCalls).not.toContain(SLEEPING)
    expect((await say({ id: SEAT, mode: 'steer', text: 'hi', images: [imgId], speaker: { ...SPEAKER, via: { id: 'a1', name: 'H' } }, request_id: 'dep-1' }, deputyTok)).status).toBe(403)
    expect((await say({ id: SEAT, mode: 'steer', text: '/goal resume', images: [imgId], speaker: SPEAKER, request_id: 'goal-1' })).status).toBe(422)
    expect((await say({ id: SLEEPING, mode: 'steer', text: 'wake', images: [imgId], speaker: SPEAKER, request_id: 'wake-1' })).status).toBe(200)
    expect(awakenCalls).toContain(SLEEPING)
    const delivered = liveMap.get(SLEEPING)!.steer.mock.calls[0]![0] as { content: unknown[]; source: Record<string, unknown> }
    const logPath = join(logDir, `${SLEEPING}.jsonl`)
    writeFileSync(logPath, [
      JSON.stringify({ type: 'user/message', seq: 1, time: Date.now(), data: { content: delivered.content, source: delivered.source } }),
      JSON.stringify({ type: 'user/message', seq: 2, time: Date.now(), data: { content: [delivered.content[1]], source: delivered.source } }),
    ].join('\n') + '\n')
    const page = dshEventsPage(logPath, { limit: 10, chars: 4000, said: true })
    expect(page.events.map(e => e.data.content)).toEqual([[{ type: 'text', text: 'wake' }, { type: 'image' }], [{ type: 'image' }]])

    // Host maxImageBytes smaller than 5 MiB enforced; removing attachments drops `image` from `can` and returns 409 no-images
    services.attachments = fakeAttachments({ maxImageBytes: 12 }).service
    expect(await (await up(SLEEPING)).json()).toMatchObject({ code: 'images', why: 'size' })
    // The same when the sender does not say how much is coming.
    const unsaid = await fetch(`${base}/__dsh_a2a/user/session/image?id=${SLEEPING}`, { method: 'POST', headers: { [OWNER_DELEGATE_HEADER]: voiceTok }, body: new Blob([PNG1]).stream(), duplex: 'half' } as RequestInit)
    expect(await unsaid.json()).toMatchObject({ code: 'images', why: 'size' })
    delete services.attachments
    const list2 = await (await fetch(`${base}/__dsh_a2a/user/sessions`, { headers: { [OWNER_DELEGATE_HEADER]: voiceTok } })).json() as { sessions: Array<{ id: string; can: string[] }> }
    expect(list2.sessions.find(s => s.id === SEAT)?.can).not.toContain('image')
    expect(userSessionRefusalNext('no-images', 'model')).toContain('/user/session/model'); expect(userSessionRefusalNext('no-images')).not.toContain('/user/session/model')
    const noSvc = await (await up(SEAT)).json() as Record<string, unknown>
    expect(noSvc.code).toBe('no-images'); expect(noSvc.why).toBeUndefined()
  })
})
