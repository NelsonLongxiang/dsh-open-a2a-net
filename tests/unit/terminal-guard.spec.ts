import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { Guard } from '../../src/terminal/guard.ts'
import { ProcessFamily, linuxBirth, processSnapshot } from '../../src/terminal/processes.ts'

vi.mock('../../src/terminal/processes.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/terminal/processes.ts')>()
  return { ...actual, processSnapshot: vi.fn(), linuxBirth: vi.fn(actual.linuxBirth) }
})

const at = 'Thu Dec 31 22:01:02 2026'
const shifted = 'Thu Dec 31 23:01:02 2026'
const pid = process.pid
const row = (when = at, rss = 15) => [pid, process.ppid, rss, when, 'bash'].join(' ')
const binding = { agent: 'one', root: '/', lifetimeMs: 1000, memoryMiB: 64 }
const snapshot = vi.mocked(processSnapshot)
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'performance'] })
  snapshot.mockReset().mockResolvedValue(row())
})
afterEach(() => { vi.useRealTimers() })

it('cannot prove cleanup when every remaining PID has a different wall-clock birth; keeps tracking after an inconclusive sample', () => {
  const family = new ProcessFamily(2)
  family.observe('2 1 20 ' + at + ' bash\n3 2 30 ' + at + ' worker')
  expect(family.observe('3 1 30 ' + shifted + ' worker')).toMatchObject({ uncertain: true, alive: [] })
  expect(family.observe('3 1 30 ' + at + ' worker').alive).toEqual([{ pid: 3, name: 'worker' }])
  expect(family.observe('4 1 30 ' + at + ' other')).toMatchObject({ bytes: 0, alive: [] })
})

describe.skipIf(process.platform === 'win32')('DSH Unix guard', () => {
  it('never confirms a clean stop when all surviving PID identities change between stop and confirmation', async () => {
    const guard = new Guard(binding, '/', '/')
    await guard.ready(pid)
    const end = await guard.stop()
    // A shifted ps birth on BSD, or a reused PID with different boot ticks on Linux.
    snapshot.mockResolvedValue(row(shifted))
    if (process.platform === 'linux') vi.mocked(linuxBirth).mockReturnValueOnce('999999999999999')
    expect(await guard.confirm(end)).toEqual({ reason: 'cleanup-unconfirmed' })
  })

  it('expires by elapsed time despite either direction of wall clock adjustment', async () => {
    const guard = new Guard(binding, '/', '/')
    await guard.ready(pid)
    vi.setSystemTime(Date.now() + 3_600_000)
    expect(await guard.poll()).toBeUndefined()
    vi.setSystemTime(Date.now() - 7_200_000)
    vi.advanceTimersByTime(1_001)
    expect(await guard.poll()).toEqual({ reason: 'deadline', exitCode: 124 })
  })

  it('checks memory and names the surviving PTY process; no PID is signalled', async () => {
    const guard = new Guard(binding, '/', '/')
    expect(guard.programs).toBe('unknown')
    await guard.ready(pid)
    const date = process.platform === 'linux' ? shifted : at
    snapshot.mockResolvedValue(row(date, 64 * 1024 + 1))
    expect(await guard.poll()).toEqual({ reason: 'memory' })
    expect(guard.programs).toBe('none-observed')
    const end = await guard.stop()
    snapshot.mockImplementationOnce(async () => { vi.advanceTimersByTime(2600); return row(date) })
    expect(await guard.confirm(end)).toEqual({ reason: 'cleanup-unconfirmed', leftovers: [{ pid, name: 'bash' }] })
    snapshot.mockResolvedValue('1 0 15 ' + at + ' init')
    expect(await guard.confirm(end)).toEqual({ reason: 'closed' })
  })

  it('does not trust an unreadable sample or a missing root at startup', async () => {
    const guard = new Guard(binding, '/', '/')
    await expect(guard.ready(1)).rejects.toThrow()
    snapshot.mockResolvedValueOnce('1 0 15 ' + at + ' init')
    await expect(guard.ready(pid)).rejects.toThrow()
    await guard.ready(pid)
    snapshot.mockResolvedValueOnce('invalid')
    await expect(guard.poll()).rejects.toThrow()
    snapshot.mockResolvedValueOnce('invalid')
    expect(await guard.confirm({ reason: 'closed' })).toEqual({ reason: 'cleanup-unconfirmed' })
  })
})

it.skipIf(process.platform !== 'win32')('reads only its own Windows supervisor state and retains cleanup evidence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'job-control-'))
  const bin = join(dir, 'usr', 'bin')
  mkdirSync(bin, { recursive: true })
  const gitBash = join(bin, 'bash.exe'), python = join(dir, 'python.exe')
  for (const p of [gitBash, python, join(bin, 'msys-2.0.dll')]) writeFileSync(p, '')
  const guard = new Guard({ ...binding, gitBash, python }, dir, dir)
  const control = guard.shellArgs.at(-3)!
  const state = (data: object) => writeFileSync(join(control, 'state'), JSON.stringify(data))
  try {
    state({ running: true, programs: true })
    await guard.ready(31)
    expect(guard.programs).toBe('observed')
    expect(await guard.poll()).toBeUndefined()
    state({ running: false, reason: 'cleanup-unconfirmed', exitCode: 1, leftovers: [{ pid: 55, name: 'C:\\bin\\child.exe' }] })
    expect(await guard.stop()).toEqual({ reason: 'cleanup-unconfirmed', exitCode: 1, leftovers: [{ pid: 55, name: 'child.exe' }] })
    expect(existsSync(join(control, 'stop'))).toBe(true)
  } finally { guard.release() }
  expect(existsSync(control)).toBe(false)
})
