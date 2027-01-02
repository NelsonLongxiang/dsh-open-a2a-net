// @vitest-environment node
/**
 * End-to-end mesh tests for TASK-198 `machineStats` and per-session `memory` on `GET/POST /__dsh_a2a/user/sessions`.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bootNode, bootWithRetry, MockGuiConnection, postJson, reservePorts, tmpHome, type MeshNode } from './harness.ts'
import { issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import type { OwnerAction } from '../../src/superagent/host/owner-delegate-scope.ts'
import { totalUniqueSessionMemoryMiB } from '../../src/machine-stats.ts'
import { mkdtempSync } from '../temp-dirs.ts'

beforeEach(() => { vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') }) })
const open: Array<() => Promise<unknown>> = []
afterEach(async () => { vi.useRealTimers(); vi.unstubAllGlobals(); for (const close of open.splice(0).reverse()) await close() })

const PACKAGE = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }
const T0 = Date.now()
const MIN = 60_000
const WIN_ID = 'aa11bb22cc33'
const MAC_ID = 'dd44ee55ff66'
const HOME_WIN = '111111111111'
const HOME_WSL = '222222222222'
const HOME_MAC = '333333333333'

let made = 0
const token = (n: MeshNode, ...scope: OwnerAction[]): string => {
  const id = `ms${String(++made)}`
  const io = {
    read: (p: string) => { try { return readFileSync(p, 'utf8') } catch { return undefined } },
    write: (p: string, text: string) => { writeFileSync(p, text) },
    now: () => new Date(),
    random: () => ({ id, token: `dshod_ms-${id}` }),
  }
  return issueOwnerDelegate(join(n.home, 'a2a', 'owner-delegates.json'), id, 30, io, scope.length === 0 ? undefined : scope).token
}

const host = async (home = tmpHome()): Promise<MeshNode> => await bootWithRetry(async () => {
  const [port] = await reservePorts(1)
  const node = await bootNode({ name: 'H', session: 'stats-host', team: 'dsh', agentId: 'session-aaaaaaaa11112222', sessionNodes: true, port, home, peers: [] })
  node.ctx.plugin(MockGuiConnection)
  await postJson(node.baseUrl, '/__dsh_a2a/join', { id: 'session-aaaaaaaa11112222' })
  open.push(() => node.dispose())
  return node
})

const getList = async (n: MeshNode, delegate: string, query = ''): Promise<Record<string, any>> => {
  const res = await fetch(`${n.baseUrl}/__dsh_a2a/user/sessions${query}`, { headers: { 'X-DSH-Owner-Delegate': delegate } })
  return { status: res.status, ...await res.json() as object }
}

const postReport = async (n: MeshNode, delegate: string, payload: object): Promise<Record<string, any>> => {
  const res = await fetch(`${n.baseUrl}/__dsh_a2a/user/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-DSH-Owner-Delegate': delegate },
    body: JSON.stringify(payload),
  })
  return { status: res.status, ...await res.json() as object }
}

describe('machineStats & per-session memory over HTTP', () => {
  it('merges Windows + WSL into one machine without duplicating CPU/memory, preserves >40m stale at, hides stats/memory from session.list-only delegates, and exposes them to session.read & owner', async () => {
    const n = await host()
    // Seed a synthetic log for our live DSH session (2 MiB -> 18 MiB at 9x estimate)
    const liveLogDir = join(n.home, 'sessions', '2026-12', 'session-aaaaaaaa11112222')
    mkdirSync(liveLogDir, { recursive: true })
    writeFileSync(join(liveLogDir, 'session.1.jsonl'), 'x'.repeat(2 * 1024 * 1024))
    // Seed a sleeping joined session (not in liveRoots) with a 3 MiB log -> must NOT have `memory`
    const asleepId = 'session-bbbbbbbb33334444'
    const asleepLogDir = join(n.home, 'sessions', '2026-12', asleepId)
    mkdirSync(asleepLogDir, { recursive: true })
    writeFileSync(join(asleepLogDir, 'session.1.jsonl'), 'y'.repeat(3 * 1024 * 1024))
    await postJson(n.baseUrl, '/__dsh_a2a/join', { id: asleepId }).catch(() => undefined)
    // Persist sleeping session directly in joined-sessions store if join rejected cold
    const joinedPath = join(n.home, 'a2a', 'joined-sessions.json')
    try {
      const cur = JSON.parse(readFileSync(joinedPath, 'utf8'))
      if (Array.isArray(cur.sessions) && !cur.sessions.includes(asleepId)) {
        cur.sessions.push(asleepId)
        writeFileSync(joinedPath, JSON.stringify(cur))
      }
    } catch { /* ignore */ }

    const rep = token(n, 'session.report')
    const listOnly = token(n, 'session.list')
    const reader = token(n, 'session.list', 'session.read')

    // 1. WSL reporter sends hosts + bogus cpu/memory (must be stripped)
    const wslRes = await postReport(n, rep, {
      machine: { id: WIN_ID, name: 'win-wsl' },
      home: HOME_WSL,
      stats: {
        system: 'wsl',
        at: T0 - 5 * MIN,
        cpu: { pct: 99, cores: 16, minutes: 15 },
        memory: { usedMiB: 9999, totalMiB: 32768 },
        hosts: [{ home: HOME_WSL, rssMiB: 480, heapUsedMiB: 260, heapLimitMiB: 4096, wakeLineMiB: 3072 }],
      },
      sessions: [],
    })
    expect(wslRes.status).toBe(200)

    // 2. Outer Windows reporter for the SAME board UUID sends real cpu + memory + shared Pi Web & Codex sessions
    const winRes = await postReport(n, rep, {
      machine: { id: WIN_ID, name: 'OFFICE-WIN' },
      home: HOME_WIN,
      stats: {
        system: 'windows',
        at: T0 - 2 * MIN,
        cpu: { pct: 22.4, cores: 16, minutes: 15 },
        memory: { usedMiB: 14200, totalMiB: 32768 },
        // What the host runs is not for a reporter to say.
        versions: { host: '0.0.1', reporter: '0.8.50' },
      },
      sessions: [
        { id: 'claude-code:11111111-1111-4111-8111-111111111111', name: 'cc-1', harness: 'claude-code', state: 'idle', memory: { mib: 420, how: 'measured' } },
        { id: 'pi-web:22222222-2222-4222-8222-222222222222', name: 'pi-1', harness: 'pi-web', state: 'idle', memory: { mib: 510, how: 'shared', group: `pi-web:${WIN_ID}:100` } },
        { id: 'pi-web:33333333-3333-4333-8333-333333333333', name: 'pi-2', harness: 'pi-web', state: 'idle', memory: { mib: 510, how: 'shared', group: `pi-web:${WIN_ID}:100` } },
      ],
    })
    expect(winRes.status).toBe(200)

    // 3. Stale Mac reporter (>40 min old `at`)
    const staleAt = T0 - 55 * MIN
    const macRes = await postReport(n, rep, {
      machine: { id: MAC_ID, name: 'Stale Mac' },
      home: HOME_MAC,
      stats: {
        system: 'mac',
        at: staleAt,
        cpu: { pct: 11.5, cores: 10, minutes: 15 },
        memory: { usedMiB: 12000, totalMiB: 16384 },
      },
      sessions: [],
    })
    expect(macRes.status).toBe(200)

    // 4. Old reporter (omitting `stats` & `memory`) on a separate home works without error
    const oldRes = await postReport(n, rep, {
      machine: { id: '998877665544', name: 'Old Reporter' },
      home: '444444444444',
      sessions: [{ id: 'claude-code:44444444-4444-4444-8444-444444444444', name: 'old', harness: 'claude-code', state: 'idle' }],
    })
    expect(oldRes.status).toBe(200)

    // Delegate with ONLY `session.list` (no `session.read`) must NOT see `machineStats` or `sessions[].memory`
    const gotListOnly = await getList(n, listOnly)
    expect(gotListOnly.status).toBe(200)
    expect(gotListOnly.machineStats).toBeUndefined()
    for (const row of gotListOnly.sessions ?? []) expect(row.memory).toBeUndefined()

    // Owner login (cookie) sees `machineStats` and `sessions[].memory`
    const ownerRes = await fetch(`${n.baseUrl}/__dsh_a2a/user/sessions`, { headers: { Cookie: 'dsh-auth-test=1' } })
    const gotOwner = await ownerRes.json() as Record<string, any>
    expect(ownerRes.status).toBe(200)
    expect(Array.isArray(gotOwner.machineStats)).toBe(true)

    // Verify with `session.list` + `session.read` delegate
    let gotReader: Record<string, any> = {}
    await vi.waitFor(async () => {
      gotReader = await getList(n, reader)
      expect(gotReader.status).toBe(200)
      expect(Array.isArray(gotReader.machineStats)).toBe(true)
      // Host's own machineStats entry (with hosts[] matching wakeGuard) is present
      if (gotReader.machine?.id) {
        const own = gotReader.machineStats.find((m: any) => m.id === gotReader.machine.id)
        expect(own?.hosts?.[0]).toMatchObject({
          home: expect.stringMatching(/^[0-9a-f]{12}$/),
          rssMiB: expect.any(Number),
          heapUsedMiB: expect.any(Number),
          heapLimitMiB: expect.any(Number),
          wakeLineMiB: expect.any(Number),
        })
        expect(own?.versions).toEqual({ host: PACKAGE.version })
      }
    }, { timeout: 5_000 })

    // The one in WSL names no version, so none is told for the two.
    const winEntry = gotReader.machineStats.find((m: any) => m.id === WIN_ID)
    expect(winEntry).toEqual({
      id: WIN_ID,
      name: 'OFFICE-WIN',
      system: 'windows',
      at: T0 - 2 * MIN,
      cpu: { pct: 22.4, cores: 16, minutes: 15 },
      memory: { usedMiB: 14200, totalMiB: 32768 },
      hosts: [{ home: HOME_WSL, rssMiB: 480, heapUsedMiB: 260, heapLimitMiB: 4096, wakeLineMiB: 3072 }],
    })

    // Stale Mac (>40 min) keeps original `at`
    const macEntry = gotReader.machineStats.find((m: any) => m.id === MAC_ID)
    expect(macEntry?.at).toBe(staleAt)

    // Shared group counted once
    const winSessions = gotReader.sessions.filter((s: any) => s.machine?.id === WIN_ID)
    expect(totalUniqueSessionMemoryMiB(winSessions)).toBe(420 + 510)

    // Live DSH session has estimate memory (2 MiB * 9 = 18 MiB); sleeping DSH session has no memory
    const liveDsh = gotReader.sessions.find((s: any) => s.id === 'session-aaaaaaaa11112222')
    expect(liveDsh?.memory).toEqual({ mib: 18, how: 'estimate' })
    const asleepDsh = gotReader.sessions.find((s: any) => s.id === asleepId)
    if (asleepDsh !== undefined) expect(asleepDsh.memory).toBeUndefined()

    // Old reporter session has no memory and did not break anything
    const oldRow = gotReader.sessions.find((s: any) => s.id === 'claude-code:44444444-4444-4444-8444-444444444444')
    expect(oldRow).toBeDefined()
    expect(oldRow.memory).toBeUndefined()
  })

  it('reporter.once() sends real stats and measured session memory to host without leaking pid or paths', async () => {
    const n = await host()
    const rep = token(n, 'session.report')
    const reader = token(n, 'session.list', 'session.read')
    const fakeHome = mkdtempSync(join(tmpdir(), 'a2a-stats-rep-'))
    const folder = join(fakeHome, '.a2a')
    mkdirSync(join(fakeHome, '.claude', 'sessions'), { recursive: true })
    mkdirSync(join(fakeHome, '.claude', 'projects', '-work'), { recursive: true })
    writeFileSync(join(fakeHome, '.claude', 'sessions', `${String(process.pid)}.json`), JSON.stringify({
      pid: process.pid,
      sessionId: '55555555-5555-4555-8555-555555555555',
      name: 'live-cc',
      cwd: '/work',
      status: 'idle',
      statusUpdatedAt: T0,
    }))
    writeFileSync(join(fakeHome, '.claude', 'projects', '-work', '55555555-5555-4555-8555-555555555555.jsonl'), '')

    const { reporter } = await import('../../cli/reporter.mjs')
    let sentPayload: any
    const r = reporter({
      call: async (method: string, path: string, body: unknown, _ms: number, headers: Record<string, string> = {}) => {
        if (method === 'POST' && path === '/__dsh_a2a/user/sessions') {
          const text = Buffer.isBuffer(body) ? (await import('node:zlib')).gunzipSync(body).toString('utf8') : String(body)
          sentPayload = JSON.parse(text)
        }
        const res = await fetch(`${n.baseUrl}${path}`, {
          method,
          headers: { 'X-DSH-Owner-Delegate': rep, 'Content-Type': 'application/json', ...headers },
          body: body as BodyInit,
        })
        return await res.json()
      },
      bytes: async () => undefined,
      fails: (msg: string) => { throw new Error(msg) },
      homeName: 'test-host',
      machine: { id: 'aabbccddeeff', name: 'local-test' },
      home: '1234567890ab',
      files: fakeHome,
      folder,
      says: false,
      sources: ['claude-code'],
    })

    const { out } = await r.once()
    expect(out.ok).toBe(true)
    expect(sentPayload.stats).toBeDefined()
    expect(sentPayload.stats.system).toMatch(/^(mac|linux|windows|wsl)$/)
    expect(sentPayload.stats.at).toBeGreaterThan(0)
    // Never leaks pid on the wire
    expect(sentPayload.sessions[0]).not.toHaveProperty('pid')
    if (process.platform !== 'win32' && sentPayload.stats.system !== 'wsl') {
      expect(sentPayload.stats.memory?.totalMiB).toBeGreaterThan(0)
      expect(sentPayload.sessions[0].memory).toEqual({ mib: expect.any(Number), how: 'measured' })
      expect(sentPayload.sessions[0].memory.mib).toBeGreaterThan(0)
    }

    const got = await getList(n, reader)
    const entry = got.machineStats.find((m: any) => m.id === 'aabbccddeeff')
    expect(entry).toBeDefined()
    expect(entry.system).toBe(sentPayload.stats.system)
    expect(entry.versions).toEqual({ reporter: PACKAGE.version })
  })
})
