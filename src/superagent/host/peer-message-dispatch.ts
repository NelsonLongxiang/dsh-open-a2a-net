/**
 * #909 Slice 3g (S3g) — `team/peer-message` (`a2a_team_message`) on the progressive-disclosure dispatcher.
 *
 * Completes the final `s4-team` wave action (18/18 `s4-team`, 43/48 manifest actions wired total; only the five
 * `s5-high-risk` actions remain). Because `RoleTools.guard` gates `a2a_team_message` on the per-session
 * `peerMessageOf` predicate AND requires the calling session itself (`executorSession === authoritySession`, never
 * inherited by a subagent), this slice threads `peerMessage` and `ownSession` through `RoleTools.dispatchContextOf`,
 * `DispatchCallerContext`, and `canonicalCapabilityRefusal` so `help` visibility and dispatch authorization match
 * `RoleTools.guard` identically.
 *
 * Delegates directly to the already-registered `a2a_team_message` tool's `execute` under the same capability id
 * so legacy and root paths cannot drift apart; `peerContent` comes strictly from `A2A_TOOL_MANIFEST` (`local`).
 *
 * Opt-in only behind `superagentProgressiveDisclosure` (default `false`).
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/peer-message-dispatch
 */
import type { ActionHelpSpec, A2aToolDispatcher, DispatchCallerContext, EnrolledHandlerResult } from './tool-dispatch.ts'
import { resolveCanonicalAction } from './tool-manifest.ts'
import type { RegisteredLegacyTool } from './ticket-dispatch.ts'

export const PEER_MESSAGE_PILOT_ACTIONS = [
  ['team', 'peer-message'],
] as const
export type PeerMessagePilotAction = typeof PEER_MESSAGE_PILOT_ACTIONS[number]
export type PeerMessageKey = 'team/peer-message'

const str = { type: 'string' } as const
const bool = { type: 'boolean' } as const
const obj = { type: 'object', additionalProperties: true } as const

/** L2/L3 help mirroring `a2a_team_message` in `src/superagent/host/tools.ts`; nothing here grants anything. */
export const PEER_MESSAGE_ACTION_HELP: Readonly<Record<PeerMessageKey, ActionHelpSpec>> = Object.freeze({
  'team/peer-message': Object.freeze({
    summary: 'Send context to an approved teammate on an active peer-channel grant, or look up an existing attempt with status=true.',
    requiredParams: ['to', 'message_id'],
    paramsSchema: {
      type: 'object',
      properties: {
        to: str,
        ticket_id: str,
        message_id: str,
        text: str,
        file: obj,
        status: bool,
      },
      required: ['to', 'message_id'],
    },
    preconditions: [
      'Requires an active owner-approved peer-channel grant for this session (never inherited by subagents).',
      'Use a stable message_id for idempotent retries; pass status=true to query without sending.',
    ],
    sideEffects: 'Queues a peer context message to the approved teammate when status is not true; status=true is read-only.',
    example: { to: 'session-teammate-1', message_id: 'pm-001', text: 'Shared diagnosis ready.' },
  }),
})

/** The capability id resolved from the closed manifest (never a hand-written tool name). */
export function peerMessageCapabilityId(domain: string, action: string): string {
  const entry = resolveCanonicalAction(domain, action)
  if (entry === undefined || !PEER_MESSAGE_PILOT_ACTIONS.some(([d, a]) => d === domain && a === action)) {
    throw new Error(`${domain}/${action} is not an S3g peer-message action`)
  }
  return entry.capabilityId
}

function callerExec(ctx: DispatchCallerContext): { readonly agent?: { readonly id: unknown } } {
  const agent = ctx.agent !== undefined && typeof ctx.agent === 'object' && ctx.agent !== null
    ? ctx.agent as { readonly id: unknown }
    : (ctx.executorSession !== undefined ? { id: ctx.executorSession } : undefined)
  return agent !== undefined ? { agent } : {}
}

function wrap(params: Record<string, unknown>, raw: unknown): EnrolledHandlerResult {
  const value = (raw !== null && typeof raw === 'object' ? raw : { ok: false, code: 'bad-result', error: 'the tool returned no object' }) as Record<string, unknown>
  const ok = value.ok === true
  const errorCode = !ok && typeof value.code === 'string' ? value.code : undefined
  return {
    ok,
    value,
    presentationMeta: { card: 'generic', title: 'team/peer-message', kind: params.status === true ? 'read' : 'other', rawInput: {} },
    // peerContent comes strictly from A2A_TOOL_MANIFEST via the dispatcher (`local`).
    ...(errorCode !== undefined ? { errorCode } : {}),
  }
}

/** Enroll `team/peer-message` (`a2a_team_message`) from the already-registered legacy tool. */
export function enrollPeerMessagePilot(
  dispatcher: A2aToolDispatcher,
  lookup: (capabilityId: string) => RegisteredLegacyTool | undefined,
): readonly PeerMessageKey[] {
  const enrolled: PeerMessageKey[] = []
  for (const [domain, action] of PEER_MESSAGE_PILOT_ACTIONS) {
    const key = `${domain}/${action}` as PeerMessageKey
    const capabilityId = peerMessageCapabilityId(domain, action)
    const tool = lookup(capabilityId)
    if (tool === undefined) continue
    dispatcher.enroll({
      capabilityId,
      help: PEER_MESSAGE_ACTION_HELP[key],
      execute: async (params, ctx) => wrap(params, await tool.execute({ ...params }, callerExec(ctx))),
    })
    enrolled.push(key)
  }
  return enrolled
}
