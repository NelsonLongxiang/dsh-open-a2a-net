/**
 * Node self-update (docs/design/node-identity.md §6; slice N4): the
 * `node_update_self` tool a session carrying a node may call to write ONE
 * section of its node's mutable layer, and the human review queue.
 *
 * - Only bound sessions get the tool (it is registered with the node's
 *   sections at mount). Its parameters cannot name, role, team or touch the
 *   core layer: one of the four mutable sections, text, reason, CAS sha.
 * - Session-level taint (§6, H2; owner ruling 2026-11-03 「会话级污染」, which
 *   reads §9's `via != host-face` as "this session has received input from
 *   outside this host"): once a session has, every self-update it makes is
 *   parked in the review queue, where a human approves or rejects it through
 *   the apiKey-gated nodes face. Either of two signals taints:
 *   1. the host marks the session when it DELIVERS remote content into it
 *      (every relay steer and the queue-mode nudge — {@link SessionTaint});
 *      the mark is persisted and never cleared;
 *   2. a scan of the session's whole event log (fail-closed backstop): an
 *      `a2a-relay` message that is not a host-built node reminder, a `user`
 *      message whose controller rpcId starts with `a2a-` (this plugin's
 *      nudge), or any source kind not known here. Context the agent loop
 *      injects (runtime/time/skill/tool-job notices…) is neutral.
 *   3. this plugin's own A2A tools that hand the model peer-originated text
 *      (any route answer — a reply or an error —, inbound task briefs, peer
 *      card rows — {@link toolTaint}) mark the calling session when they return.
 *   Messages that carry ANOTHER session's text (a subagent's closing message,
 *   a peer agent's message, a referenced transcript) take that session's
 *   taint, so a subagent that talked to a peer cannot launder its reply.
 *   Only remote EVIDENCE is persisted (a relay, a nudge, a tainted other
 *   session, an A2A tool read); an unknown source, an unknown sender or a log
 *   with no person's input refuses this one call (fail-closed) without
 *   marking, so a host feature this module does not know yet never taints a
 *   session forever.
 *   The boundary, stated honestly: remote text the model reads through
 *   general tools (a fetched page, an issue body) is not a delivery and does
 *   not taint; nor can a `kind:'user'` prompt another plugin submits through
 *   the session controller be told apart from a person (only this plugin's
 *   nudge, rpcId `a2a-*`, and a prompt carrying `scheduled`,
 *   {@link isScheduledPrompt}, are recognised).
 * - Daily cap: at most {@link SELF_UPDATE_DAILY_MAX} node writes per node
 *   per UTC day; beyond that the call is refused (not queued).
 * - Each write freezes a full mutable version through the store (quota,
 *   CAS, max+1), attributed `by: node:<session>`, `via: node-tool`; the
 *   session's frozen prompt does not change — the write is echoed in a live
 *   runtime context instead (§5).
 * @module @nelsonlongxiang/dsh-open-a2a-net/node-self
 */
import { type NodeResult, type NodeStore, type PromptVersion } from './node-store.ts';
import type { IndexedEvents } from './session-events.ts';
export declare const SELF_UPDATE_DAILY_MAX = 8;
/** Queued writes awaiting a human, across all nodes. */
export declare const REVIEW_QUEUE_MAX = 64;
/** Queued writes per node: a tainted session cannot crowd out every other node's items. */
export declare const REVIEW_PER_NODE_MAX = 8;
/**
 * Messages the harness or agent loop injects on its own: they neither prove a person nor carry a
 * delivery, so they neither count as input nor taint (projections of state already on this host).
 */
