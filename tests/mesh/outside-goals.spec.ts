// @vitest-environment node
/**
 * Mesh tests for `outside` on `GET /__dsh_a2a/user/sessions`:
 * - Separate top-level `outside: { total, goals: [{ id, name, state, goal }] }` (never mixed into `sessions[]`).
 * - Excludes joined sessions, archived sessions, non-talk (subagent/blank) rows, and completed goals.
 * - Omits objective text, blocker text, last said, and machine/workspace paths.
 * - Readable only by the logged-in browser owner and delegates with `session.read`; omitted for `session.list`-only delegates, `?team=` queries, and refused for other callers.
 * - Never calls `resolveAgent` and never blocks waiting for a hanging `sessionController.list()`.
 * - Drops deleted unjoined sessions from `stored` on the next refresh so they are no longer counted.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ASKS, HAS, host } from './owner-sessions.ts'

const OUT_LIVE = 'session-cccccccc11112222'
const OUT_DISARMED = 'session-dddddddd11112222'
const OUT_PAUSED = 'session-eeeeeeee11112222'
const OUT_BLOCKED = 'session-ffffffff11112222'
const OUT_DONE = 'session-11111111aaaa2222'
const OUT_PLAIN = 'session-22222222bbbb3333'
const OUT_ARCHIVED = 'session-33333333cccc4444'
const OUT_SUBAGENT = 'session-44444444dddd5555'
const OUT_BLANK = 'session-55555555eeee6666'

function goalProjection(id: string, phase: string, roundsStarted: number, maxGoalRounds: number, more: object = {}) {
  return {
    goal: { id, revision: 1, objective: `SECRET_OBJECTIVE_${id}`, phase, maxGoalRounds, ...more },
    roundsStarted,
  }
}

afterEach(() => { vi.restoreAllMocks() })

describe('outside unfinished goals on GET /__dsh_a2a/user/sessions', () => {
  it('lists unjoined unfinished goals separately, enforces privacy/exclusions, and never wakes sleeping sessions', async () => {
    const h = await host({})
    const liveOut = h.begin(OUT_LIVE)
    ;(liveOut.agent.session.header as { cwd?: string }).cwd = '/secret/live/path'

    h.node.ctx.provide('goals' as never, {
      get: (agent: unknown) => {
        if (agent === h.has.agent) return { id: 'g-joined', revision: 1, objective: 'SECRET_JOINED', phase: 'active', activation: 'armed', roundsStarted: 1, maxGoalRounds: 10 }
        if (agent === liveOut.agent) return { id: 'g-live', revision: 1, objective: 'SECRET_LIVE_OBJ', phase: 'active', activation: 'armed', roundsStarted: 2, maxGoalRounds: 8 }
        return undefined
      },
    } as never)

    h.node.ctx.provide('workspaceRegistry' as never, {
      archivedSessionIds: [OUT_ARCHIVED],
    } as never)

    h.controller.list = vi.fn(async () => ({
      items: [
        { sessionId: ASKS, cwd: '/secret/asks', projections: { values: { title: 'Asks Joined' } } },
        { sessionId: HAS, cwd: '/secret/has', projections: { values: { title: 'Has Joined', goal: goalProjection('g-has', 'active', 1, 10) } } },
        { sessionId: OUT_LIVE, cwd: '/secret/live/path', projections: { values: { title: 'Live Unjoined', workingDirectory: '/secret/live/wd' } } },
        { sessionId: OUT_DISARMED, cwd: '/secret/disarmed', projections: { values: { title: 'Nightly Sweep', workingDirectory: '/secret/disarmed/wd', goal: goalProjection('g-dis', 'active', 3, 12) } } },
        { sessionId: OUT_PAUSED, cwd: '/secret/paused', projections: { values: { title: 'Doc Sync', goal: goalProjection('g-pau', 'paused', 2, 6) } } },
        { sessionId: OUT_BLOCKED, cwd: '/secret/blocked', projections: { values: { title: 'Schema Check', goal: goalProjection('g-blk', 'blocked', 4, 9, { blockedReason: { code: 'need-input', message: 'SECRET_BLOCKER_MSG' } }) } } },
        { sessionId: OUT_DONE, cwd: '/secret/done', projections: { values: { title: 'Finished Work', goal: goalProjection('g-done', 'complete', 5, 5) } } },
        { sessionId: OUT_PLAIN, cwd: '/secret/plain', projections: { values: { title: 'Idle Chat' } } },
        { sessionId: OUT_ARCHIVED, cwd: '/secret/arch', projections: { values: { title: 'Archived Goal', goal: goalProjection('g-arch', 'paused', 1, 5) } } },
        { sessionId: OUT_SUBAGENT, origin: 'subagent', cwd: '/secret/sub', projections: { values: { title: 'Subagent Goal', goal: goalProjection('g-sub', 'active', 1, 5) } } },
        { sessionId: OUT_BLANK, blank: true, cwd: '/secret/blank', projections: { values: { title: 'Blank Goal', goal: goalProjection('g-blk2', 'active', 1, 5) } } },
      ],
    })) as never

    // First call triggers background readStored(); allow it to settle, then read cached outside
    await h.call('GET', 'user/sessions')
    let res!: Record<string, any>
    await vi.waitFor(async () => {
      res = await h.call('GET', 'user/sessions')
      expect(res.outside?.total).toBe(6)
    }, { timeout: 2_000 })

    expect(res.status).toBe(200)
    const sessionIds = (res.sessions as Array<{ id: string }>).map(s => s.id)
    expect(sessionIds).toContain(ASKS)
    expect(sessionIds).toContain(HAS)
    for (const outId of [OUT_LIVE, OUT_DISARMED, OUT_PAUSED, OUT_BLOCKED, OUT_DONE, OUT_PLAIN, OUT_ARCHIVED, OUT_SUBAGENT, OUT_BLANK]) {
      expect(sessionIds).not.toContain(outId)
    }

    const goals = res.outside.goals as Array<{ id: string; name: string; state: string; goal: Record<string, unknown> }>
    const byId = new Map(goals.map(g => [g.id, g]))
    expect(goals).toHaveLength(4)
    expect(byId.get(OUT_LIVE)).toEqual({
      id: OUT_LIVE,
      name: expect.any(String),
      state: 'working',
      goal: { id: 'g-live', state: 'active', rounds: 2, maxRounds: 8 },
    })
    expect(byId.get(OUT_DISARMED)).toEqual({
      id: OUT_DISARMED,
      name: 'Nightly Sweep',
      state: 'idle',
      goal: { id: 'g-dis', state: 'stopped', why: 'disarmed', rounds: 3, maxRounds: 12 },
    })
    expect(byId.get(OUT_PAUSED)).toEqual({
      id: OUT_PAUSED,
      name: 'Doc Sync',
      state: 'idle',
      goal: { id: 'g-pau', state: 'stopped', why: 'paused', rounds: 2, maxRounds: 6 },
    })
    expect(byId.get(OUT_BLOCKED)).toEqual({
      id: OUT_BLOCKED,
      name: 'Schema Check',
      state: 'idle',
      goal: { id: 'g-blk', state: 'stopped', why: 'blocked', rounds: 4, maxRounds: 9 },
    })

    for (const excluded of [ASKS, HAS, OUT_DONE, OUT_PLAIN, OUT_ARCHIVED, OUT_SUBAGENT, OUT_BLANK]) {
      expect(byId.has(excluded)).toBe(false)
    }

    const rawOutside = JSON.stringify(res.outside)
    for (const forbidden of ['SECRET_', '/secret/', '"said"', '"folder"', '"workspace"', '"machine"', '"objective"', '"blockedReason"']) {
      expect(rawOutside).not.toContain(forbidden)
    }
    for (const entry of goals) {
      expect(Object.keys(entry).sort()).toEqual(['goal', 'id', 'name', 'state'])
    }
    expect(h.controller.resolveAgent).not.toHaveBeenCalled()
  })

  it('allows logged-in browser owner and session.read delegates, hides from session.list-only and ?team=, and refuses other callers', async () => {
    const h = await host({ apiKey: 'test-control-key' })
    for (const id of [ASKS, HAS]) {
      await fetch(`${h.node.baseUrl}/__dsh_a2a/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-control-key' },
        body: JSON.stringify({ id }),
      })
    }
    h.controller.list = vi.fn(async () => ({
      items: [
        { sessionId: ASKS, projections: { values: {} } },
        { sessionId: HAS, projections: { values: {} } },
        { sessionId: OUT_DISARMED, projections: { values: { title: 'Background Task', goal: goalProjection('g-auth', 'paused', 1, 5) } } },
      ],
    })) as never

    const readTok = h.token('session.list', 'session.read')
    const fetchWith = (path: string, headers: Record<string, string>) => fetch(`${h.node.baseUrl}/__dsh_a2a/${path}`, { headers })

    // Prime background readStored() then read
    await fetchWith('user/sessions', { 'X-API-Key': 'test-control-key', 'X-DSH-Owner-Delegate': readTok })
    let withReadBody!: Record<string, any>
    await vi.waitFor(async () => {
      const r = await fetchWith('user/sessions', { 'X-API-Key': 'test-control-key', 'X-DSH-Owner-Delegate': readTok })
      expect(r.status).toBe(200)
      withReadBody = await r.json() as Record<string, any>
      expect(withReadBody.outside?.total).toBe(1)
    }, { timeout: 2_000 })
    expect(withReadBody.outside).toEqual({
      total: 1,
      goals: [{ id: OUT_DISARMED, name: 'Background Task', state: 'idle', goal: { id: 'g-auth', state: 'stopped', why: 'paused', rounds: 1, maxRounds: 5 } }],
    })

    // Delegate with session.list ONLY -> 200, NO outside
    const listOnlyTok = h.token('session.list')
    const listOnly = await fetchWith('user/sessions', { 'X-API-Key': 'test-control-key', 'X-DSH-Owner-Delegate': listOnlyTok })
    expect(listOnly.status).toBe(200)
    expect(await listOnly.json()).not.toHaveProperty('outside')

    // Team-filtered query even with session.read -> omits outside
    const byTeam = await fetchWith('user/sessions?team=dsh/team', { 'X-API-Key': 'test-control-key', 'X-DSH-Owner-Delegate': readTok })
    expect(byTeam.status).toBe(200)
    expect(await byTeam.json()).not.toHaveProperty('outside')

    // Other agent / non-browser peer without delegate -> 403
    let admittedPeer = 'other-agent-peer'
    h.node.ctx.provide('connection' as never, {
      browserPeer: { id: 'browser-owner' },
      admit: () => ({ peer: { id: admittedPeer } }),
    } as never)
    const bareKey = await fetchWith('user/sessions', { 'X-API-Key': 'test-control-key' })
    expect(bareKey.status).toBe(403)
    expect(await bareKey.json()).not.toHaveProperty('outside')

    // Logged-in browser owner -> 200 WITH outside
    admittedPeer = 'browser-owner'
    const browserOwner = await fetchWith('user/sessions', { 'X-API-Key': 'test-control-key' })
    expect(browserOwner.status).toBe(200)
    const browserBody = await browserOwner.json() as Record<string, any>
    expect(browserBody.outside?.total).toBe(1)
    expect(browserBody.outside?.goals).toHaveLength(1)
  })

  it('answers immediately with known outside state even when sessionController.list() never resolves', async () => {
    const h = await host({})
    const liveOut = h.begin(OUT_LIVE)
    h.node.ctx.provide('goals' as never, {
      get: (agent: unknown) => agent === liveOut.agent
        ? { id: 'g-hang', revision: 1, objective: 'LIVE', phase: 'active', activation: 'armed', roundsStarted: 1, maxGoalRounds: 5 }
        : undefined,
    } as never)
    // Simulate a host whose list() hangs indefinitely
    h.controller.list = vi.fn(() => new Promise(() => {})) as never

    const res = await h.call('GET', 'user/sessions')
    expect(res.status).toBe(200)
    expect(res.outside).toEqual({
      total: 1,
      goals: [{
        id: OUT_LIVE,
        name: expect.any(String),
        state: 'working',
        goal: { id: 'g-hang', state: 'active', rounds: 1, maxRounds: 5 },
      }],
    })
    // Whoever looks again within the same minute does not have the host asked again.
    await h.call('GET', 'user/sessions')
    expect(h.controller.list).toHaveBeenCalledTimes(1)
  })

  it('tells of one that began after the list was read as soon as it has left memory', async () => {
    const h = await host({})
    const items: Array<Record<string, unknown>> = [ASKS, HAS].map(sessionId => ({ sessionId, projections: { values: {} } }))
    items.push({ sessionId: OUT_SUBAGENT, origin: 'subagent', projections: { values: {} } })
    h.controller.list = vi.fn(async () => ({ items: [...items] })) as never
    await h.call('GET', 'user/sessions')
    await vi.waitFor(() => { expect(h.controller.list).toHaveBeenCalledTimes(1) }, { timeout: 2_000 })

    const later = h.begin(OUT_PAUSED)
    items.push({ sessionId: OUT_PAUSED, projections: { values: { title: 'Began later', goal: goalProjection('g-late', 'paused', 2, 6) } } })
    // Subagents come and go: for one of those the host is not asked again.
    h.node.ctx.emit('agent/disposed', { agent: { id: OUT_SUBAGENT } } as never)
    expect((await h.call('GET', 'user/sessions')).outside).toEqual({ total: 1, goals: [] })
    expect(h.controller.list).toHaveBeenCalledTimes(1)

    h.node.ctx.emit('agent/disposed', { agent: later.agent } as never)
    await vi.waitFor(async () => {
      expect((await h.call('GET', 'user/sessions')).outside).toEqual({
        total: 1,
        goals: [{ id: OUT_PAUSED, name: 'Began later', state: 'idle', goal: { id: 'g-late', state: 'stopped', why: 'paused', rounds: 2, maxRounds: 6 } }],
      })
    }, { timeout: 2_000 })
    expect(h.controller.list).toHaveBeenCalledTimes(2)
  })

  it('stops counting an unjoined session once the host deletes it and the next refresh finishes', async () => {
    const h = await host({})
    let items: Array<Record<string, unknown>> = [
      { sessionId: ASKS, projections: { values: {} } },
      { sessionId: HAS, projections: { values: {} } },
      { sessionId: OUT_DISARMED, projections: { values: { title: 'Soon Deleted', goal: goalProjection('g-del', 'paused', 2, 8) } } },
      { sessionId: OUT_PLAIN, projections: { values: { title: 'Still There' } } },
    ]
    h.controller.list = vi.fn(async () => ({ items })) as never

    let now = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => now)

    await h.call('GET', 'user/sessions')
    await vi.waitFor(async () => {
      const first = await h.call('GET', 'user/sessions')
      expect(first.outside?.total).toBe(2)
      expect(first.outside?.goals.map((g: { id: string }) => g.id)).toEqual([OUT_DISARMED])
    }, { timeout: 2_000 })

    // Host deletes OUT_DISARMED; advance clock past the 60s refresh window
    items = items.filter(item => item.sessionId !== OUT_DISARMED)
    now += 61_000

    await h.call('GET', 'user/sessions')
    await vi.waitFor(async () => {
      const after = await h.call('GET', 'user/sessions')
      expect(after.outside).toEqual({ total: 1, goals: [] })
    }, { timeout: 2_000 })
  })
})
