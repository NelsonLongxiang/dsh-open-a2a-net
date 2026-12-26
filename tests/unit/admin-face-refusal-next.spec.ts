// @vitest-environment node
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { format } from 'node:util'
import { tmpdir } from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { adminRefusalNext, registerAdminFaces } from '../../src/faces/admin.ts'
import { LayoutStore } from '../../src/layout-store.ts'
import { CANVAS_MEMBER_CAP, CanvasStore } from '../../src/canvas-store.ts'

type Handler = (req: unknown, res: unknown) => void
const CODES = ['canvas-action', 'canvas-add-member', 'canvas-add-unsaved', 'canvas-cli-member', 'canvas-confirm', 'canvas-exists', 'canvas-failed', 'canvas-home-lookup', 'canvas-member-input', 'canvas-name', 'canvas-remove', 'canvas-remove-failed', 'canvas-remove-member', 'canvas-root', 'canvas-suspended', 'cli-first-publish', 'cli-harness-required', 'cli-publish', 'cli-receipt-read-input', 'cli-receipt-read-signature', 'cli-receipt-scope', 'cli-signature-invalid', 'cli-signature-required', 'fleet-failed', 'fleet-input', 'fleet-member', 'fleet-peer-http', 'fleet-peer-not-json', 'fleet-peer-untracked', 'join-failed', 'join-session', 'label', 'layout-action', 'layout-document', 'leave-failed', 'no-team', 'read-only']
const STORE_CODES = ['no-team', 'read-only']

function mount(over: Record<string, unknown> = {}) {
  const routes = new Map<string, Handler>()
  const layoutStore = new LayoutStore(join(mkdtempSync(join(tmpdir(), 'admin-face-')), 'canvas-layout.json'))
  const left = vi.fn()
  registerAdminFaces({ register: (row: { path: string; handler: Handler }) => { routes.set(row.path, row.handler); return () => {} } } as never, {
    ctx: { effect: (fn: () => unknown) => fn(), get: () => undefined, on: () => () => {} },
    config: { team: 'zone' },
    logger: { info: () => {}, warn: () => {} },
    home: mkdtempSync(join(tmpdir(), 'admin-home-')),
    controlRoute: (fn: Handler) => fn,
    readJsonBody: (req: { body?: unknown }, _res: unknown, use: (body: unknown) => void) => { use(req.body ?? {}) },
    liveRoots: new Map(),
    sessionNodes: new Map(),
    joinedSessions: { has: () => false, add: () => {}, remove: left },
    canvasStore: { onChange: () => () => {}, hasTeam: () => false },
    peerStore: { list: () => [] },
    cardCache: new Map(),
    layoutStore,
    teamAuditRing: [],
    revokeCanvasMember: () => true,
    ...over,
  } as never)
  const call = (path: string, body?: unknown, method = 'POST') => new Promise<{ status: number; body: Record<string, unknown> }>(resolve => {
    let status = 0
    routes.get(path)!({ method, url: path, headers: {}, body }, {
      writeHead: (s: number) => { status = s },
      end: (text: string) => { resolve({ status, body: JSON.parse(text) as Record<string, unknown> }) },
    })
  })
  return { call, layoutStore, left }
}
const refusal = (code: string, error: string) => ({ ok: false, code, error, next: adminRefusalNext(code) })

