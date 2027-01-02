import type { ActionHelpSpec, A2aToolDispatcher } from './tool-dispatch.ts';
import type { RegisteredLegacyTool } from './ticket-dispatch.ts';
export declare const HIGH_RISK_SEND_PILOT_ACTIONS: readonly [readonly ["network", "route"], readonly ["file", "send"]];
export type HighRiskSendKey = 'network/route' | 'file/send';
/** L2/L3 help per action: params mirror `src/tools/act.ts` (`a2a_route`) and `src/tools/files.ts` (`a2a_file_send`). */
export declare const HIGH_RISK_SEND_ACTION_HELP: Readonly<Record<HighRiskSendKey, ActionHelpSpec>>;
/** The capability id each action resolves to on the closed manifest (never a hand-written tool name). */
export declare function highRiskSendCapabilityId(domain: string, action: string): string;
/** Enroll `network/route` (`a2a_route`) and `file/send` (`a2a_file_send`) from already-registered legacy tools. */
export declare function enrollHighRiskSendPilot(dispatcher: A2aToolDispatcher, lookup: (capabilityId: string) => RegisteredLegacyTool | undefined): readonly HighRiskSendKey[];
