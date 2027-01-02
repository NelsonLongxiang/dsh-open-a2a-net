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
import type { ActionHelpSpec, A2aToolDispatcher } from './tool-dispatch.ts';
import type { RegisteredLegacyTool } from './ticket-dispatch.ts';
export declare const BUILDER_READ_PILOT_ACTIONS: readonly [readonly ["builder", "inventory"], readonly ["builder", "rule-templates"], readonly ["builder", "net-doctor"]];
export type BuilderReadKey = 'builder/inventory' | 'builder/rule-templates' | 'builder/net-doctor';
/** L2/L3 help per action: params mirror the legacy builder tools' parameters; nothing here grants anything. */
export declare const BUILDER_READ_ACTION_HELP: Readonly<Record<BuilderReadKey, ActionHelpSpec>>;
/** The capability id each action resolves to on the closed manifest (never a hand-written tool name). */
export declare function builderReadCapabilityId(domain: string, action: string): string;
/** Enroll the three read-only builder actions. An action whose legacy tool is not registered on this host is skipped. */
export declare function enrollBuilderReadPilot(dispatcher: A2aToolDispatcher, lookup: (capabilityId: string) => RegisteredLegacyTool | undefined): readonly BuilderReadKey[];
