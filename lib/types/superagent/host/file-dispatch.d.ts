/**
 * #909 Slice 3c (S3c) — `file` domain `s3-core` actions on the progressive-disclosure dispatcher.
 *
 * Pure enrollment module (same pattern as S2 `ticket-dispatch.ts` and S3a `self-network-dispatch.ts`,
 * not wired by default so existing host behavior and in-flight wiring PRs stay untouched):
 * enrolls the three `s3-core` file-channel actions — `file/fetch` (`a2a_file_fetch`),
 * `file/grants` (`a2a_file_grants`), and `file/revoke` (`a2a_file_revoke`).
 *
 * Each canonical action delegates directly to the registered legacy tool's `execute` under the same
 * capability id so the legacy and root entry points cannot drift apart; role visibility and owner blocks
 * come from the dispatcher's role policy, and `peerContent` marking comes strictly from `A2A_TOOL_MANIFEST`
 * (`file/fetch` is `remote-capable` -> `a2aPeerContent: true`, while `file/grants` and `file/revoke` are `local`).
 *
 * Left for a later slice: `file/send` (`a2a_file_send`, wave `s5-high-risk`).
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/file-dispatch
 */
import type { ActionHelpSpec, A2aToolDispatcher } from './tool-dispatch.ts';
import type { RegisteredLegacyTool } from './ticket-dispatch.ts';
export declare const FILE_PILOT_ACTIONS: readonly [readonly ["file", "fetch"], readonly ["file", "grants"], readonly ["file", "revoke"]];
export type FilePilotKey = 'file/fetch' | 'file/grants' | 'file/revoke';
/** L2/L3 help per action: params mirror `src/tools/files.ts` exactly; nothing here grants anything. */
export declare const FILE_ACTION_HELP: Readonly<Record<FilePilotKey, ActionHelpSpec>>;
/** The capability id each action resolves to on the closed manifest (never a hand-written tool name). */
export declare function fileCapabilityId(domain: string, action: string): string;
/** Enroll the three `s3-core` file actions. Any action whose legacy tool is not registered on this host is skipped. */
export declare function enrollFilePilot(dispatcher: A2aToolDispatcher, lookup: (capabilityId: string) => RegisteredLegacyTool | undefined): readonly FilePilotKey[];
