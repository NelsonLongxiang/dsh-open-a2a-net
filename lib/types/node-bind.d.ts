/**
 * Session ↔ node binding (docs/design/node-identity.md, slices N2+N3).
 *
 * - A binding ties one JOINED session to one node (§3): a session carries
 *   at most one node, a node may have several live sessions. The table is
 *   `node-bindings.json` under the a2a home; it survives restarts and
 *   cooling unloads (`agent/disposed` is not the end of a binding).
 * - A binding ends when the session leaves the network (leave, or its join
 *   intent falls off JOIN_CAP), or when its node is archived: the row is
 *   deleted and the sections come off. An ARCHIVED session never mounts and
 *   cannot bind; its row is kept, like its join intent (the 3081 lesson: a
 *   transient archived reading must not destroy durable intent).
 * - Mounts belong to the session scope, not to this plugin: the plugin
 *   disposes every mount it made when it unloads (`disposeAll`), so a
 *   reloaded plugin never meets registrations it cannot see.
 * - Binding mounts at once (§3 "绑定即生效"): two prompt sections are
 *   registered on that session's own `agent.ctx` — the mutable layer at
 *   10150, the core layer after it at 10180 with an explicit precedence
 *   line, both before the deployment suffix at 10200 (§5).
 * - Frozen snapshot (§5): the texts are read once, when the session mounts.
 *   A layer written later takes effect from the session's next mount
 *   (resume / clear / compact re-publish it), never mid-session: the binding
 *   row records the versions each mount froze, and a plugin reload re-mounts
 *   live sessions at them (#174).
 * - No interpolation (§5, B3): the installed system-prompt has no
 *   `interpolate:false`; it interpolates `{{name}}` groups and fails on an
 *   unknown one. Each section's text is therefore only `{{a2a_node_*}}`,
 *   and the frozen text rides a scoped prompt VARIABLE — substituted values
 *   are never scanned again, so a `{{x}}` written into a layer stays literal
 *   and assembly cannot fail on it.
 * - Never a veto (§3): mounting runs inside `agent/created`, where a throw
 *   would block the session from publishing. Every mount path catches and
 *   logs; a corrupt roster, a missing node or a tampered version file
 *   leaves the session without node sections, never without a session.
 * - The task context `a2a:node:tasks` (N6) is LIVE, not frozen: it is a
 *   runtime context that the system prompt materialises per assembly, so a
 *   pointer that changes state shows at the next step (§5 "即时"). Its text
 *   rides a scoped variable too. A pointer that finished calls `remind`:
 *   each live session carrying that node gets a follow-up turn (§6).
 * - `node_update_self` (N4) is registered with the sections on the bound
 *   session's own scope, and leaves with them. A write it makes is echoed in
 *   a live `a2a:node:self` context for the rest of that session (the frozen
 *   sections do not change, §5).
 * @module @nelsonlongxiang/dsh-open-a2a-net/node-bind
 */
import type { Context } from '@deepseek-ai/cordis';
import { type UserMessage } from '@deepseek-ai/dsh-llm';
import { type NodeRecord, type NodeResult, type NodeStore, type PromptVersion } from './node-store.ts';
import { type SelfUpdateDeps } from './node-self.ts';
/** §5: section names, orders and the scoped variables that carry their frozen text. */
export declare const NODE_PROMPT: {
    readonly mutable: {
        readonly section: "a2a:node:mutable";
        readonly order: 10150;
        readonly variable: "a2a_node_mutable";
    };
    readonly core: {
        readonly section: "a2a:node:core";
        readonly order: 10180;
        readonly variable: "a2a_node_core";
    };
    readonly tasks: {
        readonly context: "a2a:node:tasks";
        readonly order: 9150;
        readonly variable: "a2a_node_tasks";
    };
    readonly self: {
        readonly context: "a2a:node:self";
        readonly order: 9160;
        readonly variable: "a2a_node_self";
    };
};
export interface NodeBinding {
    readonly session: string;
    readonly node: string;
    readonly by: string;
    readonly at: string;
    /**
     * What the session's last mount froze, per layer: version (0 = the layer had none, so it mounts
     * empty) and that version's sha. Absent = never recorded (an older row): the current version.
     * A plugin reload re-mounts at these (#174).
     */
    readonly core_version?: number;
    readonly core_sha256?: string;
    readonly mutable_version?: number;
    readonly mutable_sha256?: string;
}
/** One layer's frozen pin as recorded on a row, or undefined when the row never recorded it. */
export type LayerPin = {
    readonly version: number;
    readonly sha256: string;
} | undefined;
/**
 * A code fence left open would swallow everything rendered after it (even the core layer), so one
 * still open at the end is closed. Tracked by the CommonMark rules: an opener is ``` or ~~~ (three
 * or more) indented at most three spaces, and a backtick opener's info string has no backtick (else
 * it is inline code); inside, only a run of the SAME character, at least as long, followed by nothing
 * but blanks closes it. Lines split on CRLF, CR or LF alike; the closer carries the opener's indent, so
 * a fence opened inside a list item is closed inside it rather than opening a new one at column 0.
 */
