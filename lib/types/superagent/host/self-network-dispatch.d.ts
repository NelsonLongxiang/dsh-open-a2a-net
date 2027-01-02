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
 * Left for later slices: `network/report` (it sends receipts),
 * `network/route` (s5-high-risk) and `network/task-read` (writes the ledger, see above). Nothing calls
 * `enrollSelfNetworkPilot` by default; like S1/S2 it is opt-in until the owner picks the switch-over version.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/self-network-dispatch
 */
import type { ActionHelpSpec, A2aToolDispatcher } from './tool-dispatch.ts';
import type { RegisteredLegacyTool } from './ticket-dispatch.ts';
export declare const SELF_NETWORK_PILOT_ACTIONS: readonly [readonly ["self", "whoami"], readonly ["network", "teams"], readonly ["network", "status"], readonly ["network", "tasks"], readonly ["network", "probe"]];
export type SelfNetworkKey = 'self/whoami' | 'network/teams' | 'network/status' | 'network/tasks' | 'network/probe';
/** L2/L3 help per action: params mirror the legacy tools' parameters; nothing here grants anything. */
export declare const SELF_NETWORK_ACTION_HELP: Readonly<Record<SelfNetworkKey, ActionHelpSpec>>;
/** The capability id each action resolves to on the closed manifest (never a hand-written tool name). */
export declare function selfNetworkCapabilityId(domain: string, action: string): string;
/** Enroll the five read-only actions. An action whose legacy tool is not registered on this host is not enrolled at all. */
export declare function enrollSelfNetworkPilot(dispatcher: A2aToolDispatcher, lookup: (capabilityId: string) => RegisteredLegacyTool | undefined): readonly SelfNetworkKey[];
