/**
 * #909 Slice 3d (S3d) — `member` (`rules-propose`, `rules-apply`) and `card` (`cast`, `draft`, `queue`)
 * actions on the progressive-disclosure dispatcher.
 *
 * Enrolls the five `s4-team` actions in the `member` and `card` domains (`a2a_member_rules_propose`,
 * `a2a_member_rules_apply`, `a2a_card_cast`, `a2a_card_draft`, `a2a_card_queue`), all registered in
 * `registerSuperagentTools` (`src/superagent/host/tools.ts`, which already receives `progressive?.alias`).
 * As in S2/S3a/S3b, each canonical action delegates directly to the registered legacy tool's `execute`
 * under the same capability id so legacy and root paths cannot drift apart; role visibility and blocks
 * come from the dispatcher's canonical policy, D10/owner/observer gates stay in the legacy handlers, and
 * peer-content marking comes from `A2A_TOOL_MANIFEST` (`local` for all five).
 *
 * Opt-in only behind `superagentProgressiveDisclosure` (default `false`).
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/member-card-dispatch
 */
import type { ActionHelpSpec, A2aToolDispatcher } from './tool-dispatch.ts';
import type { RegisteredLegacyTool } from './ticket-dispatch.ts';
export declare const MEMBER_CARD_PILOT_ACTIONS: readonly [readonly ["member", "rules-propose"], readonly ["member", "rules-apply"], readonly ["card", "cast"], readonly ["card", "draft"], readonly ["card", "queue"]];
export type MemberCardKey = 'member/rules-propose' | 'member/rules-apply' | 'card/cast' | 'card/draft' | 'card/queue';
/** L2/L3 help per action: params mirror `src/superagent/host/tools.ts`; nothing here grants anything. */
export declare const MEMBER_CARD_ACTION_HELP: Readonly<Record<MemberCardKey, ActionHelpSpec>>;
/** The capability id each action resolves to on the closed manifest (never a hand-written tool name). */
export declare function memberCardCapabilityId(domain: string, action: string): string;
/** Enroll the five `member/*` and `card/*` actions from the host's already-registered legacy tools. */
export declare function enrollMemberCardPilot(dispatcher: A2aToolDispatcher, lookup: (legacyName: string) => RegisteredLegacyTool | undefined): readonly string[];
