// @vitest-environment node
/**
 * DSH 0.4 introduces permanent session deletion (`workspace/session-deleted`, `{ sessionIds }`), which does not emit
 * `workspace/session-archived` and removes the session from `workspaceRegistry` and `archivedSessionIds`.
 *
 * Every cleanup line in the handler is pinned by assertions on disk files (`a2a/joined.json`, `a2a/canvas.json`,
 * `a2a/goal-pickup.json`, `cordis.patch.yml`), live routing (`sessionNodes`), and a full host restart on the same home.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bootNode, postJson, runContext, type MeshNode } from './harness.ts'

const ROOT_ID = 'session-del040-root'
const CHILD_ID = 'session-del040-child'
const SECOND_ID = 'session-del040-peer2'
const nodes: MeshNode[] = []

afterEach(async () => {
  for (const node of nodes.splice(0).reverse()) await node.dispose()
  vi.unstubAllGlobals()
})

const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, 'utf8')) as T
const readSavedSeatNames = (home: string): Record<string, string> => {
  const file = join(home, 'cordis.patch.yml')
  if (!existsSync(file)) return {}
  const text = readFileSync(file, 'utf8')
  const match = text.match(/seatNames:\s*(\{[^\n]*\})/)
  return match ? JSON.parse(match[1]!) as Record<string, string> : {}
}
const canvasMembers = (home: string, team: string): string[] => {
  const file = join(home, 'a2a', 'canvas.json')
  if (!existsSync(file)) return []
  const data = readJson<{ teams?: Array<{ name: string; members?: string[] }> }>(file)
  return data.teams?.find(t => t.name === team)?.members ?? []
}
const joinedIds = (home: string): string[] => {
  const file = join(home, 'a2a', 'joined.json')
  if (!existsSync(file)) return []
  const data = readJson<{ sessions?: string[] }>(file)
  return data.sessions ?? []
}
const goalPickupIds = (home: string): string[] => {
  const file = join(home, 'a2a', 'goal-pickup.json')
  if (!existsSync(file)) return []
  return Object.keys(readJson<Record<string, unknown>>(file))
}
const emitDeleted = async (n: MeshNode, sessionIds: readonly unknown[]): Promise<void> => {
  await (n.ctx as unknown as { parallel(name: string, payload: unknown): Promise<void> }).parallel('workspace/session-deleted', { sessionIds })
}
const installFakeGoals = (n: MeshNode, sessionId: string, onResume: (id: string) => void): void => {
  const active = { id: 'goal-del040', revision: 1, phase: 'active', activation: 'armed', roundsStarted: 1, maxGoalRounds: 5 }
  n.ctx.provide('goals' as never, {
    get: (agent: { id: string }) => (String(agent.id) === sessionId ? active : undefined),
    resume: (agent: { id: string }) => { onResume(String(agent.id)) },
    disarm: () => {},
  } as never)
}

describe('DSH 0.4 workspace/session-deleted cleanup', () => {
  it('cleans join, canvas, mounted node, goal-pickup, and seatName on disk and stays gone after host restart', async () => {
    vi.stubGlobal('WebSocket', function () { throw Error('no socket') })
    const resumedBefore: string[] = []
    const n = await bootNode({
      name: 'del040',
      session: 'del040',
      team: 'dsh',
      agentId: ROOT_ID,
      sessionNodes: true,
      goalPickup: true,
      goalPickupOnRestart: true,
    })
    nodes.push(n)
    n.ctx.provide('workspaceRegistry', { archivedSessionIds: [] as string[] } as never)
    installFakeGoals(n, ROOT_ID, id => resumedBefore.push(id))

    // Join, add to canvas team, assign seatName, and arm a persisted goal pickup record.
    expect((await postJson(n.baseUrl, '/__dsh_a2a/join', { id: ROOT_ID })).status).toBe(200)
    expect(await (await postJson(n.baseUrl, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: ROOT_ID })).json()).toMatchObject({ ok: true })
    expect((await postJson(n.baseUrl, '/__dsh_a2a/owner-settings', { seatNames: { [ROOT_ID]: '待删开发席' } })).status).toBe(200)
    ;(n.ctx as unknown as { emit(name: string, payload: unknown): void }).emit('goal/changed', { agent: n.agents.agent })

    // Pre-conditions on disk and live routing.
    expect(joinedIds(n.home)).toContain(ROOT_ID)
    expect(canvasMembers(n.home, 'ops')).toContain(ROOT_ID)
    expect(goalPickupIds(n.home)).toContain(ROOT_ID)
    expect(readSavedSeatNames(n.home)).toEqual({ [ROOT_ID]: '待删开发席' })
    const routeBefore = await n.ctx.tools.get('a2a_route')!.execute({ team: 'dsh/del040-r', message: 'before deletion' }, runContext()) as { ok: boolean }
    expect(routeBefore.ok).toBe(true)

    // Permanently delete the session (agent still present so sessionNodes.delete is independently exercised).
    await emitDeleted(n, [ROOT_ID])

    // 1. Live runtime node unmounted immediately (before any syncJoinedFromDisk or agent/disposed).
    const whoAfter = await n.ctx.tools.get('a2a_whoami')!.execute({}, runContext(n.agents.agent)) as { node?: { joined?: boolean; live?: boolean } }
    expect(whoAfter.node).toMatchObject({ joined: false, live: false })
    const routeAfter = await n.ctx.tools.get('a2a_route')!.execute({ team: 'dsh/del040-r', message: 'after deletion' }, runContext()) as { ok: boolean }
    expect(routeAfter.ok).toBe(false)
    expect(JSON.stringify(n.agents.agent!.session.events)).not.toContain('after deletion')

    // 2. Every durable file on disk has the deleted session removed.
    expect(joinedIds(n.home)).not.toContain(ROOT_ID)
    expect(canvasMembers(n.home, 'ops')).not.toContain(ROOT_ID)
    expect(goalPickupIds(n.home)).not.toContain(ROOT_ID)
    expect(readSavedSeatNames(n.home)).not.toHaveProperty(ROOT_ID)
    const settingsAfter = await fetch(n.baseUrl + '/__dsh_a2a/owner-settings').then(r => r.json()) as { seatNames: Record<string, string> }
    expect(settingsAfter.seatNames).not.toHaveProperty(ROOT_ID)

    // 3. Restart the host on the same home and verify nothing comes back from disk or triggers goal pickup boot.
    const home = n.home
    const savedSeatNames = readSavedSeatNames(home)
    await n.dispose()
    nodes.pop()

    const resumedAfterRestart: string[] = []
    const restarted = await bootNode({
      name: 'del040',
      session: 'del040',
      team: 'dsh',
      agentId: ROOT_ID,
      home,
      sessionNodes: true,
      goalPickup: true,
      goalPickupOnRestart: true,
      seatNames: savedSeatNames,
    })
    nodes.push(restarted)
    restarted.ctx.provide('workspaceRegistry', { archivedSessionIds: [] as string[] } as never)
    installFakeGoals(restarted, ROOT_ID, id => resumedAfterRestart.push(id))

    const st = await fetch(restarted.baseUrl + '/__dsh_a2a/state').then(r => r.json()) as {
      sessions: Array<{ id: string; joined: boolean }>
      canvas: { teams: Array<{ name: string; members: Array<string | { id: string }> }> }
    }
    expect(st.sessions.find(s => s.id === ROOT_ID)?.joined ?? false).toBe(false)
    const teamMembers = (st.canvas.teams.find(t => t.name === 'ops')?.members ?? []).map(m => (typeof m === 'string' ? m : m.id))
    expect(teamMembers).not.toContain(ROOT_ID)
    const restartedSettings = await fetch(restarted.baseUrl + '/__dsh_a2a/owner-settings').then(r => r.json()) as { seatNames: Record<string, string> }
    expect(restartedSettings.seatNames).not.toHaveProperty(ROOT_ID)
    expect(goalPickupIds(home)).not.toContain(ROOT_ID)
    expect(resumedAfterRestart).toEqual([])
    expect(resumedBefore).toEqual([])
  }, 30_000)

  it('cleans a multi-session batch containing an unjoined descendant without error or false leave audit', async () => {
    vi.stubGlobal('WebSocket', function () { throw Error('no socket') })
    const n = await bootNode({
      name: 'del040-batch',
      session: 'del040-batch',
      team: 'dsh',
      agentId: ROOT_ID,
      sessionNodes: true,
      goalPickup: true,
      goalPickupOnRestart: true,
    })
    nodes.push(n)
    n.ctx.provide('workspaceRegistry', { archivedSessionIds: [] as string[] } as never)

    // Seed ROOT_ID (live joined) + SECOND_ID (cold joined in disk files), while CHILD_ID is never joined.
    expect((await postJson(n.baseUrl, '/__dsh_a2a/join', { id: ROOT_ID })).status).toBe(200)
    expect(await (await postJson(n.baseUrl, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: ROOT_ID })).json()).toMatchObject({ ok: true })
    expect((await postJson(n.baseUrl, '/__dsh_a2a/owner-settings', { seatNames: { [ROOT_ID]: '根席', [SECOND_ID]: '次席' } })).status).toBe(200)

    // Restart with both ROOT_ID and SECOND_ID present in joined.json, canvas.json, goal-pickup.json, and seatNames.
    const home = n.home
    const savedSeatNames = readSavedSeatNames(home)
    await n.dispose()
    nodes.pop()

    mkdirSync(join(home, 'a2a'), { recursive: true })
    writeFileSync(join(home, 'a2a', 'joined.json'), JSON.stringify({ sessions: [ROOT_ID, SECOND_ID] }))
    const canvasPath = join(home, 'a2a', 'canvas.json')
    const canvas = readJson<{ formatVersion: number; revision: number; teams: Array<{ name: string; members: string[] }> }>(canvasPath)
    canvas.teams.find(t => t.name === 'ops')!.members.push(SECOND_ID)
    writeFileSync(canvasPath, JSON.stringify(canvas))
    writeFileSync(join(home, 'a2a', 'goal-pickup.json'), JSON.stringify({
      [ROOT_ID]: { goal: 'g-root', at: Date.now() },
      [CHILD_ID]: { goal: 'g-child', at: Date.now() },
      [SECOND_ID]: { goal: 'g-second', at: Date.now() },
    }))

    const n2 = await bootNode({
      name: 'del040-batch',
      session: 'del040-batch',
      team: 'dsh',
      agentId: ROOT_ID,
      home,
      sessionNodes: true,
      goalPickup: true,
      goalPickupOnRestart: true,
      seatNames: savedSeatNames,
    })
    nodes.push(n2)
    n2.ctx.provide('workspaceRegistry', { archivedSessionIds: [] as string[] } as never)

    await emitDeleted(n2, [ROOT_ID, CHILD_ID, SECOND_ID])

    expect(joinedIds(home)).toEqual([])
    expect(canvasMembers(home, 'ops')).toEqual([])
    expect(goalPickupIds(home)).toEqual([])
    expect(readSavedSeatNames(home)).toEqual({})
    // Unjoined CHILD_ID must not emit a bogus leave audit entry.
    const st = await fetch(n2.baseUrl + '/__dsh_a2a/state').then(r => r.json()) as { registry: { teamAudit: Array<{ id: string; action: string; ok: boolean }> } }
    const left = st.registry.teamAudit.filter(row => row.action === 'leave' && row.ok)
    expect([ROOT_ID, CHILD_ID, SECOND_ID].map(id => left.filter(row => row.id === id).length)).toEqual([1, 0, 1])
  }, 30_000)

  // On Windows a folder is written to all the same when its rights are taken away.
  it.skipIf(process.platform === 'win32')('continues cleaning remaining sessions when one session throws during cleanup', async () => {
    vi.stubGlobal('WebSocket', function () { throw Error('no socket') })
    const n = await bootNode({
      name: 'del040-err',
      session: 'del040-err',
      team: 'dsh',
      agentId: ROOT_ID,
      sessionNodes: true,
      goalPickup: true,
      goalPickupOnRestart: true,
    })
    nodes.push(n)
    expect((await postJson(n.baseUrl, '/__dsh_a2a/join', { id: ROOT_ID })).status).toBe(200)
    expect(await (await postJson(n.baseUrl, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: ROOT_ID })).json()).toMatchObject({ ok: true })
    expect((await postJson(n.baseUrl, '/__dsh_a2a/owner-settings', { seatNames: { [ROOT_ID]: '一席', [SECOND_ID]: '二席' } })).status).toBe(200)

    const home = n.home
    const savedSeatNames = readSavedSeatNames(home)
    await n.dispose()
    nodes.pop()

    writeFileSync(join(home, 'a2a', 'joined.json'), JSON.stringify({ sessions: [ROOT_ID, SECOND_ID] }))
    const canvasPath = join(home, 'a2a', 'canvas.json')
    const canvas = readJson<{ formatVersion: number; revision: number; teams: Array<{ name: string; members: string[] }> }>(canvasPath)
    canvas.teams.find(t => t.name === 'ops')!.members.push(SECOND_ID)
    writeFileSync(canvasPath, JSON.stringify(canvas))
    writeFileSync(join(home, 'a2a', 'goal-pickup.json'), JSON.stringify({
      [ROOT_ID]: { goal: 'g-1', at: Date.now() },
      [SECOND_ID]: { goal: 'g-2', at: Date.now() },
    }))

    const n2 = await bootNode({
      name: 'del040-err',
      session: 'del040-err',
      team: 'dsh',
      agentId: ROOT_ID,
      home,
      sessionNodes: true,
      goalPickup: true,
      goalPickupOnRestart: true,
      seatNames: savedSeatNames,
    })
    nodes.push(n2)

    // 1. Make <home>/a2a read-only so revokeCanvasMember + joinedSessions.remove throw EACCES on ROOT_ID:
    //    the handler must catch and keep going so both ROOT_ID and SECOND_ID still clear their seatNames in cordis.patch.yml.
    const a2aDir = join(home, 'a2a')
    chmodSync(a2aDir, 0o500)
    try {
      await emitDeleted(n2, [ROOT_ID, SECOND_ID])
    } finally {
      chmodSync(a2aDir, 0o700)
    }

    // Confirm EACCES really blocked a2a/ writes, yet cordis.patch.yml was still cleaned for BOTH sessions.
    expect(joinedIds(home)).toContain(ROOT_ID)
    expect(readSavedSeatNames(home)).toEqual({})

    // 2. Restart on writable <home>/a2a and pass a throwing first entry ahead of SECOND_ID:
    //    the bad entry is skipped and SECOND_ID's durable files still clean up completely.
    await n2.dispose()
    nodes.pop()
    const n3 = await bootNode({
      name: 'del040-err',
      session: 'del040-err',
      team: 'dsh',
      agentId: ROOT_ID,
      home,
      sessionNodes: true,
      goalPickup: true,
      goalPickupOnRestart: true,
    })
    nodes.push(n3)
    const badEntry = { toString() { throw new Error('simulated corrupt session id') } }
    await emitDeleted(n3, [badEntry, SECOND_ID])

    expect(joinedIds(home)).not.toContain(SECOND_ID)
    expect(canvasMembers(home, 'ops')).not.toContain(SECOND_ID)
    expect(goalPickupIds(home)).not.toContain(SECOND_ID)
  }, 30_000)
})
