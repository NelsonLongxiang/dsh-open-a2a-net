// @vitest-environment node
/**
 * #909 Slice 3b (S3b) — read-only `builder` domain actions (`builder/inventory`, `builder/rule-templates`,
 * `builder/net-doctor`) on the progressive-disclosure dispatcher: same-source execution, role parity,
 * owner block enforcement, manifest peer-content marking, and legacy alias shortening when enabled.
 */
import { describe, expect, it } from 'vitest'
import { A2aToolDispatcher, type DispatchCallerContext } from '../../src/superagent/host/tool-dispatch.ts'
import {
  BUILDER_READ_ACTION_HELP, BUILDER_READ_PILOT_ACTIONS, builderReadCapabilityId,
  enrollBuilderReadPilot, type BuilderReadKey,
} from '../../src/superagent/host/builder-read-dispatch.ts'
import {
  BUILDER_READ_LEGACY_FULL_DESCRIPTIONS, registerBuilderTools, type InventoryInput,
} from '../../src/superagent/host/builder-tools.ts'
import type { RegisteredLegacyTool } from '../../src/superagent/host/ticket-dispatch.ts'
import { A2A_BUDGETS, A2A_TOOL_MANIFEST, legacyAliasDescription } from '../../src/superagent/host/tool-manifest.ts'
import { roleToolRefusal, type Role } from '../../src/superagent/host/role-tools.ts'

type Call = { capability: string; args: Record<string, unknown>; agent: unknown }
const KEYS = BUILDER_READ_PILOT_ACTIONS.map(([d, a]) => `${d}/${a}` as BuilderReadKey)

function setup(results: Partial<Record<BuilderReadKey, Record<string, unknown>>> = {}, missing: BuilderReadKey[] = []) {
  const calls: Call[] = []
  const tools = new Map<string, RegisteredLegacyTool>()
  for (const key of KEYS) {
    if (missing.includes(key)) continue
    const [d, a] = key.split('/') as [string, string]
    const id = builderReadCapabilityId(d, a)
    tools.set(id, {
      execute: async (args, exec) => {
        calls.push({ capability: id, args, agent: exec.agent })
        return results[key] ?? { ok: true, key }
      },
    })
  }
  const dispatcher = new A2aToolDispatcher()
  const enrolled = enrollBuilderReadPilot(dispatcher, id => tools.get(id))
  return { dispatcher, calls, enrolled }
}

const ctx = (role: Role | undefined, id = 'session-b', extra: Partial<DispatchCallerContext> = {}): DispatchCallerContext => ({
  authenticated: true, role, executorSession: id, authoritySession: id, agent: { id }, ...extra,
})

const emptyInventory = (): InventoryInput => ({
  teams: [],
  canvases: [],
  sessions: [],
  unjoinedSessions: [],
  staffing: [],
  nameOf: () => '',
  presetOf: () => undefined,
  statusOf: () => 'idle',
})

