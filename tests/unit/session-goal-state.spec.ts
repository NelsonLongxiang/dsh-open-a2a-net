// @vitest-environment node
/**
 * Unit tests for surfacing session goal state on `GET /__dsh_a2a/user/sessions` without loading sleeping sessions.
 */
import { describe, expect, it } from 'vitest'
import { listUserSessions, sessionGoalFrom, type UserSessionListDeps } from '../../src/user-sessions.ts'
import { storedSessions } from '../../src/superagent/host/member-idle-unload.ts'

describe('sessionGoalFrom', () => {
  it('maps live GoalView states and omits objective/blocker text', () => {
    const common = { id: 'g-1', revision: 2, objective: 'SECRET_OBJECTIVE', maxGoalRounds: 10, roundsStarted: 3 }
    expect(sessionGoalFrom({ ...common, phase: 'active', activation: 'armed' }, true)).toEqual({ id: 'g-1', state: 'active', rounds: 3, maxRounds: 10 })
    expect(sessionGoalFrom({ ...common, phase: 'active', activation: 'disarmed' }, true)).toEqual({ id: 'g-1', state: 'stopped', why: 'disarmed', rounds: 3, maxRounds: 10 })
    // To go on is not enough for this one: it has no round left.
    for (const live of [true, false]) expect(sessionGoalFrom({ ...common, phase: 'active', activation: 'disarmed', roundsStarted: 10 }, live)).toEqual({ id: 'g-1', state: 'stopped', why: 'round-limit', rounds: 10, maxRounds: 10 })
    expect(sessionGoalFrom({ ...common, phase: 'active', activation: 'armed', roundsStarted: 10 }, true)).toEqual({ id: 'g-1', state: 'active', rounds: 10, maxRounds: 10 })
    expect(sessionGoalFrom({ ...common, phase: 'paused', activation: 'disarmed' }, true)).toEqual({ id: 'g-1', state: 'stopped', why: 'paused', rounds: 3, maxRounds: 10 })
    expect(sessionGoalFrom({ ...common, phase: 'blocked', blockedReason: { code: 'need-input', message: 'SECRET_BLOCKER' } }, true)).toEqual({ id: 'g-1', state: 'stopped', why: 'blocked', rounds: 3, maxRounds: 10 })
    expect(sessionGoalFrom({ ...common, phase: 'blocked', roundsStarted: 10, blockedReason: { code: 'round-limit', message: 'reached 10' } }, true)).toEqual({ id: 'g-1', state: 'stopped', why: 'round-limit', rounds: 10, maxRounds: 10 })
    expect(sessionGoalFrom({ ...common, phase: 'complete', roundsStarted: 4 }, true)).toEqual({ id: 'g-1', state: 'stopped', why: 'complete', rounds: 4, maxRounds: 10 })
  })

  it('maps stored GoalProjection for sleeping sessions (active becomes stopped/disarmed) and rejects invalid shapes', () => {
    const proj = (phase: string, more: object = {}, roundsStarted = 2) => ({
      goal: { id: 'g-2', revision: 1, objective: 'SECRET', phase, maxGoalRounds: 8, ...more },
      roundsStarted,
    })
    expect(sessionGoalFrom(proj('active'), false)).toEqual({ id: 'g-2', state: 'stopped', why: 'disarmed', rounds: 2, maxRounds: 8 })
    expect(sessionGoalFrom(proj('paused'), false)).toEqual({ id: 'g-2', state: 'stopped', why: 'paused', rounds: 2, maxRounds: 8 })
    expect(sessionGoalFrom(proj('blocked', { blockedReason: { code: 'round-limit', message: 'limit' } }, 8), false)).toEqual({ id: 'g-2', state: 'stopped', why: 'round-limit', rounds: 8, maxRounds: 8 })
    expect(sessionGoalFrom(proj('blocked', { blockedReason: { code: 'stuck', message: 'SECRET' } }), false)).toEqual({ id: 'g-2', state: 'stopped', why: 'blocked', rounds: 2, maxRounds: 8 })
    expect(sessionGoalFrom(proj('complete'), false)).toEqual({ id: 'g-2', state: 'stopped', why: 'complete', rounds: 2, maxRounds: 8 })
    for (const bad of [undefined, null, 'active', [], {}, { phase: 'unknown', roundsStarted: 0, maxGoalRounds: 5 }, { phase: 'active', roundsStarted: -1, maxGoalRounds: 5 }, { phase: 'active', roundsStarted: 0, maxGoalRounds: 0 }]) {
      expect(sessionGoalFrom(bad, true)).toBeUndefined()
    }
  })

  it('extracts projections.values.goal in storedSessions and includes goal on listUserSessions rows', async () => {
    const goalProj = { goal: { id: 'g-3', revision: 1, objective: 'work', phase: 'active', maxGoalRounds: 5 }, roundsStarted: 1 }
    const found = await storedSessions({
      list: async () => ({ items: [{ sessionId: 'session-1', cwd: '/w', projections: { values: { goal: goalProj } } }] }),
    })
    expect(found.get('session-1')?.goal).toEqual(goalProj)

    const deps: UserSessionListDeps = {
      ids: () => ['session-1', 'session-2'],
      live: id => id === 'session-1',
      joined: () => true,
      archived: () => false,
      agent: () => ({ status: 'idle', followup() {}, steer() {} }),
      role: () => null,
      taint: () => {},
      idem: { lookup: () => undefined, register() {}, revoke() {} } as never,
      name: id => id,
      team: () => null,
      mtimeMs: () => 1000,
      goal: id => id === 'session-1' ? { id: 'g-3', state: 'active', rounds: 1, maxRounds: 5 } : undefined,
    }
    const rows = listUserSessions(deps).sessions
    expect(rows.find(r => r.id === 'session-1')?.goal).toEqual({ id: 'g-3', state: 'active', rounds: 1, maxRounds: 5 })
    expect(rows.find(r => r.id === 'session-2')).not.toHaveProperty('goal')
  })
})
