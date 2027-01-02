/**
 * #838 S2a-4: wire the three Slice 2a pure modules (`pair-blueprint.ts`, `pair-intake.ts`, `paired-peers.ts`)
 * into the host's pairing faces:
 *
 * - `GET` / `POST /__dsh_a2a/pair` — control-gated AND browser-owner-only (`browserOwnerProof(..., { delegate: false })`).
 *   Owner delegates and API peers are refused. Issues one-time 15-minute invites (`invite`), initiates first-contact
 *   pairing with a signed paired blueprint (`propose`), lists pending proposals and `paired-peers.json` (`GET`),
 *   confirms or rejects pending proposals locally (`accept` / `reject`), and revokes or unpairs stored peers
 *   (`revoke` / `unpair`), and records the owner's review of a pairing (`review-pair`, #1477 L7 A). Confirming applies
 *   ONLY this host's `halfFor` ops atomically via `writeHomeA2a`
 *   (hot-reloaded immediately, zero restart) and records the pinned peer in `paired-peers.json` (mode 0600),
 *   rolling back the config write if recording fails.
 * - `POST /a2a/pair/propose` — external first-contact intake face. Gate order:
 *     1. method check;
 *     2. `PairRateLimit` on observed socket address (BEFORE reading body or making any network request);
 *     3. bounded JSON body (`PAIR_WIRE_MAX`);
 *     4. pure `verifyPairBlueprint` + `halfFor` (must name this host with this host's key, signed by the other host)
 *        + fail-closed check that `paired-peers.json` is readable;
 *     5. atomic single-use `PairInviteBook.spend` (BEFORE any outbound card fetch — prevents unauthenticated SSRF);
 *     6. live `/.well-known/agent-card.json` fetch from `fromUrl`, pinning exact `publicKey` + `team`;
 *     7. enqueue in bounded `PendingPairs` (20 total / 3 per observed source / 24h TTL; ZERO config written until owner accepts).
 *   Every refusal on `/a2a/pair/propose` except `429 rate-limited` returns one bare opaque `404 { ok: false, error: 'not found' }`,
 *   logging the real reason locally so a remote presenter cannot probe invite or queue state.
 *
 * Scope boundary: this module does NOT alter inbound `verifyOriginClaim` (`#952` P4 shortcut requires a separate owner ruling)
 * and does NOT add third-host relays (`#838` Slice 3).
 * @module @nelsonlongxiang/dsh-open-a2a-net/faces/pair
 */
