// @vitest-environment node
/**
 * #909 Slice 2 (S2) — `ticket` pilot domain: the canonical `a2a ticket/*` actions run the very legacy tool handlers,
 * are filtered by role through the real role policy, and give the router no empty entry.
 */
import { describe, expect, it } from 'vitest'
import { A2aToolDispatcher, type DispatchCallerContext } from '../../src/superagent/host/tool-dispatch.ts'
import { enrollTicketPilot, ticketCapabilityId, TICKET_ACTION_HELP, TICKET_PILOT_ACTIONS, type RegisteredLegacyTool } from '../../src/superagent/host/ticket-dispatch.ts'
import { A2A_BUDGETS, A2A_TOOL_MANIFEST } from '../../src/superagent/host/tool-manifest.ts'
import { registerSuperagentTools } from '../../src/superagent/host/tools.ts'

type Call = { capability: string; args: Record<string, unknown>; agent: unknown }

function setup(results: Partial<Record<string, Record<string, unknown>>> = {}, missing: string[] = []) {
  const calls: Call[] = []
  const tools = new Map<string, RegisteredLegacyTool>()
  for (const action of TICKET_PILOT_ACTIONS) {
    const id = ticketCapabilityId(action)
    if (missing.includes(action)) continue
    tools.set(id, { execute: async (args, exec) => { calls.push({ capability: id, args, agent: exec.agent }); return results[action] ?? { ok: true, action } } })
  }
  const dispatcher = new A2aToolDispatcher()
  const enrolled = enrollTicketPilot(dispatcher, id => tools.get(id))
  return { dispatcher, calls, enrolled }
}

const agentOf = (id: string) => ({ id })
const ctx = (role: DispatchCallerContext['role'], id = 'session-x', extra: Partial<DispatchCallerContext> = {}): DispatchCallerContext => ({ authenticated: true, role, executorSession: id, authoritySession: id, agent: agentOf(id), ...extra })

const visibleActions = async (d: A2aToolDispatcher, c: DispatchCallerContext): Promise<string[]> => {
  const out = await d.dispatch(c, { domain: 'ticket', action: 'help' })
  if (!out.ok || out.kind !== 'help') return []
  const actions = (out.value as { actions?: Array<{ action: string }> }).actions ?? []
  return actions.map(a => a.action).sort()
}

describe('#909 S2 manifest and enrollment', () => {
  it('the six actions are exactly the s2-ticket wave of the closed manifest', () => {
    const wave = A2A_TOOL_MANIFEST.filter(e => e.wave === 's2-ticket').map(e => e.action).sort()
    expect(wave).toEqual([...TICKET_PILOT_ACTIONS].sort())
    const { enrolled, dispatcher } = setup()
    expect(enrolled).toEqual([...TICKET_PILOT_ACTIONS])
    expect(dispatcher.enrolledCapabilityIds()).toEqual(TICKET_PILOT_ACTIONS.map(ticketCapabilityId).sort())
  })
  it('an action whose legacy tool is not registered here is not enrolled', () => {
    const { enrolled } = setup({}, ['note'])
    expect(enrolled).not.toContain('note')
  })
  it('each action\'s help lists every parameter of the legacy tool it runs (review 7472221179), so the new entry can do what the old one can', () => {
    const legacy = new Map<string, { parameters?: Record<string, unknown> }>()
    registerSuperagentTools({ tools: { register: (tool: { name: string }) => { legacy.set(tool.name, tool as never) } } } as never, () => undefined)
    for (const action of TICKET_PILOT_ACTIONS) {
      const tool = legacy.get(ticketCapabilityId(action))
      expect(tool, action).toBeDefined()
      // A legacy tool declares its parameters either as a name → schema map or as a full object schema with `properties`.
      const params = (tool!.parameters ?? {}) as Record<string, unknown>
      const declared = params.type === 'object' && typeof params.properties === 'object' && params.properties !== null ? params.properties as Record<string, unknown> : params
      const legacyKeys = Object.keys(declared).sort()
      expect(legacyKeys.length, action).toBeGreaterThan(0)
      const helpKeys = Object.keys((TICKET_ACTION_HELP[action].paramsSchema as { properties: Record<string, unknown> }).properties)
      expect(legacyKeys.filter(k => !helpKeys.includes(k)), action).toEqual([])
    }
    const deliverable = (TICKET_ACTION_HELP.report.paramsSchema as { properties: Record<string, { required?: string[] }> }).properties.deliverable!
    expect(deliverable.required).toEqual(['result', 'to'])
  })
  it('help text stays inside the per-action budget', () => {
    for (const action of TICKET_PILOT_ACTIONS) expect(JSON.stringify(TICKET_ACTION_HELP[action]).length, action).toBeLessThanOrEqual(A2A_BUDGETS.helpActionChars)
  })
})

