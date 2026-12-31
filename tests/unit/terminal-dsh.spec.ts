import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { dshOpen, type DshHost } from '../../src/terminal/dsh.ts'
import type { End } from '../../src/terminal/ledger.ts'

const guard = vi.hoisted(() => ({
  ready: vi.fn(), poll: vi.fn(), release: vi.fn(), stop: vi.fn(), confirm: vi.fn(),
}))
vi.mock('../../src/terminal/guard.ts', () => ({
  Guard: class {
    static async prepare() { return guard }
  },
}))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  vi.resetAllMocks()
  guard.ready.mockResolvedValue(undefined)
  guard.poll.mockResolvedValue(undefined)
  guard.stop.mockResolvedValue({ reason: 'closed' })
  guard.confirm.mockImplementation(async (end: End) => end)
})
afterEach(() => { vi.useRealTimers() })

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'terminal-dsh-'))
  const backend = join(root, 'backend.mjs')
  writeFileSync(backend, 'export class BashTerminalBackend { async spawn() { return {} } }')
  const owner = {}, ended = vi.fn(), unregistered = vi.fn()
  const settings = { allowed: true, online: true, lostOpen: false, failClose: false, lostClose: false, unreadable: false }
  const others = { sessionId: 'pty-2', type: 'shell' }
  const rows: Array<{ sessionId: string; type: string }> = [others]
  type Registry = NonNullable<ReturnType<DshHost['registry']>>
  let backendSlot: Parameters<Registry['registerBackend']>[0]
  const registry: Registry = {
    list: agent => agent === owner ? rows : [],
    registerBackend: registered => { backendSlot = registered; return unregistered },
  }
  const calls: string[] = []
  const tools: NonNullable<ReturnType<DshHost['tools']>> = {
    async execute({ agent, calls: [call] }) {
      if (agent !== owner || !call) throw Error()
      const reply = (value: unknown) => ({ results: [{ result: { value } }] })
      const args = JSON.parse(call.arguments)
      calls.push(call.name)
      switch (call.name) {
        case 'terminal_open': {
          await backendSlot.spawn({ owner, cwd: args.cwd })
          const row = { type: args.type, sessionId: 'pty-1' }
          rows.push(row)
          if (settings.lostOpen) throw Error('lost the reply after creating the PTY')
          return reply({ ...row, pid: 42 })
        }
        case 'terminal_list':
          if (settings.unreadable) throw Error('one bad sample')
          return reply(rows.map(item => ({ ...item, status: { kind: 'running' } })))
        case 'terminal_close':
          if (settings.failClose) throw Error('close refused')
          rows.splice(rows.findIndex(r => r.sessionId === args.sessionId), 1)
          if (settings.lostClose) throw Error('lost the reply after removing the PTY')
          return reply({})
        case 'terminal_send': return reply({ waitReason: 'stdin_read' })
        case 'terminal_signal': return reply({ delivered: true })
        case 'terminal_read': return reply({ text: 'shell', totalLines: 1, lineBegin: 0, lineEnd: 1, truncated: false })
      }
    },
  }
  const open = () => dshOpen({
    context: {}, directory: root, registry: () => registry, tools: () => tools,
    agent: () => settings.online ? owner : undefined,
  })('team', { agent: 'one', root, backend, lifetimeMs: 60_000, memoryMiB: 64 }, root, ended, () => settings.allowed)
  return { settings, rows, calls, ended, unregistered, open, others }
}

describe('shared terminal over DSH Tools', () => {
  it('never reads, sends, interrupts or closes a replacement PTY with the same session ID', async () => {
    const f = setup(), t = await f.open()
    expect(guard.ready).toHaveBeenCalledExactlyOnceWith(42)
    expect(f.unregistered).toHaveBeenCalledTimes(1)
    expect(await t.send('test', true)).toBe('stdin_read')
    expect(await t.read(0, 10)).toMatchObject({ text: 'shell' })
    await t.interrupt()
    f.rows[1]!.type = 'a2a-another'
    const before = f.calls.length
    await expect(t.send('wrong', true)).rejects.toThrow()
    await expect(t.read(0, 10)).rejects.toThrow()
    await expect(t.interrupt()).rejects.toThrow()
    await t.close()
    expect(f.calls.slice(before).every(c => c === 'terminal_list')).toBe(true)
    expect(f.rows).toHaveLength(2)
  })

  it('retires a partial open by the unique backend type, even when terminal_open loses its response', async () => {
    const f = setup()
    f.settings.lostOpen = true
    await expect(f.open()).rejects.toThrow()
    expect(f.rows).toEqual([f.others])
    expect(f.unregistered).toHaveBeenCalledTimes(1)
    expect(guard.release).toHaveBeenCalledTimes(1)
  })

  it('reports uncertain cleanup if startup and subsequent close both fail', async () => {
    const f = setup()
    f.settings.failClose = true
    guard.ready.mockRejectedValueOnce(Error('no control file'))
    await expect(f.open()).rejects.toMatchObject({ cleanup: { reason: 'cleanup-unconfirmed' } })
    expect(f.calls).toContain('terminal_close')
    expect(f.unregistered).toHaveBeenCalledTimes(1)
  })

  it('rechecks DSH and the guard immediately when the close reply is lost', async () => {
    const f = setup(), t = await f.open()
    f.settings.lostClose = true
    const left = { reason: 'cleanup-unconfirmed', leftovers: [{ pid: 45, name: 'worker' }] }
    guard.confirm.mockResolvedValueOnce(left)
    expect(await t.close()).toEqual(left)
    expect(f.calls.slice(-2)).toEqual(['terminal_close', 'terminal_list'])
    expect(t.online()).toBe(false)
    expect(guard.release).toHaveBeenCalledTimes(1)
    expect(f.rows).toEqual([f.others])
  })

  it('lets the caller retry a failed close and reports surviving processes after a successful close', async () => {
    const f = setup(), t = await f.open()
    f.settings.failClose = true
    expect(await t.close()).toEqual({ reason: 'cleanup-unconfirmed' })
    expect(t.online()).toBe(true)
    f.settings.failClose = false
    const left = { reason: 'cleanup-unconfirmed', leftovers: [{ pid: 45, name: 'worker' }] }
    guard.confirm.mockResolvedValueOnce(left)
    expect(await t.close()).toEqual(left)
    expect(t.online()).toBe(false)
    expect(f.rows).toEqual([f.others])
    expect(guard.release).toHaveBeenCalledTimes(1)
  })

  it.each(['deadline', 'memory', 'host-gone'])('acts on an observed %s at the first poll', async reason => {
    const f = setup(), t = await f.open()
    if (reason === 'host-gone') f.settings.online = false
    else guard.poll.mockResolvedValueOnce({ reason })
    await vi.advanceTimersByTimeAsync(2000)
    expect(f.ended).toHaveBeenCalledExactlyOnceWith({ reason })
    await t.close()
    expect(f.rows).toEqual([f.others])
  })

  it('tolerates isolated list or guard errors, resets on success and stops after three consecutive failures', async () => {
    const f = setup(), t = await f.open()
    f.settings.unreadable = true
    await vi.advanceTimersByTimeAsync(2000)
    expect(f.ended).not.toHaveBeenCalled()
    f.settings.unreadable = false
    await vi.advanceTimersByTimeAsync(1000)
    guard.poll.mockRejectedValue(Error('ps timed out'))
    await vi.advanceTimersByTimeAsync(2000)
    expect(f.ended).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2000)
    expect(f.ended).toHaveBeenCalledExactlyOnceWith({ reason: 'cleanup-unconfirmed' })
    await t.close()
  })
})
