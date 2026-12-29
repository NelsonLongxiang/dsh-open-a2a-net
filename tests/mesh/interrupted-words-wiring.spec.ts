import { describe, it, expect, vi } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { mkdtempSync } from '../temp-dirs.ts'
import { bootNode } from './harness.ts'

const makeInterruptedEvents = (m: UserMessage) => [
  { type: 'agent/inbox/spliced', time: 1_700_000_000_000, data: { target: 'next-turn', start: 0, inserted: [m] } },
  { type: 'turn/start', data: { turn: 1 } },
  { type: 'agent/inbox/spliced', time: 1_700_000_001_000, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
  { type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } },
  { type: 'agent/inbox/spliced', time: 1_700_000_002_000, data: { target: 'next-turn', start: 0, inserted: [m] } },
]

function makeAgent(id: string, m: UserMessage) {
  const nextTurn = [m]
  const agent = {
    id,
    status: 'idle',
    session: { id, events: makeInterruptedEvents(m) },
    inbox: {
      nextTurn,
      nextStep: [],
      remove: vi.fn((mid: string) => {
        const at = nextTurn.findIndex(x => x.id === mid)
        if (at < 0) return false
        nextTurn.splice(at, 1)
        return true
      }),
      append: vi.fn((_t: string, item: UserMessage) => { nextTurn.push(item) }),
    },
    followup: vi.fn((item: UserMessage) => { nextTurn.push(item); agent.status = 'running' }),
    steer: vi.fn(),
  }
  return agent
}

describe('scheduleInterruptedResume host wiring', () => {
  it('auto-resumes an agent mounted with an interrupted unclaimed turn via takeUp', async () => {
    const n = await bootNode({ name: 'intWireA', session: 'intWireA', team: 'alpha', silent: true, sessionNodes: true, teamScope: false, asyncNudgeDelayMs: 86_400_000 })
    try {
      const m = { id: 'm-wire-1', role: 'user', content: [{ type: 'text', text: 'woken on mount' }], source: { kind: 'a2a-owner-proxy', delegateName: 'cli' } } as unknown as UserMessage
      const extra = makeAgent('session-11112222-0000-4000-8000-000000000001', m)
      const svc = n.agents as unknown as { roots: () => unknown[]; get: (id: unknown) => unknown }
      const origRoots = svc.roots.bind(svc)
      const origGet = svc.get.bind(svc)
      svc.roots = () => [...origRoots(), extra]
      svc.get = (id: unknown) => (String(id) === extra.id ? extra : origGet(id))

      n.ctx.emit('agent/created', { agent: extra as never })
      await vi.waitFor(() => { expect(extra.followup).toHaveBeenCalledOnce() }, { timeout: 3_000 })
      expect(extra.followup).toHaveBeenCalledWith(m)
    } finally {
      await n.dispose()
    }
  })

  it('yields when goal-pickup is due within 1 minute (pre-boot restart store), and wakes immediately when goal-pickup is resting > 1 minute', async () => {
    const n = await bootNode({ name: 'intWireB', session: 'intWireB', team: 'alpha', silent: true, sessionNodes: true, teamScope: false, asyncNudgeDelayMs: 86_400_000 })
    try {
      const svc = n.agents as unknown as { roots: () => unknown[]; get: (id: unknown) => unknown }
      const origRoots = svc.roots.bind(svc)
      const origGet = svc.get.bind(svc)

      // 1) Resting > 1 min (15 min rest via goal_rest tool): interrupted resume MUST NOT wait, wakes immediately!
      const mLong = { id: 'm-wire-long', role: 'user', content: [{ type: 'text', text: 'wake past long rest' }], source: { kind: 'a2a-owner-proxy', delegateName: 'cli' } } as unknown as UserMessage
      const agentLong = makeAgent('session-22223333-0000-4000-8000-000000000002', mLong)
      n.ctx.provide('goals' as never, {
        get: (a: { id?: string }) => (a.id === agentLong.id ? { id: 'g-long', revision: 1, phase: 'active', activation: 'disarmed' } : undefined),
        disarm: vi.fn(),
        resume: vi.fn(),
      } as never)
      svc.roots = () => [...origRoots(), agentLong]
      svc.get = (id: unknown) => (String(id) === agentLong.id ? agentLong : origGet(id))

      // Trigger a 15-minute goal rest BEFORE mounting agentLong via agent/created
      await n.ctx.tools.get('a2a_goal_rest')?.execute({ minutes: 15 }, { agent: agentLong } as never)
      n.ctx.emit('agent/created', { agent: agentLong as never })
      await vi.waitFor(() => { expect(agentLong.followup).toHaveBeenCalledOnce() }, { timeout: 3_000 })

      // 2) Boot a second host with goalPickupOnRestart=true and goal-pickup.json scheduling agentSoon within 30s (<= 1m) -> scheduleInterruptedResume yields!
      const home2 = mkdtempSync(join(tmpdir(), 'a2a-int-wire-'))
      mkdirSync(join(home2, 'a2a'), { recursive: true })
      writeFileSync(join(home2, 'a2a', 'goal-pickup.json'), JSON.stringify({
        'session-00000000-0000-4000-8000-000000000000': { goal: 'g-first', at: Date.now() },
        'session-33334444-0000-4000-8000-000000000003': { goal: 'g-soon', at: Date.now() },
      }))
      const n2 = await bootNode({
        name: 'intWireC', session: 'intWireC', team: 'alpha', silent: true, sessionNodes: true, teamScope: false, asyncNudgeDelayMs: 86_400_000,
        home: home2,
        goalPickupOnRestart: true,
      } as never)
      try {
        const mSoon = { id: 'm-wire-soon', role: 'user', content: [{ type: 'text', text: 'let goal pickup take this' }], source: { kind: 'a2a-owner-proxy', delegateName: 'cli' } } as unknown as UserMessage
        const agentSoon = makeAgent('session-33334444-0000-4000-8000-000000000003', mSoon)
        const svc2 = n2.agents as unknown as { roots: () => unknown[]; get: (id: unknown) => unknown }
        const origRoots2 = svc2.roots.bind(svc2)
        const origGet2 = svc2.get.bind(svc2)
        svc2.roots = () => [...origRoots2(), agentSoon]
        svc2.get = (id: unknown) => (String(id) === agentSoon.id ? agentSoon : origGet2(id))

        n2.ctx.emit('agent/created', { agent: agentSoon as never })
        await new Promise(r => setTimeout(r, 120))
        expect(agentSoon.followup).not.toHaveBeenCalled()
      } finally {
        await n2.dispose()
      }
    } finally {
      await n.dispose()
    }
  })
})
