/**
 * #909 Slice 3e (S3e) — router `team/*` (11 actions) and `tool/request` (1 action) on the
 * progressive-disclosure dispatcher (12 `s4-team` actions total).
 *
 * Enrolls all eleven router `team/*` actions (`superagent_split`, `superagent_route`, `superagent_read`,
 * `superagent_reply`, `superagent_note`, `superagent_status`, `superagent_request`, `superagent_assign`,
 * `superagent_rules_propose`, `superagent_rules_apply`, `superagent_decision_propose`) plus `tool/request`
 * (`a2a_tool_request`), all registered in `registerSuperagentTools` (`src/superagent/host/tools.ts`, which
 * already receives `progressive?.alias`). This brings the `router` role onto the `a2a` root tool (`>= MIN_ROOT_ACTIONS`)
 * while leaving `assistant` rootless (`a2a_whoami` keeps full text).
 *
 * `team/peer-message` (`a2a_team_message`) is intentionally deferred because `RoleTools.guard` gates it on the
 * per-session `peerMessageOf` predicate rather than `roleToolRefusal` alone, so enrolling it requires threading
 * `peerMessage` into `DispatchCallerContext` and `canonicalCapabilityRefusal`.
 *
 * As in S2/S3a/S3b/S3d, each canonical action delegates directly to the registered legacy tool's `execute` under
 * the same capability id so legacy and root paths cannot drift apart; `peerContent` and `outboundBody` (notably
 * `superagent_read` `kind=outbound_result`) come from `A2A_TOOL_MANIFEST` and `progressive-wiring.ts`.
 *
 * Opt-in only behind `superagentProgressiveDisclosure` (default `false`).
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/team-tool-dispatch
 */
import type { ActionHelpSpec, A2aToolDispatcher } from './tool-dispatch.ts';
import type { RegisteredLegacyTool } from './ticket-dispatch.ts';
export declare const TEAM_TOOL_PILOT_ACTIONS: readonly [readonly ["team", "split"], readonly ["team", "route"], readonly ["team", "read"], readonly ["team", "reply"], readonly ["team", "note"], readonly ["team", "status"], readonly ["team", "request"], readonly ["team", "assign"], readonly ["team", "rules-propose"], readonly ["team", "rules-apply"], readonly ["team", "decision-propose"], readonly ["tool", "request"]];
export type TeamToolKey = 'team/split' | 'team/route' | 'team/read' | 'team/reply' | 'team/note' | 'team/status' | 'team/request' | 'team/assign' | 'team/rules-propose' | 'team/rules-apply' | 'team/decision-propose' | 'tool/request';
/** L2/L3 help per action: params mirror `src/superagent/host/tools.ts`; nothing here grants anything. */
export declare const TEAM_TOOL_ACTION_HELP: Readonly<Record<TeamToolKey, ActionHelpSpec>>;
/** The capability id each action resolves to on the closed manifest (never a hand-written tool name). */
export declare function teamToolCapabilityId(domain: string, action: string): string;
/** Enroll the twelve router `team/*` and `tool/request` actions from already-registered legacy tools. */
export declare function enrollTeamToolPilot(dispatcher: A2aToolDispatcher, lookup: (legacyName: string) => RegisteredLegacyTool | undefined): readonly string[];
