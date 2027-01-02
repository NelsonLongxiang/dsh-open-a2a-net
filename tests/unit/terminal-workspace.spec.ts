/** The disk here is a host-local observer. No mount, file copies, credentials, or client-supplied proof. */
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { parseAction, type Action } from '../../src/terminal/protocol.ts'
import { TerminalService, type BashSession, type Principal, type TerminalDeps } from '../../src/terminal/service.ts'
import type { End } from '../../src/terminal/ledger.ts'
import { workspaceAccess, type TerminalWorkspaces, type WorkspaceEnd } from '../../src/terminal/workspace.ts'
import { initialDiskFolder, localPolicy, type Binding } from '../../src/terminal/settings.ts'
import { TerminalLedger } from '../../src/terminal/ledger.ts'

const team = 'fixture/canvas/handoff'
const A = 'alice/1111111111111111', B = 'bob/2222222222222222', C = 'carol/3333333333333333'
const notice = '接手的人能把这里的内容存成他自己的一版'
const work = 'a'.repeat(32)
const grant = { ok: true, work: 'h-' + 'b'.repeat(32), piece: 'held-' + 'c'.repeat(15), openedFrom: 'd'.repeat(66) }
const active: TerminalService[] = []
afterEach(async () => { for (const service of active.splice(0)) await service.dispose() })

function host(disk = true) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'workspace-1788-')))
  const ledger = join(folder, 'ledger.sqlite')
  const members = new Set([A, B, C])
  const available = new Set(members)
  const writers = new Set(members)
  const registry = new Map([...members].map(id => [id, 'private-fixture-key-' + id]))
  const binding: Binding = { agent: 'host', ...(disk ? { disk } : { root: folder }), lifetimeMs: 3600000, memoryMiB: 128 }
  let clock = 0, address = '', pairId = 'pair-one'
  let exit: (end: End) => void
  const bash = {
    online: (): boolean => true, async send() { return 'ok' }, async interrupt() {},
    async read() { return { text: 'unshared', totalLines: 1, lineBegin: 0, lineEnd: 1, truncated: false } },
    close: vi.fn(async (): Promise<End> => ({ reason: 'closed' })),
  } satisfies BashSession
  const deliveries: string[] = []
  const stopped = vi.fn<(event: WorkspaceEnd) => unknown>(event => {
    if (event.reason === 'closed' && event.current()) {
      deliveries.push(event.hand.handle)
      return { ...grant, privatePath: folder, extra: work }
    }
    return { ok: false, code: 'cleanup-unconfirmed' }
  })
  const release = vi.fn(), bindTerminal = vi.fn()
  const verify = vi.fn(async (_actor: Principal) => true)
  const attach = vi.fn(async (t: string, who: Principal, id: string) => {
    if (t !== team || id !== work || who.handle !== A) throw Error('private path')
    return { root: folder, notice, stopped, verify, release, bindTerminal }
  })
  const stopReceipt = vi.fn<TerminalWorkspaces['stopReceipt']>(async () => ({ ...grant, original: work }))
  const original = { attach, stopReceipt }
  let current: TerminalWorkspaces | undefined = original
  const warn = vi.fn()
  const deps: TerminalDeps = {
    ledger, idleClock: () => clock, ...workspaceAccess(() => current), warn,
    policy: () => ({ on: true, sandboxed: false, binding, trusted: writers, owner: C }),
    admits: (t, who) => t === team && members.has(who.handle) && registry.get(who.handle) === who.publicKey,
    present: (t, handle) => t === team && members.has(handle) && available.has(handle),
    open: async (_t, _binding, _folder, ended) => { exit = ended; return bash },
  }
  const make = () => { const s = new TerminalService(deps); active.push(s); return s }
  let service = make()
  const call = async (handle: string, act: Action['act'], args = {}) => {
    const who: Principal = { handle, publicKey: registry.get(handle)! }
    if (handle === B) who.via = { home: 'https://fixture.invalid', pairId }
    const action = parseAction({ act, requestId: randomUUID(), ...(act === 'start' ? { team, folder: '.', ...(disk && { work }) } : { address }), ...args })!
    const response = await service.request(who, action)
    if (act === 'start' && response.ok) address = String(response.address)
    return response
  }
  const nominated = async () => {
    expect(await call(A, 'start', { next: B })).toMatchObject({ ok: true })
    expect(await call(B, 'take', { epoch: 1 })).toMatchObject({ ok: true, hand: B, epoch: 2 })
  }
  return { call, nominated, stopped, deliveries, members, available, writers, registry, folder, ledger, bash, attach, stopReceipt, warn, release, bindTerminal, verify, deps, binding,
    address: () => address, holds: () => service.hosts('host'),
    advance: (ms: number) => { clock += ms }, replace: () => { current = { ...original } }, unlink: () => { current = undefined },
    changePair: () => { pairId = 'pair-two' }, events: () => stopped.mock.calls.map(([e]) => e),
    exit: (end: End) => exit(end), restart: async () => { await service.dispose(); active.splice(active.indexOf(service), 1); service = make() },
  }
}

