/**
 * Persisted canvas teams: user-composed multi-member routing groups under
 * the a2a home (`a2a/canvas.json`). A canvas team is a named set of member
 * references in one of two shapes: a local session id (a joined session
 * node on this host) or a remote team handle (`<zone>/<id8>`, a session
 * node published by a peer — one member may sit in many teams). Routing to
 * `<team>/canvas/<name>` resolves the first live local member, wakes the
 * first cold local one, then falls through to the remote members in order
 * (the directory resolves their handles; remote nodes never wake from
 * here). The dispatching session itself is exempt from the local tiers
 * (issue #41: the self-route rule extends to canvas — an initiator
 * occupying a member slot never captures its own dispatch, which would
 * only echo home; the seam lives in the dispatch layer, the store stays
 * pure). Membership order is the routing priority (member list order),
 * preserved verbatim on disk. Plain JSON, one writer (the control routes),
 * read fresh by the state route.
 * @module @nelsonlongxiang/dsh-open-a2a-net/canvas-store
 */
/** On-disk shape: ordered team entries, each an ordered member id list. */
export interface SuspendedCanvasMember {
    readonly team: string;
    readonly member: string;
    readonly localSessionId: string;
    readonly reason: 'leave' | 'archive' | 'remove';
    readonly at: string;
    readonly token: string;
}
/** A bare session handle is not a CLI identity or a qualified owner selector. */
export declare function legacyBareMember(id: string): boolean;
export interface CanvasSnapshot {
    readonly formatVersion?: number;
    readonly revision?: number;
    readonly memberOwners?: Readonly<Record<string, string>>;
    readonly suspendedMembers?: readonly SuspendedCanvasMember[];
    readonly teams: ReadonlyArray<{
        readonly name: string;
        readonly members: readonly string[];
    }>;
    /** Pinned CLI handle -> linked home origin (only while some canvas team holds the handle). */
    readonly cliHome?: Readonly<Record<string, string>>;
    /** Local publish cleared an older pin; kept for the owner inspector until membership is removed or re-pinned. */
    readonly cliHomeCleared?: readonly string[];
    /** docs/design/superagent-root-team.md R7: the teams marked as roots, and each root's child teams. */
    readonly roots?: readonly string[];
    readonly children?: Readonly<Record<string, readonly CanvasChild[]>>;
    /** superagent-root-team S5: CLI identities on other hosts that send a team requests (not members), each pinned to its home in cliHome. */
    readonly requesters?: Readonly<Record<string, readonly string[]>>;
    /** superagent pi platform P2: the key pinned for a Pi seat (a CLI handle member), from its deposit card when it was added. */
    readonly seatKeys?: Readonly<Record<string, string>>;
    /** #953: display-only labels of teams, by team name. */
    readonly labels?: Readonly<Record<string, string>>;
    /** #838 S2b: canvas memberships granted solely by a pairing (`canvas -> { member -> pairId }`); independent authorizations are never listed here. */
    readonly pairGrants?: Readonly<Record<string, Readonly<Record<string, string>>>>;
    /** #838 S2c: external CLI requester links granted solely by a pairing (`canvas -> { requester -> pairId }`); independent authorizations are never listed here. */
    readonly requesterPairGrants?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}
/** A root team's child: another team (`<zone>/canvas/<name>@<fp8>`), the key of its owning host, and how many root tickets it takes at once. */
export interface CanvasChild {
    readonly ref: string;
    readonly key: string;
    readonly slots: number; /** S5: a child on another host: its team identity, a requester of the root's canvas. */
    readonly identity?: string;
}
/** A child's slots: 1 to 16, 3 unless the owner sets it. */
export declare const CHILD_SLOTS_DEFAULT = 3;
export declare const CHILD_SLOTS_MAX = 16;
/** Upper bounds: a canvas taxonomy, not a database. */
export declare const CANVAS_TEAM_CAP = 64;
export declare const CANVAS_MEMBER_CAP = 32;
/** Longest accepted team name (same budget as group names). */
export declare const CANVAS_NAME_MAX = 40;
/**
 * Whether one member entry references a remote node rather than a local
 * session id. Remote refs are zone-qualified team handles (`<zone>/<id8>`),
 * so the '/'-test is deterministic: local session ids (`session-<uuid>`,
 * `import-<uuid>`) never contain one, and canvas team names — the only other
 * strings in a member slot — are barred from '/' at creation.
 */
export declare function isRemoteMemberRef(id: string): boolean;
/**
 * Shape-gate for a remote member reference at the control-route seam: at
 * least one '/'-delimited segment on each side, no whitespace. The registry
 * cross-check lives in the UI (the picker offers discovered rows only);
 * this gate keeps malformed strings out of the persisted file.
 */
export declare function validRemoteMemberRef(id: string): boolean;
/**
 * Bounded canvas-team store with last-write-wins persistence. Pure of any
 * registry knowledge: callers validate join state and resolve members.
 */
