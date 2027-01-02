import { type OnBehalfOf, type OwnerAction } from '../superagent/host/owner-delegate-scope.ts';
import type { StateQuery } from '../superagent/host/state-query.ts';
import type { UserSessionRow } from '../user-sessions.ts';
import type { Machine } from '../machine.ts';
import type { TranscriptPage } from '../session-transcript.ts';
export type { OnBehalfOf, OwnerAction, StateQuery };
export interface UserFailure {
    readonly ok: false;
    readonly status: number;
    readonly code: string;
    readonly error: string;
    readonly why?: string;
    readonly next?: string;
    readonly confirm?: string;
    readonly request_id?: string;
    readonly images?: readonly string[];
    readonly sent?: number;
    readonly total?: number;
    readonly command?: string;
    readonly takes?: number;
    readonly limit?: number;
    readonly id?: string;
    readonly state?: string;
}
export type UserResult<T> = ({
    readonly ok: true;
} & T) | UserFailure;
declare const verified: unique symbol;
export interface ScopedUserDelegate {
    readonly [verified]: true;
    readonly token: string;
    readonly scope: readonly OwnerAction[];
}
/** Check the exact requested action array, including order and length, on a pairing start or credential response. */
export declare function checkUserScopeEcho(requested: readonly OwnerAction[], echoed: unknown): UserResult<Record<never, never>>;
/** Accept a scoped issuance or approved pairing response only after verifying its echoed scope. */
export declare function acceptScopedUserDelegate(requested: readonly OwnerAction[], response: unknown): UserResult<{
    delegate: ScopedUserDelegate;
}>;
interface UserTarget {
    baseUrl: string;
    onBehalfOf?: OnBehalfOf;
    fetch?: typeof globalThis.fetch;
}
export type UserClientOptions = UserTarget & ({
    controlKey: string;
    delegate: string;
} | {
    controlKey?: never;
    delegate: ScopedUserDelegate;
});
export interface PageOptions {
    before?: number;
    limit?: number;
    chars?: number;
}
export interface PromptOptions {
    mode: 'steer' | 'queue';
    text: string;
    requestId?: string;
}
export interface StopOptions {
    requestId?: string;
}
export interface DecisionOptions {
    id: string;
    teamId?: string;
    how: string;
    option?: string;
    note?: string;
}
/** #903 S1: a team builder request on one node: the builder session, a scene label, the request text and an optional plan id. */
export interface BuilderRequestOptions {
    builder: string;
    scene: string;
    text: string;
    plan?: string;
}
/** #903 S1: an answer to a builder's question on an existing request thread. */
export interface BuilderAnswerOptions {
    id: string;
    text: string;
}
/** #903: a review of one awaiting blueprint, bound to the full sha256 the reviewer read. A review is not an approval. */
export interface BuilderReviewOptions {
    blueprint: string;
    sha256: string;
    verdict: 'pass' | 'changes' | 'reject';
    notes?: string;
}
/** #903: withdraw an awaiting blueprint. A delegate can only withdraw a blueprint its own request produced. */
export interface BuilderWithdrawOptions {
    blueprint: string;
    reason?: string;
}
export type BuilderReviewResult = {
    review: Record<string, unknown>;
    blueprint: {
        id: string;
        state: string;
        sha256: string;
    };
    p0Card?: Record<string, unknown>;
};
export type BuilderWithdrawResult = {
    id: string;
    state: string;
    reason?: string;
};
export type UserPromptResult = {
    id: string;
    mode: 'steer' | 'queue';
    delivered: 'steered' | 'queued';
    request_id?: string;
    replayed?: true;
};
export type UserStopResult = {
    id: string;
    stopped: boolean;
    replayed?: true;
};
/** Create a request-only client. Credentials stay in memory and response content is returned directly to the caller. */
export declare function createUserClient(options: UserClientOptions): {
    builder: {
        inventory: () => Promise<UserResult<Record<string, unknown>>>;
        builders: () => Promise<UserResult<{
            builders: readonly Record<string, unknown>[];
        }>>;
        thread: (id: string) => Promise<UserResult<{
            thread: Record<string, unknown>;
        }>>;
        blueprint: (id: string) => Promise<UserResult<{
            blueprint: Record<string, unknown>;
        }>>;
        plan: (id: string) => Promise<UserResult<{
            plan: Record<string, unknown>;
        }>>;
        request: ({ builder: target, scene, text, plan }: BuilderRequestOptions) => Promise<UserResult<{
            id: string;
            builder: string;
            scene: string;
            plan?: string;
            delivered: true;
            at: string;
        }>>;
        answer: ({ id, text }: BuilderAnswerOptions) => Promise<UserResult<{
            id: string;
            builder: string;
            delivered: true;
            at: string;
        }>>;
        review: ({ blueprint, sha256, verdict, notes }: BuilderReviewOptions) => Promise<UserResult<BuilderReviewResult>>;
        withdraw: ({ blueprint, reason }: BuilderWithdrawOptions) => Promise<UserResult<BuilderWithdrawResult>>;
    };
    sessions: ({ team }?: {
        team?: string;
    }) => Promise<UserResult<{
        machine?: Machine;
        sessions: readonly UserSessionRow[];
        count: number;
        truncated: boolean;
    }>>;
    read: (id: string, page?: PageOptions) => Promise<UserResult<TranscriptPage & {
        id: string;
    }>>;
    prompt: (id: string, { mode, text, requestId }: PromptOptions) => Promise<UserResult<UserPromptResult>>;
    stop: (id: string, { requestId }?: StopOptions) => Promise<UserResult<UserStopResult>>;
    team: (teamId?: string, query?: StateQuery) => Promise<UserResult<Record<string, unknown>>>;
    teams: () => Promise<UserResult<{
        teams: readonly Record<string, unknown>[];
    }>>;
    decisions: () => Promise<UserResult<{
        decisions: readonly Record<string, unknown>[];
    }>>;
    decide: (decision: DecisionOptions) => Promise<UserResult<Record<string, unknown>>>;
};
export type UserClient = ReturnType<typeof createUserClient>;
/** One node of a plan roll-up: the label you give it and the client made for it with that node's own delegate. */
export interface BuilderPlanSource {
    home: string;
    client: Pick<UserClient, 'builder'>;
}
export interface BuilderPlanBlueprint {
    id: string;
    state: string;
    sha256: string;
    summary: string;
    at: string;
    review: {
        verdict: string;
        stale: boolean;
    } | null;
    valid: boolean;
    thread: string | null;
    card?: {
        card: string;
        state: string;
    };
}
/** A request thread of the plan; only a node that serves the plan view reports these. */
export interface BuilderPlanThread {
    id: string;
    builder: string;
    scene: string;
    createdAt: string;
    updatedAt: string;
    turns: number;
    blueprints: string[];
    awaitingDraft: boolean;
}
export type BuilderPlanNode = {
    home: string;
    ok: false;
    code: string;
    error: string;
    next?: string;
} | {
    home: string;
    ok: true;
    source: 'plan-view' | 'inventory-fallback';
    scanned: number;
    held: number | null;
    truncated: boolean;
    blueprints: BuilderPlanBlueprint[];
    threads: BuilderPlanThread[];
    unreadable: {
        id: string;
        code: string;
        error: string;
        next?: string;
    }[];
};
/** `ok` is true only when every node answered, every listed blueprint was read and no older node held more than it listed. */
export interface BuilderPlanReport {
    ok: boolean;
    plan: string;
    notice: string;
    nodes: BuilderPlanNode[];
    summary: {
        nodes: number;
        answered: number;
        failed: number;
        blueprints: number;
        threads: number;
        awaitingDraft: number;
        byState: Record<string, number>;
    };
}
/**
 * #903: a read-only roll-up, per node, of the blueprints and request threads that belong to one plan. Each node is read
 * through its own client only; nothing is written and no credential or consent goes from one node to another. A node that
 * serves the plan view answers in one read, with no inventory cap and with the requests that have no blueprint yet. Only a
 * node that refuses that view (`code: 'view'`) is read the older way, where a node holding more than it lists is marked
 * `truncated`; any other refusal is that node's own failed row.
 */
export declare function collectBuilderPlan(sources: readonly BuilderPlanSource[], planId: string): Promise<BuilderPlanReport | UserFailure>;
