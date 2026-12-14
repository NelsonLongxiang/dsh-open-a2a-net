// @vitest-environment node
/**
 * #909 S4p (§3.4 structural conditional card rendering + §3.5 native & run_code SDK dual-surface convergence):
 * 1. `candidateCard`, `assignmentCard`, `inputsCard`, and `policyChangedLines` render `a2a <domain>/<action>`
 *    instructions ONLY when the target session holds guarded `a2a-tools/1` (`a2aRoot: true`), keeping exact
 *    legacy tool names otherwise.
 * 2. Anti-#897 regression: user-authored titles, scopes, request text, rules, notes, and follow-up inputs
 *    containing literal legacy tool names (`superagent_route`, `a2a_ticket_report`, etc.) are NEVER regex-rewritten.
 * 3. Live `SuperagentHost` wiring respects `hasTool(session, 'a2a')` per session so rootless sessions never see
 *    pointers to a root tool they lack.
 * 4. Dual-surface convergence (§3.5): both native `tools/list` JSON and a `run_code` nested SDK declaration
 *    projection built from `agent.ctx.tools.list(agent)` converge in bytes across all 4 team roles + plain sessions,
 *    while `assistant` keeps full `a2a_whoami` text and `SELF_REFLECT_TOOLS` stays untouched (never containing `a2a`).
 */
import { mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import { createScope } from '@deepseek-ai/dsh-scope'
import { mkdtempSync } from '../temp-dirs.ts'
import { A2A_ROOT_CARD_HINT, candidateCard } from '../../src/superagent/host/cards.ts'
import { assignmentCard, inputsCard, policyChangedLines } from '../../src/superagent/host/executor.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { createProgressiveDisclosure, PILOT_ALIASES } from '../../src/superagent/host/progressive-wiring.ts'
import { RoleTools, SELF_REFLECT_TOOLS, type Role, type RoleAgent } from '../../src/superagent/host/role-tools.ts'
import { A2A_BUDGETS, A2A_ROOT_TOOL_NAME } from '../../src/superagent/host/tool-manifest.ts'
import { registerSuperagentTools, routeItem } from '../../src/superagent/host/tools.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
function makeTempHome(): string {
  const base = join(REPO_ROOT, 'tmp')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, 'gh909-s4p-'))
}

/** Deterministic `run_code` nested SDK declaration projection matching what PTC injects from `tools.list(agent)`. */
function renderPtcSdk(tools: ReadonlyArray<{ readonly name: string; readonly description: string; readonly parameters: unknown }>): string {
  return tools
    .filter(t => t.name !== 'run_code')
    .map(t => `/** ${t.description} */\ndeclare function ${t.name}(params: ${JSON.stringify(t.parameters ?? {})}): Promise<unknown>;`)
    .join('\n')
}

