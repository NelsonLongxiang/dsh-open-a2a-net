import { type CanvasStore } from './canvas-store.ts';
export declare const ROOT_ACTIONS: readonly ["set-root", "add-team", "remove-team", "set-team-slots"];
export type RootAction = typeof ROOT_ACTIONS[number];
export declare const isRootAction: (action: unknown) => action is RootAction;
/** A peer's verified card, as far as a child proof reads it. */
export interface ChildCard {
    readonly publicKey?: string;
    readonly canvasOrg?: ReadonlyArray<{
        readonly name: string;
        readonly team: string;
        readonly superagentTeam?: true;
        readonly root?: true;
        readonly identity?: string;
    }>;
}
export interface CanvasRootDeps {
    readonly store: Pick<CanvasStore, 'hasTeam' | 'isRoot' | 'setRoot' | 'addChild' | 'removeChild' | 'setChildSlots' | 'childrenOf' | 'rootNames' | 'addRequester' | 'removeRequester'>;
    /** This host's zone (the `<zone>` of its addresses) and its public key. */
    readonly zone: string;
    readonly ownKey: string;
    /** Whether a local canvas is bound to a superagent team whose A2A Source is on (it takes requests at its address). */
    readonly localSuperagentCanvas: (name: string) => boolean;
    /** The linked peers' verified cards, fetched fresh enough to trust their canvas listing. */
    readonly peerCards: () => Promise<ReadonlyArray<{
        readonly url: string;
        readonly card: ChildCard;
        readonly linked: boolean;
    }>>;
}
/** A child on another host also gives its team identity and its host's origin: the root's canvas links it as a requester. */
export type ChildProof = {
    ok: true;
    key: string;
    identity?: string;
    home?: string;
} | {
    ok: false;
    error: string;
};
/**
 * A child must be a superagent team that takes requests, owned by the host whose key the ref's fingerprint names: this
 * host, or a linked peer whose signed card lists that canvas as a superagent team. A root cannot be a child (depth one),
 * and a root cannot be its own child.
 */
export declare function childProof(root: string, ref: string, d: CanvasRootDeps): Promise<ChildProof>;
/** The facts a child's registration check reads (S3 review F4): the child's pinned key, this host's key, the verified peer cards. */
export interface ChildRegistrationDeps {
    /** The key pinned for a child ref, or undefined when the store has none. */
    readonly keyOf: (childRef: string) => string | undefined;
    /** This host's own public key: a child pinned to it lives here (#654's admit-root already registered the root). */
    readonly ownKey: string;
    /** The verified peer cards (url → card), for a remote child's host card. */
    readonly cards: ReadonlyArray<{
        readonly card: {
            readonly publicKey?: string;
            readonly canvasOrg?: ReadonlyArray<{
                readonly name: string;
                readonly team: string;
                readonly superagentTeam?: true;
                readonly root?: true;
                readonly admits?: readonly string[];
            }>;
        };
    }>;
}
/**
 * superagent-root-team R8/S5 (S3 review F4): a child team's registration as the board reads it — `ready`,
 * `pending-registration` (its host's card does not list the root identity in `admits` yet), or `unreachable` (no key
 * pinned, or no verified card for its key). Same-host children are ready: admitting the root there is #654's act.
 */
export declare function childRegistration(d: ChildRegistrationDeps, childRef: string, rootHandle: string | undefined): 'ready' | 'pending-registration' | 'unreachable';
/** One root operation from the canvas route's body; the result is the route's JSON payload. */
export declare function rootAction(action: RootAction, body: Record<string, unknown>, d: CanvasRootDeps): Promise<Record<string, unknown>>;
export interface RequesterLinkDeps {
    readonly store: Pick<CanvasStore, 'addRequester'>;
    readonly deposited: (handle: string) => boolean;
    readonly pinHome: (handle: string, requested?: unknown) => Promise<{
        ok: true;
        home?: string;
    } | {
        ok: false;
        error: string;
    }>;
    /** #856: synchronous target ownership check re-verified AFTER async `pinHome` immediately before `store.addRequester`. */
    readonly verifyTarget?: () => {
        ok: true;
    } | {
        ok: false;
        error: string;
    };
}
/**
 * superagent-root-team S5: the wire's half of admitting a root team on another host. Its identity becomes a requester of
 * the child team's canvas, pinned to its home host (a requested home must be a linked host listing it; without one, the
 * only such host). An identity deposited on this host is admitted as a deposit and needs no link.
 */
export declare function linkRootRequester(d: RequesterLinkDeps, canvas: string, handle: string, home: unknown): Promise<{
    ok: true;
    home?: string;
} | {
    ok: false;
    error: string;
}>;
/**
 * #856: register a remote CLI identity as an external requester of a superagent team's canvas through the same home-pinning
 * and store gate as admitting a remote root. Local deposits are refused (they are admitted locally, not as external requesters);
 * members, bots, and team rules are never touched.
 */
export declare function linkCanvasRequester(d: RequesterLinkDeps, canvas: string, handle: string, home: unknown): Promise<{
    ok: true;
    home: string;
} | {
    ok: false;
    error: string;
}>;
