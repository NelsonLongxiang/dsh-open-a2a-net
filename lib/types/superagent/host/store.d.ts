import type { ReplyRetry } from './reply-backoff.ts';
import { StoreMeter } from './store-meter.ts';
import { type Decision, type OutboundMessage, type ReplyStatus, type Repositories, type Thread, type Ticket, type Trigger, type TriggerDisposition } from '../upstream/dsh-superagent/src/core/index.ts';
/** One queued Channel message and what became of it. */
export interface StoredMessage {
    readonly message: OutboundMessage;
    status: ReplyStatus;
    readonly queuedAt: string;
    sentAt?: string;
    droppedAt?: string;
    reason?: string;
    retry?: ReplyRetry;
}
export declare class JsonRepositories implements Repositories {
    private readonly path;
    /** #1164: counts and timings of this store's clones, saves and writes; nothing here decides anything from them. */
    readonly meter: StoreMeter;
    private readonly clone;
    /** Bit `i`: the unit of work under way changed map `i`. */
    private dirty;
    private triggerRows;
    private dispositionRows;
    private threadRows;
    /** #1270: ticket ids left out of Thread reads for the length of one intake; saves keep their subscriptions. */
    private hidden;
    private ticketRows;
    private decisionRows;
    private outboxRows;
    private depth;
    private mutations;
    private readonly rollbackStack;
    /** Why the file could not be loaded; the store then refuses every write rather than overwrite what it could not read. */
    readonly loadError: string | undefined;
    /** @param path - the JSON document; '' keeps the store in memory (tests). */
    constructor(path: string);
    /** Measure the committed history file using metadata only. Missing files have no persisted bytes. */
    historyFileBytes(): number;
    private maps;
    private load;
    private persist;
    private markMutated;
    /** One row saved: marked, cloned and compared with what was stored (#1164: the count only; it is stored either way). */
    private put;
    /** A unit of work: rolled back in memory when it throws, written to disk once the outermost one succeeds and mutated state (#1164). */
    atomic<T>(work: () => T): T;
    readonly triggers: {
        get: (id: string) => Trigger | undefined;
        save: (trigger: Trigger) => void;
        disposition: (id: string) => TriggerDisposition | undefined;
        saveDisposition: (id: string, value: TriggerDisposition) => void;
        /** Zero-clone A2A non-human task id lookup for hot receipt passes (#990). */
        a2aTaskOf: (id: string) => string | undefined;
        /** Zero-clone trigger source lookup for hot receipt passes (#1164). */
        sourceOf: (id: string) => string | undefined;
        /** Zero-clone trigger timestamp lookup for hot receipt horizon checks (#990). */
        atOf: (id: string) => string | undefined;
        /** Zero-clone lookup for hot receipt passes: whether a trigger is a split's part request, the host's copy of a request (#1515). */
        isSplitPart: (id: string) => boolean;
    };
    /** #1270: run `work` with these tickets absent from every Thread it reads; what they subscribe to is unchanged. */
    withoutSubscribers<T>(ticketIds: ReadonlySet<string>, work: () => T): T;
    readonly threads: {
        get: (key: string) => Thread | undefined;
        save: (thread: Thread) => void;
        list: () => Thread[];
        /** Filter before cloning so hot callers never deep-clone idle historical threads (#990). */
        where: (predicate: (thread: Readonly<Thread>) => boolean) => Thread[];
        active: () => Thread[];
    };
    readonly tickets: {
        get: (id: string) => Ticket | undefined;
        save: (ticket: Ticket) => void;
        /** Newest first, as upstream's stores order them. */
        list: () => Ticket[];
        /** Newest-first filtered clones, optionally capped at `limit`, filtering before `structuredClone` (#990). */
        where: (predicate: (ticket: Readonly<Ticket>) => boolean, limit?: number) => Ticket[];
        /** Read-only newest-first id collection without cloning stored ticket payloads (#1164). */
        idsWhere: (predicate: (ticket: Readonly<Ticket>) => boolean) => string[];
        /** Zero-clone newest-first visit (#1164): the callback must not mutate the handed object — use forEachCloned for that. */
        forEach: (visit: (ticket: Readonly<Ticket>) => void) => void;
        /** Cloned variant of forEach for callers that need isolation: each visit gets an independent copy (#1169 follow-up, defect 1). */
        forEachCloned: (visit: (ticket: Readonly<Ticket>) => void) => void;
        /** Newest-first bounded slice: clones at most `limit` newest tickets without cloning older history (#990). */
        recent: (limit: number) => Ticket[];
        open: () => Ticket[];
        active: () => Ticket[];
        /** Read-only newest-first id lookup without cloning stored ticket payloads (#990). */
        findNewestId: (predicate: (ticket: Readonly<Ticket>) => boolean) => string | undefined;
        /** Read-only count without cloning every stored ticket payload. */
        countWhere: (predicate: (ticket: Readonly<Ticket>) => boolean) => number;
        /** Read-only existence check without cloning stored ticket payloads (#990). */
        some: (predicate: (ticket: Readonly<Ticket>) => boolean) => boolean;
    };
    readonly decisions: {
        get: (id: string) => Decision | undefined;
        save: (decision: Decision) => void;
        byThread: (key: string) => Decision[];
        /** Filter before cloning so hot receipt scans never deep-clone historical decisions (#990). */
        where: (predicate: (decision: Readonly<Decision>) => boolean) => Decision[];
        list: () => Decision[];
    };
    /**
     * #990: the rows a retention plan reads, as they are (not cloned). Read-only: a caller must not mutate them.
     */
    retentionInput(): import('./state-retention.ts').RetentionInput;
    /** #990: remove what a retention plan names, in one unit of work (one write, rolled back whole on failure). A trigger's disposition goes with it. */
    prune(plan: import('./state-retention.ts').RetentionPlan): void;
    /** The Outbox's rows (not part of the engine's Repositories port). */
    readonly messages: {
        get: (id: string) => StoredMessage | undefined;
        has: (id: string) => boolean;
        save: (row: StoredMessage) => void;
        list: () => StoredMessage[];
        /** Filter before cloning so outbox flushes never deep-clone historical sent/dropped rows (#990). */
        where: (predicate: (row: Readonly<StoredMessage>) => boolean) => StoredMessage[];
        pending: () => StoredMessage[];
        /** Read-only existence check without cloning stored outbox rows (#990). */
        some: (predicate: (row: Readonly<StoredMessage>) => boolean) => boolean;
    };
}