describe('#909 S4p §3.4: structural conditional card rendering (no regex rewrite)', () => {
  const sampleCandidate = {
    evalId: 'eval-909',
    strength: 'explicit' as const,
    policyVersion: 1,
    thread: { key: 'th-1' },
    triggers: [{
      id: 'trig-1',
      actor: { source: 'workbench', id: 'owner' },
      at: '2026-12-14T22:00:00.000Z',
      text: 'Fix bug where superagent_route and superagent_split mention a2a_ticket_report verbatim.',
    }],
    tickets: [{
      id: 'tk-open',
      title: 'Audit superagent_note and superagent_reply docs',
      createdAt: '2026-12-14T20:00:00.000Z',
      assignments: [],
    }],
  } as never

  const sampleTicket = {
    id: 'tk-909',
    title: 'Document a2a_ticket_report and a2a_ticket_ack behavior',
    origin: { triggerId: 'trig-1', triggerIds: ['trig-1'] },
    mandate: {
      scope: 'Keep literal mentions of a2a_ticket_read, a2a_ticket_report, and a2a_ticket_handback intact.',
      strength: 'explicit',
      basis: { via: 'owner' },
      actor: { source: 'workbench', id: 'owner' },
    },
    execution: { name: 'tk-909' },
  } as never

  const sampleTrigger = (id: string) => ({
    text: id === 'trig-1'
      ? 'Original user text naming a2a_ticket_report and a2a_ticket_ack directly.'
      : 'Follow-up user text asking about a2a_ticket_handback and a2a_ticket_report.',
    actor: { source: 'workbench', id: 'owner' },
    at: '2026-12-14T22:05:00.000Z',
  })

  it('candidateCard defaults to legacy tool names, switches system lines structurally when a2aRoot=true, and preserves user text verbatim', () => {
    const legacy = candidateCard(sampleCandidate)
    expect(legacy).toContain('Decide with superagent_route')
    expect(legacy).toContain('use superagent_note with its ticket_id')
    expect(legacy).toContain('answered with superagent_reply')
    expect(legacy).toContain('accept it with superagent_split')
    expect(legacy).not.toContain('a2a team/route')
    expect(legacy).not.toContain(A2A_ROOT_CARD_HINT)

    const progressive = candidateCard(sampleCandidate, undefined, [], new Set(), [], { a2aRoot: true })
    expect(progressive).toContain(A2A_ROOT_CARD_HINT)
    expect(progressive).toContain('Decide with a2a team/route')
    expect(progressive).toContain('use a2a team/note with its ticket_id')
    expect(progressive).toContain('answered with a2a team/reply')
    expect(progressive).toContain('accept it with a2a team/split')
    // User trigger text & existing ticket title MUST stay verbatim (anti-#897).
    expect(progressive).toContain('Fix bug where superagent_route and superagent_split mention a2a_ticket_report verbatim.')
    expect(progressive).toContain('Audit superagent_note and superagent_reply docs')
  })

  it('assignmentCard, inputsCard, and policyChangedLines switch system lines structurally when a2aRoot=true while preserving user scope/request text verbatim', () => {
    const legacyAssign = assignmentCard(sampleTicket, sampleTrigger, 'dsh-open-a2a-net', [], [], 'run-1', ['d-card-1'])
    expect(legacyAssign).toContain('via a2a_ticket_read kind=card')
    expect(legacyAssign).toContain('Report with a2a_ticket_report')
    expect(legacyAssign).toContain('acknowledge it with a2a_ticket_ack')
    expect(legacyAssign).toContain('goes back with a2a_ticket_handback')
    expect(legacyAssign).not.toContain('a2a ticket/report')

    const progAssign = assignmentCard(sampleTicket, sampleTrigger, 'dsh-open-a2a-net', [], [], 'run-1', ['d-card-1'], { a2aRoot: true })
    expect(progAssign).toContain('via a2a ticket/read kind=card')
    expect(progAssign).toContain('Report with a2a ticket/report')
    expect(progAssign).toContain('acknowledge it with a2a ticket/ack')
    expect(progAssign).toContain('goes back with a2a ticket/handback')
    // User title, scope, and original request text MUST remain untouched!
    expect(progAssign).toContain('Document a2a_ticket_report and a2a_ticket_ack behavior')
    expect(progAssign).toContain('Keep literal mentions of a2a_ticket_read, a2a_ticket_report, and a2a_ticket_handback intact.')
    expect(progAssign).toContain('Original user text naming a2a_ticket_report and a2a_ticket_ack directly.')

    const inputs = [
      { id: 'in-1', kind: 'trigger' as const, triggerId: 'trig-2', human: true },
      { id: 'in-2', kind: 'policy-changed' as const, effect: { proactive: false, rules: [] } },
    ] as never
    const legacyInputs = inputsCard(sampleTicket, inputs, sampleTrigger, 'run-1')
    expect(legacyInputs).toContain('with a2a_ticket_ack before acting on it (or a2a_ticket_handback')
    expect(legacyInputs).toContain('say so with a2a_ticket_report.')

    const progInputs = inputsCard(sampleTicket, inputs, sampleTrigger, 'run-1', { a2aRoot: true })
    expect(progInputs).toContain('with a2a ticket/ack before acting on it (or a2a ticket/handback')
    expect(progInputs).toContain('Report with a2a ticket/report')
    expect(progInputs).toContain('say so with a2a ticket/report.')
    expect(progInputs).toContain('Follow-up user text asking about a2a_ticket_handback and a2a_ticket_report.')

    expect(policyChangedLines({ proactive: false, rules: [] }).join('\n')).toContain('say so with a2a_ticket_report.')
    expect(policyChangedLines({ proactive: false, rules: [] }, { a2aRoot: true }).join('\n')).toContain('say so with a2a ticket/report.')
  })

  it('SuperagentHost gates router candidateCard and member assignmentCard strictly on live hasTool(session, "a2a")', async () => {
    const delivered: Array<{ session: string; text: string }> = []
    const rootHolders = new Set<string>(['session-r'])
    const home = makeTempHome()
    const h = new SuperagentHost({
      canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-a'], remote: [] } : undefined,
      home,
      logger: { info: () => {}, warn: () => {} },
      deliverToSession: (session: string, text: string) => { delivered.push({ session, text }); return true },
      hasTool: (session: string, name: string) => name === A2A_ROOT_TOOL_NAME && rootHolders.has(session),
      interval: () => () => {},
      memberTurn: () => ({ quiet: true, text: '' }),
      sessionName: (id: string) => id,
      presetOf: () => undefined,
      now: () => '2026-12-14T22:10:00.000Z',
    } as never)
    expect(h.saveSettings({ canvas: 'team', router: 'session-r', maxConcurrent: 1 }, () => true)).toMatchObject({ ok: true })
    h.start()

    const asked = h.request('Keep literal superagent_route text') as { triggerId: string }
    h.pass()
    const routerCard = delivered.find(d => d.session === 'session-r')?.text ?? ''
    expect(routerCard).toContain('Decide with a2a team/route')
    expect(routerCard).toContain('Keep literal superagent_route text')

    // Member `session-a` does NOT hold `a2a` root -> assignment card MUST keep legacy `a2a_ticket_report`!
    const accepted = routeItem(h, { trigger_id: asked.triggerId, kind: 'accept', title: 'T1', scope: 's', reason: 'r' } as never) as { ticket_id: string }
    await vi.waitFor(() => { expect(delivered.some(d => d.session === 'session-a')).toBe(true) })
    const memberCardOff = delivered.find(d => d.session === 'session-a')!.text
    expect(memberCardOff).toContain('Report with a2a_ticket_report')
    expect(memberCardOff).not.toContain('a2a ticket/report')
    expect(accepted.ticket_id).toBeTruthy()
    await h.stop()
  })
})