describe('local workspace evidence from the terminal host', () => {
  it('warns the opener and binds only the resolved folder, original owner and team before the first input', async () => {
    const h = host()
    const result = await h.call(A, 'start', { next: B, text: 'sensitive fixture' })
    expect(result).toMatchObject({ ok: true, diskNotice: notice })
    expect(h.attach).toHaveBeenCalledWith(team, expect.objectContaining({ handle: A }), work)
    expect(h.bindTerminal).toHaveBeenCalledExactlyOnceWith(h.address())
    expect(h.release).not.toHaveBeenCalled()
    expect(await h.call(B, 'stop')).toMatchObject({ code: 'not-your-turn' })
    expect(h.events()).toEqual([])
    expect(await h.call(A, 'stop')).toMatchObject({ reason: 'closed' })
    expect(h.events()).toEqual([])
    expect(h.release).toHaveBeenCalledOnce()
    expect(h.deliveries).toEqual([])
    h.unlink()
    expect(await h.call(A, 'start')).toMatchObject({ code: 'not-found' })
  })

  it('delivers one named stop, scoped to that moment, not on read, replay, or restart', async () => {
    const h = host(), requestId = randomUUID()
    await h.nominated()
    await h.call(B, 'read')
    expect(h.events()).toEqual([])
    const reply = await h.call(B, 'stop', { requestId })
    expect(reply).toMatchObject({ ok: true, reason: 'closed', grant })
    const [event] = h.events()
    const actor = { handle: B, publicKey: h.registry.get(B), via: { home: 'https://fixture.invalid', pairId: 'pair-one' } }
    expect(event).toMatchObject({ reason: 'closed', leftovers: [], address: h.address(), work, opener: A, requestId,
      by: actor, hand: actor, epoch: 2, via: 'named', nominee: B })
    expect(event?.current()).toBe(false)
    expect(h.release).toHaveBeenCalledOnce()
    await h.call(B, 'stop', { requestId })
    await h.restart()
    expect(await h.call(B, 'stop', { requestId })).toMatchObject({ reason: 'closed', grant })
    expect(await h.call(B, 'read', { check: requestId })).toMatchObject({ grant, receipt: { act: 'stop', outcome: 'closed' } })
    expect(h.stopReceipt).toHaveBeenLastCalledWith(team, actor, { address: h.address(), requestId })
    expect(h.deliveries).toEqual([B])
    expect(h.stopped).toHaveBeenCalledTimes(1)
    const history = await h.call(A, 'ledger')
    for (const r of [history, await h.call(B, 'ledger'), await h.call(B, 'read'), await h.call(A, 'read', { check: requestId })]) {
      expect(JSON.stringify(r)).not.toContain(grant.work)
      expect(JSON.stringify(r)).not.toContain(work)
      expect(r).not.toHaveProperty('grant')
    }
    for (const token of [work, grant.work, grant.piece, grant.openedFrom]) expect(readFileSync(h.ledger).includes(token)).toBe(false)
    for (const raw of [JSON.stringify([reply, history]), readFileSync(h.ledger).toString('utf8')]) {
      for (const privateValue of ['handoff":', 'private-fixture-key-', 'pair-one', h.folder, work, 'privatePath']) expect(raw).not.toContain(privateValue)
    }
  })

  it('distinguishes actual timeout from early takeover after the old seat went offline', async () => {
    for (const [ms, granted] of [[599999, false], [600000, true]] as const) {
      const h = host()
      await h.call(A, 'start')
      h.available.delete(A)
      h.advance(ms)
      expect(await h.call(B, 'take', { epoch: 1 })).toMatchObject({ ok: true, epoch: 2 })
      await h.call(B, 'stop')
      expect(h.deliveries).toEqual(granted ? [B] : [])
      if (granted) expect(h.events()[0]).toMatchObject({ via: 'idle', idleMs: ms, requiredMs: 600000 })
      else expect(h.events()).toEqual([])
    }
  })

  it('requires the actual final taker to stop, even when another caller has the right to close', async () => {
    for (const other of [A, C]) {
      const h = host()
      await h.nominated()
      expect(await h.call(other, 'stop')).toMatchObject({ reason: 'closed' })
      expect(h.deliveries).toEqual([])
    }
    const h = host()
    await h.nominated()
    await h.call(C, 'take', { epoch: 2 })
    expect(await h.call(B, 'stop')).toMatchObject({ code: 'not-your-turn' })
    await h.call(C, 'stop')
    expect(h.deliveries).toEqual([])
  })

  it('keeps only the latest lawful transfer and never makes the opener a recipient', async () => {
    for (const next of [A, C]) {
      const h = host()
      await h.nominated()
      await h.call(B, 'type', { epoch: 2, seq: 1, text: 'true', next })
      expect(await h.call(next, 'take', { epoch: 2 })).toMatchObject({ epoch: 3 })
      await h.call(next, 'stop')
      expect(h.deliveries).toEqual(next === A ? [] : [C])
      if (next === C) expect(h.events()[0]).toMatchObject({ hand: { handle: C }, epoch: 3, via: 'named', nominee: C })
    }
  })

  it.each(['work', 'key', 'pair', 'trust', 'removed', 'removed-during-close', 'work-during-close'])(
    'refuses a stale handoff after %s changes', async change => {
      const h = host()
      await h.nominated()
      if (change === 'work') h.replace()
      if (change === 'key') h.registry.set(B, 'different')
      if (change === 'pair') h.changePair()
      if (change === 'trust') h.writers.delete(B)
      if (change === 'removed') h.members.delete(B)
      if (change.endsWith('-during-close')) h.bash.close.mockImplementationOnce(async () => {
        if (change.startsWith('work')) h.replace()
        else h.members.delete(B)
        return { reason: 'closed' }
      })
      const result = await h.call(B, 'stop')
      if (change.startsWith('removed')) expect(result).toMatchObject({ code: 'not-found' })
      else expect(result).toMatchObject({ ok: true })
      expect(h.deliveries).toEqual([])
      expect(h.events()).toEqual([])
    })

  it('reports uncertain cleanup without an offer or any terminal output', async () => {
    const h = host()
    await h.nominated()
    h.bash.close.mockResolvedValueOnce({ reason: 'cleanup-unconfirmed', leftovers: [{ pid: 10, name: 'left' }] })
    expect(await h.call(B, 'stop')).toMatchObject({ ok: false, code: 'cleanup-unconfirmed', next: expect.stringContaining('终端还没停干净') })
    expect(h.events()[0]).toMatchObject({ address: h.address(), reason: 'cleanup-unconfirmed', leftovers: [{ pid: 10, name: 'left' }] })
    expect(h.events()[0]?.current()).toBe(false)
    expect(h.release).not.toHaveBeenCalled()
    expect(h.deliveries).toEqual([])
  })

  it.each(['stop', 'shell-exit', 'cleanup-unconfirmed'] as const)(
    'keeps the workspace pinned through %s retries, then releases it exactly once without a grant', async trigger => {
      const h = host()
      await h.nominated()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        let online = true
        h.bash.online = () => online
        h.bash.close.mockRejectedValueOnce(Error()).mockResolvedValueOnce({
          reason: 'closed', leftovers: [{ pid: 12, name: 'child' }],
        }).mockImplementationOnce(async () => {
          online = false
          return { reason: 'closed' }
        })
        if (trigger === 'stop') expect(await h.call(B, 'stop')).toMatchObject({ code: 'cleanup-unconfirmed' })
        else h.exit({ reason: trigger })
        expect(await h.call(B, 'read')).toMatchObject({ running: false, reason: 'cleanup-unconfirmed' })
        await vi.advanceTimersByTimeAsync(2999)
        expect(h.bash.close).toHaveBeenCalledOnce()
        expect(h.release).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
        expect(h.bash.close).toHaveBeenCalledTimes(2)
        expect(h.release).not.toHaveBeenCalled()
        expect(h.holds()).toBe(true)
        await vi.advanceTimersByTimeAsync(3000)
        expect(h.bash.close).toHaveBeenCalledTimes(3)
        expect(h.holds()).toBe(false)
        expect(h.release).toHaveBeenCalledOnce()
        expect(await h.call(B, 'read')).toMatchObject({ running: false, reason: trigger === 'shell-exit' ? 'shell-exit' : 'closed' })
        await vi.advanceTimersByTimeAsync(9000)
        expect(h.events().map(e => e.reason)).toEqual(trigger === 'stop' ? ['cleanup-unconfirmed'] : [])
        expect(h.deliveries).toEqual([])
        expect(h.release).toHaveBeenCalledOnce()
        expect(vi.getTimerCount()).toBe(0)
      } finally { vi.useRealTimers() }
    })

  it('releases on the first confirmed close after missing monitor samples without issuing a grant', async () => {
    const h = host()
    await h.nominated()
    h.bash.close.mockImplementationOnce(async () => {
      h.bash.online = () => false
      return { reason: 'closed' }
    })
    h.exit({ reason: 'cleanup-unconfirmed' })
    expect(await h.call(B, 'read')).toMatchObject({ running: false, reason: 'closed' })
    expect(h.release).toHaveBeenCalledOnce()
    expect(h.events()).toEqual([])
    expect(h.deliveries).toEqual([])
  })

  it.each([{ exitCode: 125 }, { leftovers: [{ pid: 12, name: 'child' }] }])(
    'does not discard an explicit supervisor failure %j when the backend has disappeared', async evidence => {
      const h = host()
      await h.nominated()
      h.bash.close.mockImplementationOnce(async () => {
        h.bash.online = () => false
        return { reason: 'closed' }
      })
      h.exit({ reason: 'cleanup-unconfirmed', ...evidence })
      expect(await h.call(B, 'read')).toMatchObject({ running: false, reason: 'cleanup-unconfirmed' })
      expect(h.release).not.toHaveBeenCalled()
      expect(h.events()).toEqual([])
      expect(h.deliveries).toEqual([])
    })

  it.each(['deadline', 'memory'] as const)('pins through %s cleanup attempts, releases once and never hands work to the last writer', async reason => {
    const h = host()
    await h.nominated()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      h.bash.close.mockRejectedValueOnce(Error()).mockResolvedValueOnce({ reason: 'cleanup-unconfirmed' })
      h.exit({ reason })
      await vi.advanceTimersByTimeAsync(3000)
      expect(h.bash.close).toHaveBeenCalledTimes(2)
      expect(h.release).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(3000)
      expect(h.release).toHaveBeenCalledOnce()
      expect(h.deliveries).toEqual([])
      expect(h.events()).toHaveLength(0)
    } finally { vi.useRealTimers() }
  })

  it('a signed cleanup retry cannot turn an automatic timeout into a personal stop', async () => {
    const h = host()
    await h.nominated()
    h.bash.close.mockRejectedValueOnce(Error())
    h.exit({ reason: 'deadline' })
    expect(await h.call(B, 'read')).toMatchObject({ reason: 'cleanup-unconfirmed' })
    expect(await h.call(B, 'stop')).toMatchObject({ ok: true })
    expect(h.release).toHaveBeenCalledOnce()
    expect(h.events()).toEqual([])
    expect(h.deliveries).toEqual([])
  })

  it('never issues a transfer when the session exits or its host unloads independently', async () => {
    for (const end of ['shell-exit', 'memory', 'deadline', 'host-gone', 'closed'] as const) {
      const h = host()
      await h.nominated()
      h.exit({ reason: end })
      await h.call(B, 'stop')
      expect(h.deliveries).toEqual([])
    }
  })

  it('allows rechecking while the disk pins its copy and waits for the host callback before acknowledging stop', async () => {
    const h = host()
    await h.nominated()
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    h.stopped.mockImplementationOnce(async event => {
      expect(event.current()).toBe(true)
      expect(h.release).not.toHaveBeenCalled()
      const book = new TerminalLedger(h.ledger)
      try { expect(book.receipt(h.address(), B, event.requestId)).toMatchObject({ act: 'stop', outcome: 'closed' }) }
      finally { book.close() }
      entered.resolve()
      await release.promise
      if (event.current()) h.deliveries.push(event.hand.handle)
    })
    let replied = false
    const stopping = h.call(B, 'stop').finally(() => { replied = true })
    await entered.promise
    expect(replied).toBe(false)
    h.members.delete(B)
    release.resolve()
    expect(await stopping).toMatchObject({ code: 'not-found' })
    expect(h.deliveries).toEqual([])
    expect(h.warn).not.toHaveBeenCalled()
  })

  it('cannot supply the work or handoff over the wire, or attach a work after opening', async () => {
    const h = host(false)
    expect(await h.call(A, 'start', { work })).toMatchObject({ code: 'bad-folder' })
    const result = await h.call(A, 'start', { next: B })
    expect(result).toMatchObject({ ok: true, notice: '这里没有隔离' })
    const address = result.ok && result.address
    for (const extra of [{ work }, { clean: true }, { handoff: B }, { folder: h.folder }, { by: B }, { grant }, { via: 'named' }]) {
      expect(parseAction({ act: 'stop', address, requestId: randomUUID(), ...extra })).toBeUndefined()
    }
    expect(parseAction({ act: 'start', team, folder: '.', requestId: randomUUID(), work: 'old' })).toBeUndefined()
    await h.call(B, 'take', { epoch: 1 })
    await h.call(B, 'stop')
    expect(h.events()).toEqual([])
  })

  it('does not treat a conflicting close result with survivors as clean', async () => {
    const h = host()
    await h.nominated()
    h.bash.close.mockResolvedValueOnce({ reason: 'closed', leftovers: [{ pid: 12, name: 'child' }] })
    const result = await h.call(B, 'stop')
    expect(result).toMatchObject({ ok: false, code: 'cleanup-unconfirmed' })
    expect(h.events()[0]).toMatchObject({ reason: 'cleanup-unconfirmed' })
    expect(h.deliveries).toEqual([])
  })

  it('does not turn the right to retry an uncertain close into a grant on the old request', async () => {
    const h = host(), requestId = randomUUID()
    await h.nominated()
    h.bash.close.mockRejectedValueOnce(Error('private'))
    expect(await h.call(B, 'stop', { requestId })).toMatchObject({ code: 'cleanup-unconfirmed' })
    expect(await h.call(B, 'stop', { requestId })).toMatchObject({ code: 'conflict' })
    expect(h.deliveries).toEqual([])
    expect(await h.call(B, 'stop')).toMatchObject({ reason: 'closed' })
    expect(h.deliveries).toEqual([B])
    expect(h.events().map(e => e.reason)).toEqual(['cleanup-unconfirmed', 'closed'])
    expect(await h.call(B, 'read', { check: requestId })).not.toHaveProperty('grant')
    expect(h.stopReceipt).not.toHaveBeenCalled()
    expect(h.release).toHaveBeenCalledOnce()
  })

  it('cannot use the grant after a synchronous callback, even from a queued microtask', async () => {
    const h = host()
    await h.nominated()
    let leaked: boolean | undefined
    h.stopped.mockImplementationOnce(event => {
      queueMicrotask(() => { leaked = event.current() })
    })
    await h.call(B, 'stop')
    expect(leaked).toBe(false)
  })

  it('does not transfer on an exit status observed during an explicit stop', async () => {
    const h = host()
    await h.nominated()
    h.bash.close.mockResolvedValueOnce({ reason: 'shell-exit', exitCode: 0 })
    expect(await h.call(B, 'stop')).toMatchObject({ reason: 'shell-exit' })
    expect(h.events()).toEqual([])
    expect(h.release).toHaveBeenCalledOnce()
    expect(h.deliveries).toEqual([])
  })

  it('does not turn the previous nomination into a disk grant by replaying a successful take', async () => {
    const h = host(), requestId = randomUUID()
    await h.call(A, 'start', { next: B })
    await h.call(B, 'take', { epoch: 1, requestId })
    await h.call(C, 'take', { epoch: 2 })
    await h.call(B, 'take', { epoch: 1, requestId })
    expect(await h.call(C, 'stop')).toMatchObject({ reason: 'closed' })
    expect(h.deliveries).toEqual([])
  })

  it('isolates an unavailable disk after confirmed terminal shutdown', async () => {
    const h = host()
    await h.nominated()
    h.stopped.mockRejectedValueOnce(Error('private path'))
    const result = await h.call(B, 'stop')
    expect(result).toMatchObject({ ok: true, reason: 'closed' })
    expect(h.warn).toHaveBeenCalledTimes(1)
    expect(JSON.stringify([result, h.warn.mock.calls])).not.toContain('private path')
    expect(h.deliveries).toEqual([])
  })
})

