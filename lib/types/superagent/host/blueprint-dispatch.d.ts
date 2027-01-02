/**
 * #909 Slice 1 (S1) — `blueprint` pilot domain progressive-disclosure adapter.
 *
 * Enrolls the three `s1-blueprint` canonical actions (`blueprint/propose`, `blueprint/apply`, `blueprint/withdraw`)
 * onto `A2aToolDispatcher` using the exact shared business handlers from `builder-tools.ts`, so legacy
 * `superagent_blueprint_*` tools and the canonical `a2a` root entry always run the same D10 / structured-consent /
 * targetHost / owner-message guards with zero duplicate logic or bypass paths.
 *
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/blueprint-dispatch
 */
import type { ActionHelpSpec, ActionOpHelp, A2aToolDispatcher } from './tool-dispatch.ts';
export interface BlueprintHandlerExec {
    readonly agent?: {
        readonly id: unknown;
    };
    readonly signal?: AbortSignal;
}
export interface BlueprintHandlers {
    readonly propose: (args: {
        summary?: string;
        ops?: unknown;
        targetHost?: unknown;
    }, exec: BlueprintHandlerExec) => Promise<Record<string, unknown>>;
    readonly apply: (args: {
        id?: string;
    }, exec: BlueprintHandlerExec) => Promise<Record<string, unknown>>;
    readonly withdraw: (args: {
        id?: string;
    }, exec: BlueprintHandlerExec) => Promise<Record<string, unknown>>;
}
/** L3 per-op drilldown catalog for `blueprint/propose` (all 21 staffing ops). */
export declare const BLUEPRINT_PROPOSE_OPS_HELP: readonly ActionOpHelp[];
/** L2/L3 progressive-disclosure help specifications for the three `blueprint` actions. */
export declare const BLUEPRINT_ACTION_HELP: Readonly<{
    readonly propose: ActionHelpSpec;
    readonly apply: ActionHelpSpec;
    readonly withdraw: ActionHelpSpec;
}>;
/**
 * Enroll all three #909 S1 `blueprint` canonical actions onto `A2aToolDispatcher` using the shared handlers.
 */
export declare function enrollBlueprintPilot(dispatcher: A2aToolDispatcher, handlers: BlueprintHandlers): void;
