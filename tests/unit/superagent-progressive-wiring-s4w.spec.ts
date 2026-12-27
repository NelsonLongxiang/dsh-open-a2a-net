// @vitest-environment node
/**
 * #909 S4w — the progressive-disclosure dispatcher wired into the host behind `superagentProgressiveDisclosure` (default off).
 * Real ToolRuntime and real scopes (as superagent-role-tools-scope.spec.ts): what each role sees, what the guard says of a root
 * call, what a root call returns and how its result is marked.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { Context } from '@deepseek-ai/cordis'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { createScope } from '@deepseek-ai/dsh-scope'
import { Config } from '../../src/config.ts'
import { sessionSource, toolTaint } from '../../src/node-self.ts'
import { RoleTools, type Role, type RoleAgent } from '../../src/superagent/host/role-tools.ts'
import { createProgressiveDisclosure, effectiveToolName, MIN_ROOT_ACTIONS, PILOT_ALIASES } from '../../src/superagent/host/progressive-wiring.ts'
import { registerSuperagentTools } from '../../src/superagent/host/tools.ts'
import { A2A_BUDGETS, A2A_TOOL_MANIFEST, legacyAliasDescription } from '../../src/superagent/host/tool-manifest.ts'

const ROLES: Record<string, Role | undefined> = { r1: 'router', m1: 'member', o1: 'observer', b1: 'builder', a1: 'assistant', p1: undefined }
const FULL = 'a full legacy description that is a good deal longer than any alias could be, as the real ones are'

const fake = (name: string, calls: Array<{ name: string; args: unknown }>) => defineTool({
  name, description: FULL, parameters: {}, output: { schema: { type: 'object', additionalProperties: true }, render: () => [{ type: 'text', text: name }] },
  execute: async (args: unknown) => { calls.push({ name, args }); return { ok: true, tool: name } },
} as never)

async function world(opts: { progressive?: boolean; real?: boolean; blocked?: readonly string[]; halted?: string; notice?: boolean } = {}) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  const calls: Array<{ name: string; args: unknown }> = []
  const on = opts.progressive !== false
  const progressive = on ? createProgressiveDisclosure() : undefined
  const pilot = [...PILOT_ALIASES.keys()]
  if (opts.real === true) registerSuperagentTools(ctx, () => undefined, progressive?.alias)
  else for (const name of pilot) ctx.tools.register(fake(progressive?.alias(name, FULL) === undefined ? name : name, calls))
  if (opts.real !== true) {
    // the registered fakes carry the alias the switch gives them, as the real registrations do
    for (const name of pilot) { const def = ctx.tools.get(name) as unknown as { description: string } | undefined; if (def !== undefined && progressive !== undefined) Object.assign(def, { description: progressive.alias(name, FULL) }) }
  }
  const presetKey = {}
  createScope(ctx, presetKey)
  const agents = new Map<string, RoleAgent & { ctx: Context }>()
  for (const id of Object.keys(ROLES)) {
    const agent = { id } as { id: string; ctx?: Context }
    const scope = createScope(ctx, agent, { parent: presetKey })
    agent.ctx = Object.create(scope.ctx, { tools: { value: scope.ctx.get('tools') } }) as Context
    agents.set(id, agent as unknown as RoleAgent & { ctx: Context })
  }
  const roles = new RoleTools({
    ...(progressive !== undefined ? { progressive: progressive.roleHooks } : {}),
    roleOf: id => ROLES[id], agentOf: id => agents.get(id), logger: { warn: () => {} },
    blockedOf: () => opts.blocked ?? [],
    haltedOf: id => (id === 'm1' ? opts.halted : undefined),
    cardNoticeOf: id => (id === 'm1' && opts.notice === true ? { ticketId: 'T1', cardId: 'C1', notice: 'card C1 was decided' } : undefined),
  })
  const resyncs: number[] = []
  const done = progressive?.finish(ctx, roles, () => { resyncs.push(1) })
  for (const agent of agents.values()) roles.sync(agent)
  const visible = (id: string, name: string): boolean => ctx.tools.get(name, agents.get(id)! as unknown as object) !== undefined
  return { ctx, calls, progressive, roles, agents, done, resyncs, visible, agent: (id: string) => agents.get(id)! }
}

describe('#909 S4w switch', () => {
  it('is off unless the key says true', () => {
    expect(Config({} as never).superagentProgressiveDisclosure).toBe(false)
    expect(Config({ superagentProgressiveDisclosure: true } as never).superagentProgressiveDisclosure).toBe(true)
  })

  it('off: no a2a tool, nobody is refused or shown anything new, and the legacy names are as written', async () => {
    const w = await world({ progressive: false })
    expect(w.ctx.tools.get('a2a')).toBeUndefined()
    for (const id of Object.keys(ROLES)) expect(w.visible(id, 'a2a'), id).toBe(false)
    // a root name is refused to a router exactly as any tool outside its list is
    expect(w.roles.guard('a2a', w.agent('r1'), { domain: 'ticket', action: 'read' })).toContain('the team router acts only through')
    const real = await world({ progressive: false, real: true })
    for (const name of PILOT_ALIASES.keys()) {
      const text = (real.ctx.tools.get(name) as unknown as { description: string } | undefined)?.description
      if (text !== undefined) expect(text.length, name).toBeGreaterThan(A2A_BUDGETS.legacyAliasChars)
    }
  })
})

describe('#909 S4w aliases', () => {
  it('on: each pilot legacy tool a real registration makes carries its alias; its other tools keep their text', async () => {
    const off = await world({ progressive: false, real: true })
    const on = await world({ real: true })
    const seen: string[] = []
    for (const [name, alias] of PILOT_ALIASES) {
      const mine = (on.ctx.tools.get(name) as unknown as { description: string } | undefined)?.description
      if (mine === undefined) continue
      seen.push(name)
      expect(mine, name).toBe(alias)
      expect(mine.length).toBeLessThanOrEqual(A2A_BUDGETS.legacyAliasChars)
    }
    expect(seen.sort()).toEqual(expect.arrayContaining(['a2a_ticket_read', 'a2a_ticket_report', 'a2a_ticket_ack', 'a2a_ticket_handback', 'a2a_ticket_request']))
    expect((on.ctx.tools.get('a2a_user') as unknown as { description: string }).description).toBe((off.ctx.tools.get('a2a_user') as unknown as { description: string }).description)
    expect(PILOT_ALIASES.get('a2a_ticket_read')).toBe(legacyAliasDescription('ticket', 'read'))
  })
})

describe('#909 S4w enrollment and the root tool', () => {
  it('enrolls what is registered, registers the root once, within the root budgets, and asks the role rules to look again', async () => {
    const w = await world()
    expect(w.done?.enrolled).toEqual([...PILOT_ALIASES.keys()].sort())
    expect(w.done?.rootRegistered).toBe(true)
    expect(w.resyncs.length).toBe(1)
    const root = w.ctx.tools.get('a2a') as unknown as { name: string; description: string; parameters: unknown }
    expect(root.description.length).toBeLessThanOrEqual(A2A_BUDGETS.rootDescriptionChars)
    expect(Buffer.byteLength(JSON.stringify({ name: root.name, description: root.description, parameters: root.parameters }))).toBeLessThanOrEqual(A2A_BUDGETS.rootDefinitionBytes)
    expect(w.progressive!.finish(w.ctx, w.roles, () => { w.resyncs.push(1) }).rootRegistered).toBe(true)
    expect(w.resyncs.length).toBe(1)
  })

  it('an action whose legacy tool is not registered is not enrolled, and with nothing enrolled there is no root', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    const progressive = createProgressiveDisclosure()
    const roles = new RoleTools({ progressive: progressive.roleHooks, roleOf: () => undefined, agentOf: () => undefined, logger: { warn: () => {} } })
    expect(progressive.finish(ctx, roles, () => {})).toEqual({ enrolled: [], rootRegistered: false })
    expect(ctx.tools.get('a2a')).toBeUndefined()
  })

  it('shows the root to roles that see at least MIN_ROOT_ACTIONS enrolled actions and to no one else', async () => {
    const w = await world()
    expect(MIN_ROOT_ACTIONS).toBe(2)
    const expected: Record<string, boolean> = { r1: true, m1: true, o1: true, b1: true, a1: false, p1: true }
    for (const [id, want] of Object.entries(expected)) expect(w.visible(id, 'a2a'), id).toBe(want)
  })

  it('a role with the root keeps what it saw before: nothing else appears or goes', async () => {
    const off = await world({ progressive: false })
    const on = await world()
    const names = [...PILOT_ALIASES.keys(), 'a2a_route', 'a2a_decision_propose']
    for (const id of Object.keys(ROLES)) expect(names.filter(n => on.visible(id, n)), id).toEqual(names.filter(n => off.visible(id, n)))
  })
})

describe('#909 S4w the guard reads a root call as the legacy tool it resolves to', () => {
  it('gives every role the same verdict through the root as through the legacy name, for every action of the manifest', async () => {
    const w = await world()
    for (const id of Object.keys(ROLES)) {
      for (const entry of A2A_TOOL_MANIFEST) {
        const through = w.roles.guard('a2a', w.agent(id), { domain: entry.domain, action: entry.action, params: {} })
        const direct = w.roles.guard(entry.legacyName, w.agent(id), {})
        expect(through, `${id} ${entry.domain}/${entry.action}`).toBe(direct)
      }
    }
  })

  it('a help call and a call that resolves to nothing grant nothing and are left to the dispatcher', async () => {
    const w = await world()
    expect(w.roles.guard('a2a', w.agent('m1'), { action: 'help' })).toBeUndefined()
    expect(w.roles.guard('a2a', w.agent('m1'), { domain: 'nope', action: 'nope' })).toBeUndefined()
  })

  it('a stopped ticket or an unread card notice holds the root as it holds the legacy tools (report and ack stay open)', async () => {
    const halted = await world({ halted: 'T1' })
    const read = { domain: 'ticket', action: 'read', params: { kind: 'mine' } }
    expect(halted.roles.guard('a2a', halted.agent('m1'), read)).toContain('was stopped by a person')
    expect(halted.roles.guard('a2a', halted.agent('m1'), read)).toBe(halted.roles.guard('a2a_ticket_read', halted.agent('m1'), { kind: 'mine' }))
    expect(halted.roles.guard('a2a', halted.agent('m1'), { domain: 'ticket', action: 'report', params: {} })).toBeUndefined()
    expect(halted.roles.guard('a2a', halted.agent('m1'), { domain: 'ticket', action: 'ack', params: {} })).toBeUndefined()
    const noticed = await world({ notice: true })
    expect(noticed.roles.guard('a2a', noticed.agent('m1'), { domain: 'network', action: 'probe', params: {} })).toContain('card C1 was decided')
    expect(noticed.roles.guard('a2a', noticed.agent('m1'), { domain: 'ticket', action: 'read', params: { kind: 'card' } })).toBeUndefined()
  })
})

describe('#909 S4w a root call', () => {
  const root = (w: Awaited<ReturnType<typeof world>>) => w.ctx.tools.get('a2a') as unknown as { execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>>; output: { presentationMeta: (args: unknown, value: unknown) => Record<string, unknown> } }

  it('runs the very legacy tool with the very params, and answers a help call from the dispatcher', async () => {
    const w = await world()
    const out = await root(w).execute({ domain: 'ticket', action: 'read', params: { kind: 'mine' } }, { agent: w.agent('m1') })
    expect(out).toMatchObject({ ok: true, tool: 'a2a_ticket_read' })
    expect(w.calls).toEqual([{ name: 'a2a_ticket_read', args: { kind: 'mine' } }])
    const help = await root(w).execute({ domain: 'ticket', action: 'help' }, { agent: w.agent('m1') })
    expect(help.ok).toBe(true)
    expect(JSON.stringify(help)).toContain('report')
  })

  it('refuses a role what its legacy list refuses, with the legacy refusal, and runs nothing', async () => {
    const w = await world()
    const out = await root(w).execute({ domain: 'ticket', action: 'read', params: { kind: 'mine' } }, { agent: w.agent('r1') })
    expect(out).toMatchObject({ ok: false, code: 'unauthorized' })
    expect(out.error).toBe(w.roles.guard('a2a_ticket_read', w.agent('r1'), { kind: 'mine' }))
    expect(w.calls).toEqual([])
    expect(await root(w).execute({ domain: 'ticket', action: 'read' }, {})).toMatchObject({ ok: false, code: 'unauthenticated' })
  })

  it('carries the owner\'s blocks of the session that holds it into the dispatch, not only into the guard', async () => {
    const w = await world({ blocked: ['a2a_probe'] })
    const out = await root(w).execute({ domain: 'network', action: 'probe', params: {} }, { agent: w.agent('m1') })
    expect(out).toMatchObject({ ok: false, code: 'unauthorized' })
    expect(w.calls).toEqual([])
    expect(await root(w).execute({ domain: 'network', action: 'teams', params: {} }, { agent: w.agent('m1') })).toMatchObject({ ok: true })
  })

  it('is marked for peer content and outbound bodies as the legacy tool it resolves to would be', async () => {
    const w = await world()
    const meta = root(w).output.presentationMeta
    const teams = { domain: 'network', action: 'teams' }
    expect(meta(teams, { ok: true, teams: [{ local: false }] })).toMatchObject({ a2aPeerContent: true })
    expect(meta(teams, { ok: true, teams: [{ local: true }] })).toMatchObject({ a2aPeerContent: false })
    expect(meta({ action: 'help' }, { ok: true })).toEqual({ a2aPeerContent: false, a2aOutboundBody: false })
    expect(meta({ domain: 'ticket', action: 'read', params: { kind: 'outbound_result' } }, { ok: true, body: 'x' })).toMatchObject({ a2aOutboundBody: true })
    expect(meta({ domain: 'ticket', action: 'read', params: { kind: 'outbound_result' } }, { ok: false })).toMatchObject({ a2aOutboundBody: false })
    expect(meta({ domain: 'ticket', action: 'read', params: { kind: 'mine' } }, { ok: true })).toMatchObject({ a2aOutboundBody: false })
  })

  it('taints the calling session as the legacy tool would, and the log backstop counts a root call as evidence', () => {
    const teams = { domain: 'network', action: 'teams' }
    expect(effectiveToolName('a2a', teams)).toBe('a2a_teams')
    expect(effectiveToolName('a2a', { action: 'help' })).toBe('a2a')
    expect(effectiveToolName('a2a_teams', teams)).toBe('a2a_teams')
    expect(toolTaint(effectiveToolName('a2a', teams), { ok: true, teams: [{ local: false }] })).toBe('a2a-teams')
    expect(toolTaint(effectiveToolName('a2a', teams), { ok: true, teams: [{ local: true }] })).toBe('')
    expect(sessionSource([{ type: 'tool/call', data: { name: 'a2a', callId: 'c1' } }])).toMatchObject({ local: false, via: 'tool:a2a', evidence: true })
    expect(sessionSource([{ type: 'tool/call', data: { name: 'a2a_whoami', callId: 'c1' } }])).toMatchObject({ local: false, via: 'no-input' })
  })
})

describe('#909 S4w the registered set', () => {
  it('is the manifest\'s 48 legacy names plus the recorded exceptions, a2a_host_quiet, a2a_goal_rest, (#931 R2b) a2a_user, and (#971) a2a_assistant_decision_propose', () => {
    const files = ['src/tools/info.ts', 'src/tools/act.ts', 'src/tools/files.ts', 'src/tools/task-read.ts', 'src/tools/host-quiet.ts', 'src/tools/goal-rest.ts', 'src/superagent/host/tools.ts', 'src/superagent/host/builder-tools.ts']
    const names = new Set<string>()
    for (const file of files) for (const m of readFileSync(new URL('../../' + file, import.meta.url), 'utf8').matchAll(/\bname: '((?:a2a|superagent)_[a-z_]+)'/g)) names.add(m[1]!)
    for (const m of readFileSync(new URL('../../src/superagent/host/tools.ts', import.meta.url), 'utf8').matchAll(/takeUpTool\('((?:a2a|superagent)_[a-z_]+)'/g)) names.add(m[1]!)
    const listed = new Set(A2A_TOOL_MANIFEST.map(entry => entry.legacyName))
    // a2a_user (observer when assistant scope is on) and a2a_assistant_decision_propose (personal-assistant when assistantCardPropose is on) are gated off by default and not on the progressive root yet.
    expect([...names].filter(n => !listed.has(n)).sort()).toEqual(['a2a_assistant_decision_propose', 'a2a_goal_rest', 'a2a_host_quiet', 'a2a_user'])
    expect([...listed].filter(n => !names.has(n)).sort()).toEqual([])
  })
})