describe('#909 S3b manifest and enrollment', () => {
  it('enrolls only the three read-only s3-core builder actions and leaves issue-propose / issue-file out', () => {
    for (const [d, a] of BUILDER_READ_PILOT_ACTIONS) {
      expect(A2A_TOOL_MANIFEST.find(e => e.domain === d && e.action === a)?.wave, `${d}/${a}`).toBe('s3-core')
    }
    for (const a of ['issue-propose', 'issue-file']) {
      expect(KEYS).not.toContain(`builder/${a}`)
      expect(() => builderReadCapabilityId('builder', a)).toThrow()
    }
    expect(() => builderReadCapabilityId('builder', 'bogus')).toThrow()
    const { enrolled, dispatcher } = setup()
    expect(enrolled).toEqual(KEYS)
    expect(dispatcher.enrolledCapabilityIds()).toEqual(BUILDER_READ_PILOT_ACTIONS.map(([d, a]) => builderReadCapabilityId(d, a)).sort())
  })

  it('a missing non-final action does not truncate enrollment of the ones after it', () => {
    const { enrolled } = setup({}, ['builder/rule-templates'])
    const rest = KEYS.filter(key => key !== 'builder/rule-templates')
    expect(enrolled).toEqual(rest)
    expect(rest.length).toBe(KEYS.length - 1)
    expect(rest.at(-1)).toBe(KEYS.at(-1))
  })

  it('each action help mirrors the exact parameters of the legacy tool and stays within budgets', () => {
    const legacy = new Map<string, { description: string; parameters?: { properties?: Record<string, unknown>; required?: string[] } }>()
    const reg = {
      tools: {
        register: (t: { name: string; description: string; parameters?: { properties?: Record<string, unknown>; required?: string[] } }) => {
          legacy.set(t.name, t)
        },
      },
    }
    registerBuilderTools(reg as never, () => true, emptyInventory, {
      staffing: () => undefined,
      teamRules: () => undefined,
      netDoctor: async () => ({ rows: [], findings: [] }),
    })
    for (const key of KEYS) {
      const [d, a] = key.split('/') as [string, string]
      const def = legacy.get(builderReadCapabilityId(d, a))
      expect(def, key).toBeDefined()
      const help = BUILDER_READ_ACTION_HELP[key]
      const helpKeys = Object.keys((help.paramsSchema as { properties: Record<string, unknown> }).properties)
      expect(Object.keys(def!.parameters?.properties ?? {}).sort(), key).toEqual(helpKeys.sort())
      expect([...(def!.parameters?.required ?? [])].sort(), key).toEqual([...help.requiredParams].sort())
      expect(JSON.stringify(help).length, key).toBeLessThanOrEqual(A2A_BUDGETS.helpActionChars)
    }
  })
})

