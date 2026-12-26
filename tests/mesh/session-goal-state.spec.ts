// @vitest-environment node
/**
 * Mesh tests for `goal` status on `GET /__dsh_a2a/user/sessions`:
 * - Live sessions read from `ctx.goals.get(agent)` across active, disarmed, paused, blocked, round-limit, complete, and none.
 * - Sleeping sessions read from `sessionController.list()` `projections.values.goal` WITHOUT loading/materializing the session.
 */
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
    answer(listed(5)); await vi.waitFor(async () => { expect(await rounds()).toEqual([5, 5]) })
  })
})
