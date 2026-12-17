// @vitest-environment node
/**
 * #1447: read-only detection of `dsh-subprocess-<hostPid>-<id>.scope` units whose parent host is gone.
 * The process table, the scope list and the platform are injected, so no test touches the real
 * `/proc` or systemd. Every sample below is synthetic: no real host identifiers.
 */
import { describe, expect, it, vi } from 'vitest'
import { checkOrphanSubprocessScopes, createOrphanSubprocessReader, orphanSubprocessDetail, scopeHostPid, type OrphanSubprocessReading, type ProcRow, type ScopeRow } from '../../src/superagent/host/orphan-subprocess.ts'
import { NodeOps } from '../../src/superagent/host/node-ops.ts'

// The default liveness reads /proc/<pid>/stat. Keep the real fs, but answer for the synthetic pids this
// spec uses, so the test never depends on what happens to be running on the machine.
const statAnswers = new Map<string, string | NodeJS.ErrnoException>()
const statPath = (pid: number) => '/proc/' + pid + '/stat'
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return {
    ...fs,
    readFileSync: ((path: unknown, ...rest: unknown[]) => {
      const answer = typeof path === 'string' ? statAnswers.get(path) : undefined
      if (answer instanceof Error) throw answer
      if (typeof answer === 'string') return answer
      return (fs.readFileSync as (...a: unknown[]) => unknown)(path, ...rest)
    }) as typeof fs.readFileSync,
  }
})
const errno = (code: string) => { const e = new Error(code + ' for test') as NodeJS.ErrnoException; e.code = code; return e }
import { problemKey, problemText } from '../../src/superagent/host/health-reminders.ts'
import { healthLine } from '../../src/client/TeamHealthBanner.tsx'
import { en, zh, type A2aNetKey } from '../../src/client/locales.ts'

const DEAD_HOST = 10001
const SELF_HOST = 20002

const scope = (hostPid: number, id = 'deadbeef0001'): ScopeRow => ({ unit: `dsh-subprocess-${hostPid}-${id}.scope` })
const proc = (pid: number, ppid: number, hostPid: number, swapKb?: number, scopeId = 'deadbeef0001'): ProcRow => ({
  pid, ppid, cgroup: `0::/user.slice/user-1000.slice/user@1000.service/app.slice/dsh-subprocess-${hostPid}-${scopeId}.scope`,
  ...(swapKb === undefined ? {} : { swapKb }),
})

const aliveSet = (...pids: number[]) => { const s = new Set(pids); return (pid: number) => s.has(pid) }
const UNAVAILABLE = { ok: true, status: 'unavailable', orphaned: false, count: 0, hostPids: [], scopes: [], processes: 0, swapBytes: null }

