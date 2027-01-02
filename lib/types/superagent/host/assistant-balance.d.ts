/**
 * #931 R3d (design docs/design/931-team-assistant-remaining-design.md §2.3 B & D): G8 team balance core.
 *
 * Pure metrics over two independent signals for each local seat of a team (router, members, and observer itself; never
 * remote seats or `personal-assistant`):
 * 1. Lesson balance (`lessons`): `right` / `wrong` counts read through the in-host `dsh-prompt-templates` service seam. When
 *    the plugin is absent or exposes no lesson summary, explicitly reports `{ status: 'unavailable', reason }` — never fakes
 *    `0/0` and never triggers `BALANCE`.
 * 2. Negation density (`negationPer100`): non-overlapping matches of `DEFAULT_NEGATION_TERMS_V1` (or a test-injected lexicon)
 *    per 100 non-whitespace characters across the seat's recent `N` (default 5) ticket reports. Samples under `minSampleChars`
 *    (default 100 non-whitespace characters) never trigger a threshold alert.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/assistant-balance
 */
export interface NegationTermsSpec {
    readonly version: string;
    /** Chinese literal terms matched non-overlapping (longest-first). */
    readonly zh: readonly string[];
    /** English words/phrases matched case-insensitively on word boundaries, non-overlapping (longest-first). */
    readonly en: readonly string[];
}
/** Frozen versioned default negation lexicon (design §2.3 D). */
export declare const DEFAULT_NEGATION_TERMS_V1: NegationTermsSpec;
/** Default recent ticket reports sampled per seat. */
export declare const DEFAULT_BALANCE_RECENT_REPORTS = 5;
/** Default minimum non-whitespace character count before negation density can trigger an alert. */
export declare const DEFAULT_BALANCE_MIN_SAMPLE_CHARS = 100;
/** Default negation density threshold (hits per 100 non-whitespace characters; strictly greater triggers). */
export declare const DEFAULT_BALANCE_MAX_NEGATION_PER_100 = 2;
/** Default unavailable reason when `dsh-prompt-templates` is absent or exposes no lesson summary. */
export declare const DEFAULT_LESSONS_UNAVAILABLE_REASON = "dsh-prompt-templates gives no lesson summary on this host";
export type LessonBalance = {
    readonly status: 'ok';
    readonly source: 'dsh-prompt-templates';
    readonly right: number;
    readonly wrong: number;
    readonly imbalanced: boolean;
} | {
    readonly status: 'unavailable';
    readonly reason: string;
};
export interface NegationBalance {
    readonly lexiconVersion: string;
    readonly reportsSampled: number;
    readonly hits: number;
    readonly sampleChars: number;
    readonly minSampleChars: number;
    readonly density: number;
    readonly threshold: number;
    readonly sufficient: boolean;
    readonly exceeded: boolean;
}
export type SeatBalanceStatus = 'balanced' | 'imbalanced' | 'insufficient-data';
export type SeatBalanceReason = 'lessons' | 'negation';
export interface SeatBalanceInput {
    readonly session: string;
    readonly name?: string;
    readonly role: 'router' | 'member' | 'observer';
    /** Lesson counts from `dsh-prompt-templates` when available; undefined when plugin is absent/unreadable. */
    readonly lessons?: {
        readonly right: number;
        readonly wrong: number;
    };
    /** Optional explicit unavailable reason when `lessons` is undefined. */
    readonly lessonsUnavailableReason?: string;
    /** Recent report summaries for this seat (newest first; capped at `recentReports`). */
    readonly recentReports: readonly string[];
}
export interface SeatBalanceReport {
    readonly session: string;
    readonly name?: string;
    readonly role: 'router' | 'member' | 'observer';
    readonly lessons: LessonBalance;
    readonly negationPer100: NegationBalance;
    readonly status: SeatBalanceStatus;
    readonly reasons: readonly SeatBalanceReason[];
}
export interface BalanceOptions {
    readonly recentReports?: number;
    readonly minSampleChars?: number;
    readonly maxNegationPer100?: number;
    readonly terms?: NegationTermsSpec;
}
export interface TeamBalanceView {
    readonly lexiconVersion: string;
    readonly recentReportsLimit: number;
    readonly minSampleChars: number;
    readonly maxNegationPer100: number;
    readonly seats: readonly SeatBalanceReport[];
}
/** Count non-whitespace Unicode code points in a text sample. */
export declare function countNonWhitespaceChars(text: string): number;
/**
 * Measure non-overlapping negation term density per 100 non-whitespace characters across one or more report texts.
 * Samples below `minSampleChars` (default 100) NEVER set `exceeded: true`.
 */
export declare function measureNegationPer100(texts: readonly string[], options?: BalanceOptions): NegationBalance;
/**
 * Evaluate lesson balance for one seat. Absent or malformed counts explicitly return `status: 'unavailable'` and never
 * fabricate `0/0` or trigger `imbalanced`.
 */
export declare function evaluateLessonBalance(lessons: {
    readonly right: number;
    readonly wrong: number;
} | undefined, unavailableReason?: string): LessonBalance;
/** Evaluate full G8 balance for one local seat. */
export declare function evaluateSeatBalance(input: SeatBalanceInput, options?: BalanceOptions): SeatBalanceReport;
/** Evaluate G8 balance across all local seats of a team. */
export declare function evaluateTeamBalance(inputs: readonly SeatBalanceInput[], options?: BalanceOptions): TeamBalanceView;
