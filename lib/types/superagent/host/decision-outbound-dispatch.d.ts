/**
 * #909 Slice 3i (S3i) — superagent team `s5-high-risk` actions on the progressive-disclosure dispatcher:
 * `decision/propose` (`a2a_decision_propose`), `decision/decide` (`a2a_decision_decide`), and
 * `outbound/request` (`a2a_outbound_request`).
 *
 * Completes 100% of manifest-listed tools registered by `registerSuperagentTools` behind
 * `superagentProgressiveDisclosure` (default `false`); `a2a_user` (#931 R2b, not in `A2A_TOOL_MANIFEST`)
 * remains untouched. Together with S3h (`network/route`, `file/send`), this brings the full 48/48
 * `A2A_TOOL_MANIFEST` inventory onto `A2aToolDispatcher`.
 *
 * Delegates directly to the already-registered legacy tools' `execute` under the same capability IDs so
 * observer checks, P0 outbound card creation, `revoke_grant` observer authorization, peer-channel decision
 * checks, `assistantEventsSettle`, and approved-card note semantics cannot drift between legacy and root.
 * `peerContent` comes strictly from `A2A_TOOL_MANIFEST` (`local` for all three).
 *
 * Opt-in only behind `superagentProgressiveDisclosure` (default `false`).
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/decision-outbound-dispatch
 */
import type { ActionHelpSpec, A2aToolDispatcher } from './tool-dispatch.ts';
import type { RegisteredLegacyTool } from './ticket-dispatch.ts';
export declare const DECISION_OUTBOUND_PILOT_ACTIONS: readonly [readonly ["decision", "propose"], readonly ["decision", "decide"], readonly ["outbound", "request"]];
export type DecisionOutboundKey = 'decision/propose' | 'decision/decide' | 'outbound/request';
/** L2/L3 help per action: params mirror `src/superagent/host/tools.ts` exactly; nothing here grants anything. */
export declare const DECISION_OUTBOUND_ACTION_HELP: Readonly<Record<DecisionOutboundKey, ActionHelpSpec>>;
/** The capability id each action resolves to on the closed manifest (never a hand-written tool name). */
export declare function decisionOutboundCapabilityId(domain: string, action: string): string;
/** Enroll `decision/propose`, `decision/decide`, and `outbound/request` from already-registered legacy tools. */
export declare function enrollDecisionOutboundPilot(dispatcher: A2aToolDispatcher, lookup: (capabilityId: string) => RegisteredLegacyTool | undefined): readonly DecisionOutboundKey[];