describe('#909 S2 who sees which ticket action', () => {
  it('a member sees read, report, ack, handback and request, not note', async () => {
    const { dispatcher } = setup()
    expect(await visibleActions(dispatcher, ctx('member'))).toEqual(['ack', 'handback', 'read', 'report', 'request'])
  })
  it('an observer sees note', async () => {
    const { dispatcher } = setup()
    expect(await visibleActions(dispatcher, ctx('observer'))).toContain('note')
  })
  it('the router sees no ticket action and gets no a2a entry from this domain alone', async () => {
    const { dispatcher } = setup()
    expect(await visibleActions(dispatcher, ctx('router'))).toEqual([])
    expect(dispatcher.shouldExposeRoot(ctx('router'))).toBe(false)
    expect(dispatcher.shouldExposeRoot(ctx('member'))).toBe(true)
  })
  it('a member calling note is refused and its handler never runs', async () => {
    const { dispatcher, calls } = setup()
    const out = await dispatcher.dispatch(ctx('member'), { domain: 'ticket', action: 'note', params: { ticket_id: 't', text: 'x' } })
    expect(out.ok).toBe(false)
    expect(calls).toEqual([])
  })
  it('an unauthenticated caller sees nothing and runs nothing', async () => {
    const { dispatcher, calls } = setup()
    expect(dispatcher.shouldExposeRoot({ authenticated: false, role: 'member' })).toBe(false)
    const out = await dispatcher.dispatch({ authenticated: false, role: 'member' }, { domain: 'ticket', action: 'read', params: { kind: 'mine' } })
    expect(out.ok).toBe(false)
    expect(calls).toEqual([])
  })
})

describe('#909 S2 the canonical action is the legacy handler', () => {
  it('passes params unchanged and the real agent object to the legacy execute', async () => {
    const { dispatcher, calls } = setup()
    const agent = agentOf('session-m1')
    const out = await dispatcher.dispatch(ctx('member', 'session-m1', { agent }), { domain: 'ticket', action: 'report', params: { ticket_id: 't1', state: 'progress', summary: 's' } })
    expect(out).toMatchObject({ ok: true, kind: 'action', value: { ok: true, action: 'report' } })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual({ capability: ticketCapabilityId('report'), args: { ticket_id: 't1', state: 'progress', summary: 's' }, agent })
    expect(calls[0]!.agent).toBe(agent)
  })
  it('without an agent object the executor session stands in', async () => {
    const { dispatcher, calls } = setup()
    await dispatcher.dispatch(ctx('member', 'session-m2', { agent: undefined }), { domain: 'ticket', action: 'ack', params: { trigger_id: 'tr', text: 'ok' } })
    expect(calls[0]!.agent).toEqual({ id: 'session-m2' })
  })
  it('a refusal from the legacy handler comes back as it was, with its code', async () => {
    const refusal = { ok: false, code: 'not-yours', error: 'not your ticket' }
    const { dispatcher } = setup({ report: refusal })
    const out = await dispatcher.dispatch(ctx('member'), { domain: 'ticket', action: 'report', params: { ticket_id: 't', state: 'ready', summary: 's' } })
    expect(out).toMatchObject({ ok: false, kind: 'error', code: 'not-yours' })
  })
  it('ticket/read stays marked as peer content (an outbound-body carrier); report does not', async () => {
    const { dispatcher } = setup()
    const read = await dispatcher.dispatch(ctx('member'), { domain: 'ticket', action: 'read', params: { kind: 'mine' } })
    const report = await dispatcher.dispatch(ctx('member'), { domain: 'ticket', action: 'report', params: { ticket_id: 't', state: 'progress', summary: 's' } })
    expect(read.ok && read.kind === 'action' ? read.presentationMeta.a2aPeerContent : null).toBe(true)
    expect(report.ok && report.kind === 'action' ? report.presentationMeta.a2aPeerContent : null).toBe(false)
  })
  it('an action that is not on the manifest has no capability id', () => {
    expect(() => ticketCapabilityId('bogus' as never)).toThrow()
  })
  it('help runs no handler', async () => {
    const { dispatcher, calls } = setup()
    for (const action of TICKET_PILOT_ACTIONS) await dispatcher.dispatch(ctx('observer'), { domain: 'ticket', action: 'help', params: { action } })
    await dispatcher.dispatch(ctx('member'), { action: 'help' })
    expect(calls).toEqual([])
  })
})