export declare const NEUTRAL_SOURCES: ReadonlySet<string>;
/** A `kind: 'user'` message a plugin put in on a timer or an event (it says so in `scheduled`): not a person's input. */
export declare function isScheduledPrompt(source: unknown): boolean;
/** Structural read-only interface for the durable ActionJournal (#909 §2.3 B1). */
export interface ActionJournalReader {
    lookup(sessionChain: readonly string[], query: {
        readonly executionId?: string;
        readonly callId?: string;
        readonly rootCallId?: string;
        readonly parentCallId?: string;
        readonly subCallId?: string;
    }): {
        readonly status: 'found' | 'missing' | 'ambiguous' | 'corrupt';
        readonly started?: {
            readonly kind: string;
            readonly capabilityId?: string;
            readonly legacyName?: string;
        };
        readonly final?: {
            readonly phase: string;
            readonly ok?: boolean;
            readonly peerContent?: boolean;
            readonly outboundBody?: boolean;
        };
    };
}
/** What the log scan may ask about OTHER sessions. */
export interface SessionLookups {
    /** Whether that session is marked tainted. */
    readonly tainted: (session: string) => boolean;
    /** Whether that id is a session of this host the plugin knows (a live or joined root). */
    readonly local: (session: string) => boolean;
    /** #909 S4a (B1): optional durable ActionJournal for verifying `a2a` root calls across native/PTC/fork histories. */
    readonly journal?: ActionJournalReader;
    /** Ordered session chain `[currentSession, ...forkAncestors]` searched in `journal`. */
    readonly sessionChain?: readonly string[];
}
/** Host-only marker routeTrunk puts on a route result it built from this host alone (a symbol: no peer JSON can carry it). */
export declare const LOCAL_ROUTE: unique symbol;
/** Mark a route result as built on this host alone (host refusals, host-built delivery notes, a clean local session's reply). */
export declare function localRoute<T extends object>(value: T): T;
/**
 * A route's result as a tool hands it to the model, and whether this host alone built it. The marks this plugin's own code reads
 * on such a result are symbols. DSH refuses a tool's whole answer for one of those (or for an undefined value), and a message that
 * was delivered would read as an error.
 */
export declare function routeAnswer<T extends object>(value: T): {
    readonly local: boolean;
    readonly result: T;
};
/**
 * gh#198 (owner ruling 2026-11-03 「按建议判据做」): whether one of this plugin's A2A tools just handed the
 * model content that came from outside this host — a route that reached (or tried) a peer, inbound task
 * rows, a directory row that is not this host's, a status/probe that names peers. A result built from
 * this host's own facts alone is not remote. `a2a_route` reads the host-written `peer_content` flag the
 * tool sets last (so a peer reply cannot set it); anything else defaults to remote.
 */
export declare function peerContentOf(name: string, value: unknown): boolean;
/**
 * The via to mark the calling session with after one of the A2A tools returned, or '' when its result
 * carries nothing from outside this host ({@link peerContentOf}).
 */
export declare function toolTaint(name: string, value: unknown): string;
/** The `tool/result` meta the A2A tools persist, so the log backstop reads the same verdict ({@link sessionSource}). */
export declare const peerContentMeta: (name: string) => (_args: unknown, value: unknown) => {
    a2aPeerContent: boolean;
};
/**
 * The event-log backstop of the session taint: whether ANY input in the session's log came from
 * outside this host. A node reminder is local only when the HOST built it (`nodeReminder: true` on an
 * `a2a-relay` source — remote deliveries are relayed by this host with a fixed source shape, so a
 * remote caller cannot set that field). A session with no person's input at all is not local either.
 */
export declare function sessionSource(events: IndexedEvents, others?: SessionLookups): {
    local: true;
} | {
    local: false;
    via: string;
    evidence: boolean;
};
/** Sessions remembered as tainted; the oldest beyond this are forgotten (a forgotten one re-taints from its log or next delivery). */
export declare const TAINT_CAP = 4096;
/**
 * The persisted half of the session taint (`node-taint.json`): the host marks a session the moment it
 * delivers remote content into it, and the mark is never cleared. A file that does not parse is kept
 * in place and read-only, and then EVERY session reads as tainted (fail-closed).
 */
