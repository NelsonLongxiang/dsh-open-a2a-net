// @vitest-environment node
/**
 * Mesh tests for `goal` status on `GET /__dsh_a2a/user/sessions`:
 * - Live sessions read from `ctx.goals.get(agent)` across active, disarmed, paused, blocked, round-limit, complete, and none.
 * - Sleeping sessions read from `sessionController.list()` `projections.values.goal` WITHOUT loading/materializing the session.
 * What the goal is stands in `now.goal` of the session's newest page alone, for whoever may read the session.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { asleep, HAS, host, known } from './owner-sessions.ts'

afterEach(() => { vi.restoreAllMocks() })

describe('goal state on GET /__dsh_a2a/user/sessions', () => {
  it('surfaces live goal state from ctx.goals across all phases without exposing objective or blocker text', async () => {
    const h = await host({})
    let current: unknown = undefined
    h.node.ctx.provide('goals' as never, { get: (agent: unknown) => agent === h.has.agent ? current : undefined } as never)
    const row = async (delegate?: string) => (await h.call('GET', 'user/sessions', undefined, delegate)).sessions.find(({ id }: { id: string }) => id === HAS)

    expect(await row()).not.toHaveProperty('goal')

    current = { id: 'g-live', revision: 1, objective: 'PRIVATE_GOAL_TEXT', phase: 'active', activation: 'armed', roundsStarted: 2, maxGoalRounds: 12 }
    const activeRow = await row(h.token('session.list'))
    expect(activeRow.goal).toEqual({ id: 'g-live', state: 'active', rounds: 2, maxRounds: 12 })
    expect(JSON.stringify(activeRow)).not.toContain('PRIVATE_GOAL_TEXT')

    current = { ...current as object, activation: 'disarmed' }
    expect((await row()).goal).toEqual({ id: 'g-live', state: 'stopped', why: 'disarmed', rounds: 2, maxRounds: 12 })

    current = { ...current as object, phase: 'paused' }
    expect((await row()).goal).toEqual({ id: 'g-live', state: 'stopped', why: 'paused', rounds: 2, maxRounds: 12 })

    current = { ...current as object, phase: 'blocked', blockedReason: { code: 'waiting-review', message: 'PRIVATE_BLOCK_MSG' } }
    const blockedRow = await row()
    expect(blockedRow.goal).toEqual({ id: 'g-live', state: 'stopped', why: 'blocked', rounds: 2, maxRounds: 12 })
    expect(JSON.stringify(blockedRow)).not.toContain('PRIVATE_BLOCK_MSG')

    current = { ...current as object, phase: 'blocked', roundsStarted: 12, blockedReason: { code: 'round-limit', message: 'limit reached' } }
    expect((await row()).goal).toEqual({ id: 'g-live', state: 'stopped', why: 'round-limit', rounds: 12, maxRounds: 12 })

    current = { ...current as object, phase: 'complete', roundsStarted: 5 }
    expect((await row()).goal).toEqual({ id: 'g-live', state: 'stopped', why: 'complete', rounds: 5, maxRounds: 12 })
  })

  it('surfaces sleeping session goal from stored projections without loading the session', async () => {
    const h = await asleep({
      values: {
        goal: {
          goal: { id: 'g-sleep', revision: 3, objective: 'NEVER_SHOWN', phase: 'active', maxGoalRounds: 20 },
          roundsStarted: 6,
        },
      },
    })
    // Allow boot's background readStored() (triggered by prune()) to settle
    await new Promise(resolve => setTimeout(resolve, 20))
    const row = await h.row()
    expect(row.live).toBe(false)
    expect(row.goal).toEqual({ id: 'g-sleep', state: 'stopped', why: 'disarmed', rounds: 6, maxRounds: 20 })
    expect(JSON.stringify(row)).not.toContain('NEVER_SHOWN')
    expect(h.controller.resolveAgent).not.toHaveBeenCalled()
  })

  it('says of a session that is not loaded whether nobody has read yet if it has a goal', async () => {
    const goal = { goal: { id: 'g-1', revision: 1, objective: 'work', phase: 'active', maxGoalRounds: 20 }, roundsStarted: 6 }
    for (const [what, values, told] of [['the list has none', { goal: null }, {}], ['the list has one', { goal }, { goal: { id: 'g-1', state: 'stopped', why: 'disarmed', rounds: 6, maxRounds: 20 } }], ['the list does not say', {}, { goalUnread: true }], ['the list says what nobody knows', { goal: { goal: { phase: 'dreaming' } } }, { goalUnread: true }]] as const) {
      const h = await asleep({ values }), row = async (): Promise<Record<string, unknown>> => { const { goal: has, goalUnread } = await h.row(); return { ...(has === undefined ? {} : { goal: has }), ...(goalUnread === undefined ? {} : { goalUnread }) } }
      // A host without goals has none to read.
      await new Promise(resolve => setTimeout(resolve, 20)); if ('goalUnread' in told) expect(await row(), what).toEqual({})
      h.node.ctx.provide('goals' as never, { get: () => undefined } as never); expect(await row(), what).toEqual(told); expect(h.controller.resolveAgent).not.toHaveBeenCalled()
    }
  })

  it('says so as well until the list was read, and where it cannot be; of a loaded session never', async () => {
    const h = await host({ home: known() }), row = async (): Promise<Record<string, unknown>> => (await h.call('GET', 'user/sessions')).sessions.find(({ id }: { id: string }) => id === HAS)
    h.node.ctx.provide('goals' as never, { get: () => undefined } as never); h.controller.list = (() => Promise.reject(new Error('not now'))) as never
    expect(await row()).not.toHaveProperty('goalUnread'); h.unload(); expect(await row()).toMatchObject({ live: false, goalUnread: true })
    const start = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => start + 61_000); await row(); expect(await row()).toHaveProperty('goalUnread', true)
    h.controller.list = (async () => ({ items: [{ sessionId: HAS, projections: { values: { goal: null } } }] })) as never; vi.spyOn(Date, 'now').mockImplementation(() => start + 122_000)
    await vi.waitFor(async () => { expect(await row()).not.toHaveProperty('goalUnread') }); expect(await row()).not.toHaveProperty('goal')
  })

  it('says what the goal is on the newest page of the session alone, in its own words, whether the session is loaded or sleeps', async () => {
    const h = await host({ home: known() }), page = async (query = '', delegate = h.token('session.read')): Promise<any> => await h.call('GET', `user/session?id=${HAS}&format=events${query}`, undefined, delegate)
    let current: unknown = undefined
    h.node.ctx.provide('goals' as never, { get: (agent: unknown) => agent === h.has.agent ? current : undefined } as never)
    expect((await page()).now).toEqual({ state: 'working' })
    const set = { id: 'g-1', revision: 1, objective: 'PRIVATE words\n\nin two parts', phase: 'active', activation: 'armed', roundsStarted: 2, maxGoalRounds: 12 }; current = set
    for (const query of ['', '&steps=none', '&after=0']) expect((await page(query)).now, query).toEqual({ state: 'working', goal: { id: 'g-1', objective: set.objective } })
    // Changed, stopped and reached it is the same goal; what is no goal has no words either.
    for (const [more, objective] of [[{ revision: 2, objective: 'PRIVATE, but others' }, 'PRIVATE, but others'], [{ phase: 'paused' }, set.objective], [{ phase: 'complete' }, set.objective], [{ phase: 'lost' }, undefined]] as const) {
      current = { ...set, ...more }; expect((await page()).now, JSON.stringify(more)).toEqual({ state: 'working', ...(objective === undefined ? {} : { goal: { id: 'g-1', objective } }) })
    }
    // An older page, the list, what other hosts read, and whoever may not read the session: nothing of the words.
    current = set; const older = await page('&before=1'); expect(older).toMatchObject({ status: 200 }); expect(older).not.toHaveProperty('now')
    expect(await page('', h.token('session.list'))).toMatchObject({ status: 403, code: 'owner-delegate-scope' })
    for (const told of [older, await h.call('GET', 'user/sessions'), await h.state(), h.audit()]) expect(JSON.stringify(told)).not.toContain('PRIVATE')
    // Asleep: the host's own list has it, and nothing is loaded for it.
    const start = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => start + 61_000)
    h.controller.list = (async () => ({ items: [{ sessionId: HAS, projections: { values: { goal: { goal: { id: 'g-1', revision: 3, objective: 'PRIVATE as it was left', phase: 'active', maxGoalRounds: 12 }, roundsStarted: 3 } } } }] })) as never
    h.unload(); await vi.waitFor(async () => { expect((await page()).now).toEqual({ state: 'idle', goal: { id: 'g-1', objective: 'PRIVATE as it was left' } }) })
    const listed = await h.call('GET', 'user/sessions'); expect(listed.sessions.find(({ id }: { id: string }) => id === HAS).goal).toEqual({ id: 'g-1', state: 'stopped', why: 'disarmed', rounds: 3, maxRounds: 12 })
    for (const told of [listed, await h.state(), h.audit()]) expect(JSON.stringify(told)).not.toContain('PRIVATE')
    expect(h.controller.resolveAgent).not.toHaveBeenCalled()
  })

  it('says what the goal of a session is that has not joined only while that is loaded', async () => {
    const home = known(), OUTSIDE = 'session-cccccccc11112222', at = join(home, 'sessions', 'x', OUTSIDE); mkdirSync(at, { recursive: true }); writeFileSync(join(at, 'session.jsonl'), '{"type":"session/start","seq":0,"data":{}}\n')
    const h = await host({ home }), apart = h.begin(OUTSIDE), goal = { id: 'g-9', revision: 1, objective: 'the harbours', phase: 'active', maxGoalRounds: 20 }, now = async () => (await h.call('GET', `user/session?id=${OUTSIDE}&format=events`)).now
    h.node.ctx.provide('goals' as never, { get: (agent: unknown) => agent === apart.agent ? { ...goal, activation: 'armed', roundsStarted: 2 } : undefined } as never)
    h.controller.list = (async () => ({ items: [{ sessionId: OUTSIDE, projections: { values: { goal: { goal, roundsStarted: 2 }, lastUserMessage: { text: 'sail' } } } }] })) as never
    expect(await now()).toEqual({ state: 'working', goal: { id: 'g-9', objective: 'the harbours' } })
    const start = Date.now(), { agents } = h.node, { roots, get } = agents as unknown as { roots(): Array<{ id: string }>; get(id: string): unknown }; vi.spyOn(Date, 'now').mockImplementation(() => start + 61_000)
    Object.assign(agents, { roots: () => roots().filter(({ id }) => id !== OUTSIDE), get: (id: string) => id === OUTSIDE ? undefined : get(id) }); h.node.ctx.emit('agent/disposed', { agent: apart.agent } as never)
    await vi.waitFor(async () => { expect((await h.call('GET', 'user/sessions')).outside.goals).toMatchObject([{ id: OUTSIDE, state: 'idle', goal: { id: 'g-9' } }]) }); expect(await now()).toEqual({ state: 'idle' })
  })

  it('still lists the sessions when the host fails to say how a goal stands', async () => {
    const h = await host({}); h.begin('session-cccccccc11112222')
    h.node.ctx.provide('goals' as never, { get: () => { throw new Error('not now') } } as never)
    const told = await h.call('GET', 'user/sessions')
    expect([told.status, told.sessions.length, told.sessions.some((row: object) => 'goal' in row), told.outside]).toEqual([200, 2, false, { total: 1, goals: [] }])
  })

  it('says nothing of a goal as it stood before the session was last loaded, until the host has been asked again', async () => {
    const h = await host({ home: known() }), OUTSIDE = 'session-cccccccc11112222', apart = h.begin(OUTSIDE)
    const listed = (rounds: number) => ({ items: [HAS, OUTSIDE].map(sessionId => ({ sessionId, projections: { values: { goal: { goal: { id: 'g-1', revision: 1, objective: 'work', phase: 'active', maxGoalRounds: 20 }, roundsStarted: rounds } } } })) })
    const rounds = async () => {
      const told = await h.call('GET', 'user/sessions')
      return [told.sessions.find(({ id }: { id: string }) => id === HAS)?.goal?.rounds, told.outside.goals.find(({ id }: { id: string }) => id === OUTSIDE)?.goal.rounds]
    }
    // The host's list is read while both are loaded, and their goals go on afterwards.
    const start = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => start + 61_000)
    const early = vi.fn(async () => listed(2)); h.controller.list = early as never; await rounds()
    await vi.waitFor(() => { expect(early.mock.settledResults[0]?.type).toBe('fulfilled') }); await new Promise(resolve => setImmediate(resolve))
    let answer!: (list: ReturnType<typeof listed>) => void
    h.controller.list = (() => new Promise(resolve => { answer = resolve })) as never
    h.unload(); h.node.ctx.emit('agent/disposed', { agent: apart.agent } as never)
    expect(await rounds()).toEqual([undefined, undefined])
    h.node.ctx.provide('goals' as never, { get: () => undefined } as never); expect((await h.call('GET', 'user/sessions')).sessions.find(({ id }: { id: string }) => id === HAS)).toHaveProperty('goalUnread', true)
    answer(listed(5)); await vi.waitFor(async () => { expect(await rounds()).toEqual([5, 5]) })
  })
})
