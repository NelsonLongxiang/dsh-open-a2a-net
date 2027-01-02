import { type CardRejection } from './card.ts';
import { type Shut } from './peer-door.ts';
import type { A2aPeerCard, A2aRouteResult } from './types.ts';
import type { WireHandoffPayload } from './task-delegation.ts';
/** One-shot delayed callback returning its disposer. */
export type A2aSchedule = (callback: () => void, delayMs: number) => () => void;
/** Minimal fetch face; the first HTTP-level failure rejects. */
export type A2aFetch = (url: string, init: {
    readonly method: 'GET' | 'POST';
    readonly headers: Record<string, string>;
    /** Unused by the client itself: the host's peerFetch already refuses every redirect (review of #318 R4). */
    readonly redirect?: 'follow' | 'error' | 'manual';
    readonly body?: string;
    readonly signal?: AbortSignal;
}) => Promise<{
    readonly ok: boolean;
    readonly status: number;
    readonly headers?: {
        get(name: string): string | null;
    };
    readonly text: () => Promise<string>;
}>;
/** Constructor facts; every seam is explicit so tests inject doubles. */
/** #1477 3b-3b-ii-c: where a request for B goes instead: the relay's address and its pairing here, the sender grant, B's pairing here and B's key as pinned. */
export interface RelayRoute {
    readonly baseUrl: string;
    readonly relayPairId: string;
    readonly grantId: string;
    readonly targetPairId: string;
    readonly peerKey: string;
}
/**
 * A relayed request's budget: the relay waits for B up to 15 s (`RELAY_FORWARD_TIMEOUT_MS` in faces/relay-forward.ts),
 * and its answer, B's or its own 502, should reach A before A gives up.
 */
export declare const RELAY_SEND_BUDGET_MS = 20000;
/** #1477 3b-3b-ii-d: where a final result for a task taken through a relay goes back: the relay's address and the grant. */
export interface RelayResultRoute {
    readonly baseUrl: string;
    readonly grantId: string;
}
export interface A2aClientOptions {
    /** `X-API-Key` value sent on peer requests; empty omits the header. */
    readonly apiKey: string;
    /** #317: the key for one target URL (a link key), when it differs from `apiKey`. */
    readonly apiKeyFor?: (url: string) => string;
    /** This node's caller label stamped on outbound routes. */
    readonly sessionId: string;
    /**
     * Zone handle stamped as `X-A2A-Caller` on card GETs (gh#7 G1): peers
     * serve the FULL card only to named callers — anonymous fetchers get the
     * minimal discovery card without sessionTeams/lanIp.
     * Empty omits the header (anonymous posture).
     */
    readonly cardCaller: string;
    /**
     * gh#9+gh#10 OriginClaim signer (docs/protocol/delivery-origin-auth.md):
     * produces the envelope headers with the NODE'S CARD KEY, bound to the
     * request's target URL and method. Present ⇒ every card GET and direct
     * POST carries a verifiable origin claim; absent ⇒ the caller stays at
     * the named-only posture (transition).
     */
    readonly originClaim?: (target: {
        readonly url: string;
        readonly method: string;
        readonly body?: string;
    }) => Record<string, string>;
    /**
     * #1477 3b-3b-ii-c: the relay a direct request to `baseUrl` goes through, under this host's sender grant; undefined to
     * send it straight (docs/design/1477-relay-send.md).
     */
    readonly relayFor?: (baseUrl: string) => RelayRoute | undefined;
    /** Delayed-callback seam (HTTP timeouts). */
    readonly schedule: A2aSchedule;
    /** HTTP seam. */
    readonly fetch: A2aFetch;
    /** How long a request to a peer may take, in milliseconds. */
    readonly budgetMs?: number;
}
/**
 * Whether a failed request died on a stale reused connection: a transport error carrying one of the stale-socket codes
 * (on the error or its cause), not an HTTP status, and not our own timeout.
 * @param error - what the request threw.
 * @returns true only for a stale-socket transport failure.
 */
export declare function staleSocket(error: unknown): boolean;
/**
 * One card fetch with its failure stage kept: a peer that cannot be reached
 * (transport or HTTP error) is a different diagnosis from one that answers
 * with a card verification rejects — probes report the difference, plain
 * discovery collapses both to `undefined`.
 */
