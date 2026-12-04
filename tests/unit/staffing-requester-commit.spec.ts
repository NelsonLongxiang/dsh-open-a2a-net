// @vitest-environment node
/** #856 review: approval follows the exact team canvas through asynchronous home checks and rollback. Synthetic local stores only. */
import { mkdtempSync } from '../temp-dirs.ts'
import { readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { CanvasStore } from '../../src/canvas-store.ts'
import { linkCanvasRequester } from '../../src/canvas-root.ts'
import { createStaffing } from '../../src/superagent/host/staffing-wiring.ts'
import type { StaffingExecutor, StaffingOpInput } from '../../src/superagent/host/staffing.ts'

const CANVAS = 'approved-team'
const A = 'synthetic-a/0123456789abcdef'
const B = 'synthetic-b/fedcba9876543210'
const HOME = 'https://home.example'
const OLD_HOME = 'https://original.example'
type Home = { ok: true; home?: string } | { ok: false; error: string }
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'requester-commit-'))
  const canvasPath = join(dir, 'canvas.json'), path = join(dir, 'staffing.json')
  const store = new CanvasStore(canvasPath)
  store.create(CANVAS)
  const team = { settings: { canvas: CANVAS } }, replacement = { settings: { canvas: CANVAS } }
  const owner = { current: team as typeof team | undefined }
  let checkHome: (handle: string, home?: unknown) => Promise<Home> = async (_h, home) => ({ ok: true, home: typeof home === 'string' ? home : HOME })
  const pin = vi.fn((h: string, home?: unknown) => checkHome(h, home))
  const wiring = {
    path, canvasStore: store,
    teams: {
      get: (id: string) => id === '' ? team : id === 'other-team' ? replacement : undefined,
      ofCanvas: (name: string) => name === CANVAS ? owner.current : undefined,
      idOf: (host: unknown) => host === team ? '' : host === replacement ? 'other-team' : undefined,
    } as never,
    canvasNameReserved: () => false, sessionValid: () => false, presetOf: () => undefined,
    memberForWrite: async (member: string) => ({ ok: true as const, member }),
    cliHomeForAdd: pin, cliDeposited: () => false,
    teamCanvasRefusal: () => undefined, revokeCanvasMember: () => false,
    logger: { info: () => {}, warn: () => {} },
  }
  const build = () => createStaffing(wiring)
  const mutate = (mode: string) => {
    if (mode === 'unbound') owner.current = undefined
    if (mode === 'reassigned') owner.current = replacement
    if (mode === 'missing') store.remove(CANVAS)
  }
  return { executor: build(), build, store, path, canvasPath, pin, mutate, home: (fn: typeof checkHome) => { checkHome = fn } }
}
const request = (x: StaffingExecutor, ops: readonly StaffingOpInput[]) =>
  x.submit({ id: 'approved', source: 'owner-local', by: { session: 'session-builder' }, ops })
const op = (operation: 'add' | 'remove', handle = A): StaffingOpInput => ({ op: operation === 'add' ? 'canvas.requester.add' : 'canvas.requester.remove', params: { canvas: CANVAS, handle } })
const message = (mode: string) => mode === 'missing' ? 'no longer exists' : mode === 'reassigned' ? 'approved team' : 'superagent'

