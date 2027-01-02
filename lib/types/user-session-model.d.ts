/**
 * The models a session can run on, and the owner's choice of one (#951 v3).
 * @module @nelsonlongxiang/dsh-open-a2a-net/user-session-model
 */
import type { OnBehalfOf } from './superagent/host/owner-delegate-scope.ts';
import type { ModelChoice } from './user-session-reset.ts';
import type { PromptIdempotency } from './user-sessions.ts';
/** A model of the list. One flat list, whatever harness the session is of. */
export interface ModelRow {
    /** Whose model it is, where the harness has models of several. */
    readonly provider?: string;
    readonly id: string;
    readonly name: string;
    readonly note?: string;
    /** How hard it can be told to think; empty when that cannot be said to it, left out when it is known only once the model is chosen. */
    readonly efforts?: ReadonlyArray<{
        readonly id: string;
        readonly name: string;
    }>;
    /** What it does when nothing is chosen. */
    readonly defaultEffort?: string;
}
/** The model of a session by its id in the list, with what that stands for by now where it is another (`name`). */
export interface ModelNow {
    readonly provider?: string;
    readonly model: string;
    readonly name?: string;
    readonly effort?: string;
}
/** DSH's services for this; each is left out where a host has none. */
export interface HostModels {
    catalog?(): Promise<unknown>;
    /** Checks the choice and records it, beside no other change of the session. It counts from the next step on, in the middle of a turn too: a request that is just being tried again stays with the model it began with. */
    select?(choice: {
        sessionId: string;
        provider: string;
        model: string;
        reasoningEffort?: string;
    }): Promise<unknown>;
}
/** @param get - reads one of the host's services. From 0.3.0 on its list of models is a service of its own. */
export declare function hostModels(get: (name: string) => unknown): HostModels;
/** The host's catalogue as one list. Providers that could not be asked are named; why not is in their own words, which may hold an address or a key: it stays here. */
export declare function modelRows(catalog: unknown): {
    readonly models: readonly ModelRow[];
    readonly unlisted?: readonly string[];
};
/** What DSH has recorded for a session. */
export declare const modelNow: (choice: ModelChoice | null | undefined) => ModelNow | undefined;
/** What another machine says of the model of a session, built anew from the known fields; undefined when it is none. */
export declare function readModelNow(value: unknown): ModelNow | undefined;
/** And of those it can have: at most 200, without the rows that are none. */
export declare function readModels(value: unknown): readonly ModelRow[];
interface Answer {
    readonly status: number;
    readonly response: Record<string, unknown>;
}
/**
 * The models a session can run on, and the one it has.
 * @param now - the one it has at this moment.
 */
export declare function ownerModels(host: HostModels, id: string, now: () => Promise<ModelNow | undefined>): Promise<Answer>;
/** The choice in the body of a request, or why it is none. */
export declare function choiceIn({ provider, model, effort }: Readonly<Record<string, unknown>>): ModelChoice | Answer;
/** Who chooses, and what. */
export interface ModelAsked {
    readonly id: string;
    readonly choice: ModelChoice;
    readonly requestId: string | undefined;
    readonly auditRequestId: string;
    readonly delegateId: string | null;
    readonly onBehalfOf: OnBehalfOf | undefined;
}
/** The loaded session the choice is for. */
export interface ModelSeat {
    /** The model it has at this moment. */
    now(): ModelNow | undefined;
    /** Whether it is still the one it was: not unloaded, nor loaded anew, nor in a reset, which gives back the model it had at the beginning. */
    same(): boolean;
    /** Writes an audit line; false when it could not. */
    commit(fields: Readonly<Record<string, unknown>>): boolean;
    warn(message: string): void;
}
/** Give a loaded session another model. The audit line, with what it had before, is written first. */
export declare function chooseModel(host: HostModels, idem: PromptIdempotency, asked: ModelAsked, seat: ModelSeat): Promise<Answer>;
export {};
