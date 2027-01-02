/**
 * #931 R3e (design docs/design/931-team-assistant-remaining-design.md §2.3 A & C): J assistant self-scorecard core.
 *
 * Pure 7-layer scorecard derived from existing host ledgers (tickets, decisions, assistant events, assistant audit, and
 * optional prompt-templates / verification signals):
 * 1. results: ready outcomes count & minutes since latest ready report
 * 2. ownerBurden: owner-handled decisions, waiting cards, and mean owner handling time
 * 3. teamFlow: accumulated FREE/HALT minutes, event-to-settle response delay, PILE/JAM counts
 * 4. interventions: total moves by method, reviewed ratio, adoption rate, and interrupted-good-direction count
 * 5. decisions: observer decisions total, 24h owner override rate, repeated target-kind count
 * 6. claimAccuracy: verified false-completion count (`unavailable` when no post-hoc verifier is wired)
 * 7. selfBalance: observer's own lesson balance (`unavailable` when `dsh-prompt-templates` is absent) & negation density
 *
 * Honesty & low-sample discipline:
 * - Missing/unwired data sources explicitly report `status: 'unavailable'` (never fabricate 0/0 or pass fake counts).
 * - Sample-gated ratios (`reviewedRatio`, `overrideRate`) NEVER breach `SELF` thresholds below their minimum sample sizes
 *   (`minReviewSamples = 5`, `minDecisionSamples = 5`), preventing noisy alerts on small samples.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/assistant-scorecard
 */
