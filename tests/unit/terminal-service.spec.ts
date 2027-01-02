import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { addressOf, parseAction, teamOf, terminalRefusalNext, type Action } from '../../src/terminal/protocol.ts'
import { TerminalOpenFailure, TerminalService, type BashSession, type TerminalDeps } from '../../src/terminal/service.ts'
import { initialFolder, localPolicy } from '../../src/terminal/settings.ts'
import { ProcessFamily } from '../../src/terminal/processes.ts'
import type { End } from '../../src/terminal/ledger.ts'

const A = 'claude/1111111111111111', B = 'codex/2222222222222222', C = 'reader/3333333333333333', X = 'outsider/4444444444444444'
const team = 'dsh/canvas/接力'
const running: TerminalService[] = []
afterEach(async () => { for (const s of running.splice(0)) await s.dispose() })

function setup() {
  let elapsed = 0
  const dir = mkdtempSync(join(tmpdir(), 'shared-terminal-'))
  const config = join(dir, 'shared-terminals.json')
  const root = join(dir, 'disk')
  mkdirSync(root)
  const ledger = join(dir, 'audit.sqlite')
  const roster = new Set([A, B, C])
  const online = new Set(roster)
  const save = (on = true, trusted = [A, B], handIdleMs?: unknown) => writeFileSync(config, JSON.stringify({
    on, handIdleMs, teams: { [team]: { agent: 'dsh-1', root, trusted } },
  }))
  const screen = { text: 'private_output_1788', totalLines: 1, lineBegin: 0, lineEnd: 1, truncated: false }
  const bash = {
    send: vi.fn(async (_text: string, _submit: boolean) => 'inferred_idle'),
    read: vi.fn(async (_offset: number, _count: number) => screen),
    interrupt: vi.fn(async () => {}),
    close: vi.fn(async (): Promise<End> => ({ reason: 'closed' })),
    online: vi.fn(() => true),
  } satisfies BashSession
  let exited: (end: End) => void
  const open = vi.fn<TerminalDeps['open']>(async (_team, _binding, _folder, ended) => { exited = ended; return bash })
  const make = () => {
    const service = new TerminalService({
      ledger, idleClock: () => elapsed, policy: t => localPolicy(config, t),
      admits: (t, who) => team === t && who.publicKey === who.handle && roster.has(who.handle) && online.has(who.handle),
      present: (t, handle) => team === t && roster.has(handle) && online.has(handle), open,
    })
    running.push(service)
    return service
  }
  let service = make()
  let address = ''
  const call = async (actor: string, act: Action['act'], args: Record<string, unknown> = {}) => {
    const a = parseAction({ act, requestId: randomUUID(), ...(act === 'start' ? { team, folder: '.' } : { address }), ...args })
    expect(a).toBeDefined()
    return service.request({ handle: actor, publicKey: actor }, a!)
  }
  const start = async (extra = {}) => {
    save()
    const opened = await call(A, 'start', extra)
    expect(opened).toMatchObject({ ok: true, notice: '这里没有隔离', epoch: 1, hand: A, nextSeq: 1 })
    address = String((opened as { address: string }).address)
    return opened
  }
  return { roster, online, save, start, call, ledger, config, root, screen, bash, open, dir,
    advance: (ms: number) => { elapsed += ms },
    hosts: (id = 'dsh-1') => service.hosts(id),
    address: () => address, exit: (end: End) => exited(end),
    restart: async () => { await service.dispose(); running.splice(running.indexOf(service), 1); service = make() },
  }
}