describe('#909 S3b role parity, owner blocks, peerContent, and same-source execution', () => {
  it.each([
    ['builder', KEYS],
    ['router', []],
    ['member', []],
    ['observer', []],
    ['assistant', []],
    [undefined, []],
  ] as const)('%s sees exactly what the legacy role policy lets it call', async (role, expected) => {
    const { dispatcher, calls } = setup()
    const help = await dispatcher.dispatch(ctx(role), { domain: 'builder', action: 'help' })
    const seen = help.ok && help.kind === 'help'
      ? ((help.value as { actions?: Array<{ action: string }> }).actions ?? []).map(a => `builder/${a.action}`).sort()
      : []
    expect(seen).toEqual([...expected].sort())
    for (const [d, a] of BUILDER_READ_PILOT_ACTIONS) {
      const cap = builderReadCapabilityId(d, a)
      const outcome = await dispatcher.dispatch(ctx(role), { domain: d, action: a, params: {} })
      if (role === 'builder') {
        expect(outcome.ok, `${role} ${d}/${a}`).toBe(true)
        expect(roleToolRefusal(role, cap)).toBeUndefined()
      } else {
        expect(outcome, `${String(role)} ${d}/${a}`).toMatchObject({ ok: false, code: 'unauthorized' })
      }
    }
    if (role !== 'builder') expect(calls).toEqual([])
  })

  it('never lets non-builder roles escalate via granted, and inherits manifest peerContent without override', async () => {
    const { dispatcher, calls } = setup()
    // Even if a non-builder role presents granted: ['superagent_net_doctor'], TEAM_TOOLS / builder-only policy still refuses.
    for (const role of ['member', 'router', 'observer', 'assistant'] as const) {
      const denied = await dispatcher.dispatch(ctx(role, `session-${role}`, { granted: ['superagent_org_read', 'superagent_rule_templates', 'superagent_net_doctor'] }), { domain: 'builder', action: 'net-doctor', params: {} })
      expect(denied, role).toMatchObject({ ok: false, code: 'unauthorized' })
    }
    expect(calls).toEqual([])

    const inv = await dispatcher.dispatch(ctx('builder'), { domain: 'builder', action: 'inventory', params: {} })
    expect(inv).toMatchObject({ ok: true, kind: 'action', presentationMeta: { a2aPeerContent: false } })
    const tpl = await dispatcher.dispatch(ctx('builder'), { domain: 'builder', action: 'rule-templates', params: { scope: 'team' } })
    expect(tpl).toMatchObject({ ok: true, kind: 'action', presentationMeta: { a2aPeerContent: false } })
    const doc = await dispatcher.dispatch(ctx('builder'), { domain: 'builder', action: 'net-doctor', params: { peer: 'http://p.test:1' } })
    expect(doc).toMatchObject({ ok: true, kind: 'action', presentationMeta: { a2aPeerContent: false } })
    expect(calls.map(c => ({ capability: c.capability, args: c.args }))).toEqual([
      { capability: 'superagent_org_read', args: {} },
      { capability: 'superagent_rule_templates', args: { scope: 'team' } },
      { capability: 'superagent_net_doctor', args: { peer: 'http://p.test:1' } },
    ])
  })

  it('runs the exact real builder legacy tools and shortens their descriptions only when progressiveDisclosure is on', async () => {
    const doctorPeers: Array<string | undefined> = []
    const register = (progressive: boolean) => {
      const tools = new Map<string, { name: string; description: string; execute: (args: Record<string, unknown>, exec: { agent?: { id: unknown } }) => Promise<Record<string, unknown>> }>()
      const dispatcher = new A2aToolDispatcher()
      registerBuilderTools(
        { tools: { register: (t: never) => { const x = t as { name: string }; tools.set(x.name, t as never) } } } as never,
        id => id === 'session-builder',
        emptyInventory,
        {
          staffing: () => undefined,
          teamRules: () => undefined,
          netDoctor: async peer => { doctorPeers.push(peer); return { rows: [{ key: 'peers' }], findings: [], peer } },
        },
        progressive ? { progressiveDisclosure: true, dispatcher } : undefined,
      )
      if (progressive) enrollBuilderReadPilot(dispatcher, id => tools.get(id))
      return { tools, dispatcher }
    }

    const off = register(false)
    expect(off.tools.get('superagent_org_read')!.description).toBe(BUILDER_READ_LEGACY_FULL_DESCRIPTIONS.inventory)
    expect(off.tools.get('superagent_rule_templates')!.description).toBe(BUILDER_READ_LEGACY_FULL_DESCRIPTIONS.ruleTemplates)
    expect(off.tools.get('superagent_net_doctor')!.description).toBe(BUILDER_READ_LEGACY_FULL_DESCRIPTIONS.netDoctor)

    const on = register(true)
    expect(on.tools.get('superagent_org_read')!.description).toBe(legacyAliasDescription('builder', 'inventory'))
    expect(on.tools.get('superagent_rule_templates')!.description).toBe(legacyAliasDescription('builder', 'rule-templates'))
    expect(on.tools.get('superagent_net_doctor')!.description).toBe(legacyAliasDescription('builder', 'net-doctor'))
    for (const name of ['superagent_org_read', 'superagent_rule_templates', 'superagent_net_doctor']) {
      expect(on.tools.get(name)!.description.length).toBeLessThanOrEqual(A2A_BUDGETS.legacyAliasChars)
    }

    const bCtx = ctx('builder', 'session-builder')
    const legacyOrg = await on.tools.get('superagent_org_read')!.execute({}, { agent: { id: 'session-builder' } })
    const rootOrg = await on.dispatcher.dispatch(bCtx, { domain: 'builder', action: 'inventory', params: {} })
    expect(rootOrg).toMatchObject({ ok: true, kind: 'action', value: legacyOrg })

    const legacyTpl = await on.tools.get('superagent_rule_templates')!.execute({ scope: 'dispatch' }, { agent: { id: 'session-builder' } })
    const rootTpl = await on.dispatcher.dispatch(bCtx, { domain: 'builder', action: 'rule-templates', params: { scope: 'dispatch' } })
    expect(rootTpl).toMatchObject({ ok: true, kind: 'action', value: legacyTpl })

    const legacyDoc = await on.tools.get('superagent_net_doctor')!.execute({ peer: 'http://peer.test:2' }, { agent: { id: 'session-builder' } })
    const rootDoc = await on.dispatcher.dispatch(bCtx, { domain: 'builder', action: 'net-doctor', params: { peer: 'http://peer.test:2' } })
    expect(rootDoc).toMatchObject({ ok: true, kind: 'action', value: legacyDoc })
    expect(doctorPeers).toEqual(['http://peer.test:2', 'http://peer.test:2'])
  })
})
