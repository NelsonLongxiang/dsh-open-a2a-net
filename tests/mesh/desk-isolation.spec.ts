// @vitest-environment node
/**
 * Verifies reception-desk isolation boundaries on real booted hosts:
 * - ordinary `desk-helper` / `desk-warehouse` sessions keep tools & remain visible in `/state`, while full `desk-<name>-<YYYYMMDD>-<16hex>` sessions are blocked & hidden;
 * - bare-host peer `/a2a/direct` when ONLY a desk session is open responds identically to 0 live sessions and delivers nothing to the desk session;
 * - `POST /__dsh_a2a/followups/resume` refuses desk session ids without calling `sessionController.resolveAgent`;
 * - omitting `desks` leaves BOTH `/__dsh_a2a/desk/ask` and `/__dsh_a2a/desk/talk` unmounted (404);
 * - `openSkillWatchers`, `superagentRoleTools.sync`, `agent/pre-step`, and `goalPickup` `session/event` all ignore desk sessions.
 */
import { describe, expect, it, vi } from 'vitest'
import { bootNode, reservePort, runContext } from './harness.ts'

describe('desk session isolation boundaries on booted host', () => {
  it('keeps ordinary desk-helper and desk-warehouse sessions visible and unblocked while hiding and blocking full desk-* sessions', async () => {
    const n = await bootNode({ name: 'deskIso', session: 'deskIso', team: 'alpha', silent: true, sessionNodes: true, teamScope: false, asyncNudgeDelayMs: 86_400_000 })
    try {
      const makeAgent = (id: string) => ({
        id,
        status: 'idle',
        session: { id, events: [], header: { cwd: '/work' } },
        inbox: { nextTurn: [], nextStep: [] },
        ctx: { get: () => ({ section: () => () => {}, context: () => () => {}, variable: () => () => {}, register: () => () => {} }) },
      })
      const helper = makeAgent('desk-helper')
      const warehouse = makeAgent('desk-warehouse')
      const realDesk = makeAgent('desk-warehouse-20261230-deadbeef00000001')

      const svc = n.agents as unknown as { roots: () => unknown[]; get: (id: unknown) => unknown }
      const origRoots = svc.roots.bind(svc)
      const origGet = svc.get.bind(svc)
      const extras = [helper, warehouse, realDesk]
      svc.roots = () => [...origRoots(), ...extras]
      svc.get = (id: unknown) => extras.find(e => e.id === String(id)) ?? origGet(id)

      for (const a of extras) n.ctx.emit('agent/created', { agent: a as never })

      n.ctx.tools.register({
        name: 'desk_probe_tool',
        description: 'probe',
        parameters: { type: 'object', properties: {} },
        output: { schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] }, render: () => 'allowed' },
        execute: async () => ({ ok: true }),
      } as never)

      // Verify ctx.tools.guard blocks ONLY realDesk, NEVER desk-helper or desk-warehouse
      const exec = async (agent: unknown) => await (n.ctx.tools as unknown as { execute(req: unknown): Promise<{ isError?: boolean; value?: unknown; error?: unknown }> }).execute({
        callId: 'c-1',
        name: 'desk_probe_tool',
        arguments: {},
        agent,
        signal: new AbortController().signal,
      })
      expect(await exec(helper)).toMatchObject({ isError: false, value: { ok: true } })
      expect(await exec(warehouse)).toMatchObject({ isError: false, value: { ok: true } })
      expect(await exec(realDesk)).toMatchObject({ isError: true })

      // State face lists desk-helper and desk-warehouse as live sessions, NEVER realDesk
      const state = await (await fetch(`${n.baseUrl}/__dsh_a2a/state`)).text()
      expect(state).toContain('"desk-helper"')
      expect(state).toContain('"desk-warehouse"')
      expect(state).not.toContain('desk-warehouse-20261230-deadbeef00000001')

      // Omitting `desks` leaves BOTH /desk/ask and /desk/talk unmounted (404)
      expect((await fetch(`${n.baseUrl}/__dsh_a2a/desk/ask`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(404)
      expect((await fetch(`${n.baseUrl}/__dsh_a2a/desk/talk?desk=warehouse&colleague=u1`)).status).toBe(404)
    } finally {
      await n.dispose()
    }
  })

  it('peer bare-host /a2a/direct when ONLY a desk session is open responds identically to zero sessions and writes nothing into the desk session', async () => {
    const bob = await bootNode({
      name: 'bob', session: 'bob', team: 'beta',
      silent: true, sessionNodes: true, teamScope: false, originClaimWindow: true, asyncNudgeDelayMs: 86_400_000,
    })
    try {
      const postDirect = async (message: string) => {
        const res = await fetch(`${bob.baseUrl}/a2a/direct`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Connection: 'close' },
          body: JSON.stringify({ team: 'beta', caller_session: 'alpha', message, wait: false }),
        })
        return { status: res.status, body: await res.json() }
      }

      // Sanity: when bob has an ordinary live session, bare-host /a2a/direct routes to it!
      const okRes = await postDirect('ping-when-ordinary')
      expect(okRes.status).toBe(200)
      expect(okRes.body).toMatchObject({ routed: true })

      // Baseline: 0 live sessions on bob
      bob.agents.agent = undefined
      const zeroRes = await postDirect('ping-when-zero')
      expect(zeroRes.body).not.toMatchObject({ routed: true })

      // Now ONLY a desk session is live on bob
      const deskEvents: unknown[] = []
      const deskFollowup = vi.fn((msg: unknown) => { deskEvents.push(msg) })
      const deskAgent = {
        id: 'desk-warehouse-20261230-deadbeef00000001',
        status: 'idle',
        session: { id: 'desk-warehouse-20261230-deadbeef00000001', events: deskEvents, header: { cwd: '/work' } },
        inbox: { nextTurn: [], nextStep: [] },
        followup: deskFollowup,
        steer: deskFollowup,
        whenIdle: async () => {},
        ctx: { get: () => undefined },
      }
      bob.agents.agent = deskAgent as never
      const deskOnlyRes = await postDirect('ping-when-desk-only')

      expect(deskFollowup).not.toHaveBeenCalled()
      expect(deskEvents).toEqual([])
      expect(deskOnlyRes.status).toBe(zeroRes.status)
      expect({ ...(deskOnlyRes.body as Record<string, unknown>), task_id: '' }).toEqual({ ...(zeroRes.body as Record<string, unknown>), task_id: '' })
    } finally {
      await bob.dispose()
    }
  })

  it('refuses followups/resume on a desk session without materializing it, and skips desk sessions in openSkillWatchers, roleTools.sync, agent/pre-step, and goalPickup', async () => {
    const n = await bootNode({ name: 'deskHooks', session: 'deskHooks', team: 'alpha', silent: true, sessionNodes: true, teamScope: false, asyncNudgeDelayMs: 86_400_000 })
    try {
      const deskId = 'desk-warehouse-20261230-deadbeef00000002'

      // 1) POST /__dsh_a2a/followups/resume MUST NOT call sessionController.resolveAgent for a desk session id
      const resolveAgent = vi.fn(async () => { throw new Error('must not wake desk session') })
      const origGet = n.ctx.get.bind(n.ctx)
      const skillsList = vi.fn(async () => [])
      const goalsGet = vi.fn(() => ({ text: 'Active host goal', status: 'active' }))
      const goalsResume = vi.fn()
      const origCtxGet = (n.ctx as unknown as { get: (k: string) => unknown }).get.bind(n.ctx)
      ;(n.ctx as unknown as { get: (k: string) => unknown }).get = (k: string) => {
        if (k === 'sessionController') return { resolveAgent }
        if (k === 'skills') return { list: skillsList }
        if (k === 'workingDirectory') return { get: () => '/work' }
        if (k === 'goals') return { get: goalsGet, resume: goalsResume, disarm: vi.fn() }
        return origCtxGet(k)
      }

      const resumeRes = await fetch(`${n.baseUrl}/__dsh_a2a/followups/resume`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session: deskId }),
      })
      expect(resumeRes.status).toBe(409)
      expect(await resumeRes.json()).toMatchObject({ ok: false, code: 'followups-resume-not-loaded' })
      expect(resolveAgent).not.toHaveBeenCalled()

      // 2) openSkillWatchers and superagentRoleTools.sync skip desk sessions on agent/created
      const restrictSpy = vi.fn(() => () => {})
      const deskSession = { id: deskId, events: [], header: { cwd: '/work' } }
      const deskAgent = {
        id: deskId,
        status: 'idle',
        session: deskSession,
        inbox: { nextTurn: [], nextStep: [] },
        ctx: {
          tools: { get: () => ({ name: 'a2a_route' }), getAll: () => [], restrict: restrictSpy },
        },
      }
      const svc = n.agents as unknown as { get: (id: unknown) => unknown }
      const prevGet = svc.get.bind(svc)
      svc.get = (id: unknown) => String(id) === deskId ? deskAgent : prevGet(id)

      n.ctx.emit('agent/created', { agent: deskAgent as never })
      await new Promise(r => setTimeout(r, 30))
      expect(skillsList).not.toHaveBeenCalled()
      expect(restrictSpy).not.toHaveBeenCalled()

      // 3) agent/pre-step MUST NOT inject any goal notice for a desk session
      goalsGet.mockClear()
      const initialMessages = [{ role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }]
      const decision = await (n.ctx as unknown as {
        waterfall: (name: string, payload: unknown, fallback: () => Promise<unknown>) => Promise<{ kind: string; messages: unknown[] }>
      }).waterfall('agent/pre-step', { agent: deskAgent }, async () => ({ kind: 'allow', messages: initialMessages }))
      expect(decision.messages).toEqual(initialMessages)
      expect(goalsGet).not.toHaveBeenCalledWith(deskAgent)

      // 4) goalPickup session/event ignores desk sessions (never inspects goalsApi for a desk session)
      goalsGet.mockClear()
      n.ctx.emit('session/event', deskSession as never, { type: 'turn/start', seq: 1, data: { turn: 1 } } as never)
      n.ctx.emit('session/event', deskSession as never, { type: 'user/message', seq: 2, data: { id: 'desk-1', content: [{ type: 'text', text: 'q' }], source: { kind: 'user' } } } as never)
      n.ctx.emit('session/event', deskSession as never, { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'stop' } } } as never)
      await new Promise(r => setTimeout(r, 30))
      expect(goalsGet).not.toHaveBeenCalledWith(deskAgent)
      expect(goalsResume).not.toHaveBeenCalled()
      void origGet
    } finally {
      await n.dispose()
    }
  })
})