export declare function closeFences(text: string): string;
export declare function fenceSafe(text: string): string;
/** The mutable layer, fenced and marked lower than the core layer below it. '' when every section is empty. */
export declare function renderMutable(v: PromptVersion | undefined): string;
/** The core layer: identity from the record, the human-written text, and the precedence line. */
export declare function renderCore(node: NodeRecord, v: PromptVersion | undefined): string;
/**
 * The binding table. A file that does not parse is left in place and the
 * table comes back READ-ONLY and empty (sessions open, nothing mounts);
 * a copy is kept beside it, as the node roster does.
 */
export declare class NodeBindings {
    private readonly root;
    private readonly now;
    private rows;
    private readOnlyReason;
    /** @param root - the `<home>/a2a` directory; '' keeps the table in memory (tests). */
    constructor(root: string, now?: () => string);
    private get file();
    private restore;
    private commit;
    get readOnly(): string;
    list(): readonly NodeBinding[];
    get(session: string): NodeBinding | undefined;
    set(session: string, node: string, by: string): NodeResult<NodeBinding>;
    /** Record what a mount froze (best effort; unchanged values write nothing). */
    setFrozen(session: string, core: {
        version: number;
        sha256: string;
    }, mutable: {
        version: number;
        sha256: string;
    }): NodeResult<true>;
    delete(session: string): NodeResult<true>;
    /** Delete every row matching `drop` in one write; the deleted rows on success. */
    deleteWhere(drop: (b: NodeBinding) => boolean): NodeResult<NodeBinding[]>;
}
/** The part of a live session the binder touches: its id and its own registration scope. */
export interface BindableAgent {
    readonly id: unknown;
    readonly ctx: Context;
    /** Queue a follow-up turn (the §6 reminder); absent on test doubles that never get one. */
    followup?(message: UserMessage): void;
    /** Queue a message for the next turn without waking (an owed reminder handed out at mount). */
    send?(message: UserMessage, target: 'next-turn' | 'next-step', wakeup: boolean): void;
}
export interface MountedNode {
    readonly node: string;
    readonly core_version: number;
    readonly mutable_version: number;
}
export interface NodeBinderDeps {
    readonly store: NodeStore;
    readonly bindings: NodeBindings;
    readonly logger: {
        warn: (format: string, ...args: unknown[]) => void;
    };
    /** Whether a session is joined (§3: only a joined session binds). */
    readonly joined: (session: string) => boolean;
    /** Every joined session now (reconcile works on the difference from the last reading). */
    readonly joinedList: () => readonly string[];
    /** Whether a session is archived (it never mounts and cannot bind). */
    readonly archived: (session: string) => boolean;
    /** The live top-level session with this id, if any. */
    readonly live: (session: string) => BindableAgent | undefined;
    /** The node's task context text, read at each assembly ('' = none). */
    readonly tasksText?: (node: string) => string;
    /** Reminders owed to the node (finished while no session carried it), to be said to this session; taken — and cleared — at mount. */
    readonly pendingReminders?: (node: string, session: string) => string[];
    /** N4: what `node_update_self` needs (absent = no tool). */
    readonly selfUpdate?: Omit<SelfUpdateDeps, 'onWritten'>;
}
export interface NodeBinder {
    /**
     * Mount the session's bound node, if any. Never throws (it runs inside agent/created). A new session
     * (agent/created) takes the current versions; `atFrozen` — the plugin-load pass over sessions that are
     * already live — re-mounts at the versions the row recorded, so a plugin reload never changes a live
     * session's head (§5; #174). A recorded version that no longer reads back falls back to the current one.
     */
    mount(agent: BindableAgent, opts?: {
        atFrozen?: boolean;
    }): void;
    /** Take a live session's node sections off, keeping its binding row (an archived session). */
    suspend(session: string): void;
    /** Forget a session's mount without touching its binding (cooling unload; the scope disposes itself). */
    forget(session: string): void;
    /** What a live session currently carries (the frozen snapshot), if anything. */
    mounted(session: string): MountedNode | undefined;
    /**
     * #174: whether the session's assembled system prompt still carries the two node sections. A
     * `complete` preset replaces the whole prompt and drops them though they stay mounted. Assembles
     * with the session's own scope, as the agent loop does; undefined when the session carries no node
     * or the assembly fails.
     */
    assembled(session: string): Promise<{
        core: boolean;
        mutable: boolean;
    } | undefined>;
    bind(session: string, node: string, by: string): NodeResult<NodeBinding & {
        mounted: boolean;
    }>;
    unbind(session: string): NodeResult<true>;
    /**
     * End the bindings of sessions that LEFT since the last reading (leave, JOIN_CAP eviction). Only
     * the difference counts: a joined.json that failed to parse reads as empty, and treating every
     * session as "left" on that reading would end every binding (the 3081 lesson). A failed write keeps
     * the leavers for the next reading (retry). A session that (re)joined and carries a binding row
     * mounts at once, if live. Never throws.
     */
    reconcile(): void;
    /** End every binding to an archived node. */
    nodeArchived(node: string): void;
    /** Dispose every mount this binder made (plugin unload). */
    disposeAll(): void;
    /** Queue a follow-up turn on every live, mounted session carrying `node` (§6 reminder); how many got it. */
    remind(node: string, text: string): number;
}
/** One §6 reminder as a user message; the sender label makes ui-chat render it as "来自 …" with the text. */
export declare function reminderMessage(node: string, text: string): UserMessage;
export declare function createNodeBinder(d: NodeBinderDeps): NodeBinder;
