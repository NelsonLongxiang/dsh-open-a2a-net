export interface SplitRecord {
    readonly children: readonly string[];
    readonly asked: string;
    readonly at: string;
    failed?: true;
}
interface SplitCleanup {
    parent: string;
    children: string[];
    triggers: string[];
    error: string;
    released?: true;
}
export declare class SplitBook {
    private readonly path;
    private parents;
    private cleanups;
    private childOf;
    /** Requests being split right now: their ticket must not launch on a member. */
    private readonly splitting;
    constructor(path: string);
    private index;
    private save;
    beginFor(triggerId: string): void;
    endFor(triggerId: string): void;
    isSplitting(triggerId: string): boolean;
    record(parent: string, children: readonly string[], asked: string, at: string): void;
    markFailed(parent: string): void;
    /** Failed attempts retain a journal, separate from successful splits; they never settle a parent as a partial result. */
    cleanupFor(triggerId: string): Readonly<SplitCleanup> | undefined;
    cleanup(parent: string, triggerId: string, children: readonly string[], triggers: readonly string[], error: string): void;
    cleanupReleased(triggerId: string): void;
    cleanupHeld(ticketId: string, triggerId: string): boolean;
    cleanupTrigger(triggerId: string): boolean;
    isParent(ticketId: string): boolean;
    parentOf(ticketId: string): string | undefined;
    children(parent: string): readonly string[];
    failed(parent: string): boolean;
    parentIds(): string[];
    /**
     * #1505: the tickets this book still needs from the team state, so retention keeps them whatever their age: the parts of
     * a split whose parent is still there (`kept`: the parent settles from them, and what is sent and integrated for it after
     * it ends reads them), and the parts of a cleanup not released yet, while its parent is still there too (a repeat of the
     * split call stops and checks each one, #1008). They go with the parent: a part can name the request (it copies the request's
     * channel, and a workbench request's channel carries the request's own id), so holding the parts for the request would hold
     * both for good. A repeat after they left settles the
     * cleanup all the same (`abandonParts`, #1510), and one nothing reaches any more is settled by the host ({@link unreachable}).
     */
    needed(kept: (ticketId: string) => boolean): Set<string>;
    /**
     * #1510: the cleanups not released yet that nothing reaches any more: their parent, their parts and their request have all
     * left the live store, so no repeat of the split call finds them (it needs the request). The host ignores their part
     * requests still waiting and releases them; the prune that follows takes them.
     */
    unreachable(keepTicketIds: ReadonlySet<string>, liveTrigger: (triggerId: string) => boolean): Array<readonly [string, Readonly<SplitCleanup>]>;
    /**
     * Review of #1539 (S1): the cleanups already released. A host before #1526 could queue one of their part requests again
     * (a person re-evaluated it, or the owner took its `sender` card); the host decides such a request again on each pass.
     */
    released(): Array<readonly [string, Readonly<SplitCleanup>]>;
    /** #990 P4: diagnostic sizes of in-memory split journal structures. */
    sizes(): {
        readonly parents: number;
        readonly cleanups: number;
        readonly childOf: number;
    };
    /**
     * #990 P4: prune split records whose parent and children have all left the live store
     * (e.g. archived by state retention), and prune released cleanup journals whose parent and
     * children are likewise gone, and whose trigger is too: a released journal is what answers a
     * repeat of its split call (#1008). Fail-closed: unreleased cleanups and any split with at least
     * one live ticket are never dropped (the host first releases a cleanup nothing reaches, #1510), nor is
     * a released journal one of whose part requests still waits (review of #1539, S1). `waiting` says
     * which do; it has no default, so each caller states it (review of #1547, N2).
     */
    prune(keepTicketIds: ReadonlySet<string>, liveTrigger: (triggerId: string) => boolean, waiting: (triggerId: string) => boolean): {
        readonly parentsRemoved: number;
        readonly cleanupsRemoved: number;
    };
}
export {};