export declare class CanvasStore {
    private readonly options;
    /** Team entries in creation order; members in add order (routing priority). */
    private teams;
    private cliHome;
    private cliHomeCleared;
    private suspended;
    private revision;
    private committed;
    private memberOwners;
    private roots;
    private children;
    private requesters;
    private seatKeys;
    /** #953: display labels by team name; the name stays the address. */
    private labels;
    /** #838 S2b: memberships granted solely by host pairing (`team -> { member -> pairId }`). */
    private pairGrants;
    /** #838 S2c: external CLI requester links granted solely by host pairing (`team -> { requester -> pairId }`). */
    private requesterPairGrants;
    private disk;
    private readOnlyReason;
    private lastWriteError;
    private lastWriteReplaced;
    private failedSuspension;
    private readonly path;
    private readonly listeners;
    /**
     * @param path - the snapshot file; an empty path keeps the store in memory.
     */
    constructor(path: string, options?: {
        legacyBareMembers?: boolean;
        ownPublicKey?: string;
        isPairActive?: (pairId: string) => boolean;
    });
    /**
     * Observe changes: the listener runs after every write that changed the
     * store (never on restore). A throwing listener cannot break the write.
     * @param listener - called with no arguments.
     * @returns the unsubscribe function.
     */
    onChange(listener: () => void): () => void;
    /** Load a persisted snapshot, if present and well-formed. */
    private restore;
    /** R7: roots must be existing teams; a child is a well-formed team ref under its own key; malformed entries are dropped. */
    private restoreRoots;
    /** S5: requesters of existing teams, CLI handles only, each once and never also a member of that team. */
    private restoreRequesters;
    /** #953: a label survives a restart only for a team that exists and only if it still passes the label rules. */
    private restoreLabels;
    /** #838 S2b: pair-granted memberships survive restart only for existing team members with valid pairIds. */
    private restorePairGrants;
    private setPairGrant;
    private clearPairGrant;
    /** #838 S2b: the pairId that solely granted `(name, member)`, or undefined when independently authorized. */
    pairGrantOf(name: string, member: string): string | undefined;
    /** #838 S2c: pair-granted external CLI requester links survive restart only for existing team requesters with valid pairIds. */
    private restoreRequesterPairGrants;
    private setRequesterPairGrant;
    private clearRequesterPairGrant;
    /** #838 S2c: the pairId that solely granted external requester `(name, handle)`, or undefined when independently authorized. */
    requesterPairGrantOf(name: string, handle: string): string | undefined;
    /** Pi platform P2: pinned seat keys of CLI handles that are still members somewhere; anything else is dropped. */
    private restoreSeatKeys;
    /** Pi platform P2: the key pinned for a Pi seat, or undefined for any other member. */
    seatKeyOf(handle: string): string | undefined;
    /** Whether some team holds the handle as a member or a requester (a pinned home lives only that long). */
    private linked;
    /** Persist the current snapshot (no-op without a path), then tell the listeners. */
    private persist;
    private serialize;
    private write;
    private replaceFile;
    private lockInfo;
    /** Every team name, in creation order. */
    list(): readonly string[];
    /** Whether the named team exists. */
    hasTeam(name: string): boolean;
    /** The named team's member ids in routing-priority order (a copy). */
    membersOf(name: string): readonly string[];
    /** Inspection only: never use raw rows for routing, authorization or counts. */
    rawMembersOf(name: string): readonly string[];
    isSuspended(name: string, member: string): boolean;
    suspensionOf(name: string, member: string): readonly SuspendedCanvasMember[];
    state(): {
        revision: number;
        suspendedMembers: readonly SuspendedCanvasMember[];
        error?: string;
        lock?: unknown;
        directoryFsync: string;
    };
    ownerKeyOf(member: string): string | undefined;
    private ownerConflict;
    /** Owner control only: CAS the complete slot and preserve suspension plus routing priority. */
    confirmMember(team: string, member: string, replacement: string, ownerKey: string | undefined, revision: unknown, expectedOwner: unknown): {
        ok: boolean;
        error?: string;
    };
    /** #1408: snapshot membership and suspension state before a two-store leave so a downstream joined.json failure can roll back. */
    captureRevokeRollback(): {
        teams: Array<{
            name: string;
            members: string[];
        }>;
        suspended: SuspendedCanvasMember[];
    };
    /** #1408: restore membership and suspension state captured by {@link captureRevokeRollback} and persist it back to disk.
     *  On pre-rename failure, persist() restores memory back to the committed (revoked) disk state and we lock read-only.
     *  On post-rename failure (directory fsync or lock cleanup after rename), persist() keeps memory aligned with the newly
     *  committed (restored) disk state and locks read-only. In both cases the error is rethrown for callers to surface. */
    restoreRevokeRollback(snap: {
        teams: Array<{
            name: string;
            members: string[];
        }>;
        suspended: SuspendedCanvasMember[];
    }): void;
    /** Durably revoke canvas consent BEFORE join/agent state is removed. */
    revokeLocal(id: string, ownQualified: string | undefined, inferredBare: string | undefined, reason: SuspendedCanvasMember['reason'], team?: string): boolean;
    /** Owner-only CAS. The caller supplies the exact slot and the complete current suspension records. */
    regulateSuspended(action: 'restore' | 'delete', team: string, member: string, revision: unknown, expected: unknown): {
        ok: boolean;
        error?: string;
    };
    /** Frozen, operator-linked CLI home; undefined means unknown or ambiguous. */
    cliHomeOf(handle: string): string | undefined;
    pinnedCliHomes(): ReadonlyArray<readonly [string, string]>;
    wasCliHomeCleared(handle: string): boolean;
    clearCliHomeForLocal(handle: string): boolean;
    /**
     * The named team's remote member refs (zone-qualified team handles) in
     * routing-priority order — the failover tier after the local live/cold
     * tiers miss. Shape test only: whether the handle currently resolves is
     * the directory's question at route time, not the store's.
     */
    remoteMembersOf(name: string): readonly string[];
    /** S5: the CLI identities on other hosts that send the named team requests (each pinned to its home). Pair-granted links fail closed when inactive. */
    requestersOf(name: string): readonly string[];
    /**
     * S5: the owner lets a CLI identity on another host send the named team requests: a requester link pinned to its home
     * host, which the wire admission counts as an operator-established link. Not a member: it takes no work. False when the
     * team is missing, the handle or home is malformed, the handle is a member of the team, or it is pinned to another home.
     */
    addRequester(name: string, handle: string, home: string, options?: {
        pairId?: string;
    }): boolean;
    /** S5: drop a requester link (a no-op when absent); its pinned home goes with the last link. */
    removeRequester(name: string, handle: string): boolean;
    /** Every team name the id is a member of, in team creation order. */
    teamsOf(id: string): readonly string[];
    /**
     * Create a named team; whitespace trims, duplicates are idempotent, and
     * the cap rejects a team beyond {@link CANVAS_TEAM_CAP}.
     * #650: with `requireNew` a team of that name already here is refused instead, so a caller that composes a root
     * from it knows the team is its own (two owners racing for one name: exactly one gets it).
     * @param name - the raw user-supplied name.
     * @param opts - `requireNew`: refuse an existing team rather than return it.
     * @returns the stored name, or undefined when rejected.
     */
    create(name: string, opts?: {
        readonly requireNew?: boolean;
    }): string | undefined;
    /**
     * Delete a team (with its memberships).
     * @param name - the team name.
     */
    remove(name: string): boolean;
    /** #953: the team's display label, or undefined when it shows by its name. */
    labelOf(name: string): string | undefined;
    /**
     * #953: set a team's display label, or clear it (undefined, null or ''). Display only: the name, which is the routable
     * address, never changes, so members, bindings and remote references are untouched.
     * @param name - the existing team.
     * @param label - the new label, or nothing to clear.
     * @returns ok, or the code and reason; a write that cannot be persisted throws like every other store write and leaves the old label.
     */
    setLabel(name: string, label: unknown): {
        ok: true;
    } | {
        ok: false;
        code: 'read-only' | 'no-team' | 'label';
        error: string;
    };
    /** Whether the named team is a root. */
    isRoot(name: string): boolean;
    /** Every root, in creation order of its team. */
    rootNames(): readonly string[];
    /** A root's child teams (a copy). */
    childrenOf(name: string): readonly CanvasChild[];
    /** Mark a team as a root, or a root back as a plain team (only once it has no child left). */
    setRoot(name: string, root: boolean): {
        ok: true;
    } | {
        ok: false;
        error: string;
    };
    /** Add a child team to a root, under the key of the host that owns it (proved by the caller). Idempotent for the same ref and key. */
    addChild(name: string, ref: string, key: string, slots?: number, identity?: string): {
        ok: true;
    } | {
        ok: false;
        error: string;
    };
    removeChild(name: string, ref: string): boolean;
    setChildSlots(name: string, ref: string, slots: number): {
        ok: true;
    } | {
        ok: false;
        error: string;
    };
    /**
     * Add one member (idempotent; duplicates keep the original priority slot).
     * The team must exist — callers create it first so the cap applies once.
     * @param name - the existing team name.
     * @param id - the member session id.
     */
    addMember(name: string, id: string, home?: string, options?: {
        replaceHome?: boolean;
        ownerKey?: string;
        pairId?: string;
    }): boolean;
    /**
     * #838 S2b / S2c: immediately revoke every canvas membership and external requester link granted solely by `pairId`.
     * Independent authorizations (slots without a matching `pairGrants` / `requesterPairGrants` entry) are preserved untouched.
     */
    revokePairGrants(pairId: string): readonly ({
        readonly canvas: string;
        readonly member: string;
    } | {
        readonly canvas: string;
        readonly requester: string;
    })[];
    /**
     * Remove one member from one team (a no-op when absent).
     */
    removeMember(name: string, id: string): boolean;
    private forgetUnusedHome;
    /**
     * Drop one id from every team — the leave and archive paths: a session
     * leaving the network keeps no canvas membership anywhere.
     * @param id - the departing session id.
     */
    dropMember(id: string): void;
}
/** One policy predicate for local and signed-remote canvas creation. */
export declare function canvasNameReserved(raw: string): boolean;
