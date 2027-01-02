/**
 * Node identity store (docs/design/node-identity.md, slice N1): long-lived,
 * human-named nodes that a session can carry, with layered prompt versions.
 *
 * - `nodes.json` under the a2a home holds the node records and the retired
 *   names (a name is never reused, and never renamed — §8-1).
 * - Prompt layers live in two namespaces, append-only:
 *   `nodes/<name>/core-v<n>.json` (the immutable layer, humans only) and
 *   `nodes/<name>/mutable-v<n>.json` (the four-section mutable layer).
 *   Every version is a FULL snapshot; the next number is max+1 over the
 *   files on disk, so a write after a rollback never collides; a write must
 *   name the sha it expects to replace (CAS — parallel sessions of one node).
 * - Identity writes (create / update / archive / core / rollback) are
 *   gated by the caller (the nodes face requires apiKey even on loopback,
 *   §8-2); this module only validates shapes and keeps the chain closed.
 * - Never-reuse survives a lost roster: create makes the node's version
 *   directory at once, and a name with a directory counts as used. A roster
 *   that does not parse, or parses into the wrong shape, is copied to
 *   `nodes.json.corrupt-<ts>` and LEFT IN PLACE; the store is READ-ONLY for
 *   as long as it stays unreadable (every restart), so it is never silently
 *   overwritten. Entries dropped as malformed are backed up first
 *   (`nodes.json.dropped-<ts>`). Writes go to disk first (tmp + rename) and
 *   only then into memory.
 * @module @nelsonlongxiang/dsh-open-a2a-net/node-store
 */
/** §8-1: node names. */
export declare const NODE_NAME: RegExp;
/** Upper bound on live nodes per host (a roster, not a database). */
export declare const NODE_CAP = 64;
/** The four mutable sections, in prompt order (§5). */
export declare const MUTABLE_SECTIONS: readonly ["当前状态", "执行要点", "已知陷阱", "当前重点"];
/** §8-9 quotas, in characters (code points, not UTF-16 units). */
export declare const QUOTA: {
    readonly core: 2000;
    readonly mutable: 3000;
    readonly mutableSection: 1000;
};
export type Layer = 'core' | 'mutable';
export interface NodeCarrier {
    /** Checkout the node's sessions run in (session controller create). */
    readonly cwd: string;
    /** Agent preset id; '' = the host default. */
    readonly agentPreset: string;
    /** Model selection; '' = the preset's default. */
    readonly model: string;
}
export interface NodeRecord {
    readonly name: string;
    readonly label: string;
    readonly role: readonly string[];
    readonly teams: readonly string[];
    readonly carrier: NodeCarrier;
    readonly prompt: {
        readonly core_version: number;
        readonly core_sha256: string;
        readonly mutable_version: number;
        readonly mutable_sha256: string;
    };
    readonly created_by: string;
    readonly created_at: string;
}
/** One frozen prompt version (either namespace). */
export interface PromptVersion {
    readonly layer: Layer;
    readonly version: number;
    /** sha256 over the canonical JSON of {version, sections}. */
    readonly sha256: string;
    readonly parent_version: number;
    /** core: {'core': text}; mutable: the four sections. Always the full layer. */
    readonly sections: Readonly<Record<string, string>>;
    readonly changed: readonly string[];
    readonly reason: string;
    readonly by: string;
    readonly via: string;
    readonly at: string;
    readonly rollback_of?: number;
}
export type NodeErrorCode = 'bad-request' | 'not-found' | 'conflict' | 'quota' | 'cap' | 'unavailable';
export type NodeResult<T> = {
    ok: true;
    value: T;
} | {
    ok: false;
    error: string;
    code: NodeErrorCode;
};
/** The sha a version is pinned by: canonical JSON of {version, sections} (keys sorted). */
export declare function promptSha(version: number, sections: Readonly<Record<string, string>>): string;
/**
 * Node store. One writer (the nodes face); read fresh by the state face.
 */
export declare class NodeStore {
    private readonly now;
    private nodes;
    private retired;
    private readonly root;
    /** Set when the roster on disk could not be read: identity writes are refused until a human repairs it. */
    private readOnlyReason;
    /** Roster entries dropped on load (malformed), for the face to report. */
    readonly dropped: string[];
    /**
     * @param root - the `<home>/a2a` directory; '' keeps everything in memory (tests).
     * @param now - clock seam (ISO timestamps).
     */
    constructor(root: string, now?: () => string);
    private get file();
    private versionDir;
    private restore;
    /** Disk first (tmp + rename), memory after — a failed write leaves both as they were. */
    private commit;
    /** Identity writes are refused while the roster is read-only. */
    private writable;
    /** Why the store refuses writes ('' when it does not). */
    get readOnly(): string;
    /** Names reserved in memory mode (root ''), standing in for the version directory. */
    private readonly memReserved;
    /** A name is used when it is live, retired, or has a version directory (created with the node, so it survives a lost roster). */
    private nameUsed;
    private readonly memVersions;
    private versionNumbers;
    private writeVersion;
    /** One frozen version, or undefined. */
    version(name: string, layer: Layer, version: number): PromptVersion | undefined;
    /**
     * The version a node's record pins for `layer`, only when it is well-formed AND its sha is the one
     * the record pins — a hand-edited or swapped version file reads as absent, never as prompt text.
     * undefined for an unknown node, a layer never written (version 0), or a file that fails either check.
     */
    current(name: string, layer: Layer): PromptVersion | undefined;
    /**
     * A specific version a live session froze at mount (#174: a plugin reload re-mounts at it). The pinned
     * current version goes through {@link current} (the roster's sha); an older one must be well-formed,
     * carry its own number, AND match the sha the mount recorded — the outside anchor a hand-edited file
     * that recomputed its own sha cannot also fake. undefined when any check fails (the caller falls back).
     */
    frozen(name: string, layer: Layer, version: number, sha: string): PromptVersion | undefined;
    /** Version numbers present for one layer, ascending. */
    versions(name: string, layer: Layer): number[];
    list(): readonly NodeRecord[];
    get(name: string): NodeRecord | undefined;
    /** Create a node (identity write). The name is final and never reused. */
    create(input: {
        name?: unknown;
        label?: unknown;
        role?: unknown;
        teams?: unknown;
        carrier?: unknown;
    }, by: string): NodeResult<NodeRecord>;
    /** Update label / role / teams / carrier (identity write). There is no rename. */
    update(name: string, input: {
        name?: unknown;
        label?: unknown;
        role?: unknown;
        teams?: unknown;
        carrier?: unknown;
    }): NodeResult<NodeRecord>;
    /** Archive a node (identity write): it leaves the roster, its name is retired, its versions stay on disk. */
    archive(name: string): NodeResult<string>;
    private fields;
    /**
     * Freeze a new version of one layer. `sections` is the FULL layer for
     * core (`{core: text}`) and a PATCH for mutable (the named sections
     * replace their text; the rest carry over). `expectedSha` must equal the
     * layer's current sha ('' while the layer has no version yet).
     */
    writeLayer(name: string, layer: Layer, sections: unknown, meta: {
        expectedSha?: unknown;
        reason?: unknown;
        by: string;
        via: string;
    }): NodeResult<PromptVersion>;
    /** Roll a layer back (identity write): freezes a NEW version whose content is the target's. */
    rollback(name: string, layer: Layer, to: unknown, meta: {
        expectedSha?: unknown;
        reason?: unknown;
        by: string;
    }): NodeResult<PromptVersion>;
    private freeze;
}