describe('explicit disk binding, stop evidence and private receipts', () => {
  it('replays the same live start without rebinding and rejects any change of work ID', async () => {
    const h = host(), requestId = randomUUID()
    const start = await h.call(A, 'start', { requestId })
    expect(await h.call(A, 'start', { requestId })).toEqual(start)
    expect(await h.call(A, 'start', { requestId, work: '9'.repeat(32) })).toMatchObject({ code: 'conflict' })
    expect(h.attach).toHaveBeenCalledOnce()
    expect(h.bindTerminal).toHaveBeenCalledOnce()
    expect(h.release).not.toHaveBeenCalled()
  })

  it.each(['notice', 'stopped', 'bindTerminal'])('rejects an incomplete disk provider without %s before opening', async field => {
    const h = host()
    const real = h.attach.getMockImplementation()!
    h.attach.mockImplementationOnce(async (...args) => Object.assign(await real(...args), { [field]: undefined }))
    const open = vi.spyOn(h.deps, 'open')
    expect(await h.call(A, 'start')).toMatchObject({ code: 'not-found' })
    expect(open).not.toHaveBeenCalled()
    expect(h.release).toHaveBeenCalledOnce()
  })

  it('retains an acquired work when DSH cannot confirm cleanup of a failed start', async () => {
    const h = host(), requestId = randomUUID()
    const { TerminalOpenFailure } = await import('../../src/terminal/service.ts')
    const leftovers = [{ pid: 22, name: 'writer' }]
    const open = vi.spyOn(h.deps, 'open').mockRejectedValueOnce(new TerminalOpenFailure({ reason: 'cleanup-unconfirmed', leftovers }))
    expect(await h.call(A, 'start', { requestId })).toMatchObject({ code: 'cleanup-unconfirmed', leftovers })
    expect(await h.call(A, 'start', { requestId })).toMatchObject({ code: 'cleanup-unconfirmed' })
    expect(h.attach).toHaveBeenCalledOnce()
    expect(open).toHaveBeenCalledOnce()
    expect(h.release).not.toHaveBeenCalled()
  })

  it('requires exactly one authority for the initial folder', async () => {
    const h = host()
    const config = join(h.folder, 'test-policy.json')
    const policy = (entry: object) => {
      writeFileSync(config, JSON.stringify({ on: true, teams: { [team]: { agent: 'host', trusted: [A], ...entry } } }))
      return localPolicy(config, team)
    }
    expect(policy({ disk: true })).toMatchObject({ on: true, binding: { disk: true } })
    expect(policy({ root: h.folder })).toMatchObject({ on: true, binding: { root: h.folder } })
    for (const entry of [{ disk: true, root: h.folder }, { disk: false }, { disk: 'yes' }, {}]) expect(policy(entry).on).toBe(false)
    expect(await h.call(A, 'start', { work: undefined })).toMatchObject({ code: 'bad-folder' })
    expect(await h.call(A, 'start', { work: 'e'.repeat(32) })).toMatchObject({ code: 'not-found' })
    expect(h.bindTerminal).not.toHaveBeenCalled()
    expect(h.holds()).toBe(false)
    expect(h.release).not.toHaveBeenCalled()
  })

  it('defaults to the validated lease only, never another member or the host root', async () => {
    const h = host()
    const open = vi.spyOn(h.deps, 'open')
    const missing = await h.call(A, 'start', { work: undefined })
    expect(missing).toMatchObject({ code: 'bad-folder', next: expect.stringMatching(/disk open/) })
    expect(h.attach).not.toHaveBeenCalled()
    const foreign = await h.call(C, 'start', { folder: undefined, text: 'never' })
    const stale = await h.call(A, 'start', { folder: undefined, work: 'e'.repeat(32), text: 'never' })
    expect(foreign).toMatchObject({ code: 'not-found' })
    expect(stale).toEqual(foreign)
    expect(open).not.toHaveBeenCalled()
    expect(await h.call(A, 'start', { folder: undefined })).toMatchObject({ running: true })
    expect(open).toHaveBeenCalledOnce()
    expect(open.mock.calls[0]?.[2]).toBe(h.folder)
  })

  it('allows only a relative folder of the acquired lease and rejects aliases before opening', async () => {
    const h = host()
    const sub = join(h.folder, '草稿')
    mkdirSync(sub)
    symlinkSync(sub, join(h.folder, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
    expect(initialDiskFolder(h.folder, '草稿')).toBe(sub)
    const paths = [h.folder, sub, '/', 'C:/files', 'D:files', '\\\\machine\\drive', '../草稿', '..\\files', '.', 'link', 'link/child',
      '草稿/..', '草稿/../草稿', '草稿/.', '草稿/', '草稿:secret', 'NUL', 'nul.txt', 'COM1', 'missing', 'ledger.sqlite']
    for (const path of paths.filter(p => p !== '.')) {
      expect(initialDiskFolder(h.folder, path), path).toBeUndefined()
      expect(await h.call(A, 'start', { folder: path }), path).toMatchObject({ code: 'bad-folder' })
    }
    expect(h.release).toHaveBeenCalledTimes(paths.length - 1)
    expect(h.bindTerminal).not.toHaveBeenCalled()
    const open = vi.spyOn(h.deps, 'open')
    expect(await h.call(A, 'start', { folder: '草稿' })).toMatchObject({ running: true, diskNotice: notice })
    expect(open.mock.calls[0]?.[2]).toBe(sub)
  })

  it('keeps the holder awake during attachment and drops a changed policy before spawn', async () => {
    const h = host()
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
    const get = h.attach.getMockImplementation()!
    h.attach.mockImplementationOnce(async (...args) => { entered.resolve(); await resume.promise; return get(...args) })
    const open = vi.spyOn(h.deps, 'open')
    const pending = h.call(A, 'start')
    await entered.promise
    expect(h.holds()).toBe(true)
    h.binding.disk = false
    resume.resolve()
    expect(await pending).toMatchObject({ code: 'unavailable' })
    expect(h.holds()).toBe(false)
    expect(open).not.toHaveBeenCalled()
    expect(h.release).toHaveBeenCalledOnce()
  })

  it.each([true, false])('bind failure closes Bash and releases only when cleanup is confirmed (%s)', async clean => {
    const h = host()
    h.bindTerminal.mockImplementationOnce(() => { throw Error('private path') })
    if (!clean) h.bash.close.mockRejectedValueOnce(Error())
    const send = vi.spyOn(h.bash, 'send')
    expect(await h.call(A, 'start', { text: 'never' })).toMatchObject(clean
      ? { code: 'unavailable' } : { code: 'cleanup-unconfirmed', next: '终端还没停干净' })
    expect(h.bash.close).toHaveBeenCalledOnce()
    expect(send).not.toHaveBeenCalled()
    expect(h.release).toHaveBeenCalledTimes(clean ? 1 : 0)
    expect(h.stopped).not.toHaveBeenCalled()
  })

  it('rechecks the work during take and before every new send, while allowing cleanup', async () => {
    const h = host()
    await h.call(A, 'start', { next: B })
    h.verify.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    expect(await h.call(B, 'take', { epoch: 1 })).toMatchObject({ code: 'unavailable' })
    expect(await h.call(B, 'read')).toMatchObject({ hand: A, epoch: 1 })
    const send = vi.spyOn(h.bash, 'send')
    h.verify.mockImplementationOnce(async () => { h.writers.delete(A); return true })
    expect(await h.call(A, 'type', { epoch: 1, seq: 1, text: 'never' })).toMatchObject({ code: 'not-trusted' })
    expect(send).not.toHaveBeenCalled()
    expect(await h.call(A, 'stop')).toMatchObject({ reason: 'closed' })
    expect(h.release).toHaveBeenCalledOnce()
  })

  it('uses the monotonic whole milliseconds and actual limit from the winning take', async () => {
    const h = host()
    const base = h.deps.policy
    let limit = 3789
    h.deps.policy = team => ({ ...base(team), handIdleMs: limit })
    await h.call(A, 'start')
    h.advance(3788.99)
    expect(await h.call(B, 'take', { epoch: 1 })).toMatchObject({ code: 'not-your-turn' })
    h.advance(0.5)
    expect(await h.call(B, 'take', { epoch: 1 })).toMatchObject({ hand: B })
    limit = 9000
    expect(await h.call(B, 'stop')).toMatchObject({ grant })
    expect(h.events()[0]).toMatchObject({ via: 'idle', idleMs: 3789, requiredMs: 3789 })
    expect(h.events()[0]).not.toHaveProperty('nominee')
  })

  it.each(['key', 'pair', 'trust', 'not-signer', 'other-id', 'address'] as const)(
    'refuses receipt lookup without the original signer, request and address after restart (%s)', async change => {
      const h = host(), requestId = randomUUID()
      await h.nominated()
      expect(await h.call(B, 'stop', { requestId })).toMatchObject({ grant })
      await h.restart()
      if (change === 'key') h.registry.set(B, 'changed')
      if (change === 'pair') h.changePair()
      if (change === 'trust') h.writers.delete(B)
      if (change === 'address') {
        await h.call(A, 'start')
        await h.call(A, 'stop')
      }
      const result = await h.call(change === 'not-signer' ? C : B, 'read', { check: change === 'other-id' ? randomUUID() : requestId })
      expect(result).not.toHaveProperty('grant')
      expect(h.stopReceipt).not.toHaveBeenCalled()
      expect(h.stopped).toHaveBeenCalledOnce()
    })

  it.each(['quota', 'oversize'] as const)('reports a clean stop and only the safe %s refusal', async code => {
    const h = host()
    await h.nominated()
    h.stopped.mockReturnValueOnce({ ok: false, code, path: h.folder, work, note: 'private' })
    const result = await h.call(B, 'stop', { requestId: randomUUID() })
    expect(result).toMatchObject({ reason: 'closed' })
    expect(result.ok && result.grant).toEqual({ ok: false, code })
    expect(h.release).toHaveBeenCalledOnce()
    expect(h.stopped).toHaveBeenCalledOnce()
  })

  it('keeps an uncertain callback distinct from a clean terminal and recovers only the original answer', async () => {
    const h = host(), requestId = randomUUID()
    await h.nominated()
    h.stopped.mockRejectedValueOnce(Error('response lost after capture'))
    expect(await h.call(B, 'stop', { requestId })).toMatchObject({ reason: 'closed', grant: { ok: false, code: 'unresolved' } })
    expect(h.release).toHaveBeenCalledOnce()
    await h.restart()
    const after = await h.call(B, 'read', { check: requestId })
    expect(after.ok && after.grant).toEqual(grant)
    expect(h.stopped).toHaveBeenCalledOnce()
    expect(h.bash.close).toHaveBeenCalledOnce()
    expect(h.stopReceipt).toHaveBeenCalledOnce()
  })

  it('checks membership after a suspended receipt and never returns raw disk fields or errors', async () => {
    const h = host(), requestId = randomUUID()
    await h.nominated()
    h.stopped.mockReturnValueOnce({ ok: true, ...{ work, piece: grant.piece, openedFrom: grant.openedFrom }, path: h.folder })
    const result = await h.call(B, 'stop', { requestId })
    expect(result).toMatchObject({ reason: 'closed', grant: { ok: false, code: 'unresolved' } })
    expect(JSON.stringify(result)).not.toContain(work)
    h.stopReceipt.mockResolvedValueOnce({ ok: false, code: 'not-found', path: h.folder })
    const denied = await h.call(B, 'read', { check: requestId })
    expect(denied).not.toHaveProperty('grant')
    expect(denied).toMatchObject({ grantError: 'not-found' })
    h.stopReceipt.mockResolvedValueOnce({ ok: false, code: 'not-found' })
    expect(await h.call(B, 'stop', { requestId })).not.toHaveProperty('grant')
    h.stopReceipt.mockImplementationOnce(async () => { h.members.delete(B); return grant })
    expect(await h.call(B, 'read', { check: requestId })).toMatchObject({ ok: false, code: 'not-found' })
    expect(h.stopped).toHaveBeenCalledOnce()
  })
})