describe('terminal runtime and handoff boundaries', () => {
  it('holds exactly its own member through opening and closing and releases on failure', async () => {
    const f = setup(), began = Promise.withResolvers<void>(), open = Promise.withResolvers<BashSession>()
    const closing = Promise.withResolvers<void>(), closed = Promise.withResolvers<End>()
    f.open.mockImplementationOnce(async () => { began.resolve(); return open.promise })
    const started = f.start()
    await began.promise
    expect(f.hosts()).toBe(true)
    expect(f.hosts('unrelated')).toBe(false)
    open.resolve(f.bash)
    await started
    f.bash.close.mockImplementationOnce(async () => { closing.resolve(); return closed.promise })
    const stop = f.call(A, 'stop')
    await closing.promise
    expect(f.hosts()).toBe(true)
    closed.resolve({ reason: 'closed' })
    await stop
    expect(f.hosts()).toBe(false)
    f.open.mockRejectedValueOnce(Error('could not spawn'))
    expect(await f.call(A, 'start')).toMatchObject({ code: 'unavailable' })
    expect(f.hosts()).toBe(false)
  })

  it('holds the member until its last terminal closes and limits the host to eight', async () => {
    const f = setup()
    for (let i = 0; i < 8; i++) await f.start()
    expect(await f.call(A, 'start')).toMatchObject({ code: 'busy' })
    expect(f.open).toHaveBeenCalledTimes(8)
    expect(await f.call(A, 'stop')).toMatchObject({ reason: 'closed' })
    expect(f.hosts()).toBe(true)
    await f.start()
    expect(f.open).toHaveBeenCalledTimes(9)
  })

  it('reports incomplete startup cleanup, even on replay, without exposing a backend exception', async () => {
    const f = setup(), requestId = randomUUID()
    f.save()
    const leftovers = [{ pid: 44, name: 'worker' }]
    f.open.mockRejectedValueOnce(new TerminalOpenFailure({ reason: 'cleanup-unconfirmed', leftovers }))
    expect(await f.call(A, 'start', { requestId })).toMatchObject({ ok: false, code: 'cleanup-unconfirmed', leftovers })
    expect(await f.call(A, 'start', { requestId })).toMatchObject({ code: 'cleanup-unconfirmed' })
    expect(f.open).toHaveBeenCalledTimes(1)
    f.bash.online.mockReturnValueOnce(false)
    f.bash.close.mockRejectedValueOnce(Error('private error'))
    const result = await f.call(A, 'start')
    expect(result).toMatchObject({ code: 'cleanup-unconfirmed' })
    expect(JSON.stringify(result)).not.toContain('private error')
  })

  it.each(['deadline', 'memory'] as const)('retries %s cleanup without a caller and releases the member only after confirmation', async reason => {
    const f = setup()
    await f.start()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      f.bash.close.mockRejectedValueOnce(Error('busy')).mockResolvedValueOnce({ reason: 'cleanup-unconfirmed' })
      f.exit({ reason, exitCode: 17 })
      expect(await f.call(B, 'read')).toMatchObject({ reason: 'cleanup-unconfirmed', running: false })
      expect(await f.call(A, 'type', { epoch: 1, seq: 1, text: 'no' })).toMatchObject({ code: 'over' })
      await vi.advanceTimersByTimeAsync(2999)
      expect(f.bash.close).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(f.bash.close).toHaveBeenCalledTimes(2)
      expect(f.hosts()).toBe(true)
      await vi.advanceTimersByTimeAsync(3000)
      expect(f.hosts()).toBe(false)
      expect(await f.call(B, 'read')).toMatchObject({ reason, exitCode: 17, screen: f.screen })
      await vi.advanceTimersByTimeAsync(9000)
      expect(f.bash.close).toHaveBeenCalledTimes(3)
      expect(f.bash.read).toHaveBeenCalledTimes(1)
      expect(f.bash.send).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })

  it.each(['stop', 'shell-exit', 'cleanup-unconfirmed'] as const)('retries a failed close after %s until DSH lets go', async trigger => {
    const f = setup()
    await f.start()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      f.bash.close.mockResolvedValueOnce({ reason: 'cleanup-unconfirmed' }).mockImplementationOnce(async () => {
        f.bash.online.mockReturnValue(false)
        return { reason: 'closed' }
      })
      if (trigger === 'stop') expect(await f.call(A, 'stop')).toMatchObject({ code: 'cleanup-unconfirmed' })
      else f.exit({ reason: trigger }) // The monitor reports cleanup-unconfirmed after three failed checks.
      expect(await f.call(B, 'read')).toMatchObject({ reason: 'cleanup-unconfirmed', running: false })
      await vi.advanceTimersByTimeAsync(2999)
      expect(f.bash.close).toHaveBeenCalledTimes(1)
      expect(f.hosts()).toBe(true)
      await vi.advanceTimersByTimeAsync(1)
      expect(f.bash.close).toHaveBeenCalledTimes(2)
      expect(f.hosts()).toBe(false)
      await vi.advanceTimersByTimeAsync(9000)
      expect(f.bash.close).toHaveBeenCalledTimes(2)
      expect(f.bash.read).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })

  it.each(['stop', 'dispose', 'released'])('cancels automatic cleanup after %s', async action => {
    const f = setup()
    await f.start()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      f.bash.close.mockResolvedValue({ reason: 'cleanup-unconfirmed' })
      if (action === 'released') f.bash.online.mockReturnValue(false)
      f.exit({ reason: 'deadline' })
      expect(await f.call(B, 'read')).toMatchObject({ reason: 'cleanup-unconfirmed' })
      if (action === 'stop') {
        f.bash.close.mockResolvedValueOnce({ reason: 'closed' })
        expect(await f.call(A, 'stop')).toMatchObject({ reason: 'closed' })
      } else if (action === 'dispose') await f.restart()
      expect(vi.getTimerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(9000)
      expect(f.bash.close).toHaveBeenCalledTimes(action === 'released' ? 1 : 2)
      expect(f.hosts()).toBe(false)
    } finally { vi.useRealTimers() }
  })

  it('makes failed cleanup take precedence over a deadline; retrying stop needs a fresh UUID', async () => {
    const f = setup()
    await f.start()
    const requestId = randomUUID()
    const failed = { reason: 'cleanup-unconfirmed' as const, leftovers: [{ pid: 45, name: 'worker' }] }
    f.bash.close.mockResolvedValueOnce(failed).mockResolvedValueOnce(failed)
    f.exit({ reason: 'deadline', exitCode: 124 })
    expect(await f.call(B, 'read')).toMatchObject({ running: false, ...failed })
    expect(await f.call(A, 'stop', { requestId })).toMatchObject({ code: 'cleanup-unconfirmed' })
    expect(await f.call(A, 'stop', { requestId })).toMatchObject({ code: 'conflict' })
    expect(f.hosts()).toBe(true)
    expect(await f.call(A, 'stop')).toMatchObject({ reason: 'closed' })
    expect(f.hosts()).toBe(false)
  })

  it('rechecks the roster before returning a takeover preview or changing the hand', async () => {
    const f = setup()
    await f.start({ next: B })
    f.bash.read.mockImplementationOnce(async () => { f.roster.delete(B); return f.screen })
    expect(await f.call(B, 'take', { epoch: 1 })).toEqual({ ok: false, code: 'not-found', next: terminalRefusalNext('not-found') })
    expect(await f.call(A, 'read')).toMatchObject({ hand: A, epoch: 1 })
  })

  it('replays keys without extending the lease and drops an unused nomination after takeover', async () => {
    const f = setup()
    await f.start({ next: C })
    f.save(true, [A, B, C])
    const keys = { requestId: randomUUID(), epoch: 1, seq: 1, text: 'one', next: C }
    expect(await f.call(A, 'type', keys)).toMatchObject({ ok: true })
    f.advance(599_999)
    expect(await f.call(A, 'type', keys)).toMatchObject({ ok: true })
    expect(f.bash.send).toHaveBeenCalledTimes(1)
    f.advance(1)
    expect(await f.call(B, 'take', { epoch: 1 })).toMatchObject({ epoch: 2, hand: B })
    expect(await f.call(C, 'take', { epoch: 2 })).toMatchObject({ code: 'not-your-turn' })
  })
})

