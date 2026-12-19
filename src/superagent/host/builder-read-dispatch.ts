/**
 * #909 Slice 3b (S3b) — read-only `builder` domain actions on the progressive-disclosure dispatcher.
 *
 * Enrolls the three read-only `s3-core` actions of the `builder` domain: `builder/inventory` (`superagent_org_read`),
 * `builder/rule-templates` (`superagent_rule_templates`), and `builder/net-doctor` (`superagent_net_doctor`).
 * As in S2/S3a, each canonical action delegates directly to the registered legacy tool's `execute` under the same
 * capability id so the legacy and root entry points cannot drift apart; role visibility comes from the dispatcher's
 * role policy (builder-only), and peer-content marking comes from the manifest entry (all three are `local`,
 * matching `A2A_TOOL_MANIFEST` and `peerContentOf` in `src/node-self.ts`).
 *
 * Write/side-effect `builder` actions (`builder/issue-propose`, `builder/issue-file`) remain for a later slice.
 * Opt-in only behind `superagentProgressiveDisclosure` (default `false`).
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/builder-read-dispatch
 */
import type { ActionHelpSpec, A2aToolDispatcher, DispatchCallerContext, EnrolledHandlerResult } from './tool-dispatch.ts'
import { resolveCanonicalAction } from './tool-manifest.ts'
import type { RegisteredLegacyTool } from './ticket-dispatch.ts'

export const BUILDER_READ_PILOT_ACTIONS = [
  ['builder', 'inventory'],
  ['builder', 'rule-templates'],
  ['builder', 'net-doctor'],
] as const
export type BuilderReadPilotAction = typeof BUILDER_READ_PILOT_ACTIONS[number]
export type BuilderReadKey = 'builder/inventory' | 'builder/rule-templates' | 'builder/net-doctor'

const str = { type: 'string' } as const
const none = { type: 'object', properties: {} } as const

/** L2/L3 help per action: params mirror the legacy builder tools' parameters; nothing here grants anything. */
export const BUILDER_READ_ACTION_HELP: Readonly<Record<BuilderReadKey, ActionHelpSpec>> = Object.freeze({
  'builder/inventory': Object.freeze({
    summary: 'Team builder only: read-only inventory of host teams, canvases, members, rules, candidates and staffing ledger (never credentials or paths).',
    requiredParams: [],
    paramsSchema: none,
    sideEffects: 'none',
    example: {},
  }),
  'builder/rule-templates': Object.freeze({
    summary: 'Team builder only: read built-in rule templates for team, dispatch or member intake drafts.',
    requiredParams: [],
    paramsSchema: { type: 'object', properties: { scope: str } },
    sideEffects: 'none',
    example: { scope: 'team' },
  }),
  'builder/net-doctor': Object.freeze({
    summary: 'Team builder only, read-only: inspect this host network keys, offline checks, and optional double-sided check against one configured peer.',
    requiredParams: [],
    paramsSchema: { type: 'object', properties: { peer: str } },
    sideEffects: 'none locally; passing peer sends one read-only link-check to that configured peer.',
    example: {},
  }),
})

/** The capability id each action resolves to on the closed manifest (never a hand-written tool name). */
export function builderReadCapabilityId(domain: string, action: string): string {
  const entry = resolveCanonicalAction(domain, action)
  if (entry === undefined || !BUILDER_READ_PILOT_ACTIONS.some(([d, a]) => d === domain && a === action)) {
    throw new Error(`${domain}/${action} is not an S3b builder-read action`)
  }
  return entry.capabilityId
}

function callerExec(ctx: DispatchCallerContext): { readonly agent?: { readonly id: unknown } } {
  const agent = ctx.agent !== undefined && typeof ctx.agent === 'object' && ctx.agent !== null
    ? ctx.agent as { readonly id: unknown }
    : (ctx.executorSession !== undefined ? { id: ctx.executorSession } : undefined)
  return agent !== undefined ? { agent } : {}
}

function wrap(key: BuilderReadKey, raw: unknown): EnrolledHandlerResult {
  const value = (raw !== null && typeof raw === 'object' ? raw : { ok: false, code: 'bad-result', error: 'the tool returned no object' }) as Record<string, unknown>
  const ok = value.ok === true
  const errorCode = !ok && typeof value.code === 'string' ? value.code : undefined
  return {
    ok,
    value,
    presentationMeta: { card: 'generic', title: key, kind: 'read', rawInput: {} },
    // peerContent comes from the manifest entry via the dispatcher (never overridden here).
    ...(errorCode !== undefined ? { errorCode } : {}),
  }
}

/** Enroll the three read-only builder actions. An action whose legacy tool is not registered on this host is skipped. */
export function enrollBuilderReadPilot(dispatcher: A2aToolDispatcher, lookup: (capabilityId: string) => RegisteredLegacyTool | undefined): readonly BuilderReadKey[] {
  const enrolled: BuilderReadKey[] = []
  for (const [domain, action] of BUILDER_READ_PILOT_ACTIONS) {
    const key = `${domain}/${action}` as BuilderReadKey
    const capabilityId = builderReadCapabilityId(domain, action)
    const tool = lookup(capabilityId)
    if (tool === undefined) continue
    dispatcher.enroll({
      capabilityId,
      help: BUILDER_READ_ACTION_HELP[key],
      execute: async (params, ctx) => wrap(key, await tool.execute({ ...params }, callerExec(ctx))),
    })
    enrolled.push(key)
  }
  return enrolled
}
