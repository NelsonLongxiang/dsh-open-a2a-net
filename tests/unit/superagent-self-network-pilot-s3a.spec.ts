// @vitest-environment node
/**
 * #909 Slice 3a (S3a) — `self` and read-only `network` actions on the progressive-disclosure dispatcher: each canonical
 * action runs the very legacy tool, role visibility equals the legacy role policy, and peer content stays marked.
 */
import { describe, expect, it } from 'vitest'
import { A2aToolDispatcher, type DispatchCallerContext } from '../../src/superagent/host/tool-dispatch.ts'
import { enrollSelfNetworkPilot, SELF_NETWORK_ACTION_HELP, SELF_NETWORK_PILOT_ACTIONS, selfNetworkCapabilityId, type SelfNetworkKey } from '../../src/superagent/host/self-network-dispatch.ts'
import type { RegisteredLegacyTool } from '../../src/superagent/host/ticket-dispatch.ts'
import { A2A_BUDGETS, A2A_TOOL_MANIFEST } from '../../src/superagent/host/tool-manifest.ts'
import { roleToolRefusal, type Role } from '../../src/superagent/host/role-tools.ts'
import { createInfoTools } from '../../src/tools/info.ts'

type Call = { capability: string; args: Record<string, unknown>; agent: unknown }
const KEYS = SELF_NETWORK_PILOT_ACTIONS.map(([d, a]) => `${d}/${a}` as SelfNetworkKey)

function setup(results: Partial<Record<SelfNetworkKey, Record<string, unknown>>> = {}, missing: SelfNetworkKey[] = []) {
  const calls: Call[] = []
  const tools = new Map<string, RegisteredLegacyTool>()
  for (const key of KEYS) {
    if (missing.includes(key)) continue
    const [d, a] = key.split('/') as [string, string]
    const id = selfNetworkCapabilityId(d, a)
    tools.set(id, { execute: async (args, exec) => { calls.push({ capability: id, args, agent: exec.agent }); return results[key] ?? { ok: true, key } } })
  }
  const dispatcher = new A2aToolDispatcher()
  const enrolled = enrollSelfNetworkPilot(dispatcher, id => tools.get(id))
  return { dispatcher, calls, enrolled }
}
const ctx = (role: Role | undefined, id = 'session-x', extra: Partial<DispatchCallerContext> = {}): DispatchCallerContext => ({ authenticated: true, role, executorSession: id, authoritySession: id, agent: { id }, ...extra })
const visible = async (d: A2aToolDispatcher, c: DispatchCallerContext): Promise<string[]> => {
  const out: string[] = []
  for (const domain of ['self', 'network']) {
    const h = await d.dispatch(c, { domain, action: 'help' })
    if (h.ok && h.kind === 'help') out.push(...((h.value as { actions?: Array<{ action: string }> }).actions ?? []).map(a => `${domain}/${a.action}`))
  }
  return out.sort()
}

describe('#909 S3a manifest and enrollment', () => {
  it('the five actions are s3-core manifest entries; exposure, report, route and task-read are left out', () => {
    for (const [d, a] of SELF_NETWORK_PILOT_ACTIONS) expect(A2A_TOOL_MANIFEST.find(e => e.domain === d && e.action === a)?.wave, `${d}/${a}`).toBe('s3-core')
    // #1162: task-read writes the task ledger (markConsumed), so it is not a read-only action and moved to a later slice.
    for (const a of ['exposure', 'report', 'route', 'task-read']) expect(KEYS).not.toContain(`network/${a}`)
    expect(() => selfNetworkCapabilityId('network', 'route')).toThrow()
    expect(() => selfNetworkCapabilityId('network', 'bogus')).toThrow()
    const { enrolled, dispatcher } = setup()
    expect(enrolled).toEqual(KEYS)
    expect(dispatcher.enrolledCapabilityIds()).toEqual(SELF_NETWORK_PILOT_ACTIONS.map(([d, a]) => selfNetworkCapabilityId(d, a)).sort())
  })
  it('an action whose legacy tool is not registered here is not enrolled', () => {
    expect(setup({}, ['network/teams']).enrolled).not.toContain('network/teams')
  })
  /**
   * The loop skips a missing entry, and skipping one entry must not skip the rest. Before #1162 the only missing-item
   * case named the LAST action of the list, so `continue` and `break` behaved identically and a `continue`->`break`
   * mutation survived the suite. Naming a non-final action keeps those two shapes distinguishable.
   */
  it('a missing non-final action does not truncate enrollment of the ones after it', () => {
    const { enrolled } = setup({}, ['network/teams'])
    const rest = KEYS.filter(key => key !== 'network/teams')
    expect(enrolled).toEqual(rest)
    // network/teams is not the last entry, so anything after it must still be enrolled.
    expect(rest.length).toBe(KEYS.length - 1)
    expect(rest.at(-1)).toBe(KEYS.at(-1))
  })
  it('each action\'s help lists every parameter of the legacy tool it runs, and its required ones', () => {
    const legacy = new Map<string, { properties?: Record<string, unknown>; required?: string[] }>()
    const reg = { tools: { register: (t: { name: string; parameters?: { properties?: Record<string, unknown>; required?: string[] } }) => { legacy.set(t.name, t.parameters ?? {}) } } }
    const info = createInfoTools({ ctx: reg } as never) as unknown as Record<string, () => void>
    for (const fn of Object.values(info)) fn()
    for (const key of KEYS) {
      const [d, a] = key.split('/') as [string, string]
      const params = legacy.get(selfNetworkCapabilityId(d, a))
      expect(params, key).toBeDefined()
      const help = SELF_NETWORK_ACTION_HELP[key]
      const helpKeys = Object.keys((help.paramsSchema as { properties: Record<string, unknown> }).properties)
      expect(Object.keys(params!.properties ?? {}).sort(), key).toEqual(helpKeys.sort())
      expect([...(params!.required ?? [])].sort(), key).toEqual([...help.requiredParams].sort())
    }
  })
  it('help text stays inside the per-action budget', () => {
    for (const key of KEYS) expect(JSON.stringify(SELF_NETWORK_ACTION_HELP[key]).length, key).toBeLessThanOrEqual(A2A_BUDGETS.helpActionChars)
  })
})

