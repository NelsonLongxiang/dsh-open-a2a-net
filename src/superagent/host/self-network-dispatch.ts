/**
 * #909 Slice 3a (S3a) — `self` and read-only `network` domains on the progressive-disclosure dispatcher.
 *
 * Enrolls five `s3-core` canonical actions that only read: `self/whoami`, `network/teams`, `network/status`,
 * `network/tasks` and `network/probe`. As in S2, each canonical action runs the very `execute` of the
 * legacy tool already registered under the same capability id, so the two entries cannot drift apart; who sees what comes
 * from the dispatcher's role policy, and peer-content marking from the manifest entry (never set here).
 *
 * `network/task-read` was moved out of this slice (#1162, maintainer ruling 7478635431): reading a kept task body calls
 * `markConsumed`, which rewrites the whole task ledger — and `consumed` is not cosmetic, it gates the "delivery never
 * consumed => resend the original text once" branch in reconciliation reminders. Making it side-effect free would change
 * delivery semantics, so it belongs with the write actions rather than being silently dropped here.
 *
 * Left for later slices: `network/exposure` (it can change exposure rules), `network/report` (it sends receipts),
 * `network/route` (s5-high-risk) and `network/task-read` (writes the ledger, see above). Nothing calls
 * `enrollSelfNetworkPilot` by default; like S1/S2 it is opt-in until the owner picks the switch-over version.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/self-network-dispatch
 */
import type { ActionHelpSpec, A2aToolDispatcher, DispatchCallerContext, EnrolledHandlerResult } from './tool-dispatch.ts'
import { resolveCanonicalAction } from './tool-manifest.ts'
import type { RegisteredLegacyTool } from './ticket-dispatch.ts'

export const SELF_NETWORK_PILOT_ACTIONS = [
  ['self', 'whoami'], ['network', 'teams'], ['network', 'status'], ['network', 'tasks'], ['network', 'probe'],
] as const
export type SelfNetworkPilotAction = typeof SELF_NETWORK_PILOT_ACTIONS[number]
export type SelfNetworkKey = 'self/whoami' | 'network/teams' | 'network/status' | 'network/tasks' | 'network/probe'

const str = { type: 'string' } as const
const none = { type: 'object', properties: {} } as const

/** L2/L3 help per action: params mirror the legacy tools' parameters; nothing here grants anything. */
export const SELF_NETWORK_ACTION_HELP: Readonly<Record<SelfNetworkKey, ActionHelpSpec>> = Object.freeze({
  'self/whoami': Object.freeze({
    summary: 'Read this session: node id, joined state, team handle, memberships, scope switches and approval status.',
    requiredParams: [], paramsSchema: none, sideEffects: 'none', example: {},
  }),
  'network/teams': Object.freeze({
    summary: 'List reachable A2A teams in your collaboration circle; pass query to filter.',
    requiredParams: [], paramsSchema: { type: 'object', properties: { query: str } }, sideEffects: 'none (a query may look one referral hop further).',
    example: { query: 'ops' },
  }),
  'network/status': Object.freeze({
    summary: 'Read network health: tracked peers, routes in flight, recent routing activity, delivery and receipt capacity.',
    requiredParams: [], paramsSchema: none, sideEffects: 'none', example: {},
  }),
  'network/tasks': Object.freeze({
    summary: 'Read the task ledger: receipts still owed, dead-lettered rows and the archive of settled receipts.',
    requiredParams: [], paramsSchema: none, sideEffects: 'none', example: {},
  }),
  'network/probe': Object.freeze({
    summary: 'Probe tracked peers (or one url) for reachability and round-trip latency.',
    requiredParams: [], paramsSchema: { type: 'object', properties: { url: str, maxLatencyMs: { type: 'number' } } },
    sideEffects: 'One card fetch per probed peer; changes nothing.', example: {},
  }),
})

/** The capability id each action resolves to on the closed manifest (never a hand-written tool name). */
export function selfNetworkCapabilityId(domain: string, action: string): string {
  const entry = resolveCanonicalAction(domain, action)
  if (entry === undefined || !SELF_NETWORK_PILOT_ACTIONS.some(([d, a]) => d === domain && a === action)) throw new Error(`${domain}/${action} is not an S3a action`)
  return entry.capabilityId
}

function callerExec(ctx: DispatchCallerContext): { readonly agent?: { readonly id: unknown } } {
  const agent = ctx.agent !== undefined && typeof ctx.agent === 'object' && ctx.agent !== null
    ? ctx.agent as { readonly id: unknown }
    : (ctx.executorSession !== undefined ? { id: ctx.executorSession } : undefined)
  return agent !== undefined ? { agent } : {}
}

function wrap(key: SelfNetworkKey, raw: unknown): EnrolledHandlerResult {
  const value = (raw !== null && typeof raw === 'object' ? raw : { ok: false, code: 'bad-result', error: 'the tool returned no object' }) as Record<string, unknown>
  const ok = value.ok === true
  const errorCode = !ok && typeof value.code === 'string' ? value.code : undefined
  return {
    ok, value,
    presentationMeta: { card: 'generic', title: key, kind: 'read', rawInput: {} },
    // peerContent / outboundBody come from the manifest entry via the dispatcher: teams and probe carry what peers
    // published or sent, and setting false here would launder it.
    ...(errorCode !== undefined ? { errorCode } : {}),
  }
}

/** Enroll the five read-only actions. An action whose legacy tool is not registered on this host is not enrolled at all. */
export function enrollSelfNetworkPilot(dispatcher: A2aToolDispatcher, lookup: (capabilityId: string) => RegisteredLegacyTool | undefined): readonly SelfNetworkKey[] {
  const enrolled: SelfNetworkKey[] = []
  for (const [domain, action] of SELF_NETWORK_PILOT_ACTIONS) {
    const key = `${domain}/${action}` as SelfNetworkKey
    const capabilityId = selfNetworkCapabilityId(domain, action)
    const tool = lookup(capabilityId)
    if (tool === undefined) continue
    dispatcher.enroll({
      capabilityId,
      help: SELF_NETWORK_ACTION_HELP[key],
      execute: async (params, ctx) => wrap(key, await tool.execute({ ...params }, callerExec(ctx))),
    })
    enrolled.push(key)
  }
  return enrolled
}
