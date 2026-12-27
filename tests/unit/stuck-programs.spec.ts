// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { freePrograms, type ProgramRuntime } from '../../src/stuck-programs.ts'
import { HAS, host } from '../mesh/owner-sessions.ts'

/** The host's runtime for programs with one environment in it: `kept` for the agent's next program, or for one program alone. `gone` says whether its processes are seen gone at the next look. */
const runtimeWith = (agent: object, { stuck = true, kept = true, gone = (): boolean => false, of = HAS as string } = {}) => {
  const listed = new Set<object>(), workers = new Set<object>(), owners = new WeakMap<object, object>()
  const environment = {
    cleanupPending: stuck, policy: { sessionId: of }, unregister: () => { listed.delete(environment) },
    dispose: vi.fn(async () => { await Promise.resolve(); if (!gone()) throw new Error('exited before proving its managed range empty'); environment.cleanupPending = false; listed.delete(environment) }),
  }
  listed.add(environment); workers.add(environment); if (kept) owners.set(agent, environment)
  return { environment, listed, owners, workers, runtime: { execution: { workers, owners } } satisfies ProgramRuntime, left: () => [workers.size, owners.has(agent), listed.size] }
}

describe('the environments of a session\'s programs', () => {
  it('are left alone when nothing is stuck, when it is another session\'s, and where the host keeps them in another way', async () => {
    const agent = {}
    for (const other of [runtimeWith(agent, { stuck: false }), runtimeWith(agent, { of: 'session-0123abcd' })]) {
      expect(await freePrograms(other.runtime, HAS, agent)).toBeUndefined(); expect(other.environment.dispose).not.toHaveBeenCalled(); expect(other.left()).toEqual([1, true, 1])
    }
    const { environment, workers, owners } = runtimeWith(agent)
    for (const other of [undefined, {}, { execution: {} }, { execution: { workers } }, { execution: { owners } }, { execution: { workers: [environment], owners } }]) expect(await freePrograms(other, HAS, agent)).toBeUndefined()
    expect(environment.dispose).not.toHaveBeenCalled()
  })

  it('are given back when the processes are seen gone now', async () => {
    const agent = {}, { environment, left, runtime } = runtimeWith(agent, { gone: () => true })
    expect(await freePrograms(runtime, HAS, agent)).toBe('cleaned'); expect(environment.cleanupPending).toBe(false); expect(left()).toEqual([0, false, 0])
  })

  it('are forgotten when that still cannot be told, wherever they are listed; asked twice at once, it is done once', async () => {
    const agent = {}, { left, runtime } = runtimeWith(agent)
    expect(await Promise.all([freePrograms(runtime, HAS, agent), freePrograms(runtime, HAS, agent)])).toEqual(['forgotten', undefined]); expect(left()).toEqual([0, false, 0])
  })

  it('all of them, also one that was made for a single program; the one that is kept and in order stays', async () => {
    const agent = {}, { listed, owners, runtime, workers } = runtimeWith(agent, { kept: false }), late = runtimeWith(agent, { gone: () => true }).environment, fine = { cleanupPending: false, policy: { sessionId: HAS } }
    workers.add(late); workers.add(fine); owners.set(agent, fine)
    expect(await freePrograms(runtime, HAS, agent)).toBe('forgotten'); expect([...workers]).toEqual([fine]); expect(owners.get(agent)).toBe(fine); expect(listed.size).toBe(0)
  })

  it('are looked at when a tool of the session failed, whether or not the host names the failure, and not at any other result', async () => {
    const h = await host({}), agent = h.has.agent
    ;(agent.session as unknown as { id: string }).id = HAS
    const result = (more: object = {}, message: object = {}): void => { h.node.ctx.emit('session/event', agent.session as never, { type: 'tool/result', seq: 1, time: Date.now(), data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'c-1', content: [], ...message }, ...more } } as never) }
    const execution: { workers: Set<object>; owners: WeakMap<object, object> } = { workers: new Set(), owners: new WeakMap() }; h.node.ctx.provide('ptcRuntime' as never, { execution } as never)
    for (const named of [{}, { error: { name: 'PtcRuntimeError', code: 'PTC_RUNTIME_UNAVAILABLE' } }]) {
      const { runtime } = runtimeWith(agent); Object.assign(execution, runtime.execution)
      result(); await new Promise(go => { setTimeout(go, 20) }); expect(execution.owners.has(agent)).toBe(true)
      result(named, { isError: true }); await vi.waitFor(() => { expect([execution.owners.has(agent), execution.workers.size]).toEqual([false, 0]) }, { timeout: 5_000 })
    }
  })
})