describe('#282 S1 admin refusals carry one next step', () => {
  it('the mapper and the face name the same codes, each with its own step', () => {
    const source = readFileSync('src/faces/admin.ts', 'utf8')
    const mapper = source.slice(source.indexOf('export function adminRefusalNext'))
    const cases = [...mapper.matchAll(/case '([a-z-]+)':/g)].map(m => m[1]!)
    const sites = [...source.matchAll(/code: '([a-z-]+)',[^\n]*?next: adminRefusalNext\('([a-z-]+)'\)/g)]
    for (const site of sites) expect(site[2]).toBe(site[1])
    expect([...cases].sort()).toEqual([...CODES].sort())
    const handed = [...source.matchAll(/handedBack\((?:[^()\n]|\((?:[^()\n]|\([^()\n]*\))*\))*?, '([a-z-]+)'\)/g)].map(m => m[1]!)
    expect([...sites.map(m => m[1]!), ...handed, ...STORE_CODES].sort()).toEqual([...CODES].sort())
    expect(readFileSync('src/canvas-store.ts', 'utf8')).toContain("setLabel(name: string, label: unknown): { ok: true } | { ok: false; code: 'read-only' | 'no-team' | 'label'; error: string }")
    expect(new Set([...CODES, 'some-future-code'].map(adminRefusalNext)).size).toBe(CODES.length + 1)
    for (const code of CODES) expect(adminRefusalNext(code)).not.toMatch(/dshod_|\/Users\/|C:\\/)
  })

  it('join of an id no session of this host has: 404 (this reply never had ok)', async () => {
    expect(await mount().call('/__dsh_a2a/join', { id: 'session-none' })).toEqual({ status: 404, body: { code: 'join-session', error: 'no session with that id on this host', next: adminRefusalNext('join-session') } })
  })

  it('join that cannot persist joined.json: 503 join-failed and sessionNodes does not mount the node', async () => {
    const liveRoots = new Map([['session-a', { id: 'session-a' }]])
    const sessionNodes = new Map()
    const mountSessionNode = vi.fn((agent: { id: string }) => { sessionNodes.set(agent.id, agent) })
    const face = mount({
      liveRoots,
      sessionNodes,
      mountSessionNode,
      joinedSessions: { has: () => false, add: () => { throw new Error('EACCES: read-only') }, remove: () => {} },
    })
    expect(await face.call('/__dsh_a2a/join', { id: 'session-a' })).toEqual({ status: 503, body: refusal('join-failed', 'Error: EACCES: read-only') })
    expect(mountSessionNode).not.toHaveBeenCalled()
    expect(sessionNodes.has('session-a')).toBe(false)
  })

  it('leave that cannot revoke: 503, the thrown text, and the session stays joined', async () => {
    const face = mount({ revokeCanvasMember: () => { throw new Error('disk full') } })
    expect(await face.call('/__dsh_a2a/leave', { id: 'session-a' })).toEqual({ status: 503, body: refusal('leave-failed', 'Error: disk full') })
    expect(face.left).not.toHaveBeenCalled()
  })

  it('leave that cannot persist joined.json: 503 leave-failed and sessionNodes keeps the mounted node', async () => {
    const sessionNodes = new Map([['session-a', { id: 'session-a' }]])
    const face = mount({
      sessionNodes,
      joinedSessions: { has: () => true, add: () => {}, remove: () => { throw new Error('EACCES: read-only') } },
    })
    expect(await face.call('/__dsh_a2a/leave', { id: 'session-a' })).toEqual({ status: 503, body: refusal('leave-failed', 'Error: EACCES: read-only') })
    expect(sessionNodes.has('session-a')).toBe(true)
  })

  it('a leave that works carries neither code nor next', async () => {
    expect(await mount().call('/__dsh_a2a/leave', { id: 'session-a' })).toEqual({ status: 200, body: { id: 'session-a' } })
  })

  it('canvas-layout: a bad document and an unknown action, both still 200, nothing stored', async () => {
    const face = mount()
    expect(await face.call('/__dsh_a2a/canvas-layout', { action: 'save', layout: { version: 2 } })).toEqual({ status: 200, body: refusal('layout-document', 'payload is not a version-1 layout document') })
    expect(await face.call('/__dsh_a2a/canvas-layout', { action: 'wipe' })).toEqual({ status: 200, body: refusal('layout-action', 'unknown action') })
    expect(face.layoutStore.get()).toBeFalsy()
  })

  it('a stored layout and a read carry neither code nor next', async () => {
    const face = mount()
    const saved = await face.call('/__dsh_a2a/canvas-layout', { action: 'save', layout: { version: 1, viewport: { x: 0, y: 0, scale: 1 }, nodes: {}, frames: {} } })
    expect(saved.body).toMatchObject({ ok: true })
    for (const reply of [saved, await face.call('/__dsh_a2a/canvas-layout', undefined, 'GET'), await face.call('/__dsh_a2a/canvas-layout', { action: 'reset' })]) {
      expect(reply.body).not.toHaveProperty('next')
      expect(reply.body).not.toHaveProperty('code')
    }
  })

  const fleet = '/__dsh_a2a/fleet-canvas-op'
  const peer = 'http://peer.test'
  const relay = (over: Record<string, unknown> = {}) => mount({
    peerStore: { list: () => [peer] },
    peerFetch: async () => new Response('{"ok":true,"removed":false}', { status: 200 }),
    originClaimHeaders: () => ({}),
    cachedCardFetch: async () => {},
    ...over,
  })

  it('fleet-canvas-op: bad input and an untracked peer, nothing sent', async () => {
    const peerFetch = vi.fn()
    const face = relay({ peerFetch })
    for (const body of [{}, { peer: 'ftp://x', op: 'create' }, { peer, op: 'rename', name: 'n' }, { peer, op: 'remove' }])
      expect(await face.call(fleet, body), JSON.stringify(body)).toEqual({ status: 200, body: refusal('fleet-input', 'peer (http url), op (create | add-member | remove-member | remove), and name are required') })
    expect(await face.call(fleet, { peer: 'http://other.test', op: 'remove', name: 'n' })).toEqual({ status: 200, body: refusal('fleet-peer-untracked', 'peer http://other.test is not tracked — regulate tracked peers only') })
    expect(peerFetch).not.toHaveBeenCalled()
  })

  it('fleet-canvas-op: a member that cannot be written keeps its error and is not sent', async () => {
    const peerFetch = vi.fn()
    const face = relay({ peerFetch, canvasMemberForWrite: async () => ({ ok: false, error: 'member is ambiguous' }) })
    expect(await face.call(fleet, { peer, op: 'add-member', name: 'n', id: 'x/1' })).toEqual({ status: 200, body: refusal('fleet-member', 'member is ambiguous') })
    expect(peerFetch).not.toHaveBeenCalled()
  })

  it('fleet-canvas-op: a peer that answers badly or not at all', async () => {
    const send = { peer, op: 'remove', name: 'n' }
    expect(await relay({ peerFetch: async () => new Response('no', { status: 502 }) }).call(fleet, send))
      .toEqual({ status: 200, body: { ...refusal('fleet-peer-http', 'peer http://peer.test answered HTTP 502 — fleet canvas operation failed'), status: 502 } })
    expect(await relay({ peerFetch: async () => new Response('<html>', { status: 200 }) }).call(fleet, send))
      .toEqual({ status: 200, body: refusal('fleet-peer-not-json', 'peer http://peer.test answered HTTP 200 without JSON — it likely runs a build without the fleet canvas-op face (pre gh#41); upgrade it, or regulate its teams on that host directly') })
    expect(await relay({ peerFetch: async () => { throw new Error('timed out') } }).call(fleet, send))
      .toEqual({ status: 200, body: refusal('fleet-failed', 'fleet op failed: timed out') })
  })

  it('fleet-canvas-op: the peer\'s own reply is passed through untouched', async () => {
    expect(await relay().call(fleet, { peer, op: 'remove', name: 'n' })).toEqual({ status: 200, body: { ok: true, removed: false } })
    expect(await relay({ peerFetch: async () => new Response('{"ok":false,"error":"theirs"}', { status: 200 }) }).call(fleet, { peer, op: 'remove', name: 'n' })).toEqual({ status: 200, body: { ok: false, error: 'theirs' } })
  })

  it('fleet-canvas-op: that the peer\'s card cannot be read again afterwards is a line in the log', async () => {
    const warned: string[] = [], logger = { warn: (text: string, ...args: unknown[]) => { warned.push(format(text, ...args)) } }
    expect(await relay({ logger, cachedCardFetch: async () => { throw new Error('no file left') } }).call(fleet, { peer, op: 'remove', name: 'n' })).toEqual({ status: 200, body: { ok: true, removed: false } })
    await vi.waitFor(() => { expect(warned).toEqual([expect.stringMatching(/^a2a: reading the card of http:\/\/peer\.test again failed: Error: no file left\n +at /)]) })
  })

  const canvas = '/__dsh_a2a/canvas'
  const store = () => new CanvasStore(join(mkdtempSync(join(tmpdir(), 'admin-canvas-')), 'canvas-teams.json'))

  it('canvas: create refusals keep their error and team list, still 200, nothing created', async () => {
    const canvasStore = store()
    const face = mount({ canvasStore })
    expect(await face.call(canvas, { action: 'create', name: 'a/b' })).toEqual({ status: 200, body: { ...refusal('canvas-name', 'invalid, roster-reserved name or team cap reached'), created: false } })
    expect((await face.call(canvas, { action: 'create', name: 'one' })).body).toEqual({ ok: true, name: 'one', created: true, teams: ['one'] })
    expect(await face.call(canvas, { action: 'create', name: 'one', requireNew: true }))
      .toEqual({ status: 200, body: { ...refusal('canvas-exists', 'a canvas team named one already exists: pick another name'), created: false, teams: ['one'] } })
    expect(canvasStore.list()).toEqual(['one'])
  })

  it('canvas: what the create step says about names is what the store does', () => {
    const canvasStore = store()
    for (const bad of ['', 'x'.repeat(41), 'a/b', '123', 'a@0123abcd']) expect(canvasStore.create(bad), bad).toBeUndefined()
    expect(canvasStore.create('x'.repeat(40))).toBe('x'.repeat(40))
    for (let i = 1; i < 64; i += 1) expect(canvasStore.create(`team-${i}`)).toBe(`team-${i}`)
    expect(canvasStore.create('one-more')).toBeUndefined()
    for (const said of ['1 to 40', 'without "/"', 'not all digits', '@ and 8 hex digits', 'roster', '64 canvas teams']) expect(adminRefusalNext('canvas-name')).toContain(said)
  })

  it('canvas: cli-home-options without such a member, and a home lookup that fails', async () => {
    const cliHomeOptions = vi.fn(async () => { throw new Error('peer down') })
    const none = mount({ canvasStore: { onChange: () => () => {}, membersOf: () => [] }, cliHomeOptions })
    expect(await none.call(canvas, { action: 'cli-home-options', name: 'one', id: 'agent/0123456789abcdef' }))
      .toEqual({ status: 200, body: refusal('canvas-cli-member', 'an existing canvas CLI member is required') })
    expect(cliHomeOptions).not.toHaveBeenCalled()
    const member = mount({ canvasStore: { onChange: () => () => {}, membersOf: () => ['agent/0123456789abcdef'] }, cliHomeOptions })
    expect(await member.call(canvas, { action: 'cli-home-options', name: 'one', id: 'agent/0123456789abcdef' }))
      .toEqual({ status: 200, body: refusal('canvas-home-lookup', 'fresh home card lookup failed') })
    expect(cliHomeOptions).toHaveBeenCalledTimes(1)
  })

  it('canvas: remove-member without name or id, a removal that throws (503), an unknown action and an unexpected failure (503)', async () => {
    const revokeCanvasMember = vi.fn(() => { throw new Error('disk full') })
    const face = mount({ canvasStore: store(), revokeCanvasMember })
    for (const body of [{ action: 'remove-member', id: 'session-a' }, { action: 'remove-member', name: 'one' }])
      expect(await face.call(canvas, body), JSON.stringify(body)).toEqual({ status: 200, body: refusal('canvas-member-input', 'name and id are required') })
    expect(revokeCanvasMember).not.toHaveBeenCalled()
    expect(await face.call(canvas, { action: 'remove-member', name: 'one', id: 'session-a' })).toEqual({ status: 503, body: refusal('canvas-remove-failed', 'Error: disk full') })
    expect(await face.call(canvas, { action: 'wipe' })).toEqual({ status: 200, body: refusal('canvas-action', 'unknown action') })
    // A root action on a host without the root-team face is unknown there, as the step says.
    expect(await face.call(canvas, { action: 'set-root', name: 'one' })).toEqual({ status: 200, body: refusal('canvas-action', 'unknown action') })
    const broken = mount({ canvasStore: { onChange: () => () => {}, list: () => { throw new Error('boom') } } })
    expect(await broken.call(canvas, { action: 'create', name: 'one' })).toEqual({ status: 503, body: refusal('canvas-failed', 'Error: boom') })
  })

  const handed = (code: string, extra: Record<string, unknown>) => ({ ok: false, code, next: adminRefusalNext(code), ...extra })
  const lines = { info: () => {}, warn: () => {}, error: () => {} }

  it('canvas: a confirm-member and a suspended-slot refusal keep their error and the store state', async () => {
    const canvasStore = store()
    canvasStore.create('one')
    const face = mount({ canvasStore, logger: lines, canvasMemberForWrite: async () => ({ ok: false, error: 'member is ambiguous' }) })
    expect(await face.call(canvas, { action: 'confirm-member', name: 'one', id: 'zone/aaaaaaaa', replacement: 'zone/aaaaaaaa' }))
      .toEqual({ status: 200, body: { ...handed('canvas-confirm', { error: 'member is ambiguous' }), ...canvasStore.state() } })
    // A superagent team's canvas asks of a confirmed member what it asks of an added one.
    const team = mount({ canvasStore, logger: lines, canvasMemberForWrite: async (ref: string) => ({ ok: true, member: `${ref}@0a1b2c3d`, ownerKey: 'key' }), teamCanvasRefusal: (name: string, member: string) => `${member} works for no team ${name}` })
    expect(await team.call(canvas, { action: 'confirm-member', name: 'one', id: 'zone/aaaaaaaa', replacement: 'zone/aaaaaaaa' }))
      .toEqual({ status: 200, body: { ...handed('canvas-confirm', { error: 'zone/aaaaaaaa@0a1b2c3d works for no team one' }), ...canvasStore.state() } })
    for (const action of ['restore-suspended', 'delete-suspended'])
      expect(await face.call(canvas, { action, name: 'one', id: 'zone/aaaaaaaa', revision: -1, expected: [] }), action)
        .toEqual({ status: 200, body: { ...handed('canvas-suspended', { error: 'canvas version, member slot or suspension records changed; refresh first' }), ...canvasStore.state() } })
  })

  it('canvas: add-member refused before the write, and a write the store does not take', async () => {
    const canvasStore = store()
    canvasStore.create('one')
    const deps = { canvasStore, logger: lines, cliHomeForAdd: async () => ({ ok: true }) }
    const refused = mount({ ...deps, canvasMemberForWrite: async () => ({ ok: false, error: 'select an existing linked seed/delegate owner' }) })
    expect(await refused.call(canvas, { action: 'add-member', name: 'one', id: 'zone/aaaaaaaa' }))
      .toEqual({ status: 200, body: handed('canvas-add-member', { error: 'select an existing linked seed/delegate owner' }) })
    const taking = mount({ ...deps, canvasMemberForWrite: async (ref: string) => ({ ok: true, member: ref }) })
    for (let i = 0; i < CANVAS_MEMBER_CAP; i += 1)
      expect((await taking.call(canvas, { action: 'add-member', name: 'one', id: `zone/${i.toString(16).padStart(8, '0')}` })).body, String(i)).toEqual(expect.not.objectContaining({ next: expect.anything() }))
    const full = await taking.call(canvas, { action: 'add-member', name: 'one', id: 'zone/ffffffff' })
    expect(full).toEqual({ status: 200, body: handed('canvas-add-unsaved', { teams: ['one'], members: canvasStore.membersOf('one') }) })
    expect(adminRefusalNext('canvas-add-unsaved')).toContain(`at most ${CANVAS_MEMBER_CAP}`)
  })

  it('canvas: a bare false from remove and remove-member stays bare of an error and gains the step; a removal carries neither', async () => {
    const canvasStore = store()
    canvasStore.create('one')
    const face = mount({ canvasStore, logger: lines })
    expect(await face.call(canvas, { action: 'remove', name: 'ghost' })).toEqual({ status: 200, body: handed('canvas-remove', { teams: ['one'] }) })
    expect(await face.call(canvas, { action: 'remove-member', name: 'one', id: 'zone/aaaaaaaa' }))
      .toEqual({ status: 200, body: handed('canvas-remove-member', { teams: ['one'], members: [] }) })
    expect(await face.call(canvas, { action: 'remove', name: 'one' })).toEqual({ status: 200, body: { ok: true, teams: [] } })
  })

  it('canvas: root actions keep their error, a remove-team of no child has none, and a success carries neither', async () => {
    const canvasStore = store()
    canvasStore.create('one')
    const face = mount({ canvasStore, logger: lines, canvasRoot: { store: canvasStore } })
    expect(await face.call(canvas, { action: 'set-root' })).toEqual({ status: 200, body: { ...handed('canvas-root', { error: 'name (the root canvas team) is required' }), ...canvasStore.state() } })
    expect((await face.call(canvas, { action: 'set-root', name: 'ghost', root: true })).body).toMatchObject(handed('canvas-root', { error: 'no canvas team ghost' }))
    const none = await face.call(canvas, { action: 'remove-team', name: 'one', team: 'zone/canvas/other@0123abcd' })
    expect(none.body).toMatchObject(handed('canvas-root', { roots: [], children: [] }))
    const ok = await face.call(canvas, { action: 'set-root', name: 'one', root: true })
    expect(ok.body).toMatchObject({ ok: true, roots: ['one'] })
    expect(ok.body).not.toHaveProperty('next')
    expect(ok.body).not.toHaveProperty('code')
  })

  it('cli-deposit: a refused publish carries the step; the unsigned admission query stays bare', async () => {
    const deposits = { deposit: () => ({ ok: false, error: 'card is not JSON' }), get: () => undefined, revoke: () => false, publishedSince: () => false }
    const face = mount({ cliDeposits: deposits })
    expect(await face.call('/__dsh_a2a/cli-deposit', { action: 'publish', card: 'x' })).toEqual({ status: 200, body: refusal('cli-publish', 'card is not JSON') })
    expect(await face.call('/__dsh_a2a/cli-deposit', { action: 'publish', card: JSON.stringify({ team: 'zone/0123456789abcdef' }) }))
      .toEqual({ status: 200, body: refusal('cli-publish', 'a CLI identity may not be named after this host\'s zone "zone" — choose another agent name') })
    expect(await face.call('/__dsh_a2a/cli-deposit', { action: 'admission', handle: 'a/0123456789abcdef', caller: 'b' })).toEqual({ status: 200, body: { ok: false } })
    expect(await face.call('/__dsh_a2a/cli-deposit', { action: 'revoke', handle: 'a/0123456789abcdef' }))
      .toEqual({ status: 200, body: refusal('cli-signature-required', 'cli-deposit revoke requires a handle signature — upgrade your a2a-net CLI') })
    expect(await face.call('/__dsh_a2a/cli-deposit', { action: 'inbox', handle: 'a/0123456789abcdef' }))
      .toEqual({ status: 200, body: refusal('cli-signature-required', 'cli-deposit inbox requires a handle signature — upgrade your a2a-net CLI') })
    expect(await face.call('/__dsh_a2a/cli-deposit', { action: 'revoke', handle: 'a/0123456789abcdef', ts: Date.now(), sig: 'bad-sig' }))
      .toEqual({ status: 200, body: refusal('cli-signature-invalid', 'cli-deposit revoke handle signature verification failed') })
  })
})
