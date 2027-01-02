/**
 * #909 Slice 3f (S3f) — remaining `s3-core` write/side-effect actions on the progressive-disclosure dispatcher:
 * `network/task-read` (`a2a_task_read`), `network/report` (`a2a_report`),
 * `builder/issue-propose` (`superagent_issue_propose`), and `builder/issue-file` (`superagent_issue_file`).
 *
 * Paired with wiring S3c (`file-dispatch.ts`: `file/fetch`, `file/grants`, `file/revoke`), this completes all 15
 * `s3-core` wave actions on `A2aToolDispatcher` behind `superagentProgressiveDisclosure` (default `false`).
 *
 * Each canonical action delegates directly to the already-registered legacy tool's `execute` under the same
 * capability id so legacy and root paths cannot drift apart; `ctx.signal` is forwarded untouched so cancellation
 * on `builder/issue-file` (and `file/fetch`) matches direct legacy calls identically. `peerContent` marking comes
 * strictly from `A2A_TOOL_MANIFEST` via the dispatcher (`network/task-read` is `remote-capable` -> `a2aPeerContent: true`;
 * the other three are `local`).
 *
 * Opt-in only behind `superagentProgressiveDisclosure` (default `false`).
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/core-write-dispatch
 */
import type { ActionHelpSpec, A2aToolDispatcher } from './tool-dispatch.ts';
import type { RegisteredLegacyTool } from './ticket-dispatch.ts';
export declare const CORE_WRITE_PILOT_ACTIONS: readonly [readonly ["network", "task-read"], readonly ["network", "report"], readonly ["builder", "issue-propose"], readonly ["builder", "issue-file"]];
export type CoreWriteKey = 'network/task-read' | 'network/report' | 'builder/issue-propose' | 'builder/issue-file';
/** L2/L3 help per action: params mirror `src/tools/task-read.ts`, `src/tools/act.ts`, and `src/superagent/host/builder-tools.ts`. */
export declare const CORE_WRITE_ACTION_HELP: Readonly<Record<CoreWriteKey, ActionHelpSpec>>;
/** The capability id each action resolves to on the closed manifest (never a hand-written tool name). */
export declare function coreWriteCapabilityId(domain: string, action: string): string;
/** Enroll the four remaining `s3-core` actions from already-registered legacy tools. */
export declare function enrollCoreWritePilot(dispatcher: A2aToolDispatcher, lookup: (capabilityId: string) => RegisteredLegacyTool | undefined): readonly CoreWriteKey[];
