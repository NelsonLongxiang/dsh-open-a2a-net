import { describe, expect, it } from 'vitest'
import {
  DEFAULT_IDLE_UNLOAD_HOURS, IDLE_UNLOAD_SWITCH, findLifecycleDispose, idleUnloadEnabled, idleUnloadThresholdMs,
  lastActivityMs, releaseIdleRuntime, runIdleUnloadSweep, unloadBlockers, type IdleUnloadMember,
} from '../../src/superagent/host/member-idle-unload.ts'

const HOUR = 60 * 60 * 1000
const now = 10_000 * HOUR

function member(over: Partial<IdleUnloadMember> = {}): IdleUnloadMember {
  return {
    sessionId: 'session-idle', role: 'member', loaded: true, archived: false, busy: false,
    idleSinceMs: now - 5 * HOUR, queues: { queued: 0, steered: 0 }, castQueued: 0, shellJobsQuiet: true,
    executorBackgroundJobs: false, materializing: false, openTickets: 0, pendingOutbox: 0, pendingDecisions: 0,
    unsettledTasks: false, goalPhase: 'none', ...over,
  }
}

describe('member idle unload', () => {
  it('names the rollback switch and keeps the 4 hour default', () => {
    expect(IDLE_UNLOAD_SWITCH).toBe('superagentIdleUnload')
    expect(DEFAULT_IDLE_UNLOAD_HOURS).toBe(4)
    expect(idleUnloadEnabled(undefined, undefined)).toBe(true)
    expect(idleUnloadEnabled(true, undefined)).toBe(true)
    expect(idleUnloadEnabled(false, undefined)).toBe(false)
    expect(idleUnloadEnabled(true, '0')).toBe(false)
    expect(idleUnloadEnabled(true, 'off')).toBe(false)
    expect(idleUnloadThresholdMs(undefined)).toBe(4 * HOUR)
    expect(idleUnloadThresholdMs(0)).toBeUndefined()
    expect(idleUnloadThresholdMs(169)).toBeUndefined()
  })

  it('refuses unknown idle, open tickets, queued turns, and non-members', () => {
    const threshold = 4 * HOUR
    expect(unloadBlockers(member(), now, threshold)).toEqual([])
    expect(unloadBlockers(member({ idleSinceMs: undefined }), now, threshold)).toContain('idle-unknown')
    expect(unloadBlockers(member({ idleSinceMs: now - HOUR }), now, threshold)).toContain('below-threshold')
    expect(unloadBlockers(member({ openTickets: 1 }), now, threshold)).toContain('open-tickets')
    expect(unloadBlockers(member({ openTickets: undefined }), now, threshold)).toContain('tickets-unknown')
    expect(unloadBlockers(member({ queues: { queued: 1, steered: 0 } }), now, threshold)).toContain('queue-non-empty')
    expect(unloadBlockers(member({ queues: undefined }), now, threshold)).toContain('queue-unknown')
    expect(unloadBlockers(member({ role: 'router' }), now, threshold)).toContain('not-member')
    expect(unloadBlockers(member({ goalPhase: 'active' }), now, threshold)).toContain('goal-active')
    expect(unloadBlockers(member({ unsettledTasks: true }), now, threshold)).toContain('unsettled-tasks')
    expect(lastActivityMs(undefined)).toBeUndefined()
    expect(lastActivityMs({ length: 1, at: () => ({}) })).toBeUndefined()
    expect(lastActivityMs({ length: 1, at: () => ({ time: now - 5 * HOUR }) })).toBe(now - 5 * HOUR)
  })

  it('disposes only a unique lifecycle owner and refuses an ambiguous group', async () => {
    const effect = Symbol('effect')
    const calls: string[] = []
    const owner = () => { calls.push('owner') }
    const scope = () => { calls.push('scope') }
    ;(owner as unknown as Record<symbol, { label: string }>)[effect] = { label: 'agentLoop.lifecycle(s1)' }
    ;(scope as unknown as Record<symbol, { label: string }>)[effect] = { label: 'agentLoop.scope(s1)' }
    const fiber = { _disposables: [owner, scope], getEffects: () => [] }
    const found = findLifecycleDispose([fiber], 's1', effect)
    expect(found.ok).toBe(true)
    if (found.ok) await found.dispose()
    expect(calls).toEqual(['owner'])
    const other = () => undefined
    ;(other as unknown as Record<symbol, { label: string }>)[effect] = { label: 'agentLoop.lifecycle(s1)' }
    const ambiguous = findLifecycleDispose([fiber, { _disposables: [other], getEffects: () => [] }], 's1', effect)
    expect(ambiguous).toEqual({ ok: false, reason: 'lifecycle-not-unique' })
    expect(findLifecycleDispose([{ _disposables: [], getEffects: () => [] }], 's1', effect).ok).toBe(false)
  })

  it('releases through the lifecycle effect and reports a session that stays resident', async () => {
    const effect = Symbol('effect')
    const original = Symbol('original')
    let resident = true
    const owner = () => { resident = false }
    const scope = () => undefined
    ;(owner as unknown as Record<symbol, { label: string }>)[effect] = { label: 'agentLoop.lifecycle(s1)' }
    ;(scope as unknown as Record<symbol, { label: string }>)[effect] = { label: 'agentLoop.scope(s1)' }
    const fiber = { _disposables: [owner, scope], getEffects: () => [] }
    const agent = { status: 'idle' }
    const agents = { get: () => resident ? agent : undefined }
    const sessions = { get: () => resident ? {} : undefined }
    const ctx = {
      get(name: string) {
        if (name === 'agents') return agents
        if (name === 'sessions') return sessions
        if (name === 'agentLoop') return { ctx: { fiber }, runtime: { ctx: { fiber } } }
        if (name === 'sessionController') return { ctx: { fiber }, agents: { ctx: { fiber } }, commands: { ctx: { fiber } } }
        return undefined
      },
    }
    const released = await releaseIdleRuntime(ctx, { effect, original }, 's1')
    expect(released).toEqual({ ok: true })
    resident = true
    const stuck = Object.assign(() => undefined, {})
    ;(stuck as unknown as Record<symbol, { label: string }>)[effect] = { label: 'agentLoop.lifecycle(s1)' }
    ;(scope as unknown as Record<symbol, { label: string }>)[effect] = { label: 'agentLoop.scope(s1)' }
    fiber._disposables = [stuck, scope]
    const refused = await releaseIdleRuntime(ctx, { effect, original }, 's1')
    expect(refused).toEqual({ ok: false, reason: 'still-resident' })
  })

  it('unloads one eligible member and skips a busy one without calling release', async () => {
    const released: string[] = []
    const result = await runIdleUnloadSweep({
      enabled: () => true,
      thresholdMs: () => 4 * HOUR,
      nowMs: () => now,
      members: () => [member({ sessionId: 'busy', busy: true }), member({ sessionId: 'ready' })],
      release: async id => { released.push(id); return { ok: true } },
    })
    expect(released).toEqual(['ready'])
    expect(result.unloaded).toEqual(['ready'])
    const off = await runIdleUnloadSweep({
      enabled: () => false, thresholdMs: () => 4 * HOUR, members: () => [member()],
      release: async () => { throw new Error('must not release') },
    })
    expect(off.unloaded).toEqual([])
  })
})