export declare class SessionTaint {
    private readonly root;
    private readonly now;
    private rows;
    /** #881 v2: sessions that received another team's outbound result body: never paraphrased or served to peers. */
    private restrictedRows;
    private readOnlyReason;
    constructor(root: string, now?: () => string);
    private get file();
    private restore;
    /** Write the given state; true only when it is on disk. */
    private persist;
    /** Whether a session received an outbound result body (#881 v2). Fail-closed while the file is unreadable. */
    isRestricted(session: string): boolean;
    /**
     * #881 v2: mark a session restricted (and tainted) before a body is delivered into it. True only when the mark is on disk:
     * a mark that cannot be written blocks the delivery instead of holding in memory alone.
     */
    markRestricted(session: string): boolean;
    get readOnly(): string;
    /** Why a session is tainted ('' = it is not). Fail-closed while the file is unreadable. */
    of(session: string): string;
    /** Mark a session (idempotent). Never throws; a mark that cannot be written still holds in memory. */
    mark(session: string, via: string): void;
}
export interface ReviewItem {
    readonly id: string;
    readonly node: string;
    readonly section: string;
    readonly text: string;
    readonly reason: string;
    readonly expected_sha256: string;
    readonly session: string;
    /** Why it was parked: the remote source kind of the turn. */
    readonly via: string;
    readonly at: string;
}
/** The human review queue for remote-turn self-updates (`node-review.json`; corrupt = kept in place, read-only). */
export declare class NodeReviewQueue {
    private readonly root;
    private readonly now;
    private items;
    private readOnlyReason;
    constructor(root: string, now?: () => string);
    private get file();
    private restore;
    private commit;
    get readOnly(): string;
    list(node?: string): readonly ReviewItem[];
    get(id: string): ReviewItem | undefined;
    /**
     * Queue one write. A newer proposal for the same node, section and session REPLACES the older one
     * (the human reviews the latest wish, not a backlog of drafts); the text must fit the section quota;
     * each node holds at most {@link REVIEW_PER_NODE_MAX} items and the queue {@link REVIEW_QUEUE_MAX}.
     */
    add(input: Omit<ReviewItem, 'id' | 'at'>): NodeResult<ReviewItem>;
    remove(id: string): NodeResult<true>;
    /** A node archived: its pending items go with it. */
    dropNode(node: string): void;
}
/** Node writes (`by: node:…`) frozen for `node` on the UTC day of `now`. */
export declare function nodeWritesToday(store: NodeStore, node: string, now: string): number;
export interface SelfUpdateDeps {
    readonly store: NodeStore;
    readonly queue: NodeReviewQueue;
    /** The persisted session taint (marked at remote deliveries). */
    readonly taint: SessionTaint;
    /** The calling session's event log (the taint's fail-closed backstop). */
    readonly events: (agent: unknown) => IndexedEvents;
    /** Whether an id is a session of this host the plugin knows (for messages naming another session). */
    readonly localSession?: (session: string) => boolean;
    /** #909 S4a (B1): optional durable ActionJournal for verifying `a2a` root calls across native/PTC/fork histories. */
    readonly journal?: ActionJournalReader;
    /** Ordered session chain `[currentSession, ...forkAncestors]` for ActionJournal fork lookups. */
    readonly sessionChain?: (agent: unknown, session: string) => readonly string[];
    readonly now?: () => string;
    /** A write went through (the binder echoes it in the session's live context). */
    readonly onWritten: (session: string, version: PromptVersion, section: string) => void;
}
export type SelfUpdateResult = {
    ok: true;
    version: number;
    sha256: string;
} | {
    ok: false;
    error: string;
    next?: string;
    queued?: string;
    code?: string;
    current_sha256?: string;
};
/** One self-update call, decided. Pure over its deps (the tool below only adapts it). */
export declare function selfUpdate(d: SelfUpdateDeps, node: string, session: string, agent: unknown, args: Record<string, unknown>): SelfUpdateResult;
/** The tool registered on a bound session's own scope. */
export declare function selfUpdateTool(d: SelfUpdateDeps, node: string, session: string): import("@deepseek-ai/dsh-tools").ToolDefinition;
