/**
 * #903 Slice (5): node-local read-only plan view (`GET /__dsh_a2a/superagent/builder?view=plan&id=<planId>`).
 *
 * A plan id is a correlation label, never a permission. Unlike `view=inventory` (which lists only the newest 20
 * blueprints and exposes no threads), this view filters ALL blueprints and request threads held by this node for one
 * plan id in a single read-only pass, returning bounded summary fields only (no ops, diff, request text, or credentials).
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/builder-plan
 */
import { type BlueprintReviewRecord, type BlueprintReviewVerdict, type BuilderRequestThread } from './builder-requests.ts';
import type { StaffingEntry } from './staffing.ts';
export declare const BUILDER_PLAN_ID_RE: RegExp;
export interface BuilderPlanBlueprintSummary {
    readonly id: string;
    readonly state: string;
    readonly sha256: string;
    readonly summary: string;
    readonly at: string;
    readonly review: {
        readonly verdict: BlueprintReviewVerdict;
        readonly stale: boolean;
    } | null;
    readonly valid: boolean;
    readonly thread: string;
    readonly card?: {
        readonly card: string;
        readonly state: string;
    };
}
export interface BuilderPlanThreadSummary {
    readonly id: string;
    readonly builder: string;
    readonly scene: string;
    readonly createdAt: string;
    readonly updatedAt: string;
    readonly turns: number;
    readonly blueprints: readonly string[];
    readonly awaitingDraft: boolean;
}
export interface BuilderPlanView {
    readonly id: string;
    readonly totalEntries: number;
    readonly blueprints: readonly BuilderPlanBlueprintSummary[];
    readonly threads: readonly BuilderPlanThreadSummary[];
}
export interface BuildPlanViewInput {
    readonly planId: string;
    readonly threads: readonly BuilderRequestThread[];
    readonly entries: readonly StaffingEntry[];
    readonly boundThreadForBlueprint: (blueprintId: string, builderSession?: string) => BuilderRequestThread | undefined;
    readonly reviewOf: (blueprintId: string) => BlueprintReviewRecord | undefined;
    readonly ruleRevision: (teamId: string, scope: string) => number | undefined;
    readonly cardOf?: (blueprintId: string) => {
        readonly card: string;
        readonly state: string;
    } | undefined;
    readonly nowMs: number;
}
export declare function isValidBuilderPlanId(raw: string): boolean;
/** Build the bounded read-only plan summary for one node. Writes nothing and leaks no ops, diff, or message bodies. */
export declare function buildPlanView(input: BuildPlanViewInput): BuilderPlanView;
