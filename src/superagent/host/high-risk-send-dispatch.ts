/**
 * #909 Slice 3h (S3h) — non-superagent `s5-high-risk` send/transfer actions on the progressive-disclosure dispatcher:
 * `network/route` (`a2a_route`) and `file/send` (`a2a_file_send`).
 *
 * Completes 100% of `network/*` (8/8) and `file/*` (4/4) canonical actions on `A2aToolDispatcher` behind
 * `superagentProgressiveDisclosure` (default `false`). Only the three superagent team high-risk actions
 * (`decision/propose`, `decision/decide`, `outbound/request`) remain in `s5-high-risk`.
 *
 * Security invariants preserved identically to legacy `a2a_route` / `a2a_file_send`:
 *  - Role policy: ordinary non-team sessions only; ALL team roles (`router`, `member`, `observer`, `builder`,
 *    `assistant`) are refused and cannot be granted `a2a_route` or `a2a_file_send` (`grantableTool === false`).
 *  - Owner blocks: blocking `a2a_route` / `network/route` or `a2a_file_send` / `file/send` refuses both doors and
 *    hides the action from `help`.
 *  - Direct delegation: invokes the already-registered legacy tool's `execute` with `exec.agent` and `exec.signal`
 *    so process-face interception (`requestedTeam === config.team`), join gate, same-host local hashing (#922),
 *    `grant_only`, partial-failure grant rollback, and unknown-outcome live-grant preservation cannot drift.
 *  - Peer-content taint (gh#198 / #909 B1): `peerContent` derives strictly from `peerContentOf(capabilityId, value)`
 *    on the host-written `peer_content` flag (fail-closed `true` unless the host explicitly set `peer_content: false`).
 *
 * Opt-in only behind `superagentProgressiveDisclosure` (default `false`).
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/high-risk-send-dispatch
 */
import { peerContentOf } from '../../node-self.ts'
import type { ActionHelpSpec, A2aToolDispatcher, DispatchCallerContext, EnrolledHandlerResult } from './tool-dispatch.ts'
import { resolveCanonicalAction } from './tool-manifest.ts'
import type { RegisteredLegacyTool } from './ticket-dispatch.ts'

export const HIGH_RISK_SEND_PILOT_ACTIONS = [
  ['network', 'route'],
  ['file', 'send'],
] as const
export type HighRiskSendPilotAction = typeof HIGH_RISK_SEND_PILOT_ACTIONS[number]
export type HighRiskSendKey = 'network/route' | 'file/send'

const str = { type: 'string' } as const
const bool = { type: 'boolean' } as const

/** L2/L3 help per action: params mirror `src/tools/act.ts` (`a2a_route`) and `src/tools/files.ts` (`a2a_file_send`). */
export const HIGH_RISK_SEND_ACTION_HELP: Readonly<Record<HighRiskSendKey, ActionHelpSpec>> = Object.freeze({
  'network/route': Object.freeze({
    summary: 'Route a message to an A2A team (picked from network/teams) and await its reply, or pass async=true for fire-and-forget.',
    requiredParams: ['team', 'message'],
    paramsSchema: {
      type: 'object',
      properties: {
        team: str,
        message: str,
        context_id: str,
        async: bool,
        handoff_task_id: str,
      },
      required: ['team', 'message'],
    },
    preconditions: [
      'Ordinary non-team joined sessions only (team roles are refused; never grantable to team roles).',
      'Target a member or canvas team handle from network/teams — never the bare host process face.',
    ],
    sideEffects: 'Sends a routed A2A task message to the target team; blocks until reply unless async=true. Remote replies count as peer content.',
    example: { team: 'ops/canvas/build', message: 'Run verification on latest commit.', async: true },
  }),
  'file/send': Object.freeze({
    summary: 'Send 1-16 workspace files (<=64 MiB each) to an A2A team via file-channel references; same-host targets hash in place without copying.',
    requiredParams: ['paths', 'team'],
    paramsSchema: {
      type: 'object',
      properties: {
        paths: { type: 'array', items: str },
        team: str,
        note: str,
        task_id: str,
        grant_only: bool,
      },
      required: ['paths', 'team'],
    },
    preconditions: [
      'Ordinary non-team joined sessions only (team roles are refused; never grantable to team roles).',
      'Pass 1-16 file paths; when grant_only=true, omit note.',
    ],
    sideEffects: 'Same-host targets hash in place with zero copy/grants; cross-host stages 24h blob grants and routes references unless grant_only=true. Cross-host delivery counts as peer content.',
    example: { paths: ['reports/summary.md'], team: 'ops/canvas/build', grant_only: true },
  }),
})

/** The capability id each action resolves to on the closed manifest (never a hand-written tool name). */
export function highRiskSendCapabilityId(domain: string, action: string): string {
  const entry = resolveCanonicalAction(domain, action)
  if (entry === undefined || !HIGH_RISK_SEND_PILOT_ACTIONS.some(([d, a]) => d === domain && a === action)) {
    throw new Error(`${domain}/${action} is not an S3h high-risk send action`)
  }
  return entry.capabilityId
}

function callerExec(ctx: DispatchCallerContext): { readonly agent?: { readonly id: unknown }; readonly signal?: AbortSignal } {
  const agent = ctx.agent !== undefined && typeof ctx.agent === 'object' && ctx.agent !== null
    ? ctx.agent as { readonly id: unknown }
    : (ctx.executorSession !== undefined ? { id: ctx.executorSession } : undefined)
  return {
    ...(agent !== undefined ? { agent } : {}),
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
  }
}

function wrap(key: HighRiskSendKey, capabilityId: string, raw: unknown): EnrolledHandlerResult {
  const value = (raw !== null && typeof raw === 'object' ? raw : { ok: false, code: 'bad-result', error: 'the tool returned no object' }) as Record<string, unknown>
  const ok = value.ok === true
  const errorCode = !ok
    ? (typeof value.code === 'string' ? value.code : typeof value.code === 'number' ? String(value.code) : undefined)
    : undefined
  return {
    ok,
    value,
    presentationMeta: { card: 'generic', title: key, kind: 'other', rawInput: {} },
    // #909 B1 / gh#198: read the host-written `peer_content` flag (fail-closed `true` unless explicitly `false`).
    peerContent: peerContentOf(capabilityId, value),
    ...(errorCode !== undefined ? { errorCode } : {}),
  }
}

/** Enroll `network/route` (`a2a_route`) and `file/send` (`a2a_file_send`) from already-registered legacy tools. */
export function enrollHighRiskSendPilot(
  dispatcher: A2aToolDispatcher,
  lookup: (capabilityId: string) => RegisteredLegacyTool | undefined,
): readonly HighRiskSendKey[] {
  const enrolled: HighRiskSendKey[] = []
  for (const [domain, action] of HIGH_RISK_SEND_PILOT_ACTIONS) {
    const key = `${domain}/${action}` as HighRiskSendKey
    const capabilityId = highRiskSendCapabilityId(domain, action)
    const tool = lookup(capabilityId)
    if (tool === undefined) continue
    dispatcher.enroll({
      capabilityId,
      help: HIGH_RISK_SEND_ACTION_HELP[key],
      execute: async (params, ctx) => wrap(key, capabilityId, await tool.execute({ ...params }, callerExec(ctx))),
    })
    enrolled.push(key)
  }
  return enrolled
}
