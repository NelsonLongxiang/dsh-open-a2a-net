// @vitest-environment node
/**
 * Red-before-green unit tests for TASK-198 machineStats and per-session memory:
 * - merge by machine.id (including newest-at selection & >40m stale retention)
 * - WSL omits cpu/memory and keeps hosts; merges cleanly with outer Windows
 * - shared process group deduplication and subtree memory sums
 * - timeout (>5s) & error fail-soft isolation
 * - old reporter <-> new host and new reporter <-> old host compatibility
 * - privacy boundary (numbers and harness kind only; zero paths/cmdlines/env)
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { detectSystem } from '../../src/machine.ts'
import { MachineReports, readMachineReport } from '../../src/machine-reports.ts'
import {
  cpuDelta,
  createMachineSampler,
  mergeMachineStats,
  parseProcMeminfoUsedMiB,
  parsePsProcesses,
  parseTopProcesses,
  parseVmStatUsedMiB,
  readMachineStatsReport,
  readSessionMemory,
  sumSharedGroupMiB,
  sumSubtreeMiB,
  totalUniqueSessionMemoryMiB,
  type MachineStatsEntry,
  type ProcessMemoryRow,
} from '../../src/machine-stats.ts'
import { listUserSessions, PromptIdempotency, type UserSessionListDeps } from '../../src/user-sessions.ts'

const ID_A = '0123456789ab'
const ID_B = 'fedcba987654'
const HOME_1 = '111111111111'
const HOME_2 = '222222222222'
const T0 = Date.parse('2026-12-30T10:00:00Z')
const MIN = 60_000

describe('detectSystem', () => {
  it('distinguishes windows, mac, wsl, and linux', async () => {
    expect(await detectSystem('win32')).toBe('windows')
    expect(await detectSystem('darwin')).toBe('mac')
    expect(await detectSystem('linux', async () => 'Linux version 5.15.153.1-microsoft-standard-WSL2')).toBe('wsl')
    expect(await detectSystem('linux', async () => 'Linux version 6.8.0-generic')).toBe('linux')
    expect(await detectSystem('linux', async () => { throw new Error('ENOENT') })).toBe('linux')
  })
})

describe('OS memory, CPU, and process parsers', () => {
  it('computes CPU delta percentage, cores, and span in minutes without spawning', () => {
    const a = [
      { times: { user: 1000, nice: 0, sys: 500, idle: 8500, irq: 0 } },
      { times: { user: 1000, nice: 0, sys: 500, idle: 8500, irq: 0 } },
    ]
    const b = [
      { times: { user: 2500, nice: 0, sys: 1000, idle: 16500, irq: 0 } },
      { times: { user: 1500, nice: 0, sys: 1000, idle: 17500, irq: 0 } },
    ]
    // Delta total = 10000 + 10000 = 20000; delta idle = 8000 + 9000 = 17000; busy = 3000 -> 15%
    expect(cpuDelta(a, T0, b, T0 + 15 * MIN)).toEqual({ pct: 15, cores: 2, minutes: 15 })
    expect(cpuDelta(a, T0, a, T0 + 15 * MIN)).toBeUndefined()
  })

  it('parses macOS vm_stat matching Activity Monitor Memory Used (App + Wired + Compressed)', () => {
    const sample = [
      'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
      'Pages free:                                5900.',
      'Pages active:                            420000.',
      'Pages inactive:                          410000.',
      'Pages wired down:                        145000.',
      'Pages purgeable:                          15000.',
      'Anonymous pages:                         479000.',
      'File-backed pages:                       116000.',
      'Pages occupied by compressor:            269696.',
    ].join('\n')
    // (479000 - 15000 + 145000 + 269696) * 16384 / 1048576 = 878696 / 64 = 13729.625 -> 13730 MiB
    expect(parseVmStatUsedMiB(sample)).toBe(13730)
    expect(parseVmStatUsedMiB('not vm_stat')).toBeUndefined()
  })

  it('parses Linux /proc/meminfo using MemAvailable (excluding reclaimable page cache)', () => {
    const sample = [
      'MemTotal:       16384000 kB',
      'MemFree:          512000 kB',
      'MemAvailable:    8192000 kB',
      'Buffers:          256000 kB',
      'Cached:          7000000 kB',
    ].join('\n')
    expect(parseProcMeminfoUsedMiB(sample)).toEqual({ usedMiB: 8000, totalMiB: 16000 })
  })

  it('parses macOS top -l 1 output including compressed phys_footprint and ignores args/paths', () => {
    const sample = [
      'Processes: 466 total, 2 running, 464 sleeping',
      'PhysMem: 15G used (2471M wired, 4168M compressor), 93M unused.',
      '',
      'PID    PPID  MEM   COMMAND',
      '94771  1723  1771M claude',
      '84237  83761 1.5G+ agy',
      '74893  1     11M-  codex',
      '99693  94771 1024K bash',
      '99694  99693 512B  sh',
    ].join('\n')
    const procs = parseTopProcesses(sample)
    expect(procs.get(94771)).toEqual({ pid: 94771, ppid: 1723, name: 'claude', mib: 1771 })
    expect(procs.get(84237)).toEqual({ pid: 84237, ppid: 83761, name: 'agy', mib: 1536 })
    expect(procs.get(74893)).toEqual({ pid: 74893, ppid: 1, name: 'codex', mib: 11 })
    expect(procs.get(99693)).toEqual({ pid: 99693, ppid: 94771, name: 'bash', mib: 1 })
    expect(procs.get(99694)?.mib).toBeCloseTo(512 / 1_048_576, 6)
  })

  it('parses ps fallback output cleanly and strips any path prefix from comm', () => {
    const sample = [
      '  100     1  204800 /usr/local/bin/claude',
      '  101   100   10240 node',
    ].join('\n')
    const procs = parsePsProcesses(sample)
    expect(procs.get(100)).toEqual({ pid: 100, ppid: 1, name: 'claude', mib: 200 })
    expect(procs.get(101)).toEqual({ pid: 101, ppid: 100, name: 'node', mib: 10 })
  })
})

describe('process tree sums & shared group deduplication', () => {
  const procs = new Map<number, ProcessMemoryRow>([
    [10, { pid: 10, ppid: 1, name: 'claude', mib: 400 }],
    [11, { pid: 11, ppid: 10, name: 'node', mib: 50.4 }],
    [12, { pid: 12, ppid: 11, name: 'rg', mib: 12.2 }],
    // Shared Pi Web: parent pid=20 spawns nextPid=21 which spawns worker pid=22
    [20, { pid: 20, ppid: 1, name: 'node', mib: 120 }],
    [21, { pid: 21, ppid: 20, name: 'node', mib: 380 }],
    [22, { pid: 22, ppid: 21, name: 'esbuild', mib: 40 }],
  ])

  it('sums root plus all descendants for measured sessions', () => {
    expect(sumSubtreeMiB(procs, 10)).toBe(463) // 400 + 50.4 + 12.2 = 462.6 -> 463
    expect(sumSubtreeMiB(procs, 9999)).toBeUndefined()
  })

  it('counts shared server roots only once even when one root is a descendant of another', () => {
    expect(sumSharedGroupMiB(procs, [20, 21])).toBe(540) // 120 + 380 + 40 = 540, NOT 120 + 380 + 40 + 380 + 40
    expect(sumSharedGroupMiB(procs, [9998, 9999])).toBeUndefined()
  })

  it('counts shared sessions with the same group only once when aggregating machine session totals', () => {
    const total = totalUniqueSessionMemoryMiB([
      { memory: { mib: 463, how: 'measured' } },
      { memory: { mib: 540, how: 'shared', group: 'pi-web:0123456789ab:20' } },
      { memory: { mib: 540, how: 'shared', group: 'pi-web:0123456789ab:20' } },
      { memory: { mib: 540, how: 'shared', group: 'pi-web:0123456789ab:20' } },
      { memory: { mib: 180, how: 'shared', group: 'codex:0123456789ab:30' } },
      { memory: { mib: 180, how: 'shared', group: 'codex:0123456789ab:30' } },
      { memory: { mib: 90, how: 'estimate' } },
      {},
    ])
    expect(total).toBe(463 + 540 + 180 + 90)
  })
})

describe('mergeMachineStats (single machine merge, WSL no duplicate, >40m staleness)', () => {
  it('merges multiple sources for the same machine.id, picks newest at, merges hosts by home, and excludes WSL cpu/memory', () => {
    const wslHost: MachineStatsEntry = {
      id: ID_A,
      name: 'win-wsl',
      system: 'wsl',
      at: T0 + 10 * MIN,
      // Even if a buggy sender passed cpu/memory on wsl, merger must strip them
      cpu: { pct: 99, cores: 16, minutes: 15 },
      memory: { usedMiB: 9999, totalMiB: 16384 },
      hosts: [{ home: HOME_1, rssMiB: 520, heapUsedMiB: 310, heapLimitMiB: 4096, wakeLineMiB: 3072 }],
    }
    const winReporterOld: MachineStatsEntry = {
      id: ID_A,
      name: 'WIN-PC',
      system: 'windows',
      at: T0,
      cpu: { pct: 12, cores: 16, minutes: 15 },
      memory: { usedMiB: 10240, totalMiB: 32768 },
    }
    const winReporterNew: MachineStatsEntry = {
      id: ID_A,
      name: 'WIN-PC',
      system: 'windows',
      at: T0 + 15 * MIN,
      cpu: { pct: 24.5, cores: 16, minutes: 15 },
      memory: { usedMiB: 12800, totalMiB: 32768 },
      hosts: [{ home: HOME_2, rssMiB: 280, heapUsedMiB: 150, heapLimitMiB: 4096, wakeLineMiB: 3072 }],
    }
    const staleMac: MachineStatsEntry = {
      id: ID_B,
      name: 'Mac mini',
      system: 'mac',
      at: T0 - 50 * MIN, // > 40 minutes old: must remain with original `at`
      cpu: { pct: 8, cores: 10, minutes: 15 },
      memory: { usedMiB: 11200, totalMiB: 16384 },
    }

    const merged = mergeMachineStats([winReporterOld, wslHost, winReporterNew, staleMac])
    expect(merged).toHaveLength(2)

    const win = merged.find(m => m.id === ID_A)!
    expect(win).toEqual({
      id: ID_A,
      name: 'WIN-PC',
      system: 'windows',
      at: T0 + 15 * MIN,
      cpu: { pct: 24.5, cores: 16, minutes: 15 },
      memory: { usedMiB: 12800, totalMiB: 32768 },
      hosts: [
        { home: HOME_1, rssMiB: 520, heapUsedMiB: 310, heapLimitMiB: 4096, wakeLineMiB: 3072 },
        { home: HOME_2, rssMiB: 280, heapUsedMiB: 150, heapLimitMiB: 4096, wakeLineMiB: 3072 },
      ],
    })

    // Stale (>40 min) machine stays with its original `at`
    const mac = merged.find(m => m.id === ID_B)!
    expect(mac).toEqual(staleMac)
  })

  it('keeps WSL-only machine without cpu or memory', () => {
    const wslOnly: MachineStatsEntry = {
      id: ID_A,
      name: 'wsl-box',
      system: 'wsl',
      at: T0,
      cpu: { pct: 40, cores: 8, minutes: 15 },
      memory: { usedMiB: 4000, totalMiB: 16000 },
      hosts: [{ home: HOME_1, rssMiB: 400, heapUsedMiB: 200, heapLimitMiB: 4096, wakeLineMiB: 3072 }],
    }
    const [entry] = mergeMachineStats([wslOnly])
    expect(entry).toEqual({
      id: ID_A,
      name: 'wsl-box',
      system: 'wsl',
      at: T0,
      hosts: [{ home: HOME_1, rssMiB: 400, heapUsedMiB: 200, heapLimitMiB: 4096, wakeLineMiB: 3072 }],
    })
    expect(entry).not.toHaveProperty('cpu')
    expect(entry).not.toHaveProperty('memory')
  })
})

describe('createMachineSampler timeout isolation & cadence', () => {
  it('omits sample when collector times out (>timeoutMs) without throwing or delaying callers', async () => {
    let now = T0
    const sampler = createMachineSampler({
      system: 'mac',
      intervalMs: 15 * MIN,
      timeoutMs: 40,
      now: () => now,
      readCpus: () => [{ times: { user: 100, nice: 0, sys: 50, idle: 850, irq: 0 } }],
      readMemory: async () => await new Promise(() => { /* hangs forever */ }),
      readProcesses: async () => await new Promise(() => { /* hangs forever */ }),
    })
    const started = Date.now()
    const snap = await sampler.sampleNow()
    const elapsed = Date.now() - started
    expect(elapsed).toBeLessThan(500)
    // Memory & processes timed out cleanly -> omitted, never throws
    expect(snap.stats.memory).toBeUndefined()
    expect(snap.processes.size).toBe(0)
    sampler.dispose()
  })

  it('re-samples at most once per intervalMs and preserves prior sample when a later sample throws', async () => {
    let now = T0
    let memCalls = 0
    let fail = false
    const sampler = createMachineSampler({
      system: 'mac',
      intervalMs: 15 * MIN,
      timeoutMs: 1000,
      now: () => now,
      readCpus: () => [{ times: { user: 100 + memCalls * 500, nice: 0, sys: 50, idle: 850 + memCalls * 500, irq: 0 } }],
      readMemory: async () => {
        memCalls += 1
        if (fail) throw new Error('boom')
        return { usedMiB: 8000 + memCalls * 100, totalMiB: 16384 }
      },
      readProcesses: async () => new Map([[10, { pid: 10, ppid: 1, name: 'claude', mib: 300 }]]),
    })
    const first = await sampler.sampleIfDue()
    expect(first?.stats.memory).toEqual({ usedMiB: 8100, totalMiB: 16384 })
    expect(first?.stats.at).toBe(T0)
    expect(memCalls).toBe(1)

    // 5 minutes later: not due yet -> no new collector call
    now += 5 * MIN
    const cached = await sampler.sampleIfDue()
    expect(cached?.stats.at).toBe(T0)
    expect(memCalls).toBe(1)

    // 15 minutes later, collector throws -> preserves previous stats & original `at` (fail-soft)
    now = T0 + 15 * MIN
    fail = true
    const afterFail = await sampler.sampleIfDue()
    expect(memCalls).toBe(2)
    expect(afterFail?.stats.at).toBe(T0)
    expect(afterFail?.stats.memory).toEqual({ usedMiB: 8100, totalMiB: 16384 })
    sampler.dispose()
  })
})