export type CardFetchOutcome = {
    readonly ok: true;
    readonly card: A2aPeerCard;
} | {
    readonly ok: false;
    readonly stage: 'unreachable';
    readonly detail: string; /** The HTTP answer, when there was one. */
    readonly shut?: Shut;
} | {
    readonly ok: false;
    readonly stage: 'rejected';
    readonly reason: CardRejection;
};
/**
 * The A2A peer client. One instance serves the whole fiber's outbound
 * card fetches and direct routes; it owns no connection state.
 */
export declare class A2aClient {
    private readonly options;
    private readonly budgetMs;
    /** @param options - resolved caller facts and injected seams. */
    constructor(options: A2aClientOptions);
    private headers;
    private http;
    /**
     * #1477 3b-3b-ii-d: a final result, signed for the host that sent the task, to the relay's result entry
     * (docs/design/1477-relay-back.md §3): the receipt text as it is, the three result headers and the relay's API key;
     * no claim of this host's own, since the result carries its signature. Budget as for a relayed request.
     * @param route the relay's address and the grant
     * @param text the receipt text
     * @param headers the three result headers
     * @returns the relay's status, or unreachable when no answer came within the budget
     */
    relayResult(route: RelayResultRoute, text: string, headers: Readonly<Record<string, string>>): Promise<{
        readonly status: number;
    } | 'unreachable'>;
    /**
     * Fetch one peer's agent card (discovery): team, session, capabilities.
     * The card is verified at parse — unsigned, badly signed, or expired cards
     * are rejected here, so a stale peer disappears from discovery without any
     * background cleanup.
     * @param baseUrl - the peer's base URL.
     * @returns the verified card, or `undefined` when unreachable, malformed, or rejected.
     */
    fetchCard(baseUrl: string): Promise<A2aPeerCard | undefined>;
    /**
     * The diagnosing half of {@link fetchCard}: the same fetch and verification
     * with the failure stage preserved, so a probe can tell a down node from a
     * distrusted card.
     * @param baseUrl - the peer's base URL.
     * @returns the verified card, or the failure's stage and detail.
     */
    fetchCardDetail(baseUrl: string): Promise<CardFetchOutcome>;
    /**
     * Extract the reply text from a route result member: the wire carries a
     * plain string, a `{text}` object, or anything else JSON-encoded.
     * @param inner - the raw `result` member of a route response.
     * @param fallback - what a nullish member encodes as.
     * @returns the reply text.
     */
    private replyText;
    /**
     * Route directly to a peer node's `/a2a/direct` endpoint. The peer steers
     * the message into its live agent (or the named session team's agent) and
     * answers within its own final-reply budget.
     * @param baseUrl - the peer's base URL.
     * @param team - target team name (the peer's own or a session team).
     * @param message - request text.
     * @param contextId - context id from a prior reply, for multi-turn.
     * @param signal - caller cancellation.
     * @param callerSession - caller label overriding the node's label (the calling session's node label).
     * @returns the canonical route result (success or explicit failure).
     */
    routeDirect(baseUrl: string, team: string, message: string, contextId?: string, signal?: AbortSignal, callerSession?: string, asyncMode?: boolean, taskIdFromCaller?: string, callbackAddress?: string, guard?: string, cancelTaskId?: string, handoff?: WireHandoffPayload): Promise<A2aRouteResult>;
    /**
     * Query a peer's `/a2a/query` outcome surface (W7 slice 2): read-only
     * lookup of one claimed task's settled outcome. The fingerprint is the
     * authorization — the caller recomputes it from the exact submit fields
     * with the shared `peerPayloadFingerprint`. Every transport-level failure
     * (network miss, HTTP error, unparseable or malformed body, empty fields)
     * answers `undefined`: a query that cannot complete carries no increment
     * of information, never a verdict.
     */
    queryOutcome(baseUrl: string, taskId: string, fingerprint: string, signal?: AbortSignal): Promise<A2aQueryAnswer | undefined>;
}
/** The typed `/a2a/query` answer, 1:1 with the wire body's four states. */
export type A2aQueryAnswer = {
    readonly found: false;
    readonly reason: 'unknown-task' | 'payload-mismatch';
} | {
    readonly found: true;
    readonly status: 'pending';
} | {
    readonly found: true;
    readonly status: 'completed';
    readonly receiptDelivery?: 'delivered' | 'refused';
    readonly reply: string;
    readonly settledAt: string;
    readonly truncated?: boolean;
} | {
    readonly found: true;
    readonly status: 'failed';
    readonly error: string;
    readonly settledAt: string;
    readonly truncated?: boolean;
};
