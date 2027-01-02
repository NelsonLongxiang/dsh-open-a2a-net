import { type UserMessage } from '@deepseek-ai/dsh-llm';
import type { IndexedEvents } from '../../session-events.ts';
import { type DiffContext, type DiffTeamState } from './builder-tools.ts';
import type { StaffingEntry } from './staffing.ts';
declare module '@deepseek-ai/dsh-llm' {
    interface MessageSourceMap {
        /**
         * #903 S2: a request or answer delivered to a team builder session on behalf of the owner's delegate (or browser
         * owner via the builder route). Host-set only; never counts as the owner's own typed consent under TB4/D10.
         */
        'owner-delegate': {
            kind: 'owner-delegate';
            delegateId?: string;
            delegateName: string;
            requestId: string;
            scene: string;
            plan?: string;
            turn: 'request' | 'answer';
        };
    }
}
export declare const BUILDER_SCENE_MAX = 200;
export declare const BUILDER_TEXT_MAX = 8000;
export declare const BUILDER_THREADS_MAX = 200;
export declare const BUILDER_REVIEWS_MAX = 400;
export declare const BUILDER_BLUEPRINT_BINDINGS_MAX = 800;
export declare const BUILDER_REVIEW_NOTES_MAX = 2000;
export declare const BUILDER_WITHDRAW_REASON_MAX = 500;
/** #903 B3: default blueprint validity window (72 hours). */
export declare const BLUEPRINT_REVIEW_TTL_MS: number;
export type BlueprintReviewVerdict = 'pass' | 'changes' | 'reject';
export interface BlueprintReviewRecord {
    readonly blueprint: string;
    readonly sha256: string;
    readonly verdict: BlueprintReviewVerdict;
    readonly notes: string;
    readonly reviewer: BuilderRequester;
    readonly at: string;
}
export interface BlueprintValidity {
    readonly valid: boolean;
    readonly expired: boolean;
    readonly staleRules: readonly string[];
    readonly reasons: readonly string[];
}
export interface BuilderBlueprintView {
    readonly id: string;
    readonly state: string;
    readonly source: string;
    readonly summary: string;
    readonly sha256: string;
    readonly at: string;
    readonly expiresAt: string | null;
    readonly ops: StaffingEntry['ops'];
    readonly diff: readonly string[];
    readonly by: StaffingEntry['by'];
    readonly review: BlueprintReviewRecord | null;
    readonly reviewStale: boolean;
    readonly validity: BlueprintValidity;
    readonly threadId: string | null;
    readonly plan: string | null;
    readonly reason?: string;
}
export interface BuilderRequester {
    readonly id: string | null;
    readonly name: string;
}
export interface BuilderRequestMessage {
    readonly id: string;
    readonly at: string;
    readonly kind: 'request' | 'answer';
    readonly text: string;
    readonly by: BuilderRequester;
}
export interface BuilderRequestThread {
    readonly id: string;
    readonly builder: string;
    readonly scene: string;
    readonly plan?: string;
    readonly requester: BuilderRequester;
    readonly createdAt: string;
    readonly updatedAt: string;
    readonly messages: readonly BuilderRequestMessage[];
}
export interface BuilderThreadReply {
    readonly afterMessageId: string;
    readonly at: string | null;
    readonly text: string;
}
export interface BuilderThreadBlueprint {
    readonly id: string;
    readonly state: string;
    readonly summary: string;
    readonly at: string;
    readonly opsCount: number;
}
export interface BuilderThreadView {
    readonly id: string;
    readonly builder: string;
    readonly scene: string;
    readonly plan?: string;
    readonly requester: BuilderRequester;
    readonly createdAt: string;
    readonly updatedAt: string;
    readonly status: 'running' | 'idle' | 'offline';
    readonly messages: readonly BuilderRequestMessage[];
    readonly replies: readonly BuilderThreadReply[];
    readonly blueprints: readonly BuilderThreadBlueprint[];
}
type StoredStaffingLike = {
    readonly id: string;
    readonly state: string;
    readonly summary?: string;
    readonly at: string;
    readonly ops?: readonly unknown[];
    readonly by?: {
        readonly session?: string;
    };
};
export declare function validateBuilderRequestInput(raw: {
    readonly builder?: unknown;
    readonly scene?: unknown;
    readonly text?: unknown;
    readonly plan?: unknown;
}): {
    ok: true;
    builder: string;
    scene: string;
    text: string;
    plan?: string;
} | {
    ok: false;
    code: string;
    error: string;
};
export declare function validateBuilderAnswerInput(raw: {
    readonly id?: unknown;
    readonly text?: unknown;
}): {
    ok: true;
    id: string;
    text: string;
} | {
    ok: false;
    code: string;
    error: string;
};
export declare function validateBlueprintReviewInput(raw: {
    readonly blueprint?: unknown;
    readonly sha256?: unknown;
    readonly verdict?: unknown;
    readonly notes?: unknown;
}): {
    ok: true;
    blueprint: string;
    sha256: string;
    verdict: BlueprintReviewVerdict;
    notes: string;
} | {
    ok: false;
    code: string;
    error: string;
};
export declare function validateBlueprintWithdrawInput(raw: {
    readonly blueprint?: unknown;
    readonly reason?: unknown;
}): {
    ok: true;
    blueprint: string;
    reason?: string;
} | {
    ok: false;
    code: string;
    error: string;
};
/**
 * Evaluate `#903 B3` invalidation rules for a blueprint: 72-hour expiry window and rule-set revision drift.
 */