describe('#909 S4p §3.5: native tools/list and run_code nested SDK dual-surface convergence', () => {
  async function measureSurfaces(progressiveOn: boolean) {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    const progressive = progressiveOn ? createProgressiveDisclosure() : undefined
    registerSuperagentTools(ctx, () => undefined, progressive?.alias)
    const LONG = 'A'.repeat(240)
    for (const name of PILOT_ALIASES.keys()) {
      if (ctx.tools.get(name) === undefined) {
        ctx.tools.register(defineTool({
          name,
          description: progressive?.alias(name, LONG) ?? LONG,
          parameters: { target: { type: 'string', description: 'target' } },
          output: { schema: { type: 'object', additionalProperties: true }, render: () => [{ type: 'text', text: name }] },
          execute: async () => ({ ok: true }),
        } as never))
      }
    }
    for (const refl of SELF_REFLECT_TOOLS) {
      ctx.tools.register(defineTool({
        name: refl,
        description: `self reflection ${refl}`,
        parameters: {},
        output: { schema: { type: 'object', additionalProperties: true }, render: () => [{ type: 'text', text: refl }] },
        execute: async () => ({ ok: true }),
      } as never))
    }
    const rolesMap: Record<string, Role | undefined> = { r: 'router', m: 'member', o: 'observer', b: 'builder', a: 'assistant', p: undefined }
    const presetKey = {}
    createScope(ctx, presetKey)
    const agents = new Map<string, RoleAgent & { ctx: Context }>()
    for (const id of Object.keys(rolesMap)) {
      const agent = { id } as { id: string; ctx?: Context }
      const scope = createScope(ctx, agent, { parent: presetKey })
      agent.ctx = Object.create(scope.ctx, { tools: { value: scope.ctx.get('tools') } }) as Context
      agents.set(id, agent as unknown as RoleAgent & { ctx: Context })
    }
    const roleTools = new RoleTools({
      ...(progressive !== undefined ? { progressive: progressive.roleHooks } : {}),
      roleOf: id => rolesMap[id],
      agentOf: id => agents.get(id),
      logger: { warn: () => {} },
    })
    progressive?.finish(ctx, roleTools, () => {})
    for (const agent of agents.values()) roleTools.sync(agent)

    const out: Record<string, { nativeBytes: number; ptcSdkBytes: number; names: string[]; defs: Array<{ name: string; description: string; parameters: unknown }> }> = {}
    for (const [id, agent] of agents) {
      const defs = ctx.tools.schemas(agent as unknown as object).map(t => ({
        name: t.name,
        description: t.description ?? '',
        parameters: (t as { parameters?: unknown }).parameters ?? {},
      }))
      out[id] = {
        nativeBytes: Buffer.byteLength(JSON.stringify(defs), 'utf8'),
        ptcSdkBytes: Buffer.byteLength(renderPtcSdk(defs), 'utf8'),
        names: defs.map(d => d.name),
        defs,
      }
    }
    return out
  }

  it('reduces BOTH native tools/list and run_code nested SDK payload bytes for every role receiving `a2a`, while keeping SELF_REFLECT_TOOLS isolated', async () => {
    expect(SELF_REFLECT_TOOLS).not.toContain(A2A_ROOT_TOOL_NAME)
    const off = await measureSurfaces(false)
    const on = await measureSurfaces(true)

    for (const id of ['r', 'm', 'o', 'b', 'p'] as const) {
      expect(on[id]!.names, `${id} has a2a root`).toContain(A2A_ROOT_TOOL_NAME)
      expect(on[id]!.nativeBytes, `${id} native bytes drop`).toBeLessThan(off[id]!.nativeBytes)
      expect(on[id]!.ptcSdkBytes, `${id} run_code SDK bytes drop`).toBeLessThan(off[id]!.ptcSdkBytes)
      const rootDef = on[id]!.defs.find(d => d.name === A2A_ROOT_TOOL_NAME)!
      expect(rootDef.description.length).toBeLessThanOrEqual(A2A_BUDGETS.rootDescriptionChars)
      expect(Buffer.byteLength(JSON.stringify(rootDef), 'utf8')).toBeLessThanOrEqual(A2A_BUDGETS.rootDefinitionBytes)
    }

    // Assistant has no `a2a` root, pays no more on either surface, and keeps full `a2a_whoami` description.
    expect(on.a!.names).not.toContain(A2A_ROOT_TOOL_NAME)
    expect(on.a!.nativeBytes).toBeLessThanOrEqual(off.a!.nativeBytes)
    expect(on.a!.ptcSdkBytes).toBeLessThanOrEqual(off.a!.ptcSdkBytes)
    const whoamiOn = on.a!.defs.find(d => d.name === 'a2a_whoami')!
    const whoamiOff = off.a!.defs.find(d => d.name === 'a2a_whoami')!
    expect(whoamiOn.description).toBe(whoamiOff.description)
    expect(whoamiOn.description.startsWith('Legacy alias:')).toBe(false)

    // All 7 self-reflection tools remain intact and untouched on member/router/observer/builder.
    for (const id of ['r', 'm', 'o', 'b'] as const) {
      for (const refl of SELF_REFLECT_TOOLS) {
        expect(on[id]!.names, `${id} keeps ${refl}`).toContain(refl)
      }
    }
  })
})
