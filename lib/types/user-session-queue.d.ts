import type { KeptWord } from './kept-words.ts';
import { sourceShown, type EventsAsked, type Waiting } from './session-events-page.ts';
import { type PromptIdempotency } from './user-sessions.ts';
import { type OnBehalfOf, type OwnerAction } from './superagent/host/owner-delegate-scope.ts';
/** Maximum characters returned for non-owner queued message previews on `GET /__dsh_a2a/user/session`. */
export declare const QUEUED_OTHER_CHARS_MAX = 300;
export interface QueuedWords {
    /** Names them for taking them back. */
    readonly key: string;
    /** `next`: they begin a turn of their own. `now`: they go into the turn under way, or along with the next one that begins. */
    readonly when: 'next' | 'now';
    /** As the session will read them, with the line that says where they come from. */
    readonly text: string;
    /** The text is longer. */
    readonly cut?: true;
    /** Whose they are, as on a page of events. */
    readonly source?: ReturnType<typeof sourceShown>;
    /** When they were put there. Not known of a session that is not loaded. */
    readonly at?: number;
    /** The ticket of a superagent team they are about, or the request its router is to decide on. The team counts on the session to have them: they are not taken back alone. */
    readonly ticket?: string;
}
/** The text of a message, as a person is shown it: of a picture or a file only that there is one. */
export declare const shownText: ({ content }: Readonly<Record<string, unknown>>) => string;
/** The key of what is kept for a session that sleeps: a message has a number of its own, a line does not. Two lines that say the same have the same key. */
export declare const keptKey: (word: KeptWord) => string;
export interface QueueDeps {
    /** The session, when it is loaded. */
    agent(id: string): unknown;
    joined(id: string): boolean;
    /** What waits for one that is not loaded: in its log, by the host's list, and what is kept for it since. */
    stored(id: string): {
        readonly nextTurn: unknown;
        readonly nextStep: unknown;
    };
    kept(id: string): readonly KeptWord[];
    /** Take one of these back. @returns false when it does not wait any more. */
    takeBack(id: string, words: QueuedWords): Promise<boolean>;
    /** Record that an owner saying kept for a sleeping session was recalled (never stores text or hash). */
    noteRecalled?(id: string, said: string, delegateId: string | null): void;
    /** Whether an owner saying kept for a sleeping session was already recalled by this delegate. */
    wasRecalled?(id: string, said: string, delegateId: string | null): boolean;
}
/** What waits for a session of this host, in the order it will have it. Undefined when the host does not show it. */
export declare function wordsFor(deps: Pick<QueueDeps, 'agent' | 'stored' | 'kept'>, id: string): readonly QueuedWords[] | undefined;
interface Answer {
    readonly status: number;
    readonly response: Record<string, unknown>;
}
/** The list, or why there is none. */
export declare function ownerQueue(deps: QueueDeps, id: string): Answer & {
    readonly items?: readonly QueuedWords[];
};
/** Who takes words back, and which. */
export interface TakeBack {
    readonly id: unknown;
    readonly key: unknown;
    readonly requestId: string | undefined;
    readonly auditRequestId: string;
    readonly delegateId: string | null;
    readonly onBehalfOf: OnBehalfOf | undefined;
}
/**
 * Take words back. The audit line is written before they are.
 * @param commit - writes an audit line; false when it could not.
 */
export declare function takeOwnerWordsBack(deps: QueueDeps, idem: PromptIdempotency, asked: TakeBack, commit: (fields: Readonly<Record<string, unknown>>) => boolean): Promise<Answer>;
/** What waits for this DSH session that it has not read yet, in read order: owner rows keep `text`, `at`, `request_id`, `said` (+ `cut`) unchanged; non-owner rows carry `from` + `text` (first 300 chars, no `said`). */
export declare function ownerQueued(deps: Pick<QueueDeps, 'agent' | 'stored' | 'kept'>, id: string, asked?: Pick<EventsAsked, 'chars'>): readonly Waiting[] | undefined;
export interface RecallAsked {
    readonly id: unknown;
    readonly said: unknown;
    readonly speaker: unknown;
    readonly requestId: string | undefined;
    readonly auditRequestId: string;
    readonly delegate: {
        readonly id: string | null;
        readonly name: string;
    };
    readonly scope?: readonly OwnerAction[];
    readonly onBehalfOf: OnBehalfOf | undefined;
    readonly archived?: (id: string) => boolean;
    readonly logPath?: (id: string) => string | undefined;
}
/**
 * Recall one queued owner message on this DSH host by its `said` (`request_id` when sent).
 * Reuses `deps.takeBack`; strictly enforces owner-only voice (`session.owner-voice`, no deputy `via`) and matching delegate,
 * never logs message text or content hash, and guarantees that `recalled: true` means the message will never be read.
 * Re-sending a recall for an already-canceled `said` (including after host restart or double-click) returns `{ recalled: true, replayed: true }`
 * directly from the session's durable `canceled` log record without a separate request_id table.
 */
export declare function recallOwnerWords(deps: QueueDeps, _idem: PromptIdempotency, asked: RecallAsked, commit: (fields: Readonly<Record<string, unknown>>) => boolean): Promise<Answer>;
export {};
