import type { AskedQuestion, OwnerMatter } from './machine-reports.ts';
import { type SessionEventSource } from './session-events.ts';
/** What DSH says with either event, as far as it is read here. */
export interface Asking {
    readonly agent?: {
        readonly id?: unknown;
        readonly session?: SessionEventSource;
    };
    signal?: AbortSignal;
    /** Questions, or a plan to look through, with the tool call they came by when DSH names it. */
    readonly questions?: ReadonlyArray<{
        readonly id?: unknown;
        readonly question?: unknown;
        readonly header?: unknown;
        readonly detail?: unknown;
        readonly options?: ReadonlyArray<{
            readonly label?: unknown;
            readonly description?: unknown;
        }>;
        readonly multiSelect?: unknown;
        readonly cut?: unknown;
        readonly intent?: {
            readonly kind?: unknown;
            readonly callId?: unknown;
        };
    }>;
    readonly wait?: {
        readonly callId?: unknown;
    };
    /** Leave for a tool: which, by which call, and what for. */
    readonly toolName?: unknown;
    readonly callId?: unknown;
    readonly reason?: unknown;
}
export interface Answered {
    readonly id: string;
    readonly selected: readonly string[];
    readonly custom?: string;
}
export type PtcLimits = {
    readonly defaultMs: number;
    readonly maxMs: number;
};
/** Format question texts onto one line of at most 500 Unicode code points. */
export declare function questionLine(questions: ReadonlyArray<{
    readonly question?: unknown;
}>): string;
/** Rebuild answerable questions field-by-field with per-field caps (option labels are never cut). */
export declare function questionsFrom(raw: Asking['questions']): readonly AskedQuestion[] | undefined;
/** Deadline of an `ask_user_question` inside `run_code`: `tool/call.time + min(timeoutMs ?? defaultMs, maxMs)`. */
export declare function runCodeUntil(session: SessionEventSource | undefined, limits: PtcLimits | undefined): number | undefined;
export declare class OwnerAsks {
    private readonly limits;
    private readonly open;
    constructor(limits?: () => PtcLimits | undefined);
    /** What a session asks now, in the order it asked. */
    of(id: string): readonly OwnerMatter[];
    /** Answers what waits under this key. False: it no longer does. */
    answer(id: string, key: string, answers: readonly Answered[]): boolean;
    /** Stands before all who may answer: what is asked is kept until one of them or {@link answer} has answered it, or it is taken back. */
    during<T>(asking: Asking, answer: () => Promise<T>): Promise<T>;
}