describe('#856 final requester write approval', () => {
  it.each(['add', 'remove'] as const)('retains the approved team across reload and refuses reassignment before %s', async operation => {
    const w = fixture()
    if (operation === 'remove') w.store.addRequester(CANVAS, A, HOME)
    await request(w.executor, [op(operation)])
    expect(w.executor.get('approved')?.requesterTargets).toEqual({ [CANVAS]: 'primary' })
    const restored = w.build()
    w.mutate('reassigned')
    await restored.agree('approved', 'owner')
    expect(restored.get('approved')).toMatchObject({ state: 'failed', steps: [{ state: 'failed', error: expect.stringContaining('approved team') }] })
    expect(w.pin).not.toHaveBeenCalled()
    expect(w.store.requestersOf(CANVAS)).toEqual(operation === 'remove' ? [A] : [])
  })

  it.each(['unbound', 'reassigned', 'missing', 'stable'])('checks %s target immediately after home resolution, before addRequester', async mode => {
    const w = fixture(), waiting = deferred<Home>(), entered = deferred<void>()
    w.home(async () => { entered.resolve(); return waiting.promise })
    await request(w.executor, [op('add')])
    const write = vi.spyOn(w.store, 'addRequester')
    const applying = w.executor.agree('approved', 'owner')
    await entered.promise
    w.mutate(mode)
    waiting.resolve({ ok: true, home: HOME })
    await applying
    const entry = w.executor.get('approved')!
    if (mode === 'stable') {
      expect(entry.state).toBe('done')
      expect(write).toHaveBeenCalledOnce()
      expect(w.store.requestersOf(CANVAS)).toEqual([A])
    } else {
      expect(entry.state).toBe('failed')
      expect(entry.steps[0]!.error).toContain(message(mode))
      expect(write).not.toHaveBeenCalled()
      expect(new CanvasStore(w.canvasPath).requestersOf(CANVAS)).toEqual([])
      expect(w.store.cliHomeOf(A)).toBeUndefined()
    }
  })

  it.each(['unbound', 'reassigned', 'missing', 'stable'])('rechecks %s target during asynchronous removal undo and records its actual outcome', async mode => {
    const w = fixture(), waiting = deferred<Home>(), entered = deferred<void>()
    w.store.addRequester(CANVAS, A, OLD_HOME)
    w.home(async (handle, home) => {
      if (handle === B) return { ok: false, error: 'synthetic later-step refusal' }
      expect(home).toBe(OLD_HOME)
      entered.resolve()
      return waiting.promise
    })
    await request(w.executor, [op('remove'), op('add', B)])
    const write = vi.spyOn(w.store, 'addRequester')
    const applying = w.executor.agree('approved', 'owner')
    await entered.promise
    expect(w.store.requestersOf(CANVAS)).toEqual([])
    w.mutate(mode)
    waiting.resolve({ ok: true, home: OLD_HOME })
    await applying
    const persisted = w.build().get('approved')!
    if (mode === 'stable') {
      expect(persisted.state).toBe('failed')
      expect(persisted.steps.map(s => s.state)).toEqual(['undone', 'failed'])
      expect(write).toHaveBeenCalledOnce()
      expect(new CanvasStore(w.canvasPath).cliHomeOf(A)).toBe(OLD_HOME)
    } else {
      expect(persisted.state).toBe('partial')
      expect(persisted.steps.map(s => s.state)).toEqual(['undo-failed', 'failed'])
      expect(persisted.steps[0]!.error).toContain(message(mode))
      expect(write).not.toHaveBeenCalled()
      expect(new CanvasStore(w.canvasPath).requestersOf(CANVAS)).toEqual([])
      expect(w.store.cliHomeOf(A)).toBeUndefined()
    }
  })

  it('also refuses removal undo after the canvas belongs to a different team', async () => {
    const w = fixture()
    w.home(async handle => {
      if (handle === B) { w.mutate('reassigned'); return { ok: false, error: 'synthetic later-step refusal' } }
      return { ok: true, home: HOME }
    })
    await request(w.executor, [op('add'), op('add', B)])
    const remove = vi.spyOn(w.store, 'removeRequester')
    await w.executor.agree('approved', 'owner')
    expect(w.build().get('approved')).toMatchObject({ state: 'partial', steps: [{ state: 'undo-failed', error: expect.stringContaining('approved team') }, { state: 'failed' }] })
    expect(remove).not.toHaveBeenCalled()
    expect(w.store.requestersOf(CANVAS)).toEqual([A])
  })

  it('a missing commit guard fails closed even for an untyped caller', async () => {
    const w = fixture()
    const out = await linkCanvasRequester({ store: w.store, deposited: () => false, pinHome: w.pin }, CANVAS, A, HOME)
    expect(out).toMatchObject({ ok: false, error: expect.stringContaining('target check is required') })
    expect(w.pin).not.toHaveBeenCalled()
    expect(w.store.requestersOf(CANVAS)).toEqual([])
  })

  it('legacy pending proposals without a recorded target require a fresh proposal', async () => {
    const w = fixture()
    await request(w.executor, [op('add')])
    const saved = JSON.parse(readFileSync(w.path, 'utf8')) as { entries: Array<{ requesterTargets?: unknown }> }
    delete saved.entries[0]!.requesterTargets
    writeFileSync(w.path, JSON.stringify(saved))
    const restored = w.build()
    await restored.agree('approved', 'owner')
    expect(restored.get('approved')?.reason).toContain('no recorded approved team: propose afresh')
    expect(w.pin).not.toHaveBeenCalled()
    expect(w.store.requestersOf(CANVAS)).toEqual([])
  })
})