/** Hard thresholds that trigger the `SELF` assistant event (design §2.3 A & C). */
export interface ScorecardThresholds {
    /** Minimum reviewed intervention ratio (`< 0.8` triggers `SELF` when `totalMoves >= minReviewSamples`). */
    readonly minReviewedRatio: number;
    /** Minimum interventions before `reviewedRatio` can trigger `SELF`. */
    readonly minReviewSamples: number;
    /** Maximum 24h owner override rate (`> 0.2` triggers `SELF` when `decisions.total >= minDecisionSamples`). */
    readonly maxOverrideRate: number;
    /** Minimum observer decisions before `overrideRate` can trigger `SELF`. */
    readonly minDecisionSamples: number;
    /** Maximum allowed verified false completions (`>= 1` triggers `SELF` immediately when verified). */
    readonly maxFalseCompletions: number;
    /** Maximum allowed verified interruptions of a correct direction (`>= 1` triggers `SELF` immediately when verified). */
    readonly maxInterruptedGoodDirection: number;
}
export declare const DEFAULT_SCORECARD_THRESHOLDS: ScorecardThresholds;
export interface ScorecardFlowInput {
    readonly available: boolean;
    readonly freeMinutes: number;
    readonly haltMinutes: number;
    readonly pileCount: number;
    readonly jamCount: number;
    readonly openEventsCount: number;
    readonly responseDelaysMs: readonly number[];
}
export interface ScorecardInterventionsInput {
    /** Counts of assistant moves grouped by method (e.g. `steer`, `queue`, `request`, `note`, `decide`, `card`, `api`). */
    readonly byMethod: Readonly<Record<string, number>>;
    /** Optional externally-tracked post-move review counts; absent when no review tracker is wired. */
    readonly reviewedCount?: number;
    readonly adoptedCount?: number;
    /** Optional verified count of steer/prompts that interrupted a correct direction; absent when untracked. */
    readonly interruptedGoodDirectionCount?: number;
    readonly unavailableReason?: string;
}
export interface ScorecardDecisionsInput {
    /** Total observer-delegated decisions recorded on this team. */
    readonly total: number;
    /** Count of those decisions overridden by the owner within the 24h window. */
    readonly overriddenWithin24h: number;
    /** Counts by target kind (e.g. `ticket-answer`, `router-receipt`), used to surface repeated card kinds. */
    readonly byTargetKind: Readonly<Record<string, number>>;
}
export interface ScorecardOwnerBurdenInput {
    /** Cards decided directly by the owner (or owner delegate, excluding host auto-decisions and observer decisions). */
    readonly ownerDecisionsCount: number;
    /** Cards currently waiting on the owner's panel. */
    readonly waitingCardsCount: number;
    /** Owner handling durations (`decided.at - card.at`) in ms for owner-decided cards. */
    readonly ownerHandleDurationsMs: readonly number[];
}
export interface ScorecardClaimAccuracyInput {
    /** Number of completion/merge/write claims audited post-hoc; absent when no verifier is wired. */
    readonly checkedCount?: number;
    /** Number of verified false completion claims; absent when no verifier is wired. */
    readonly falseCompletionCount?: number;
    readonly unavailableReason?: string;
}
export interface ScorecardSelfBalanceInput {
    readonly observerSession: string | null;
    /** Observer's own lesson counts from `dsh-prompt-templates`; undefined when plugin absent/unreadable. */
    readonly lessons?: {
        readonly right: number;
        readonly wrong: number;
    };
    readonly lessonsUnavailableReason?: string;
    /** Observer's own recent textual outputs / notes (newest first, up to 5) for negation density. */
    readonly recentTexts: readonly string[];
}
export interface ScorecardInput {
    readonly nowMs: number;
    readonly results: {
        readonly readyCount: number;
        readonly lastReadyAtMs: number | null;
    };
    readonly ownerBurden: ScorecardOwnerBurdenInput;
    readonly teamFlow: ScorecardFlowInput;
    readonly interventions: ScorecardInterventionsInput;
    readonly decisions: ScorecardDecisionsInput;
    readonly claimAccuracy?: ScorecardClaimAccuracyInput;
    readonly selfBalance: ScorecardSelfBalanceInput;
}
export type SelfBreachMetric = 'reviewedRatio' | 'overrideRate' | 'falseCompletions' | 'interruptedGoodDirection';
export interface SelfBreach {
    readonly metric: SelfBreachMetric;
    readonly actual: number;
    readonly threshold: number;
    readonly summary: string;
}
export interface ScorecardReport {
    readonly thresholds: ScorecardThresholds;
    readonly results: {
        readonly status: 'ok' | 'no-data';
        readonly readyCount: number;
        readonly minutesSinceLastReady: number | null;
    };
    readonly ownerBurden: {
        readonly status: 'ok' | 'no-data';
        readonly ownerDecisionsCount: number;
        readonly waitingCardsCount: number;
        readonly meanHandleMinutes: number | null;
    };
    readonly teamFlow: {
        readonly status: 'ok' | 'unavailable';
        readonly freeMinutes: number;
        readonly haltMinutes: number;
        readonly meanResponseDelayMinutes: number | null;
        readonly responseSamples: number;
        readonly pileCount: number;
        readonly jamCount: number;
        readonly openEventsCount: number;
    };
    readonly interventions: {
        readonly status: 'ok' | 'insufficient-data' | 'unavailable';
        readonly totalMoves: number;
        readonly byMethod: Readonly<Record<string, number>>;
        readonly reviewedCount: number | null;
        readonly reviewedRatio: number | null;
        readonly adoptedCount: number | null;
        readonly adoptionRate: number | null;
        readonly interruptedGoodDirectionCount: number | null;
        readonly reason?: string;
    };
    readonly decisions: {
        readonly status: 'ok' | 'no-data';
        readonly total: number;
        readonly overriddenWithin24h: number;
        readonly overrideRate: number | null;
        readonly repeatedTargetKinds: Readonly<Record<string, number>>;
        readonly repeatedCount: number;
    };
    readonly claimAccuracy: {
        readonly status: 'ok' | 'unavailable';
        readonly checkedCount: number | null;
        readonly falseCompletionCount: number | null;
        readonly reason?: string;
    };
    readonly selfBalance: {
        readonly observerSession: string | null;
        readonly lessons: {
            readonly status: 'ok';
            readonly source: 'dsh-prompt-templates';
            readonly right: number;
            readonly wrong: number;
            readonly imbalanced: boolean;
        } | {
            readonly status: 'unavailable';
            readonly reason: string;
        };
        readonly negationPer100: {
            readonly hits: number;
            readonly sampleChars: number;
            readonly minSampleChars: number;
            readonly density: number;
            readonly sufficient: boolean;
            readonly exceeded: boolean;
        };
    };
    readonly selfCheck: {
        readonly ok: boolean;
        readonly breaches: readonly SelfBreach[];
        readonly skippedForLowSample: readonly string[];
    };
}
/**
 * Compute the 7-layer assistant self-scorecard and evaluate `SELF` event breaches.
 */
export declare function evaluateScorecard(input: ScorecardInput, overrides?: Partial<ScorecardThresholds>): ScorecardReport;