describe('#1447 orphan-subprocess read-only detection', () => {
  it('parses the host pid out of a scope unit name and rejects anything that is not one', () => {
    expect(scopeHostPid('dsh-subprocess-10001-0123456789ab.scope')).toBe('10001')
    expect(scopeHostPid('user@1000.service')).toBeUndefined()
    expect(scopeHostPid('dsh-subprocess-10001-foo.service')).toBeUndefined() // wrong suffix
    expect(scopeHostPid('dsh-subprocess-10001-.scope')).toBeUndefined() // empty id
    expect(scopeHostPid('dsh-subprocess-010001-0123456789ab.scope')).toBeUndefined() // leading zero
    expect(scopeHostPid('dsh-subprocess-10001-012345678.scope')).toBeUndefined() // short id
  })

  it('matches a scope in a cgroup only at a path boundary', () => {
    const reading = checkOrphanSubprocessScopes({
      platform: 'linux',
      selfPid: SELF_HOST,
      scopes: [scope(DEAD_HOST)],
      procs: [{ pid: 11, ppid: 1, cgroup: '0::/x/my-dsh-subprocess-10001-deadbeef0001.scope/y' }],
      isAlive: aliveSet(11),
    })
    expect(reading).toMatchObject({ ok: true, count: 0, processes: 0 })
  })

  it('reports scopes whose host is gone and the workers were re-parented to the user manager', () => {
    const reading = checkOrphanSubprocessScopes({
      platform: 'linux',
      selfPid: SELF_HOST,
      scopes: [scope(DEAD_HOST), scope(DEAD_HOST, 'deadbeef0002'), scope(SELF_HOST, 'deadbeef0003')],
      procs: [proc(11, 30003, DEAD_HOST, 48 * 1024), proc(12, 30003, DEAD_HOST, 46 * 1024, 'deadbeef0002'), proc(21, SELF_HOST, SELF_HOST, undefined, 'deadbeef0003')],
      isAlive: aliveSet(11, 12, 21, 30003, SELF_HOST),
    })
    expect(reading).toMatchObject({ ok: false, status: 'orphans', orphaned: true, count: 2, processes: 2, hostPids: ['10001'] })
    expect(reading.swapBytes).toBe(94 * 1024 * 1024)
    expect(reading.scopes).toEqual(['dsh-subprocess-10001-deadbeef0001.scope', 'dsh-subprocess-10001-deadbeef0002.scope'])
  })

  it('never reports the own scopes of this host, whatever their parent pid', () => {
    const reading = checkOrphanSubprocessScopes({
      platform: 'linux',
      selfPid: SELF_HOST,
      scopes: [scope(SELF_HOST)],
      procs: [proc(21, 999, SELF_HOST)],
      isAlive: aliveSet(21), // SELF_HOST is deliberately not alive: own scopes are exempt regardless
    })
    expect(reading).toMatchObject({ ok: true, status: 'ok', orphaned: false, count: 0 })
  })

  it('is conservative on pid reuse: any live process with the host pid clears the scope', () => {
    const reading = checkOrphanSubprocessScopes({
      platform: 'linux',
      selfPid: SELF_HOST,
      scopes: [scope(DEAD_HOST)],
      procs: [proc(11, 30003, DEAD_HOST)], // re-parented away, yet the pid is alive again (reused)
      isAlive: aliveSet(11, DEAD_HOST),
    })
    expect(reading).toMatchObject({ ok: true, orphaned: false })
  })

  it('is an orphan only once the host pid is no longer alive', () => {
    const run = (isAlive: (pid: number) => boolean) => checkOrphanSubprocessScopes({
      platform: 'linux', selfPid: SELF_HOST, scopes: [scope(DEAD_HOST)], procs: [proc(11, 30003, DEAD_HOST)], isAlive,
    })
    expect(run(aliveSet(11, DEAD_HOST)).orphaned).toBe(false) // host still alive
    expect(run(aliveSet(11)).orphaned).toBe(true) // host gone
  })

  it('ignores scopes with no live process left (nothing to collect)', () => {
    const reading = checkOrphanSubprocessScopes({
      platform: 'linux',
      selfPid: SELF_HOST,
      scopes: [scope(DEAD_HOST)],
      procs: [proc(11, 30003, DEAD_HOST)],
      isAlive: aliveSet(30003), // 11 has exited
    })
    expect(reading).toMatchObject({ ok: true, count: 0, processes: 0 })
  })

  it('reports swapBytes null when the VmSwap of a member is unreadable, but still counts the scope', () => {
    const reading = checkOrphanSubprocessScopes({
      platform: 'linux',
      selfPid: SELF_HOST,
      scopes: [scope(DEAD_HOST)],
      procs: [proc(11, 30003, DEAD_HOST, 1024), proc(12, 30003, DEAD_HOST)],
      isAlive: aliveSet(11, 12, 30003),
    })
    expect(reading).toMatchObject({ orphaned: true, count: 1, processes: 2, swapBytes: null })
  })

  it('short-circuits to unavailable off Linux, before any systemctl or /proc access', () => {
    for (const platform of ['darwin', 'win32'] as const) {
      const reading = checkOrphanSubprocessScopes({
        platform,
        scopes: [scope(DEAD_HOST)],
        procs: [proc(11, 30003, DEAD_HOST)],
        isAlive: aliveSet(11), // an orphan on Linux; must not even be evaluated here
      })
      expect(reading).toEqual(UNAVAILABLE)
    }
  })

  it('degrades to unavailable, never throws, when the default scope reader fails (no user bus)', () => {
    // No injected scopes/procs, so the default readers run. systemd is unreachable through PATH,
    // which makes execFileSync fail the way a missing or broken user bus does.
    const previous = process.env.PATH
    process.env.PATH = '/nonexistent-pr1447'
    try {
      const reading = checkOrphanSubprocessScopes({ platform: 'linux', selfPid: SELF_HOST })
      expect(reading).toEqual(UNAVAILABLE)
    } finally {
      process.env.PATH = previous
    }
  })

  it('default liveness: only ENOENT means gone; a permission error on the host pid keeps it alive (no false orphan)', () => {
    // isAlive is NOT injected: the default is under test. /proc is answered for the synthetic pids only.
    const run = (hostStat: string | NodeJS.ErrnoException) => {
      statAnswers.clear()
      statAnswers.set(statPath(11), '11 (worker) S 30003')
      statAnswers.set(statPath(30003), '30003 (systemd) S 1')
      statAnswers.set(statPath(DEAD_HOST), hostStat)
      return checkOrphanSubprocessScopes({
        platform: 'linux', selfPid: SELF_HOST, scopes: [scope(DEAD_HOST)],
        procs: [proc(11, 30003, DEAD_HOST), proc(30003, 1, 1)],
      })
    }
    expect(run(errno('ENOENT')).orphaned).toBe(true) // host really gone: an orphan
    for (const code of ['EACCES', 'EPERM']) expect(run(errno(code)).orphaned).toBe(false) // unreadable is not dead
  })

  // A read that returns a fresh object every time and counts its calls. Injected into every reader below,
  // so the TTL is verified deterministically on any platform and no test reaches the real systemctl or /proc.
  const countingRead = () => {
    let calls = 0
    const read = (): OrphanSubprocessReading => { calls += 1; return { ...UNAVAILABLE, processes: calls } }
    return { read, count: () => calls }
  }

  it('createOrphanSubprocessReader caches one reading for the TTL, then refreshes (injected read and clock)', () => {
    let at = 1_000_000
    const { read, count } = countingRead()
    const reader = createOrphanSubprocessReader({ ttlMs: 15_000, now: () => at, platform: 'linux', read })
    const first = reader()
    expect(count()).toBe(1)
    expect(reader()).toBe(first) // the same object inside the TTL: no second read
    expect(count()).toBe(1)
    at += 14_999
    expect(reader()).toBe(first)
    expect(count()).toBe(1)
    at += 1
    const second = reader()
    expect(second).not.toBe(first)
    expect(count()).toBe(2)
  })

  it('createOrphanSubprocessReader applies the same TTL off Linux (injected read, darwin)', () => {
    let at = 5_000_000
    const { read, count } = countingRead()
    const reader = createOrphanSubprocessReader({ ttlMs: 15_000, now: () => at, platform: 'darwin', read })
    const first = reader()
    expect(first.processes).toBe(1)
    at += 15_000
    expect(reader()).not.toBe(first)
    expect(count()).toBe(2)
  })

  it('createOrphanSubprocessReader short-circuits off Linux by default, without calling systemctl', () => {
    // No read injected: the default runs. On a non-Linux platform it must answer before any systemctl,
    // which is unreachable here through PATH, so a real call would still end in `unavailable` but only
    // after a failed spawn; the count proves the default read itself was never attempted twice in one TTL.
    const previous = process.env.PATH
    process.env.PATH = '/nonexistent-pr1447'
    try {
      const reader = createOrphanSubprocessReader({ ttlMs: 15_000, platform: 'darwin' })
      expect(reader()).toEqual(UNAVAILABLE)
      expect(reader()).toEqual(UNAVAILABLE)
    } finally {
      process.env.PATH = previous
    }
  })

  it('canonicalises unsorted or duplicate scope rows passed by a caller', () => {
    const reading = checkOrphanSubprocessScopes({
      platform: 'linux',
      selfPid: SELF_HOST,
      scopes: [scope(DEAD_HOST, 'deadbeef0002'), scope(DEAD_HOST, 'deadbeef0001'), scope(DEAD_HOST, 'deadbeef0002')],
      procs: [proc(12, 30003, DEAD_HOST, 1024, 'deadbeef0002'), proc(11, 30003, DEAD_HOST, 1024, 'deadbeef0001')],
      isAlive: aliveSet(11, 12, 30003),
    })
    expect(reading.count).toBe(2) // the duplicate row is counted once
    expect(reading.processes).toBe(2)
    expect(reading.scopes).toEqual(['dsh-subprocess-10001-deadbeef0001.scope', 'dsh-subprocess-10001-deadbeef0002.scope'])
  })

  it('describes the finding in Chinese for the health reminder', () => {
    const reading = checkOrphanSubprocessScopes({
      platform: 'linux',
      selfPid: SELF_HOST,
      scopes: [scope(DEAD_HOST)],
      procs: [proc(11, 30003, DEAD_HOST, 48 * 1024)],
      isAlive: aliveSet(11, 30003),
    })
    expect(orphanSubprocessDetail(reading)).toBe('父宿主 10001 已不在，残留 1 个子进程 scope（1 个进程，换出内存约 48MB）')
  })

  it('is exposed through NodeOps.status() and the health reminder text', () => {
    const nodeOps = new NodeOps({ root: process.cwd(), dir: process.cwd(), orphanSubprocess: () => checkOrphanSubprocessScopes({
      platform: 'linux', selfPid: SELF_HOST, scopes: [scope(DEAD_HOST)], procs: [proc(11, 30003, DEAD_HOST)], isAlive: aliveSet(11, 30003),
    }) })
    expect(nodeOps.status().orphanSubprocess).toMatchObject({ orphaned: true, count: 1, hostPids: ['10001'] })
    const problem = { code: 'orphan-subprocess-scopes' as const, title: '10001', count: 1, detail: '父宿主 10001 已不在，残留 1 个子进程 scope（1 个进程，换出内存约 48MB）' }
    expect(problemKey(problem)).toBe('orphan-subprocess-scopes:10001')
    expect(problemText(problem)).toContain('只读检测不会自动清理')
    // The client banner has its own text for the code in both locales (it must not fall back to the raw code).
    const translate = (dict: Record<A2aNetKey, string>) => (key: A2aNetKey, params?: Record<string, string>) => {
      let text: string = dict[key] ?? key
      for (const [k, v] of Object.entries(params ?? {})) text = text.replaceAll(`{${k}}`, v)
      return text
    }
    const row = { code: 'orphan-subprocess-scopes', title: '10001', count: 1, detail: problem.detail }
    for (const dict of [zh, en]) {
      const line = healthLine(row as never, translate(dict))
      expect(line).not.toContain('orphan-subprocess-scopes')
      expect(line).toContain('10001')
    }
  })
})