describe('validation, privacy boundary, and compatibility', () => {
  it('strips unexpected fields (paths/cmdlines/env) from stats and session memory', () => {
    const cleanStats = readMachineStatsReport({
      system: 'mac',
      at: T0,
      cpu: { pct: 18.2, cores: 10, minutes: 15, cmdline: 'secret' },
      memory: { usedMiB: 12000, totalMiB: 16384, path: '/Users/secret' },
      hosts: [{ home: HOME_1, rssMiB: 500, heapUsedMiB: 300, heapLimitMiB: 4096, wakeLineMiB: 3072, cwd: '/secret' }],
      env: { TOKEN: 'leak' },
    })
    expect(cleanStats).toEqual({
      system: 'mac',
      at: T0,
      cpu: { pct: 18.2, cores: 10, minutes: 15 },
      memory: { usedMiB: 12000, totalMiB: 16384 },
      hosts: [{ home: HOME_1, rssMiB: 500, heapUsedMiB: 300, heapLimitMiB: 4096, wakeLineMiB: 3072 }],
    })
    // WSL stats strip cpu and memory at ingress
    expect(readMachineStatsReport({
      system: 'wsl',
      at: T0,
      cpu: { pct: 10, cores: 8, minutes: 15 },
      memory: { usedMiB: 4000, totalMiB: 16000 },
      hosts: [{ home: HOME_1, rssMiB: 300, heapUsedMiB: 150, heapLimitMiB: 4096, wakeLineMiB: 3072 }],
    })).toEqual({
      system: 'wsl',
      at: T0,
      hosts: [{ home: HOME_1, rssMiB: 300, heapUsedMiB: 150, heapLimitMiB: 4096, wakeLineMiB: 3072 }],
    })
    // Session memory rejects paths in group and strips extra keys
    expect(readSessionMemory({ mib: 420, how: 'measured', cmdline: 'x' })).toEqual({ mib: 420, how: 'measured' })
    expect(readSessionMemory({ mib: 540, how: 'shared', group: 'pi-web:0123456789ab:20', extra: 1 })).toEqual({ mib: 540, how: 'shared', group: 'pi-web:0123456789ab:20' })
    expect(readSessionMemory({ mib: 540, how: 'shared', group: '/Users/me/secret' })).toEqual({ mib: 540, how: 'shared' })
    expect(readSessionMemory({ mib: -5, how: 'measured' })).toBeUndefined()
  })

  it('tells which versions run on a machine, and takes nothing for one that is none', () => {
    const of = (versions: unknown) => readMachineStatsReport({ system: 'mac', at: T0, versions })?.versions
    expect(of({ host: '0.8.9', reporter: '0.8.10-hotfix.1', path: '/home/helper' })).toEqual({ host: '0.8.9', reporter: '0.8.10-hotfix.1' })
    expect(of({ reporter: '0.8.10' })).toEqual({ reporter: '0.8.10' })
    for (const none of [undefined, '0.8.10', {}, { host: 'latest' }, { host: 8 }, { reporter: '/home/helper/0.8.10' }, { reporter: '0.8.10 /home/helper' }, { reporter: `0.8.10-${'a'.repeat(40)}` }]) expect(of(none)).toBeUndefined()
  })

  it('names of two reporters on one machine the version further behind, and keeps the host apart from them', () => {
    const one = (versions: MachineStatsEntry['versions'], at = T0): MachineStatsEntry => ({ id: ID_A, name: 'box', system: 'windows', at, ...(versions === undefined ? {} : { versions }) })
    const rows = [one({ reporter: '0.8.10' }), one({ reporter: '0.8.9' }, T0 + MIN), one({ host: '0.8.11' })]
    expect(mergeMachineStats(rows)[0]?.versions).toEqual({ host: '0.8.11', reporter: '0.8.9' })
    expect(mergeMachineStats([...rows].reverse())[0]?.versions).toEqual({ host: '0.8.11', reporter: '0.8.9' })
    expect(mergeMachineStats([one(undefined)])[0]).not.toHaveProperty('versions')
    // One that names none is older than all that do: the newer one beside it does not stand for both.
    for (const mixed of [[one(undefined), ...rows], [...rows, one(undefined)]]) expect(mergeMachineStats(mixed)[0]?.versions).toEqual({ host: '0.8.11' })
    // One that stopped long ago counts no more, whether it named one or not.
    for (const gone of [one({ reporter: '0.8.1' }), one(undefined)]) {
      expect(mergeMachineStats([gone, one({ reporter: '0.8.12' }, T0 + 41 * MIN)])[0]?.versions).toEqual({ reporter: '0.8.12' })
      expect(mergeMachineStats([gone, one({ reporter: '0.8.12' }, T0 + 39 * MIN)])[0]?.versions).not.toEqual({ reporter: '0.8.12' })
    }
  })

  it('old reporter (no stats/memory) works with new host, and new payload preserves stats/memory without breaking old fields', () => {
    // Old reporter -> new host
    const oldBody = {
      machine: { id: ID_A, name: 'old-box' },
      home: HOME_1,
      sessions: [{ id: 'claude-code:a', name: 'a', harness: 'claude-code', state: 'idle' }],
    }
    const oldParsed = readMachineReport(oldBody)
    expect(typeof oldParsed).not.toBe('string')
    if (typeof oldParsed === 'string') return
    expect(oldParsed.report.stats).toBeUndefined()
    expect(oldParsed.report.sessions[0]?.memory).toBeUndefined()

    // New reporter -> new host
    const newBody = {
      ...oldBody,
      stats: { system: 'mac', at: T0, cpu: { pct: 15, cores: 10, minutes: 15 }, memory: { usedMiB: 11000, totalMiB: 16384 } },
      sessions: [{ id: 'claude-code:a', name: 'a', harness: 'claude-code', state: 'idle', memory: { mib: 410, how: 'measured' } }],
    }
    const newParsed = readMachineReport(newBody)
    expect(typeof newParsed).not.toBe('string')
    if (typeof newParsed === 'string') return
    expect(newParsed.report.stats).toEqual({
      system: 'mac',
      at: T0,
      cpu: { pct: 15, cores: 10, minutes: 15 },
      memory: { usedMiB: 11000, totalMiB: 16384 },
    })
    expect(newParsed.report.sessions[0]?.memory).toEqual({ mib: 410, how: 'measured' })

    // MachineReports preserves prior stats when a subsequent report omits stats (e.g., timeout)
    const reports = new MachineReports('', () => T0 + 1000)
    expect(reports.take(newParsed.report, 'd1')).toBe(true)
    expect(reports.take(oldParsed.report, 'd1')).toBe(true)
    expect(reports.statsEntries()).toEqual([{
      id: ID_A,
      name: 'old-box',
      system: 'mac',
      at: T0,
      cpu: { pct: 15, cores: 10, minutes: 15 },
      memory: { usedMiB: 11000, totalMiB: 16384 },
    }])
  })

  it('attaches estimate memory to live DSH sessions only and omits memory for sleeping DSH sessions', () => {
    const deps: UserSessionListDeps = {
      live: id => id === 'session-11111111',
      joined: () => true,
      archived: () => false,
      agent: () => undefined,
      role: () => null,
      taint: () => {},
      idem: new PromptIdempotency(),
      ids: () => ['session-11111111', 'session-22222222'],
      name: id => id,
      team: () => null,
      mtimeMs: () => T0,
      memory: id => id === 'session-11111111' ? { mib: 180, how: 'estimate' } : { mib: 999, how: 'estimate' },
    }
    const { sessions } = listUserSessions(deps)
    expect(sessions.find(s => s.id === 'session-11111111')?.memory).toEqual({ mib: 180, how: 'estimate' })
    expect(sessions.find(s => s.id === 'session-22222222')?.memory).toBeUndefined()
  })
})