export declare function evaluateBlueprintValidity(entry: Pick<StaffingEntry, 'at' | 'bases'>, ruleRevision: (teamId: string, scope: string) => number | undefined, nowMs: number, ttlMs?: number): BlueprintValidity;
/** Build the read-only `#903 B1/B3` blueprint view with diff, hash, review binding, and validity status. */
export declare function buildBlueprintView(entry: StaffingEntry, deps: {
    readonly teamRules: (team: string) => DiffTeamState | undefined;
    readonly diffContext?: DiffContext;
    readonly ruleRevision: (teamId: string, scope: string) => number | undefined;
    readonly review: BlueprintReviewRecord | undefined;
    readonly thread: BuilderRequestThread | undefined;
    readonly nowMs: number;
}): BuilderBlueprintView;
/**
 * Construct the host-marked `UserMessage` delivered into a builder session for a request or follow-up answer (#903 B2).
 * `source.kind` is always `'owner-delegate'` (never `'user'`), so TB4's `personMessageFrom()` refuses consent.
 */
export declare function buildBuilderDelegateMessage(thread: BuilderRequestThread, entry: BuilderRequestMessage): UserMessage;
/**
 * Assemble a thread's synchronous read view from its stored turns, the builder session's event log, and the staffing ledger.
 * Only assistant turns immediately following a message belonging to this thread are included; unrelated turns are ignored.
 */
export declare function buildThreadView(thread: BuilderRequestThread, events: IndexedEvents, staffing: readonly StoredStaffingLike[], status: 'running' | 'idle' | 'offline'): BuilderThreadView;
/**
 * Host-set request thread id of the builder turn currently being answered, if and only if the latest non-neutral
 * `user/message` event in the builder session carries `source.kind === 'owner-delegate'`. A subsequent human turn,
 * schedule turn, or missing source returns `undefined` so owner-prompted blueprints are never attributed to a prior
 * delegate request thread.
 */
export declare function delegateRequestIdFrom(events: IndexedEvents): string | undefined;
/** Persistent store for `#903 S2 + S3` builder request threads, immutable blueprint bindings, and hash-bound reviews. */
export declare class BuilderRequestStore {
    private readonly path;
    private readonly now;
    private readonly threads;
    private readonly reviews;
    private readonly blueprintThreads;
    constructor(path: string, now?: () => Date);
    private load;
    private persist;
    get(id: string): BuilderRequestThread | undefined;
    list(): BuilderRequestThread[];
    reviewOf(blueprintId: string): BlueprintReviewRecord | undefined;
    recordReview(input: {
        readonly blueprint: string;
        readonly sha256: string;
        readonly verdict: BlueprintReviewVerdict;
        readonly notes: string;
        readonly reviewer: BuilderRequester;
    }): BlueprintReviewRecord;
    /**
     * Record an exact, durable, write-once binding from a proposed blueprint id to the originating request thread id.
     * Refuses unknown threads, cross-builder mismatches, and attempts to overwrite an existing binding.
     */
    bindBlueprint(blueprintId: string, threadId: string, builderSession?: string): boolean;
    /** Look up the exact, immutable request thread bound to a blueprint id. Never guesses from session or timestamps. */
    boundThreadForBlueprint(blueprintId: string, builderSession?: string): BuilderRequestThread | undefined;
    /** Prepare a new thread and initial message without persisting yet (commit after delivery succeeds). */
    prepareRequest(input: {
        readonly builder: string;
        readonly scene: string;
        readonly text: string;
        readonly plan?: string;
        readonly requester: BuilderRequester;
    }): {
        thread: BuilderRequestThread;
        entry: BuilderRequestMessage;
    };
    commitRequest(thread: BuilderRequestThread): void;
    /** Prepare an answer turn for an existing thread without persisting yet. */
    prepareAnswer(id: string, input: {
        readonly text: string;
        readonly requester: BuilderRequester;
    }): {
        thread: BuilderRequestThread;
        entry: BuilderRequestMessage;
    } | undefined;
    commitAnswer(thread: BuilderRequestThread): void;
}
export {};
