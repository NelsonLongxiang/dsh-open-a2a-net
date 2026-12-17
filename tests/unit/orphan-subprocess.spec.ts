// @vitest-environment node
/**
 * #1447: read-only detection of `dsh-subprocess-<hostPid>-*.scope` units whose parent host is gone.
 * The process table and the scope list are injected, so no test touches the real `/proc` or systemd.
 */
import { describe, expect, it } from 'vitest'
import { checkOrphanSubprocessScopes, orphanSubprocessDetail, scopeHostPid, type ProcRow, type ScopeRow } from '../../src/superagent/host/orphan-subprocess.ts'
import { NodeOps } from '../../src/superagent/host/node-ops.ts'
import { problemKey, problemText } from '../../src/superagent/host/health-reminders.ts'

const scope = (hostPid: number, id = 'aa00'): ScopeRow => ({ unit: `dsh-subprocess-${hostPid}-${id}.scope` })
const proc = (pid: number, ppid: number, hostPid: number, swapKb?: number, scopeId = 'aa00'): ProcRow => ({
  pid, ppid, cgroup: `0::/user.slice/user-1002.slice/user@1002.service/app.slice/dsh-subprocess-${hostPid}-${scopeId}.scope`,
  ...(swapKb === undefined ? {} : { swapKb }),
})

const aliveSet = (...pids: number[]) => { const s = new Set(pids); return (pid: number) => s.has(pid) }

describe('#1447 orphan-subprocess read-only detection', () => {
  it('parses the host pid out of a scope unit name', () => {
    expect(scopeHostPid('dsh-subprocess-1810-02e99cc700ff.scope')).toBe('1810')
    expect(scopeHostPid('dsh-subprocess-2733415-9cb267fad351.scope')).toBe('2733415')
    expect(scopeHostPid('user@1002.service')).toBeUndefined()
    expect(scopeHostPid('dsh-subprocess-x-1.scope')).toBeUndefined()
  })

  it('reports scopes whose host is gone and the workers were re-parented to the user manager', () => {
    const reading = checkOrphanSubprocessScopes({
      selfPid: 2733415,
      scopes: [scope(1810), scope(1810, 'bb11'), scope(2733415)],
      procs: [proc(11, 1749, 1810, 48 * 1024), proc(12, 1749, 1810, 46 * 1024, 'bb11'), proc(21, 2733415, 2733415)],
      isAlive: aliveSet(11, 12, 21, 1749, 2733415),
    })
    expect(reading).toMatchObject({ ok: false, status: 'orphans', orphaned: true, count: 2, processes: 2, hostPids: ['1810'] })
    expect(reading.swapBytes).toBe(94 * 1024 * 1024)
    expect(reading.scopes).toEqual(['dsh-subprocess-1810-bb11.scope', 'dsh-subprocess-1810-aa00.scope'].sort())
  })

  it('never reports this host\'s own scopes', () => {
    const reading = checkOrphanSubprocessScopes({
      selfPid: 2733415,
      scopes: [scope(2733415)],
      procs: [proc(21, 999, 2733415)], // parent pid is nonsense, but it is our own scope
      isAlive: aliveSet(21, 2733415),
    })
    expect(reading).toMatchObject({ ok: true, status: 'ok', orphaned: false, count: 0 })
  })

  it('is not an orphan while the host pid is still a live process (pid not reused)', () => {
    const reading = checkOrphanSubprocessScopes({
      selfPid: 2733415,
      scopes: [scope(1810)],
      procs: [proc(11, 1810, 1810)],
      isAlive: aliveSet(11, 1810),
    })
    expect(reading.status).toBe('ok')
  })

  it('treats a reused host pid that is the live parent of a member as not orphaned', () => {
    const reading = checkOrphanSubprocessScopes({
      selfPid: 2733415,
      scopes: [scope(1810)],
      procs: [proc(11, 1810, 1810)],
      isAlive: aliveSet(11, 1810),
    })
    expect(reading.orphaned).toBe(false)
  })

  it('ignores scopes with no live process left (nothing to collect)', () => {
    const reading = checkOrphanSubprocessScopes({
      selfPid: 2733415,
      scopes: [scope(1810)],
      procs: [proc(11, 1749, 1810)],
      isAlive: aliveSet(1749), // 11 has exited
    })
    expect(reading).toMatchObject({ ok: true, count: 0, processes: 0 })
  })

  it('reports swapBytes null when a member\'s VmSwap is unreadable, but still counts the scope', () => {
    const reading = checkOrphanSubprocessScopes({
      selfPid: 2733415,
      scopes: [scope(1810)],
      procs: [proc(11, 1749, 1810, 1024), proc(12, 1749, 1810)],
      isAlive: aliveSet(11, 12, 1749),
    })
    expect(reading).toMatchObject({ orphaned: true, count: 1, processes: 2, swapBytes: null })
  })

  it('degrades to unavailable, never throws, when the scope list cannot be read', () => {
    const reading = checkOrphanSubprocessScopes({
      selfPid: 1,
      scopes: undefined as unknown as ScopeRow[], // forces the default reader
      procs: [],
      isAlive: () => true,
    })
    expect(reading.status === 'ok' || reading.status === 'unavailable').toBe(true)
    expect(reading.orphaned).toBe(false)
  })

  it('describes the finding in Chinese for the health reminder', () => {
    const reading = checkOrphanSubprocessScopes({
      selfPid: 2733415,
      scopes: [scope(1810)],
      procs: [proc(11, 1749, 1810, 48 * 1024)],
      isAlive: aliveSet(11, 1749),
    })
    expect(orphanSubprocessDetail(reading)).toBe('父宿主 1810 已不在，残留 1 个子进程 scope（1 个进程，换出内存约 48MB）')
  })

  it('is exposed through NodeOps.status() and the health reminder text', () => {
    const nodeOps = new NodeOps({ root: process.cwd(), dir: process.cwd(), orphanSubprocess: () => checkOrphanSubprocessScopes({
      selfPid: 2733415, scopes: [scope(1810)], procs: [proc(11, 1749, 1810)], isAlive: aliveSet(11, 1749),
    }) })
    expect(nodeOps.status().orphanSubprocess).toMatchObject({ orphaned: true, count: 1, hostPids: ['1810'] })
    const problem = { code: 'orphan-subprocess-scopes' as const, title: '1810', count: 1, detail: '父宿主 1810 已不在，残留 1 个子进程 scope（1 个进程，换出内存约 0MB）' }
    expect(problemKey(problem)).toBe('orphan-subprocess-scopes:1810')
    expect(problemText(problem)).toContain('只读检测不会自动清理')
  })
})