describe('#909 S3a who sees which action', () => {
  it.each([
    ['member', KEYS], ['observer', KEYS], [undefined, KEYS],
    ['router', ['self/whoami']],
    ['builder', ['network/status', 'network/tasks', 'network/teams', 'self/whoami']],
  ] as const)('%s sees exactly what the legacy role policy lets it call', async (role, expected) => {
    const { dispatcher } = setup()
    expect(await visible(dispatcher, ctx(role))).toEqual([...expected].sort())
    if (role !== undefined) {
      const legacyAllowed = KEYS.filter(k => { const [d, a] = k.split('/') as [string, string]; return roleToolRefusal(role, selfNetworkCapabilityId(d, a)) === undefined })
      expect([...expected].sort()).toEqual(legacyAllowed.sort())
    }
  })
  it('the router calling network/teams is refused and the handler never runs', async () => {
    const { dispatcher, calls } = setup()
    const out = await dispatcher.dispatch(ctx('router'), { domain: 'network', action: 'teams', params: {} })
    expect(out.ok).toBe(false); expect(calls).toEqual([])
  })
  it('an unauthenticated caller sees nothing and runs nothing', async () => {
    const { dispatcher, calls } = setup()
    expect(dispatcher.shouldExposeRoot({ authenticated: false, role: 'member' })).toBe(false)
    const out = await dispatcher.dispatch({ authenticated: false, role: 'member' }, { domain: 'self', action: 'whoami', params: {} })
    expect(out.ok).toBe(false); expect(calls).toEqual([])
  })
})

describe('#909 S3a the canonical action is the legacy handler', () => {
  it('passes params unchanged and the real agent object', async () => {
    const { dispatcher, calls } = setup()
    const agent = { id: 'session-m1' }
    const out = await dispatcher.dispatch(ctx('member', 'session-m1', { agent }), { domain: 'network', action: 'probe', params: { url: 'http://127.0.0.1:9', maxLatencyMs: 500 } })
    expect(out).toMatchObject({ ok: true, kind: 'action', value: { ok: true, key: 'network/probe' } })
    expect(calls).toEqual([{ capability: selfNetworkCapabilityId('network', 'probe'), args: { url: 'http://127.0.0.1:9', maxLatencyMs: 500 }, agent }])
    expect(calls[0]!.agent).toBe(agent)
  })
  it('without an agent object the executor session stands in (the session is the caller)', async () => {
    const { dispatcher, calls } = setup()
    await dispatcher.dispatch(ctx('member', 'session-m2', { agent: undefined }), { domain: 'network', action: 'teams', params: {} })
    expect(calls[0]!.agent).toEqual({ id: 'session-m2' })
  })
  it('a refusal from the legacy handler comes back with its code', async () => {
    const { dispatcher } = setup({ 'network/teams': { ok: false, code: 'not-found', error: 'no such team' } })
    const out = await dispatcher.dispatch(ctx('member'), { domain: 'network', action: 'teams', params: {} })
    expect(out).toMatchObject({ ok: false, kind: 'error', code: 'not-found' })
  })
  it('what peers published or sent stays marked as peer content; whoami does not', async () => {
    const { dispatcher } = setup()
    for (const key of KEYS) {
      const [domain, action] = key.split('/') as [string, string]
      const out = await dispatcher.dispatch(ctx('member'), { domain, action, params: {} })
      expect(out.ok && out.kind === 'action' ? out.presentationMeta.a2aPeerContent : null, key).toBe(key !== 'self/whoami')
    }
  })
  it('help runs no handler', async () => {
    const { dispatcher, calls } = setup()
    for (const [domain, action] of SELF_NETWORK_PILOT_ACTIONS) await dispatcher.dispatch(ctx('member'), { domain, action: 'help', params: { action } })
    await dispatcher.dispatch(ctx('member'), { action: 'help' })
    expect(calls).toEqual([])
  })
})