describe('reporter daemon mode never blocks first report or asked pollers on stats sampling (FIRST-204)', () => {
  const dirs: string[] = []
  const tmpDir = (prefix: string): string => { const d = mkdtempSync(join(tmpdir(), prefix)); dirs.push(d); return d }
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
  })

  it('fires first POST and all 3 GET /asked pollers immediately on Linux under fake timers without waiting for /proc/version or first sample', async () => {
    vi.useFakeTimers()
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const { reporter } = await import('../../cli/reporter.mjs')
    const home = tmpDir('f204-home-'), folder = tmpDir('f204-cli-')
    let posts = 0, askedStarted = 0
    const rep = reporter({
      homeName: 'test-home',
      machine: { id: ID_A, name: 'LinuxBox' },
      home: HOME_1,
      files: home,
      folder,
      sources: [],
      call: async (method: string, path: string) => {
        if (method === 'POST' && path === '/__dsh_a2a/user/sessions') { posts += 1; return { ok: true, count: 0 } }
        if (method === 'GET' && path.startsWith('/__dsh_a2a/user/sessions/asked')) { askedStarted += 1; return await new Promise(() => undefined) }
        return { ok: true }
      },
    })
    void rep.on(60)
    try {
      await vi.advanceTimersByTimeAsync(10)
    } finally {
      spy.mockRestore()
    }
    expect(posts).toBe(1)
    expect(askedStarted).toBe(3)
  })

  it('sends first report & 3 /asked pollers immediately while detectSystem and first sample are pending, then attaches stats & memory on the next report once ready', async () => {
    vi.useFakeTimers()
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const { reporter } = await import('../../cli/reporter.mjs')
    const home = tmpDir('f204-slow-home-'), folder = tmpDir('f204-slow-cli-')
    mkdirSync(join(home, '.claude', 'sessions'), { recursive: true })
    mkdirSync(join(home, '.claude', 'projects', '-work'), { recursive: true })
    writeFileSync(join(home, '.claude', 'sessions', `${String(process.pid)}.json`), JSON.stringify({
      pid: process.pid,
      sessionId: '66666666-6666-4666-8666-666666666666',
      name: 'slow-test',
      cwd: '/work',
      status: 'idle',
      statusUpdatedAt: T0,
    }))
    writeFileSync(join(home, '.claude', 'projects', '-work', '66666666-6666-4666-8666-666666666666.jsonl'), '')

    let resolveOs!: (sys: 'mac') => void
    const slowDetect = () => new Promise<'mac'>(r => { resolveOs = r })
    let resolveMem!: (mem: { usedMiB: number; totalMiB: number }) => void
    let resolveProcs!: (procs: Map<number, ProcessMemoryRow>) => void
    const slowSampler = (opts: Parameters<typeof createMachineSampler>[0]) => createMachineSampler({
      ...opts,
      now: () => T0,
      readMemory: () => new Promise(r => { resolveMem = r }),
      readProcesses: () => new Promise(r => { resolveProcs = r }),
    })

    const sent: Array<Record<string, any>> = []
    let askedStarted = 0
    const rep = reporter({
      homeName: 'test-home',
      machine: { id: ID_A, name: 'SlowBox' },
      home: HOME_1,
      files: home,
      folder,
      sources: ['claude-code'],
      detectOs: slowDetect,
      makeSampler: slowSampler,
      call: async (method: string, path: string, body?: unknown) => {
        if (method === 'POST' && path === '/__dsh_a2a/user/sessions') {
          const text = Buffer.isBuffer(body) ? gunzipSync(body).toString('utf8') : String(body)
          sent.push(JSON.parse(text))
          return { ok: true, count: 1 }
        }
        if (method === 'GET' && path.startsWith('/__dsh_a2a/user/sessions/asked')) {
          askedStarted += 1
          return await new Promise(() => undefined)
        }
        return { ok: true }
      },
    })

    void rep.on(60)
    try {
      // First report + 3 page pollers fire IMMEDIATELY even while detectOs & first sample never resolved yet
      await vi.advanceTimersByTimeAsync(10)
      expect(sent).toHaveLength(1)
      expect(askedStarted).toBe(3)
      expect(sent[0]?.stats).toBeUndefined()
      expect(sent[0]?.sessions?.[0]?.memory).toBeUndefined()

      // Now slow detectSystem + slow first sample complete
      resolveOs('mac')
      await Promise.resolve()
      await Promise.resolve()
      resolveMem({ usedMiB: 9000, totalMiB: 16384 })
      resolveProcs(new Map([[process.pid, { pid: process.pid, ppid: 1, name: 'claude', mib: 320 }]]))
      await Promise.resolve()
      await Promise.resolve()

      // Next scheduled report carries stats & per-session memory
      await vi.advanceTimersByTimeAsync(60_000)
      expect(sent.length).toBeGreaterThanOrEqual(2)
      expect(sent[1]?.stats).toEqual({
        system: 'mac',
        at: T0,
        memory: { usedMiB: 9000, totalMiB: 16384 },
        versions: { reporter: (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version },
      })
      expect(sent[1]?.sessions?.[0]?.memory).toEqual({ mib: 320, how: 'measured' })
    } finally {
      spy.mockRestore()
    }
  })

  it('preserves previous system memory when readMemory returns undefined on non-WSL', async () => {
    let clock = T0
    let memReply: { usedMiB: number; totalMiB: number } | undefined = { usedMiB: 10_000, totalMiB: 16_384 }
    const sampler = createMachineSampler({
      system: 'mac',
      now: () => clock,
      readCpus: () => [{ times: { user: 100, nice: 0, sys: 50, idle: 850, irq: 0 } }],
      readMemory: async () => memReply,
      readProcesses: async () => new Map(),
    })
    const s1 = await sampler.sampleNow()
    expect(s1.stats.memory).toEqual({ usedMiB: 10_000, totalMiB: 16_384 })

    clock += 15 * MIN
    memReply = undefined
    const s2 = await sampler.sampleNow()
    expect(s2.stats.memory).toEqual({ usedMiB: 10_000, totalMiB: 16_384 })
    sampler.dispose()
  })

  it('windowsProcesses spawns isolated short-lived windows-procs.ps1 with windowsHide, parses JSON, and kills only itself on timeout', async () => {
    vi.stubEnv('SystemRoot', 'C:\\Windows')
    const { EventEmitter } = await import('node:events')
    const { PassThrough } = await import('node:stream')
    const { windowsProcesses } = await import('../../cli/windows-console.mjs')
    try {
    const spawned: Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }> = []
    const okOut = await windowsProcesses(5_000, ((cmd: string, args: string[], opts: Record<string, unknown>) => {
      spawned.push({ cmd, args, opts })
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), kill: vi.fn() })
      queueMicrotask(() => {
        child.stdout.end(JSON.stringify({ procs: [{ pid: 42, ppid: 1, name: 'claude.exe', mib: 256.5 }] }))
        child.emit('close', 0)
      })
      return child
    }) as never)

    expect(okOut).toEqual([{ pid: 42, ppid: 1, name: 'claude.exe', mib: 256.5 }])
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.args.join(' ')).toContain('windows-procs.ps1')
    expect(spawned[0]!.args.join(' ')).not.toContain('windows-console.ps1')
    expect(spawned[0]!.opts.windowsHide).toBe(true)

    // Timeout kills only its own short-lived child and returns undefined
    let killed = false
    const timedOut = await windowsProcesses(30, (() => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        kill: vi.fn(() => { killed = true }),
      })
      return child
    }) as never)
    expect(timedOut).toBeUndefined()
    expect(killed).toBe(true)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('attaches shared memory without leaking PIDs in memory.group for Pi Web rows via reporter.once()', async () => {
    const { createServer } = await import('node:http')
    const { reporter } = await import('../../cli/reporter.mjs')
    const { gunzipSync } = await import('node:zlib')
    const fakeHome = tmpDir('a2a-shared-mem-')
    const piDir = join(fakeHome, '.pi', 'agent')
    const sessDir = join(piDir, 'sessions', 'proj')
    const runDir = join(piDir, 'pi-web-run')
    const piId = '77777777-7777-4777-8777-777777777777'
    const sessPath = join(sessDir, `2026-12-29_${piId}.jsonl`)
    mkdirSync(sessDir, { recursive: true })
    mkdirSync(runDir, { recursive: true })
    writeFileSync(sessPath, JSON.stringify({ type: 'session', id: piId, cwd: '/work' }) + '\n')
    writeFileSync(join(piDir, 'pi-web-session-index.json'), JSON.stringify({
      entries: { [sessPath]: { info: { id: piId, path: sessPath, name: 'pi-shared' } } },
    }))
    const piApi = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ runningSessionIds: [], awaitingInputSessionIds: [] }))
    })
    await new Promise<void>(go => piApi.listen(0, '127.0.0.1', go))
    const piPort = (piApi.address() as { port: number }).port
    writeFileSync(join(runDir, `${String(process.pid)}.json`), JSON.stringify({
      pid: process.pid, nextPid: process.pid, port: piPort,
    }))
    try {

    const sent: Array<{ sessions?: Array<{ id: string; memory?: { mib: number; how: string; group?: string } }> }> = []
    const rep = reporter({
      machine: { id: ID_A, name: 'shared-box' },
      home: HOME_1,
      homeName: 'h',
      files: fakeHome,
      folder: join(fakeHome, '.a2a'),
      says: false,
      sources: ['pi-web'],
      detectOs: async () => 'mac',
      makeSampler: () => ({
        latest: () => undefined,
        sampleNow: async () => ({ stats: { system: 'mac', at: T0 }, processes: new Map([[process.pid, { pid: process.pid, ppid: 1, name: 'node', mib: 480 }]]), durationMs: 1 }),
        sampleIfDue: async () => ({ stats: { system: 'mac', at: T0 }, processes: new Map([[process.pid, { pid: process.pid, ppid: 1, name: 'node', mib: 480 }]]), durationMs: 1 }),
        triggerIfDue: () => {},
        start: () => {},
        dispose: () => {},
      }),
      bytes: async () => undefined,
      fails: () => {},
      call: async (method: string, path: string, body: unknown) => {
        if (method === 'POST' && path === '/__dsh_a2a/user/sessions') {
          const text = Buffer.isBuffer(body) ? gunzipSync(body).toString('utf8') : String(body)
          sent.push(JSON.parse(text))
        }
        return { ok: true }
      },
    })

    await rep.once()
    expect(sent).toHaveLength(1)
    const piRow = sent[0]?.sessions?.find(s => s.id === `pi-web:${piId}`)
    expect(piRow?.memory).toEqual({
      mib: 480,
      how: 'shared',
      group: `pi-web:${ID_A}:${HOME_1}`,
    })
    } finally {
      piApi.closeAllConnections()
      await new Promise<void>(go => piApi.close(() => go()))
    }
  })
})
