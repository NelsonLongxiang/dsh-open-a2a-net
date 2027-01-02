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
import type { ActionHelpSpec, A2aToolDispatcher } from './tool-dispatch.ts';
import type { RegisteredLegacyTool } from './ticket-dispatch.ts';
export declare const PEER_MESSAGE_PILOT_ACTIONS: readonly [readonly ["team", "peer-message"]];
export type PeerMessageKey = 'team/peer-message';
/** L2/L3 help mirroring `a2a_team_message` in `src/superagent/host/tools.ts`; nothing here grants anything. */
export declare const PEER_MESSAGE_ACTION_HELP: Readonly<Record<PeerMessageKey, ActionHelpSpec>>;
/** The capability id resolved from the closed manifest (never a hand-written tool name). */
export declare function peerMessageCapabilityId(domain: string, action: string): string;
/** Enroll `team/peer-message` (`a2a_team_message`) from the already-registered legacy tool. */
export declare function enrollPeerMessagePilot(dispatcher: A2aToolDispatcher, lookup: (capabilityId: string) => RegisteredLegacyTool | undefined): readonly PeerMessageKey[];