import { type KeyObject } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import type WebServer from '@deepseek-ai/dsh-host-webserver';
import { type OriginClaimTarget } from '../origin-claim.ts';
import { type PairOpInput, type SignedPairBlueprint } from '../pair-blueprint.ts';
import { type OwnerClicks } from '../owner-clicks.ts';
import { type RelayOffer } from '../relay-offer.ts';
import { type NetworkSettings } from '../superagent/host/staffing.ts';
import type { A2aPeerCard } from '../types.ts';
/** #1477 3b-5 §6: proposals through a relay kept for a retry at once; the oldest goes first. */
export declare const RELAY_PROPOSALS_MAX = 32;
/** What `PendingPairs` holds on the receiving host while waiting for its browser owner. */
export interface PendingPairProposal {
    readonly blueprint: SignedPairBlueprint;
    readonly fromUrl: string;
    readonly peerName: string;
    readonly peerTeam: string;
    readonly peerAudiences: readonly string[];
    /** The host's own addresses carried in the spent invite; bounds local audience / claim ops at confirm time. */
    readonly inviteAddresses: readonly string[];
    /**
     * #1477 3b-5 §5.1: the proposal came through a relay: this host's pairing with it, and the offer it signed. The
     * proposer's key is its card's, and its address only its own word: the owner checks both independently (§7.1).
     */
    readonly relay?: {
        readonly pairId: string;
        readonly offer: RelayOffer;
    };
}
/** One atomic network write onto the home patch layer (reuses `networkDeps().networkWrite` -> `writeHomeA2a`). */
export type WritePairNetwork = (patch: Partial<Pick<NetworkSettings, 'peers' | 'originClaimAudiences' | 'originClaimByPeer'>>) => {
    readonly ok: true;
} | {
    readonly ok: false;
    readonly error: string;
};
export interface PairFaceDeps {
    readonly ctx: Context;
    readonly clicks?: OwnerClicks;
    readonly controlRoute: (handler: (req: IncomingMessage, res: ServerResponse) => void) => (req: IncomingMessage, res: ServerResponse) => void;
    readonly nodePrivateKey: KeyObject;
    readonly ownTeam: () => string;
    readonly ownCardUrl: () => string;
    readonly currentNetwork: () => NetworkSettings;
    readonly writeNetwork: WritePairNetwork;
    readonly pairedPeersPath: string;
    /** #1477 3b-5: `<dsh-home>/a2a/relay-grants.json`, where accepting a pairing proposed through a relay confirms its two grants. */
    readonly relayGrantsPath: string;
    /** Pure card fetch + signature verify (`client.fetchCardDetail`), never mutating `peerStore`. */
    readonly fetchCard: (url: string) => Promise<A2aPeerCard | undefined>;
    /** Outbound HTTP fetch honoring `config.isolated` and `redirect: 'manual'`. */
    readonly peerFetch: typeof globalThis.fetch;
    /** #1477 3b-5: this host's OriginClaim headers for a request it sends (`originClaimHeaders` in src/index.ts); requests to a relay itself carry them. */
    readonly originClaim: (target: OriginClaimTarget) => Record<string, string>;
    /** #1477 3b-5: this host's own signed card, as it publishes it; undefined while it publishes none. A proposal through a relay carries it. */
    readonly ownCard: () => A2aPeerCard | undefined;
    /** #838 S2d: optional read-only link-check client (`linkCheckPeer` in src/index.ts), invoked with `{ bilateral: true }` only when opted in (`verifyLink: true` or `action: "link-check"`). */
    readonly linkCheck?: (peerUrl: string, options?: {
        readonly bilateral?: boolean;
    }) => Promise<Record<string, unknown>>;
    /** #838 S2b: opt-in switch (default false); when false, `accept` refuses any `admit` request and never writes to canvases. */
    readonly autoAdmitEnabled?: () => boolean;
    /** #838 S2b / S2c: receiver-side canvas member & superagent requester admission and pair-grant revocation. */
    readonly canvasAdmit?: {
        readonly hasCanvas: (canvas: string) => boolean;
        readonly hasMember: (canvas: string, member: string) => boolean;
        readonly admitMember: (canvas: string, member: string, ownerKey: string, pairId: string) => boolean;
        readonly isSuperagentCanvas?: (canvas: string) => boolean;
        readonly isLocalCliDeposited?: (handle: string) => boolean;
        readonly fetchCliCard?: (homeOrigin: string, handle: string) => Promise<A2aPeerCard | undefined>;
        readonly hasRequester?: (canvas: string, handle: string) => boolean;
        readonly admitRequester?: (canvas: string, handle: string, home: string, pairId: string) => boolean;
        readonly revokePairGrants: (pairId: string) => readonly ({
            readonly canvas: string;
            readonly member: string;
        } | {
            readonly canvas: string;
            readonly requester: string;
        })[];
        readonly onPairChanged?: () => void;
    };
    readonly logger?: {
        readonly info: (msg: string) => void;
        readonly warn: (msg: string) => void;
    };
    readonly now?: () => number;
    readonly nonce?: () => string;
    readonly pairId?: () => string;
}
/**
 * #282 S1: map every control-face refusal code on `/__dsh_a2a/pair` to one concrete next step.
 * Wire-face refusals on `/a2a/pair/propose` stay opaque `404` (except `429 rate-limited`).
 */
export declare function pairRefusalNext(code: string): string;
export interface LinkCheckDirectionResult {
    readonly ok: boolean;
    readonly status: string;
    readonly peer: string;
    readonly reason?: string;
    readonly audienceMisses?: readonly unknown[];
    readonly httpStatus?: number;
    readonly error?: string;
    readonly answer?: Record<string, unknown>;
    /** #1477 3b-5 slice 5b: which way the check went, as the host that sent it says. */
    readonly via?: 'direct' | 'relay';
    readonly relay?: {
        readonly relayPairId: string;
        readonly grantId: string;
    };
}
export interface BilateralLinkCheckResult {
    readonly ok: boolean;
    readonly status: string;
    readonly bilateral: true;
    readonly peer: string;
    readonly outbound: LinkCheckDirectionResult;
    readonly inbound: LinkCheckDirectionResult;
    readonly reasons: readonly string[];
}
/**
 * #838 S2d: combine both directions of a bilateral link-check (local -> peer `outbound` AND peer -> local `inbound`
 * carried in `answer.reverse`). Reports `ok: true, status: 'ok'` ONLY when BOTH directions succeed with empty
 * `you.audienceMisses`; degrades with explicit `reasons` otherwise.
 */
export declare function evaluateBilateralLinkCheck(peer: string, rawOutbound: Record<string, unknown>): BilateralLinkCheckResult;
/**
 * #838 S2a-4 security boundary: a pairing proposal's operations for one host may ONLY touch entries
 * belonging to the paired peer (`peerUrl`) or this host's own invite/pair addresses (`allowedLocalAudiences`).
 * Third-party peers, third-party `originClaimByPeer` entries, arbitrary audiences, and `network.audience.remove`
 * (which could break existing third-party peers sharing an audience) are refused.
 */
export declare function pairOpsScopeRefusal(ops: readonly PairOpInput[], scope: {
    readonly peerUrl: string;
    readonly allowedLocalAudiences: readonly string[];
}): string | undefined;
export declare function registerPairFaces(webServer: WebServer, d: PairFaceDeps): void;
