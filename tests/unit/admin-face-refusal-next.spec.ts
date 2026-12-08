// @vitest-environment node
/** #282 S1 (R2a): join, leave, roster-op and canvas-layout refusals carry a code and one next step; status and error unchanged. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { adminRefusalNext, registerAdminFaces } from '../../src/faces/admin.ts'
import { LayoutStore } from '../../src/layout-store.ts'

type Handler = (req: unknown, res: unknown) => void
const CODES = ['join-session', 'leave-failed', 'roster-method', 'roster-unavailable', 'layout-document', 'layout-action']

function mount(over: Record<string, unknown> = {}) {
  const routes = new Map<string, Handler>()
  const layoutStore = new LayoutStore(join(mkdtempSync(join(tmpdir(), 'admin-face-')), 'canvas-layout.json'))
  const dropped = vi.fn()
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
    teamMemberships: { dropSession: dropped },
    canvasStore: { onChange: () => () => {}, hasTeam: () => false },
    peerStore: { list: () => [] },
    cardCache: new Map(),
    layoutStore,
    ownerAllowlist: [],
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
  return { call, layoutStore, dropped, left }
}
const refusal = (code: string, error: string) => ({ ok: false, code, error, next: adminRefusalNext(code) })

describe('#282 S1 admin refusals (R2a) carry one next step', () => {
  it('the mapper and the face name the same codes, each with its own step', () => {
    const source = readFileSync('src/faces/admin.ts', 'utf8')
    const mapper = source.slice(source.indexOf('export function adminRefusalNext'))
    const cases = [...mapper.matchAll(/case '([a-z-]+)':/g)].map(m => m[1]!)
    const sites = [...source.matchAll(/code: '([a-z-]+)', error: [^\n]*?next: adminRefusalNext\('([a-z-]+)'\)/g)]
    for (const site of sites) expect(site[2]).toBe(site[1])
    expect(cases).toEqual(CODES)
    expect(sites.map(m => m[1]!).sort()).toEqual([...CODES].sort())
    expect(new Set([...CODES, 'some-future-code'].map(adminRefusalNext)).size).toBe(CODES.length + 1)
    for (const code of CODES) expect(adminRefusalNext(code)).not.toMatch(/dshod_|\/Users\/|C:\\/)
  })

  it('join of a session that is not live: 404, same error text (this reply never had ok)', async () => {
    expect(await mount().call('/__dsh_a2a/join', { id: 'session-none' })).toEqual({ status: 404, body: { code: 'join-session', error: 'no live session with that id', next: adminRefusalNext('join-session') } })
  })

  it('leave that cannot revoke: 503, the thrown text, and the session stays joined', async () => {
    const face = mount({ revokeCanvasMember: () => { throw new Error('disk full') } })
    expect(await face.call('/__dsh_a2a/leave', { id: 'session-a' })).toEqual({ status: 503, body: refusal('leave-failed', 'Error: disk full') })
    expect(face.left).not.toHaveBeenCalled()
    expect(face.dropped).not.toHaveBeenCalled()
  })

  it('a leave that works carries neither code nor next', async () => {
    expect(await mount().call('/__dsh_a2a/leave', { id: 'session-a' })).toEqual({ status: 200, body: { id: 'session-a' } })
  })

  it('roster-op: a wrong method and an unexpected failure, both still 200', async () => {
    expect(await mount().call('/__dsh_a2a/roster-op', undefined, 'GET')).toEqual({ status: 200, body: refusal('roster-method', 'POST required') })
    // A body whose every read throws makes the operation fail unexpectedly.
    const broken = mount({ readJsonBody: (_req: unknown, _res: unknown, use: (body: unknown) => void) => { use(new Proxy({}, { get: () => { throw new Error('boom') } })) } })
    expect(await broken.call('/__dsh_a2a/roster-op', {})).toEqual({ status: 200, body: refusal('roster-unavailable', 'roster operation unavailable') })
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
})