describe('host admission and idempotency', () => {
  it('does nothing until opted in and refuses a malformed policy, an outsider, an untrusted writer or a folder escape', async () => {
    const f = setup()
    expect(await f.call(A, 'start')).toMatchObject({ code: 'off' })
    writeFileSync(f.config, '{')
    expect(await f.call(A, 'start')).toMatchObject({ code: 'off' })
    writeFileSync(f.config, JSON.stringify({ on: true, teams: { [team]: { on: 'false', agent: 'dsh-1', root: f.root, trusted: [A] } } }))
    expect(await f.call(A, 'start')).toMatchObject({ code: 'off' })
    f.save()
    expect(await f.call(X, 'start')).toMatchObject({ code: 'not-found' })
    expect(await f.call(C, 'start')).toMatchObject({ code: 'not-trusted' })
    expect(existsSync(f.ledger)).toBe(false)
    expect(await f.call(A, 'start', { folder: '..' })).toMatchObject({ code: 'bad-folder' })
    symlinkSync(f.dir, join(f.root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
    expect(initialFolder(f.root, 'escape')).toBeUndefined()
    expect(f.open).not.toHaveBeenCalled()
  })

  it('opens once, returns before initial input settles and orders the next request behind it', async () => {
    const f = setup()
    const gate = Promise.withResolvers<string>()
    f.bash.send.mockReturnValueOnce(gate.promise)
    const requestId = randomUUID()
    const opened = await f.start({ requestId, text: 'first' })
    expect(await f.call(A, 'start', { requestId, text: 'first' })).toEqual(opened)
    expect(f.open).toHaveBeenCalledTimes(1)
    const read = f.call(B, 'read', { offset: 4, count: 3 })
    await Promise.resolve()
    expect(f.bash.read).not.toHaveBeenCalled()
    gate.resolve('timeout')
    expect(await read).toMatchObject({ running: true, initial: 'sent', wait: 'timeout' })
    expect(f.bash.read).toHaveBeenCalledWith(4, 3)
  })

  it('serializes duplicate and gapped keys, nominations, hand changes and delayed retries', async () => {
    const f = setup()
    await f.start()
    const key = { epoch: 1, seq: 1, text: '工作', next: B, submit: false }
    expect(await f.call(B, 'take', { epoch: 1 })).toMatchObject({ code: 'not-your-turn' })
    expect(await f.call(A, 'type', { ...key, seq: 2 })).toMatchObject({ code: 'gap' })
    const [a, b] = await Promise.all([f.call(A, 'type', key), f.call(A, 'type', key)])
    expect(a).toEqual(b)
    expect(a).toMatchObject({ seq: 1, nextSeq: 2, next: B })
    expect(await f.call(A, 'type', { ...key, text: '别的' })).toMatchObject({ code: 'conflict' })
    expect(f.bash.send).toHaveBeenCalledTimes(1)
    expect(f.bash.send).toHaveBeenCalledWith('工作', false)
    expect(await f.call(B, 'take', { epoch: 1 })).toMatchObject({ epoch: 2, nextSeq: 1 })
    expect(await f.call(A, 'type', key)).toMatchObject({ code: 'not-your-turn' })
    expect(await f.call(B, 'type', key)).toMatchObject({ code: 'stale-hand' })
    expect(await f.call(B, 'type', { epoch: 2, seq: 1, interrupt: true })).toMatchObject({ outcome: 'interrupted' })
    expect(f.bash.interrupt).toHaveBeenCalledTimes(1)
    expect(await f.call(A, 'take', { epoch: 2 })).toMatchObject({ epoch: 3 })
    expect(await f.call(A, 'type', key)).toMatchObject({ code: 'stale-hand' })
  })

  it('requires a trusted current member even after the hand disappears, and allows read and stop after opt-out', async () => {
    const f = setup()
    await f.start()
    f.online.delete(A)
    expect(await f.call(C, 'take', { epoch: 1 })).toMatchObject({ code: 'not-trusted' })
    expect(await f.call(B, 'take', { epoch: 1 })).toMatchObject({ hand: B })
    f.save(true, [A])
    expect(await f.call(B, 'type', { epoch: 2, seq: 1, text: 'denied' })).toMatchObject({ code: 'not-trusted' })
    f.save(false)
    expect(await f.call(B, 'type', { epoch: 2, seq: 1, text: 'denied' })).toMatchObject({ code: 'off' })
    expect(await f.call(C, 'stop')).toMatchObject({ code: 'not-your-turn' })
    expect(await f.call(C, 'read')).toMatchObject({ screen: f.screen })
    expect(await f.call(B, 'stop')).toMatchObject({ running: false, reason: 'closed' })
    expect(await f.call(B, 'read')).toMatchObject({ running: false, screen: f.screen })
    expect(f.bash.send).not.toHaveBeenCalled()
    expect(f.bash.close).toHaveBeenCalledTimes(1)
  })

  it('rechecks membership after queueing and before returning output', async () => {
    const f = setup()
    await f.start()
    const gate = Promise.withResolvers<typeof f.screen>()
    f.bash.read.mockReturnValueOnce(gate.promise)
    const first = f.call(A, 'read')
    await vi.waitFor(() => expect(f.bash.read).toHaveBeenCalled())
    const pending = f.call(A, 'type', { epoch: 1, seq: 1, text: 'no' })
    f.roster.delete(A)
    gate.resolve(f.screen)
    for (const answer of await Promise.all([first, pending])) expect(answer).toMatchObject({ code: 'not-found' })
    expect(f.bash.send).not.toHaveBeenCalled()
  })
})

describe('idle keyboard handoff', () => {
  it('allows a trusted hand at exactly ten minutes with the old deposit intact, once and without input', async () => {
    const f = setup()
    await f.start()
    await f.call(A, 'type', { epoch: 1, seq: 1, text: 'long job' })
    f.advance(599_000)
    expect(await f.call(B, 'take', { epoch: 1 })).toMatchObject({ code: 'not-your-turn' })
    expect(f.bash.read).not.toHaveBeenCalled()
    expect(await f.call(C, 'read')).toMatchObject({ hand: A, screen: f.screen })
    f.advance(999)
    expect(await f.call(B, 'take', { epoch: 1 })).toMatchObject({ code: 'not-your-turn' })
    f.advance(1)
    expect(f.online.has(A)).toBe(true)
    expect(await f.call(X, 'take', { epoch: 1 })).toMatchObject({ code: 'not-found' })
    expect(await f.call(C, 'take', { epoch: 1 })).toMatchObject({ code: 'not-trusted' })
    const requestId = randomUUID()
    const result = await f.call(B, 'take', { epoch: 1, requestId })
    expect(result).toMatchObject({ ok: true, hand: B, epoch: 2, nextSeq: 1, screen: f.screen, running: true, takenAt: expect.any(Number) })
    const { takenAt } = result as { takenAt: number }
    expect(f.bash.read).toHaveBeenLastCalledWith(0, 40)
    expect(await f.call(B, 'take', { epoch: 1, requestId })).toMatchObject({ hand: B, epoch: 2, takenAt })
    const returned = await f.call(A, 'type', { epoch: 1, seq: 2, text: 'must not arrive' })
    expect(returned).toMatchObject({ code: 'not-your-turn', hand: B, takenAt })
    expect(returned.next).toContain(B)
    expect(returned.next).toContain(new Date(takenAt).toISOString())
    expect(f.bash.send).toHaveBeenCalledTimes(1)
    expect(f.bash.interrupt).not.toHaveBeenCalled()
    expect(f.bash.close).not.toHaveBeenCalled()
    expect(f.open).toHaveBeenCalledTimes(1)
    await f.restart()
    const { entries } = await f.call(A, 'ledger') as { entries: { outcome: string }[] }
    expect(entries.filter(e => e.outcome === 'taken')).toMatchObject([
      { act: 'take', actor: B, fromHand: A, toHand: B, at: takenAt, epoch: 2 },
    ])
    expect(readFileSync(f.ledger).includes(f.screen.text)).toBe(false)
  })

  it('renews only this hand on this terminal while it watches a long command', async () => {
    const f = setup()
    await f.start()
    const idle = f.address()
    await f.start()
    for (let i = 0; i < 3; i++) {
      f.advance(590_000)
      expect(await f.call(A, 'read')).toMatchObject({ hand: A, running: true })
      f.advance(10_000)
      expect(await f.call(B, 'take', { epoch: 1 })).toMatchObject({ code: 'not-your-turn' })
    }
    expect(await f.call(B, 'take', { address: idle, epoch: 1 })).toMatchObject({ hand: B })
    f.advance(590_000)
    expect(await f.call(B, 'take', { epoch: 1 })).toMatchObject({ hand: B })
  })

  it('renews on input and explicit audit, ignores stale input, replayed reads and other members', async () => {
    const f = setup()
    await f.start()
    const requestId = randomUUID()
    await f.call(A, 'read', { requestId })
    f.advance(590_000)
    await f.call(A, 'type', { epoch: 1, seq: 1, text: 'work' })
    f.advance(10_000)
    expect(await f.call(B, 'take', { epoch: 1 })).toMatchObject({ code: 'not-your-turn' })
    f.advance(580_000)
    await f.call(A, 'ledger')
    f.advance(10_000)
    expect(await f.call(B, 'take', { epoch: 1 })).toMatchObject({ code: 'not-your-turn' })
    f.advance(589_999)
    expect(await f.call(A, 'type', { epoch: 2, seq: 2, text: 'stale' })).toMatchObject({ code: 'stale-hand' })
    await f.call(A, 'read', { requestId })
    await f.call(B, 'ledger')
    f.advance(1)
    expect(await f.call(B, 'take', { epoch: 1 })).toMatchObject({ hand: B })
  })

  it('honours live host settings and serializes two simultaneous takers, starting a fresh interval', async () => {
    const f = setup()
    await f.start()
    f.advance(30_000)
    for (const invalid of [0, -1, 1.5, '30000', null]) {
      f.save(true, [A, B], invalid)
      expect(await f.call(B, 'take', { epoch: 1 })).toMatchObject({ code: 'off' })
    }
    f.save(true, [A, B, C], 30_000)
    const [first, second] = await Promise.all([f.call(B, 'take', { epoch: 1 }), f.call(C, 'take', { epoch: 1 })])
    expect(first).toMatchObject({ hand: B, epoch: 2 })
    expect(second).toMatchObject({ code: 'not-your-turn' })
    f.advance(29_999)
    expect(await f.call(C, 'take', { epoch: 2 })).toMatchObject({ code: 'not-your-turn' })
    f.advance(1)
    expect(await f.call(C, 'take', { epoch: 2 })).toMatchObject({ hand: C, epoch: 3 })
  })

  it('keeps the original hand if the screen cannot be read or trust is withdrawn during preview', async () => {
    const f = setup()
    await f.start()
    f.advance(600_000)
    f.bash.read.mockRejectedValueOnce(Error('no screen'))
    expect(await f.call(B, 'take', { epoch: 1 })).toMatchObject({ code: 'unavailable' })
    f.bash.read.mockImplementationOnce(async () => { f.save(true, [A]); return f.screen })
    const result = await f.call(B, 'take', { epoch: 1 })
    expect(result).toMatchObject({ code: 'not-trusted' })
    expect(result).not.toHaveProperty('screen')
    expect(await f.call(A, 'read')).toMatchObject({ epoch: 1, hand: A })
    expect(f.bash.interrupt).not.toHaveBeenCalled()
    expect(f.bash.close).not.toHaveBeenCalled()
  })
})

describe('resuming a shared screen', () => {
  it('follows a half written line and older pages in order without duplicating the boundary', async () => {
    const f = setup()
    let history = 'first\n进度 1'
    f.bash.read.mockImplementation(async (offset, count) => {
      const lines = history.split('\n'), end = lines.length - offset
      const slice = lines.slice(Math.max(0, end - count), end)
      return { text: slice.join('\n'), totalLines: lines.length, lineBegin: offset, lineEnd: offset + slice.length, truncated: false }
    })
    await f.start({ next: B })
    const read = async (after?: string) => {
      const reply = await f.call(B, 'read', { after, count: 2 })
      expect(reply.ok).toBe(true)
      return (reply as { screen: { text: string; cursor: string; more?: boolean; gap?: boolean } }).screen
    }
    const first = await read()
    expect(first.cursor).toEqual(expect.any(String))
    expect((await read(first.cursor)).text).toBe('')
    history += '0%\n第二行\n\nfour\nfive\nsix🎯'
    let next = await read(first.cursor)
    expect(next.more).toBe(true)
    let received = first.text + next.text
    for (let i = 0; next.more && i < 6; i++) {
      next = await read(next.cursor)
      received += next.text
    }
    expect(received).toBe(history)
    expect((await read(next.cursor)).text).toBe('')
    const taken = await f.call(B, 'take', { epoch: 1 }) as { screen: { cursor: string } }
    history += '\ncontinued'
    expect((await read(taken.screen.cursor)).text).toBe('\ncontinued')
    await f.call(B, 'stop')
    expect((await read(taken.screen.cursor)).text).toBe('\ncontinued')
    expect(readFileSync(f.ledger).includes('进度')).toBe(false)
  })

  it('resumes while new lines arrive between every size probe and page read', async () => {
    const f = setup()
    const lines = ['anchor']
    let growing = false
    f.bash.read.mockImplementation(async (offset, count) => {
      if (growing) lines.push('new-' + lines.length)
      const end = lines.length - offset
      const page = lines.slice(Math.max(0, end - count), end)
      return { text: page.join('\n'), totalLines: lines.length, lineBegin: offset, lineEnd: offset + page.length, truncated: false }
    })
    await f.start()
    const read = async (after?: string) => (await f.call(B, 'read', { after, count: 5 }) as {
      screen: { text: string; cursor: string; more?: boolean; gap?: boolean }
    }).screen
    let page = await read()
    let content = page.text
    lines.push(...Array.from({ length: 24 }, (_, i) => 'old-' + i))
    growing = true
    for (let i = 0; i < 18; i++) {
      page = await read(page.cursor)
      expect(page.gap).toBeUndefined()
      expect(page.text.split('\n').length - 1).toBeLessThanOrEqual(5)
      content += page.text
      if (!page.more) break
    }
    expect(content).toBe(lines.join('\n'))
  })

  it('reports a gap for trimmed, changed or unrelated screens and rejects ambiguous cursors', async () => {
    const f = setup()
    await f.start()
    const { screen: { cursor } } = await f.call(A, 'read') as { screen: { cursor: string } }
    expect(cursor).toEqual(expect.any(String))
    const resume = () => f.call(A, 'read', { after: cursor })
    f.screen.truncated = true
    expect(await resume()).toMatchObject({ screen: { gap: true, text: '' } })
    f.screen.truncated = false
    f.screen.text = 'replaced line of the same size'
    expect(await resume()).toMatchObject({ screen: { gap: true, text: '' } })
    f.screen.text = 'private_output_1788'
    await f.start()
    expect(await resume()).toMatchObject({ screen: { gap: true, text: '' } })
    for (const extra of [{ after: cursor, offset: 0 }, { after: 'malformed' }, { check: 'malformed' }]) {
      expect(parseAction({ act: 'read', address: f.address(), requestId: randomUUID(), ...extra })).toBeUndefined()
    }
  })

  it('checks my receipt at this address, not someone else’s or another terminal’s', async () => {
    const f = setup()
    await f.start()
    const check = randomUUID(), text = 'one secret input'
    const input = { requestId: check, epoch: 1, seq: 1, text }
    const probe = (actor = A) => f.call(actor, 'read', { check })
    expect(await probe()).toMatchObject({ receipt: { outcome: 'not-recorded' } })
    await f.call(A, 'type', input)
    expect(await probe()).toMatchObject({ nextSeq: 2, receipt: { act: 'type', outcome: 'sent', epoch: 1, seq: 1 } })
    expect(JSON.stringify(await probe())).not.toContain(text)
    expect(await probe(B)).toMatchObject({ receipt: { outcome: 'not-recorded' } })
    await f.call(A, 'type', input)
    expect(f.bash.send).toHaveBeenCalledTimes(1)
    await f.call(A, 'stop')
    await f.restart()
    expect(await probe()).toMatchObject({ running: false, receipt: { outcome: 'sent' } })
    await f.start()
    expect(await probe()).toMatchObject({ receipt: { outcome: 'not-recorded' } })
  })
})

describe('on-demand audit and end-of-life', () => {
  it('stores only lengths and fixed summaries including errors, and never repeats an uncertain send', async () => {
    const f = setup()
    await f.start()
    const text = 'secret_1788_口令'
    const key = { text, epoch: 1, seq: 1 }
    f.bash.send.mockRejectedValueOnce(Error(text + 'provider-error'))
    for (let i = 0; i < 2; i++) expect(await f.call(A, 'type', key)).toMatchObject({ code: 'uncertain' })
    expect(f.bash.send).toHaveBeenCalledTimes(1)
    const requestId = randomUUID()
    await f.call(A, 'read', { requestId }); await f.call(A, 'read', { requestId })
    const audit = await f.call(B, 'ledger')
    expect(audit).toMatchObject({ entries: [
      { act: 'read' }, { act: 'type', seq: 1, bytes: Buffer.byteLength(text), outcome: 'uncertain', summary: `打字（${Buffer.byteLength(text)} 字节）` },
      { act: 'start' },
    ] })
    if (process.platform !== 'win32') expect(statSync(f.ledger).mode & 0o077).toBe(0)
    for (const marker of [text, 'provider-error', f.screen.text, f.root]) {
      expect(JSON.stringify(audit)).not.toContain(marker)
      expect(readFileSync(f.ledger).includes(marker)).toBe(false)
    }
  })

  it('retains history after shutdown, filters and pages by member, and revokes access mid-page', async () => {
    const f = setup()
    await f.start({ next: B })
    await f.call(B, 'take', { epoch: 1 })
    await f.call(B, 'type', { epoch: 2, seq: 1, text: 'input' })
    await f.call(A, 'stop')
    await f.restart()
    const first = await f.call(C, 'ledger', { limit: 1, member: B })
    expect(first).toMatchObject({ entries: [{ act: 'type', actor: B }], before: expect.any(Number) })
    const cursor = { before: (first as { before: number }).before, member: B }
    expect(await f.call(C, 'ledger', cursor)).toMatchObject({ entries: [{ act: 'take', fromHand: A, toHand: B }] })
    f.roster.delete(C)
    const missing = await f.call(B, 'ledger', { address: addressOf(team, randomUUID()) })
    expect(await f.call(C, 'ledger', cursor)).toEqual(missing)
    expect(await f.call(X, 'read')).toEqual(missing)
    expect(missing).toMatchObject({ ok: false, code: 'not-found' })
  })

  it('keeps the bottom-relative read cursor on the final page and marks missing scrollback', async () => {
    const f = setup()
    await f.start()
    Object.assign(f.screen, { text: 'third\nfourth\nfifth', totalLines: 5, lineEnd: 3 })
    await f.call(A, 'stop')
    expect(await f.call(C, 'read', { offset: 1, count: 1 })).toMatchObject({
      screen: { text: 'fourth', lineBegin: 1, lineEnd: 2, totalLines: 5, truncated: true },
    })
    expect(await f.call(B, 'read', { offset: 4 })).toMatchObject({
      screen: { text: '', lineBegin: 4, lineEnd: 4, truncated: true },
    })
    expect(f.bash.read).toHaveBeenCalledTimes(1)
  })

  it('keeps a failed close visible and retryable without sending more input or reading another screen', async () => {
    const f = setup()
    await f.start()
    const leftovers = [{ pid: 123, name: 'still-running' }]
    f.bash.close.mockResolvedValueOnce({ reason: 'cleanup-unconfirmed', leftovers })
    expect(await f.call(A, 'stop')).toMatchObject({ ok: false, code: 'cleanup-unconfirmed', leftovers })
    expect(await f.call(B, 'read')).toMatchObject({ screen: f.screen, reason: 'cleanup-unconfirmed', leftovers })
    expect(await f.call(A, 'type', { epoch: 1, seq: 1, text: 'no' })).toMatchObject({ code: 'over' })
    expect(await f.call(B, 'ledger')).toMatchObject({ reason: 'cleanup-unconfirmed' })
    expect(await f.call(C, 'stop')).toMatchObject({ code: 'not-your-turn' })
    expect(await f.call(A, 'stop')).toMatchObject({ reason: 'closed' })
    expect(f.bash.close).toHaveBeenCalledTimes(2)
    expect(f.bash.send).not.toHaveBeenCalled()
    expect(f.bash.read).toHaveBeenCalledTimes(1)
    await f.restart()
    expect(await f.call(B, 'read')).toMatchObject({ reason: 'closed' })
  })

  it('does not return any state to a seat removed while a numbered send is settling', async () => {
    const f = setup()
    await f.start()
    const gate = Promise.withResolvers<string>()
    f.bash.send.mockReturnValueOnce(gate.promise)
    const pending = f.call(A, 'type', { epoch: 1, seq: 1, text: 'sent once' })
    await vi.waitFor(() => expect(f.bash.send).toHaveBeenCalledTimes(1))
    f.roster.delete(A)
    gate.resolve('timeout')
    expect(await pending).toMatchObject({ ok: false, code: 'not-found' })
    expect(await f.call(B, 'read')).toMatchObject({ nextSeq: 2 })
  })

  it.each(['deadline', 'memory', 'shell-exit', 'host-gone'] as const)('records %s once and refuses further keys', async reason => {
    const f = setup()
    await f.start()
    f.exit({ reason, exitCode: 17 })
    expect(await f.call(C, 'read')).toMatchObject({ running: false, reason, exitCode: 17 })
    expect(await f.call(A, 'type', { epoch: 1, seq: 1, text: 'no' })).toMatchObject({ code: 'over' })
    expect(f.bash.close).toHaveBeenCalledTimes(1)
  })
})

it('parses a canonical address, rejects bad input, privilege injection and oversized messages', () => {
  const address = addressOf(team, randomUUID())
  expect(teamOf(address)).toBe(team)
  const a = { act: 'read', address, requestId: randomUUID() }
  for (const invalid of [{ caller: A }, { owner: true }, { team }, { sessionId: 'pty-7' }, { address: address + '?' },
    { act: 'signal' }, { requestId: 'password' }, { count: 201 }, { offset: -1 }, { act: 'type', epoch: 1, seq: 1, text: 'x', interrupt: true },
    { act: 'type', text: '中'.repeat(5500), epoch: 1, seq: 1 }]) expect(parseAction({ ...a, ...invalid })).toBeUndefined()
  for (const code of ['not-found', 'off', 'not-trusted', 'stale-hand', 'unavailable', 'untrusted-origin', 'unknown']) {
    expect(terminalRefusalNext(code).length).toBeGreaterThan(10)
  }
})

it('tracks detached descendants by birth time, never siblings or reused PIDs', () => {
  const family = new ProcessFamily(2)
  const at = 'Thu Dec 31 23:04:05 2026'
  const start = `2 1 10 ${at} bash\n3 2 20 ${at} nohup\n4 3 30 ${at} /usr/bin/worker\n5 1 80 ${at} sibling`
  expect(family.observe(start).bytes).toBe(60 * 1024)
  expect(family.observe(`4 1 30 ${at} /usr/bin/worker`).alive).toEqual([{ pid: 4, name: 'worker' }])
  expect(family.observe('4 1 20 Fri Jan  1 00:00:00 2027 worker').alive).toEqual([])
  expect(() => family.observe('invalid')).toThrow()
})
