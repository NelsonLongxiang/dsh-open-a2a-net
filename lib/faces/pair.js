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
import { createPublicKey, randomBytes } from 'node:crypto';
import { canvasOwnerFingerprint } from "../canvas-id.js";
import { encodePublicKey } from "../card.js";
import { sameHostUrl } from "../live-net-config.js";
import { isRootOriginUrl, ORIGIN_CLAIM_SKEW_MS, originOf } from "../origin-claim.js";
import { halfFor, PAIR_TTL_MAX_MS, PAIR_VERSION, PAIR_WIRE_MAX, signPairBlueprint, verifyPairBlueprint, } from "../pair-blueprint.js";
import { validatePairAutoAdmission } from "../pair-admission.js";
import { hostKeyFingerprint, INVITE_ADDRESSES_MAX, INVITE_VERSION, inviteMatchesKey, PairInviteBook, PairRateLimit, PendingPairs, } from "../pair-intake.js";
import { clickLink } from "../owner-clicks.js";
import { computePairedNetworkDelta, PAIRED_AUDIENCES_MAX, PAIRED_PEERS_MAX, PAIRED_REVIEW_NOTE_MAX, PAIRED_REVIEW_PAIR_BASES, PAIRED_TEXT_MAX, PairedPeers, planPairedNetworkRollback, reviewMismatch, validReviewNote, } from "../paired-peers.js";
import { carriesRelayHeader } from "../relay-hop.js";
import { GRANT_ID, RelayGrants } from "../relay-grants.js";
import { readRelayOffer } from "../relay-offer.js";
import { checkRelayedProposal } from "../relay-pair-intake.js";
import { inviteIdOf, inviteProofOf, pairPendingHolds, signPairPending } from "../relay-pair-proof.js";
import { OWNER_DELEGATE_HEADER } from "../superagent/host/owner-delegate.js";
import { browserOwnerProof } from "../superagent/host/owner-proof.js";
import { applyNetworkOp, blueprintHttpUrl } from "../superagent/host/staffing.js";
import { offersForInvite, relayCardFrom, relayOffersFrom } from "./relay-contact.js";
import { RELAY_FORWARD_PATH } from "./relay-forward.js";
import { pairingIn } from "./relay-grant.js";
import { registerFace } from "./route-policy.js";
const PAIR_FETCH_TIMEOUT_MS = 10_000;
const FINGERPRINT_HEX = /^[0-9a-f]{64}$/;
const PAIR_ID_RE = /^pair_[0-9a-f]{16}$/;
/** #1477 3b-5 §6: proposals through a relay kept for a retry at once; the oldest goes first. */
export const RELAY_PROPOSALS_MAX = 32;
/** #1477 3b-5 §8: one grant cell of a relay's offer as this host confirms it, under its pairing with the relay. */
const relayGrantTerms = (cell, relayPairId) => ({
    id: cell[0], generation: Number(cell[1]), scope: cell[2], notBefore: cell[3], expiresAt: cell[4], relayPairId,
});
/**
 * #282 S1: map every control-face refusal code on `/__dsh_a2a/pair` to one concrete next step.
 * Wire-face refusals on `/a2a/pair/propose` stay opaque `404` (except `429 rate-limited`).
 */
export function pairRefusalNext(code) {
    switch (code) {
        case 'method':
            return 'use GET /__dsh_a2a/pair to read state, or POST with action invite|relay-offers|propose|accept|reject|review-pair|revoke|unpair|link-check';
        case 'owner-auth-unavailable':
            return 'restore or upgrade the host DSH browser owner auth service, then retry';
        case 'owner-delegate':
            return 'host pairing requires the logged-in DSH browser owner directly; an owner-delegate token cannot authorize it';
        case 'owner-proof':
            return 'retry from a logged-in DSH browser owner session; API credentials cannot authorize host pairing';
        case 'body':
        case 'too-large':
            return 'send a JSON object within 32 KiB with a valid action and parameters';
        case 'action':
            return 'pass action: "invite", "relay-offers", "propose", "accept", "reject", "review-pair", "revoke", "unpair", or "link-check"';
        case 'address':
            return 'pass valid plain http(s) host URLs without credentials; for propose, ownAddress must match one of this host\'s confirmed pairing addresses (its card\'s address and originClaimUrl); through a relay, the address the relay holds for this host must share its origin with one of them: set originClaimUrl to it, or pair with the relay again from one of them';
        case 'invite':
            return 'pass an unexpired v1 PairInvite returned by the other host\'s POST /__dsh_a2a/pair { action: "invite" }';
        case 'target':
            return 'pass targetUrl matching one of the plain http(s) addresses carried in the invite';
        case 'ops':
            return 'omit ops for symmetric peer linking, or pass non-empty own and peer network op lists from the allowed pair ops';
        case 'ops-scope':
            return 'each pairing op may only target the paired peer URL or this host\'s own invite/pair addresses; third-party targets and network.audience.remove are refused';
        case 'self-pair':
            return 'use an invite issued by a different host; a host cannot pair with itself';
        case 'peer-unreachable':
            return 'verify the peer host is running and reachable at targetUrl with a valid signed agent card, then retry';
        case 'key-mismatch':
            return 'the card fetched from targetUrl, or handed back by the relay, does not match the invite\'s full public-key fingerprint; obtain a fresh invite from the intended host';
        case 'peer-refused':
            return 'the peer rejected the pairing proposal (invite expired/used, rate limit, pending cap, or card mismatch); ask the peer\'s owner for a fresh invite and retry; through a relay, the 404 may be the relay\'s own refusal too: ask the relay\'s owner, whose log names it';
        case 'id':
            return 'pass a valid pairId (pair_<16 hex>)';
        case 'grant':
            return 'pass grantId, generation, reverseId and reverseGeneration: the ids and generations of the two grants of the offer the owner agreed to, as relay-offers lists them (the first two cells of its grant and of its reverse; a generation as a whole number)';
        case 'unknown':
            return 'run GET /__dsh_a2a/pair to list current pending proposals and paired peers, then retry with a valid id';
        case 'wrong-host':
        case 'invalid-blueprint':
            return 'the stored proposal does not match this host\'s current identity or signature; reject it and start a fresh pairing';
        case 'op-conflict':
            return 'inspect current network settings via GET /__dsh_a2a/net-doctor and propose ops that apply cleanly to this host';
        case 'exists':
            return 'this host is already actively paired with that peer address or public key; unpair or revoke it first if you intend to replace it';
        case 'revoked':
            return 'this peer has a revocation tombstone, which is never reviewed or used again; to pair with it again, propose or accept a new pairing with replaceRevoked: true after owner confirmation, or leave it revoked';
        case 'full':
            return 'paired-peers.json has reached its 256-entry capacity; unpair an unused active peer before adding a new one';
        case 'unreadable':
            return 'inspect and repair <dsh-home>/a2a/paired-peers.json before retrying; this host refuses to overwrite an unreadable pairing book';
        case 'write-failed':
            return 'check home config and <dsh-home>/a2a/ file permissions and disk space, then retry';
        case 'rate-limited':
            return 'wait a minute before sending another pairing proposal, or reading a relay\'s offers again, from this address';
        case 'auto-admit-disabled':
            return 'enable pairReceiverAutoAdmit in host config to allow receiver-side auto-admission on accept, or omit admit';
        case 'admit':
            return 'pass admit: { canvas, member } or { canvas, requester } with no extra fields (home and ownerKey are derived strictly by the host)';
        case 'admit-scope':
            return 'admit.member must belong strictly to the paired blueprint\'s verified other host; admit.requester must be a remote CLI handle actively deposited on that exact paired host';
        case 'admit-canvas':
            return 'create the target canvas on this host first (or pass an existing local canvas name in admit.canvas)';
        case 'admit-target':
            return 'admit.requester targets only an existing superagent team canvas on this host';
        case 'admit-failed':
            return 'check the target canvas capacity, existing member key bindings, or conflicting CLI home pin on this host, then retry';
        case 'review-basis':
            return 'pass basis: "peer-host-ui" (you read the fingerprint and address on the peer host\'s own interface) or "offline" (you checked them with the peer\'s owner outside the network); a request, a cached card or a relayed message is no basis';
        case 'review-fingerprint':
            return 'pass the peer\'s full 64-hex key fingerprint as read on the peer host itself; it must be the key this pairing pinned (GET /__dsh_a2a/pair lists each one)';
        case 'review-note':
            return 'pass note as 1 to 200 characters of plain text giving the details of your basis (whose interface, when), with the invite code left out; or leave note out';
        case 'review-address':
            return 'pass 1 to 8 root origins (scheme://host[:port]) that this pairing already holds as its address or an audience';
        case 'admit-relay':
            return 'accept a pairing proposed through a relay without admit; this host reaches that peer only through the relay, which admission does not use';
        case 'relay-offer':
            return 'the pairing with the relay this proposal came through is no longer in force here; reject the proposal and ask the peer to propose again through a relay this host is paired with';
        case 'relay-grants':
            return 'the pairing was not written because the relay grants its offer names could not be confirmed, for the reason the error gives; GET /__dsh_a2a/relay-grants shows what the book holds (a revoked or newer grant of the same id, or a full or unreadable book); then do the step again: accept the proposal again or reject it on the host it came to, or propose again with the same invite on the host that proposed';
        case 'relay-grants-unwithdrawn':
            return 'the pairing was written but its relay grants were not, and it could not be withdrawn: check the disk under <dsh-home>/a2a/, unpair it (action unpair with its id), then accept the proposal again or reject it on the host it came to, or propose again with the same invite on the host that proposed';
        case 'relay-pairing':
            return 'pick a relay this host is paired with and whose pairing its owner reviewed (review-pair); GET /__dsh_a2a/pair lists each pairing';
        case 'relay-grants-unreadable':
            return 'inspect and repair <dsh-home>/a2a/relay-grants.json before retrying; until it reads, this host cannot tell which grants it holds';
        case 'relay-refused':
            return 'the relay answered 404: a relay older than first contact through a relay does, and any relay does for a request it refuses (its log says why); ask the relay\'s owner to upgrade it or to check this host\'s pairing there';
        case 'relay-unreachable':
            return 'the relay did not answer, or could not read the peer\'s card; check that the relay is running and reaches the peer, then retry';
        case 'relay-answer':
            return 'the relay\'s answer, or the card it handed back, could not be read; check that the relay runs a version that offers first contact through a relay, then retry';
        case 'no-offer':
            return 'the relay offers no grant pair for this invite, or not the one given: read its offers again (relay-offers) and propose under one it shows, once the owner has looked at it (a grant the relay\'s owner changed keeps its id under another generation); when it shows none, its owner approves the pair of this host and the peer with approve-pair and the pair face, and the peer\'s address the relay holds must be one the invite lists; a grant id this host already holds is not offered again; a proposal that went out with this invite goes only under its first grant until the invite ends, so when the relay no longer offers that grant, propose with a fresh invite from the peer\'s owner';
        case 'kept-grant':
            return 'a proposal that went out with this invite goes again only under the grant it went out under, until the invite ends: propose under that grant while the relay offers it, or else with a fresh invite from the peer\'s owner';
        case 'peer-unsupported':
            return 'the peer does not take a pairing proposal through a relay yet (its card does not declare relayPair); upgrade the peer, or pair directly';
        case 'receipt':
            return 'the answer through the relay is not the peer\'s signed receipt for this proposal, so nothing was written; propose again with the same invite, which sends the same proposal through the same grant';
        case 'own-card':
            return 'this host publishes no signed card yet (announce is off, or its web server has not started); reading a relay\'s offers and proposing through a relay both need it, so turn announce on and restart the host, then try again';
        case 'card-too-large':
            return 'this host\'s card and the blueprint exceed the 32 KiB a pairing proposal may carry; remove zone records from this host, then propose again';
        case 'link-check-unavailable':
            return 'link-check is not wired on this host; run GET /__dsh_a2a/net-doctor instead';
        default:
            return 'inspect the error in this reply, correct the request, and retry';
    }
}
const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
/** One direction of a check, with the way it went when the host that sent it says so (#1477 3b-5 slice 5b, §10). */
function evaluateLinkCheckDirection(raw, peer) {
    const relay = isRecord(raw.relay) && typeof raw.relay.relayPairId === 'string' && PAIR_ID_RE.test(raw.relay.relayPairId)
        && typeof raw.relay.grantId === 'string' && GRANT_ID.test(raw.relay.grantId)
        ? { relayPairId: raw.relay.relayPairId, grantId: raw.relay.grantId }
        : undefined;
    const via = raw.via === 'relay' && relay !== undefined ? { via: 'relay', relay } : raw.via === 'direct' ? { via: 'direct' } : {};
    return { ...directionOf(raw, peer), ...via };
}
function directionOf(raw, peer) {
    const status = typeof raw.status === 'string' ? raw.status : 'error';
    const answer = isRecord(raw.answer) ? raw.answer : undefined;
    const you = answer !== undefined && isRecord(answer.you) ? answer.you : undefined;
    const misses = Array.isArray(you?.audienceMisses)
        ? you.audienceMisses
        : Array.isArray(raw.audienceMisses)
            ? raw.audienceMisses
            : [];
    const httpStatus = typeof raw.httpStatus === 'number' ? raw.httpStatus : undefined;
    const error = typeof raw.error === 'string' ? raw.error : undefined;
    const rawReason = typeof raw.reason === 'string' ? raw.reason : undefined;
    if (status === 'ok' && misses.length > 0) {
        return {
            ok: false,
            status: 'degraded',
            peer,
            reason: 'audience-miss',
            audienceMisses: misses,
            ...(answer !== undefined ? { answer } : {}),
        };
    }
    if (status === 'degraded') {
        return {
            ok: false,
            status: 'degraded',
            peer,
            reason: rawReason ?? (misses.length > 0 ? 'audience-miss' : 'degraded'),
            ...(misses.length > 0 ? { audienceMisses: misses } : {}),
            ...(answer !== undefined ? { answer } : {}),
        };
    }
    if (status === 'ok') {
        if (answer !== undefined && (answer.ok === false || (you !== undefined && you.inPeers === false))) {
            return { ok: false, status: 'degraded', peer, reason: 'peer-not-admitted', answer };
        }
        return { ok: true, status: 'ok', peer, ...(answer !== undefined ? { answer } : {}) };
    }
    return {
        ok: false,
        status,
        peer,
        ...(rawReason !== undefined ? { reason: rawReason } : {}),
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        ...(error !== undefined ? { error } : {}),
        ...(answer !== undefined ? { answer } : {}),
    };
}
/**
 * #838 S2d: combine both directions of a bilateral link-check (local -> peer `outbound` AND peer -> local `inbound`
 * carried in `answer.reverse`). Reports `ok: true, status: 'ok'` ONLY when BOTH directions succeed with empty
 * `you.audienceMisses`; degrades with explicit `reasons` otherwise.
 */
export function evaluateBilateralLinkCheck(peer, rawOutbound) {
    const outbound = evaluateLinkCheckDirection(rawOutbound, peer);
    const rawAnswer = isRecord(rawOutbound.answer) ? rawOutbound.answer : undefined;
    let inbound;
    if (rawAnswer === undefined) {
        inbound = { ok: false, status: 'skipped', peer, reason: 'outbound-failed' };
    }
    else if (!isRecord(rawAnswer.reverse)) {
        inbound = { ok: false, status: 'unsupported', peer, reason: 'peer-did-not-return-reverse' };
    }
    else {
        const revPeer = typeof rawAnswer.reverse.peer === 'string' ? rawAnswer.reverse.peer : peer;
        inbound = evaluateLinkCheckDirection(rawAnswer.reverse, revPeer);
    }
    const reasons = [];
    if (!outbound.ok)
        reasons.push(`outbound:${outbound.reason ?? outbound.status}`);
    if (!inbound.ok)
        reasons.push(`inbound:${inbound.reason ?? inbound.status}`);
    const ok = outbound.ok && inbound.ok;
    const status = ok
        ? 'ok'
        : (outbound.status === 'ok' || outbound.status === 'degraded' ? 'degraded' : outbound.status);
    return { ok, status, bilateral: true, peer, outbound, inbound, reasons };
}
const cleanText = (value, fallback) => {
    const s = typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback.trim();
    return (s === '' ? 'peer' : s).slice(0, PAIRED_TEXT_MAX);
};
function normalizeAddresses(raw, fallback) {
    const list = raw === undefined ? [...fallback] : Array.isArray(raw) ? raw : undefined;
    if (list === undefined)
        return undefined;
    const out = [];
    for (const item of list) {
        if (typeof item !== 'string' || !blueprintHttpUrl(item))
            return undefined;
        if (!out.includes(item))
            out.push(item);
    }
    if (out.length === 0 || out.length > INVITE_ADDRESSES_MAX)
        return undefined;
    return out;
}
function parseInviteInput(raw, now) {
    if (!isRecord(raw))
        return undefined;
    if (raw.v !== INVITE_VERSION || typeof raw.nonce !== 'string' || raw.nonce.length === 0 || raw.nonce.length > 128)
        return undefined;
    if (typeof raw.fingerprint !== 'string' || !FINGERPRINT_HEX.test(raw.fingerprint))
        return undefined;
    if (!Number.isSafeInteger(raw.expires) || raw.expires <= now)
        return undefined;
    const addresses = normalizeAddresses(raw.addresses, []);
    if (addresses === undefined)
        return undefined;
    return { v: INVITE_VERSION, nonce: raw.nonce, fingerprint: raw.fingerprint, addresses, expires: raw.expires };
}
function parseOpList(raw) {
    if (!Array.isArray(raw) || raw.length === 0)
        return undefined;
    const out = [];
    for (const item of raw) {
        if (!isRecord(item) || typeof item.op !== 'string' || !isRecord(item.params))
            return undefined;
        const params = {};
        for (const [k, v] of Object.entries(item.params)) {
            if (typeof v !== 'string')
                return undefined;
            params[k] = v;
        }
        out.push({ op: item.op, params });
    }
    return out;
}
async function readBoundedJson(req, maxBytes) {
    const chunks = [];
    let size = 0;
    try {
        for await (const chunk of req) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            size += buf.length;
            if (size > maxBytes)
                return { ok: false, code: 'too-large' };
            chunks.push(buf);
        }
    }
    catch {
        return { ok: false, code: 'body' };
    }
    const raw = Buffer.concat(chunks);
    const text = raw.toString('utf8');
    if (Buffer.byteLength(text, 'utf8') > maxBytes)
        return { ok: false, code: 'too-large' };
    try {
        return { ok: true, body: JSON.parse(text), raw };
    }
    catch {
        return { ok: false, code: 'body' };
    }
}
/**
 * #838 S2a-4 security boundary: a pairing proposal's operations for one host may ONLY touch entries
 * belonging to the paired peer (`peerUrl`) or this host's own invite/pair addresses (`allowedLocalAudiences`).
 * Third-party peers, third-party `originClaimByPeer` entries, arbitrary audiences, and `network.audience.remove`
 * (which could break existing third-party peers sharing an audience) are refused.
 */
export function pairOpsScopeRefusal(ops, scope) {
    const isPeer = (url) => sameHostUrl(url, scope.peerUrl);
    const isLocalAudience = (url) => scope.allowedLocalAudiences.some(addr => sameHostUrl(addr, url));
    for (const step of ops) {
        if (step.op === 'network.peer.add' || step.op === 'network.peer.remove') {
            const url = step.params.url ?? '';
            if (!isPeer(url))
                return `${step.op} target ${url} does not match the paired peer ${scope.peerUrl}`;
        }
        else if (step.op === 'network.originClaimByPeer.set') {
            const peer = step.params.peer ?? '';
            const url = step.params.url ?? '';
            if (!isPeer(peer))
                return `network.originClaimByPeer.set peer ${peer} does not match the paired peer ${scope.peerUrl}`;
            if (url !== '' && !isLocalAudience(url))
                return `network.originClaimByPeer.set claim url ${url} is not one of this host's pair addresses`;
        }
        else if (step.op === 'network.audience.add') {
            const url = step.params.url ?? '';
            if (!isLocalAudience(url))
                return `network.audience.add url ${url} is not one of this host's pair addresses`;
        }
        else if (step.op === 'network.audience.remove') {
            return 'network.audience.remove is not allowed in a pairing proposal (it could remove an audience used by existing third-party peers)';
        }
        else {
            return `operation ${String(step.op)} is not allowed in a pairing proposal`;
        }
    }
    return undefined;
}
/** Dry-run one host's half against current network settings using the same `applyNetworkOp` rules as staffing blueprints. */
function simulateHalfOps(ops, initial) {
    let state = {
        ...initial,
        peers: [...initial.peers],
        originClaimAudiences: [...initial.originClaimAudiences],
        originClaimByPeer: { ...initial.originClaimByPeer },
    };
    const keys = new Set();
    for (const step of ops) {
        const out = applyNetworkOp(step.op, step.params, state);
        if (!out.ok)
            return out;
        state = out.next;
        for (const k of out.keys) {
            if (k === 'peers' || k === 'originClaimAudiences' || k === 'originClaimByPeer')
                keys.add(k);
        }
    }
    return { ok: true, next: state, keys };
}
/** Pre-check whether `PairedPeers.add` will accept `(baseUrl, publicKey)` before burning an invite or mutating config. */
function checkPairedEligible(rows, candidate, replaceRevoked) {
    if (rows === undefined)
        return { ok: false, status: 503, code: 'unreadable', error: 'paired-peers.json is unreadable; refusing to modify pairing state' };
    const candidateFp = candidate.publicKey === undefined ? undefined : hostKeyFingerprint(candidate.publicKey);
    const matches = (row) => sameHostUrl(row.baseUrl, candidate.baseUrl)
        || (candidateFp !== undefined && hostKeyFingerprint(row.publicKey) === candidateFp);
    if (rows.some(row => (candidate.id !== undefined && row.id === candidate.id) || (row.revokedAt === null && matches(row)))) {
        return { ok: false, status: 409, code: 'exists', error: 'an active pairing already exists for this peer address or public key' };
    }
    if (!replaceRevoked && rows.some(matches)) {
        return { ok: false, status: 409, code: 'revoked', error: 'this peer has a revocation tombstone; pass replaceRevoked: true after owner confirmation to re-pair' };
    }
    const kept = rows.filter(row => !matches(row));
    if (kept.length >= PAIRED_PEERS_MAX) {
        return { ok: false, status: 409, code: 'full', error: `paired-peers.json already holds ${String(PAIRED_PEERS_MAX)} entries` };
    }
    return { ok: true };
}
function statusForPairedRefusal(reason) {
    if (reason === 'unreadable')
        return 503;
    if (reason === 'unknown')
        return 404;
    if (reason === 'input')
        return 400;
    return 409;
}
export function registerPairFaces(webServer, d) {
    const now = d.now ?? (() => Date.now());
    const ownPublicKey = encodePublicKey(createPublicKey(d.nodePrivateKey));
    const ownFp8 = canvasOwnerFingerprint(ownPublicKey);
    const ownFingerprint = hostKeyFingerprint(ownPublicKey) ?? '';
    const ownHostId = () => `${d.ownTeam()}@${ownFp8}`;
    const newPairId = d.pairId ?? (() => `pair_${randomBytes(8).toString('hex')}`);
    const inviteBook = new PairInviteBook(now, d.nonce);
    const pendingPairs = new PendingPairs(now);
    d.clicks?.push(() => pendingPairs.list().map(({ pairId: id, proposal: { peerName }, receivedAt, expires }) => ({ id, kind: 'host', name: peerName, since: receivedAt, until: expires, link: clickLink(id) })));
    const rateLimit = new PairRateLimit(now);
    const pairedPeers = new PairedPeers(d.pairedPeersPath, now);
    const sendJson = (res, status, body, extraHeaders) => {
        const payload = JSON.stringify(body);
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...extraHeaders });
        res.end(payload);
    };
    const refuseControl = (res, status, code, error) => sendJson(res, status, { ok: false, code, error, next: pairRefusalNext(code) });
    /** #1477 3b-5 slice 4: what each refusal from the relay is told to this host's owner as. */
    const RELAY_CONTACT = {
        'relay-pairing': [409, 'relay-pairing'], refused: [502, 'relay-refused'], busy: [429, 'rate-limited'], unreachable: [502, 'relay-unreachable'], answer: [502, 'relay-answer'], card: [409, 'key-mismatch'],
    };
    /**
     * #1477 3b-5 (docs/design/1477-relay-first-contact.md §3 step 2, §4.1, §4.3): what this host reads before it proposes to
     * an invite's host through a relay it is paired with: the relay's offers that fit the invite, and the card the relay reads
     * for the first of them, under the invite's key. The invite, which the owner got by a way independent of the relay, is
     * the anchor; the relay only carries.
     * @param relayPairId this host's pairing with the relay, as the owner picks it
     * @param invite the invite the other host's owner issued
     * @returns the pairing, the offers in the relay's order, and the card; or the refusal to answer with
     */
    const relayContact = async (relayPairId, invite) => {
        if (typeof relayPairId !== 'string' || !PAIR_ID_RE.test(relayPairId))
            return { ok: false, status: 400, code: 'id', error: 'relayPairId must be pair_<16 hex>' };
        if (invite.fingerprint === ownFingerprint)
            return { ok: false, status: 400, code: 'self-pair', error: 'a host cannot pair with itself' };
        const rows = pairedPeers.list();
        if (rows === undefined)
            return { ok: false, status: 503, code: 'unreadable', error: 'paired-peers.json is unreadable' };
        const relay = rows.find(row => row.id === relayPairId && row.revokedAt === null);
        if (relay === undefined)
            return { ok: false, status: 404, code: 'unknown', error: `no active pairing ${relayPairId}` };
        const grants = new RelayGrants(d.relayGrantsPath, pairingIn(pairedPeers), now);
        if (grants.list() === undefined)
            return { ok: false, status: 503, code: 'relay-grants-unreadable', error: 'relay-grants.json is unreadable' };
        // This host signs what it sends R under the card it publishes, which announce sets with the claim's anchor: with no card,
        // R would refuse the unsigned request, and the owner would be sent to R's owner for what is this host's to set.
        const own = d.ownCard();
        if (own === undefined)
            return { ok: false, status: 503, code: 'own-card', error: 'this host publishes no signed card' };
        const contact = { peerFetch: d.peerFetch, sign: d.originClaim, now, timeoutMs: PAIR_FETCH_TIMEOUT_MS };
        const refused = (why, what) => {
            const [status, code] = RELAY_CONTACT[why.reason];
            return { ok: false, status, code, error: `${what} through ${relay.id}: ${why.reason}${why.detail !== undefined ? ` (${why.detail})` : ''}` };
        };
        const read = await relayOffersFrom(relay, contact);
        if (!read.ok)
            return refused(read, 'could not read the relay\'s offers');
        const offers = offersForInvite(read.offers, { ownKeyFp: ownFingerprint, invite, held: id => grants.lookup(id).state !== 'none' });
        const first = offers[0];
        if (first === undefined)
            return { ok: false, status: 409, code: 'no-offer', error: `relay ${relay.id} offers no grant pair for this invite` };
        const card = await relayCardFrom(relay, first, invite, contact);
        if (!card.ok)
            return refused(card, 'could not read the peer\'s card');
        return { ok: true, relay, offers, card: card.card, own };
    };
    // Wire intake returns ONE bare opaque answer for every refusal except 429 rate-limited (#1218).
    const notFound = (res) => sendJson(res, 404, { ok: false, error: 'not found' });
    /** Browser owner ONLY: rejects missing login, API peers, and owner delegates (`delegate: false`). */
    const requireBrowserOwnerOnly = (req, res) => {
        if (req.headers[OWNER_DELEGATE_HEADER] !== undefined) {
            refuseControl(res, 403, 'owner-delegate', 'host pairing requires the logged-in DSH browser owner; owner-delegate tokens are not accepted');
            return false;
        }
        let connection;
        try {
            connection = d.ctx.get('connection');
        }
        catch { /* fail closed below */ }
        const proof = browserOwnerProof(connection, req, { delegate: false });
        if (!proof.ok) {
            refuseControl(res, proof.status, proof.code, proof.error);
            return false;
        }
        return true;
    };
    /** #1477 L7 A: the owner's confirmation of a new pairing is its review for the pinned-key path; no second review follows. */
    const confirmedReview = () => ({ by: 'browser-owner', at: new Date(now()).toISOString(), basis: 'pairing-confirmation' });
    /**
     * The owner's basis and an optional note, as review-pair and both ends of a pairing through a relay take them. The note
     * is read with the basis, so a request wrong in both its note and its fingerprint is refused for the note.
     */
    const basisInput = (body) => {
        const basis = typeof body.basis === 'string' ? body.basis : '';
        if (!PAIRED_REVIEW_PAIR_BASES.includes(basis))
            return { ok: false, code: 'review-basis', error: `basis must be one of ${PAIRED_REVIEW_PAIR_BASES.join(', ')}` };
        const note = body.note;
        if (note !== undefined && !validReviewNote(note)) {
            return { ok: false, code: 'review-note', error: `note must be 1 to ${String(PAIRED_REVIEW_NOTE_MAX)} characters of plain text, with no invite code` };
        }
        return { ok: true, basis: basis, ...(typeof note === 'string' ? { note } : {}) };
    };
    /**
     * #1477 L7 A: the owner's own check of a peer, as `review-pair` and accepting a pairing proposed through a relay (3b-5
     * §7.1) take it: where it was read (`basis`), the full fingerprint and the root origins checked, and the owner's note.
     */
    const reviewInput = (body) => {
        const given = basisInput(body);
        if (!given.ok)
            return given;
        const fingerprint = typeof body.fingerprint === 'string' ? body.fingerprint : '';
        if (!/^[0-9a-f]{64}$/.test(fingerprint))
            return { ok: false, code: 'review-fingerprint', error: 'fingerprint must be the full 64-hex key fingerprint, lower case' };
        const addresses = Array.isArray(body.addresses) ? body.addresses : [];
        if (addresses.length === 0 || addresses.length > PAIRED_AUDIENCES_MAX || !addresses.every(a => typeof a === 'string' && isRootOriginUrl(a))) {
            return { ok: false, code: 'review-address', error: `addresses must be 1 to ${String(PAIRED_AUDIENCES_MAX)} root origins` };
        }
        return { ...given, fingerprint, addresses: addresses };
    };
    /**
     * #1477 C-min (O3 A): the canonical root origins a pairing confirmation is allowed to record as
     * `verifiedCallerUrls`. Order is preserved, duplicates collapse by origin, and a non-root address
     * (a path, a query, a bare host prefix) is dropped rather than stored in a non-canonical form.
     */
    const confirmedRootOrigins = (urls) => {
        const out = [];
        for (const url of urls) {
            if (!isRootOriginUrl(url))
                continue;
            const origin = originOf(url);
            if (origin === '' || out.includes(origin))
                continue;
            out.push(origin);
            if (out.length >= PAIRED_AUDIENCES_MAX)
                break;
        }
        return out;
    };
    /**
     * Confirmed local pairing addresses belonging to this host (`ownCardUrl` and configured `originClaimUrl`).
     * Deliberately excludes global `originClaimAudiences` (which may hold audiences for existing third-party peers)
     * and never accepts unverified request-supplied URLs.
     */
    const confirmedOwnAddresses = () => {
        const net = d.currentNetwork();
        const raw = [d.ownCardUrl(), net.originClaimUrl];
        const out = [];
        for (const candidate of raw) {
            if (blueprintHttpUrl(candidate) && !out.some(existing => sameHostUrl(existing, candidate)))
                out.push(candidate);
            if (out.length >= INVITE_ADDRESSES_MAX)
                break;
        }
        return out;
    };
    /** Apply `ops` via `writeNetwork` and persist `PairedPeers.add`, rolling back the network write if `add` fails. */
    const commitHalfAndPair = (ops, input, replaceRevoked) => {
        const before = d.currentNetwork();
        const simulated = simulateHalfOps(ops, before);
        if (!simulated.ok)
            return { ok: false, status: 409, code: 'op-conflict', error: simulated.error };
        const patch = {
            ...(simulated.keys.has('peers') ? { peers: simulated.next.peers } : {}),
            ...(simulated.keys.has('originClaimAudiences') ? { originClaimAudiences: simulated.next.originClaimAudiences } : {}),
            ...(simulated.keys.has('originClaimByPeer') ? { originClaimByPeer: simulated.next.originClaimByPeer } : {}),
        };
        const rollback = {
            ...(simulated.keys.has('peers') ? { peers: before.peers } : {}),
            ...(simulated.keys.has('originClaimAudiences') ? { originClaimAudiences: before.originClaimAudiences } : {}),
            ...(simulated.keys.has('originClaimByPeer') ? { originClaimByPeer: before.originClaimByPeer } : {}),
        };
        const wrote = Object.keys(patch).length > 0 ? d.writeNetwork(patch) : { ok: true };
        if (!wrote.ok)
            return { ok: false, status: 500, code: 'write-failed', error: wrote.error };
        const appliedNetwork = computePairedNetworkDelta(before, simulated.next);
        const enrichedInput = appliedNetwork !== undefined ? { ...input, appliedNetwork } : input;
        let added;
        try {
            added = pairedPeers.add(enrichedInput, { replaceRevoked });
        }
        catch (error) {
            if (Object.keys(rollback).length > 0)
                d.writeNetwork(rollback);
            return { ok: false, status: 500, code: 'write-failed', error: error instanceof Error ? error.message : String(error) };
        }
        if (!added.ok) {
            if (Object.keys(rollback).length > 0)
                d.writeNetwork(rollback);
            return { ok: false, status: statusForPairedRefusal(added.reason), code: added.reason, error: `paired-peers refused: ${added.reason}` };
        }
        return { ok: true, peer: added.peer };
    };
    /**
     * #1477 3b-5 §6, §8: the two grants of a pairing made through a relay, confirmed in one audited step once the pairing
     * they pin is written. When they cannot be written, the pairing is withdrawn. Both ends write this way: B on accept, A on
     * the peer's receipt.
     * @param req the owner's request, whose proof audits the step
     * @param pairId the pairing just written
     * @param grants the two grants as this host confirms them
     * @returns the rows written, or the refusal to answer with
     */
    const confirmRelayGrants = (req, pairId, grants) => {
        const audited = rows => {
            let connection;
            try {
                connection = d.ctx.get('connection');
            }
            catch { /* refused below */ }
            const proof = browserOwnerProof(connection, req, { delegate: false, deferAudit: true });
            return proof.ok && proof.commit({
                action: 'relay-grant.confirm', target: rows.map(row => row.id).join(' '), generation: rows.map(row => row.generation).join(' '),
                pairings: Object.keys(rows[0].pinned),
            });
        };
        let refused;
        try {
            const confirmed = new RelayGrants(d.relayGrantsPath, pairingIn(pairedPeers), now).confirmAll(grants, audited);
            if (confirmed.ok)
                return { ok: true, grants: confirmed.grants };
            refused = { status: confirmed.reason === 'unreadable' || confirmed.reason === 'audit' ? 503 : 409, error: `relay grants refused: ${confirmed.reason}` };
        }
        catch (error) {
            d.logger?.warn(`a2a pair: the relay grants of ${pairId} could not be written: ${error instanceof Error ? error.message : String(error)}`);
            refused = { status: 500, error: 'relay grants could not be written' };
        }
        let withdrawn = false;
        try {
            withdrawn = pairedPeers.unpair(pairId).ok;
        }
        catch { /* reported below */ }
        if (!withdrawn) {
            d.logger?.warn(`a2a pair: ${pairId} stays paired without its relay grants; unpair it`);
            return { ok: false, status: 500, code: 'relay-grants-unwithdrawn', error: `${refused.error}; the pairing ${pairId} was written and could not be withdrawn` };
        }
        return { ok: false, status: refused.status, code: 'relay-grants', error: refused.error };
    };
    /** #1477 3b-5 §6: this host's proposals through a relay, by invite id, kept for a retry until the receipt or the invite's end. */
    const relayProposals = new Map();
    /**
     * #1477 3b-5 §4.2, §5.2, §5.3, §6 (slice 4): this host proposes to the invite's host through a relay it is paired with,
     * under the first of the relay's offers that fits, and writes its own half on the receipt the peer signed: the pairing,
     * with the owner's basis and the relay it went through, then the offer's two grants. The body carries no nonce, only the
     * invite's id and proof, and this host's own signed card; the claim is for the peer's address. A proposal is kept until
     * its receipt or the invite's end, and proposing again with the invite sends the same body through the same grant, with
     * a fresh claim (§6).
     */
    const proposeThroughRelay = async (req, res, body, invite) => {
        const ts = now();
        for (const [id, kept] of relayProposals)
            if (kept.expires <= ts)
                relayProposals.delete(id);
        const given = basisInput(body);
        if (!given.ok) {
            refuseControl(res, 400, given.code, given.error);
            return;
        }
        // The owner agrees to the offer it was shown (§8): the proposal names both its grants with their generations and goes
        // under that offer only. A grant the relay's owner changed since keeps its id, under another generation and terms.
        const grantId = typeof body.grantId === 'string' ? body.grantId : '';
        const reverseId = typeof body.reverseId === 'string' ? body.reverseId : '';
        const generation = (value) => Number.isSafeInteger(value) && value >= 1 ? String(value) : undefined;
        const shown = { grant: generation(body.generation), reverse: generation(body.reverseGeneration) };
        if (!GRANT_ID.test(grantId) || !GRANT_ID.test(reverseId) || shown.grant === undefined || shown.reverse === undefined) {
            refuseControl(res, 400, 'grant', 'grantId, generation, reverseId and reverseGeneration must name the two grants of the offer the owner agreed to (grant_<16 hex>, a whole number from 1)');
            return;
        }
        const contact = await relayContact(body.relayPairId, invite);
        if (!contact.ok) {
            refuseControl(res, contact.status, contact.code, contact.error);
            return;
        }
        const { relay, card, own } = contact;
        const inviteId = inviteIdOf(invite.nonce);
        const kept = relayProposals.get(inviteId);
        // A kept proposal goes again under its own grant only (§6).
        if (kept !== undefined && kept.grantId !== grantId) {
            refuseControl(res, 409, 'kept-grant', `this invite's proposal went out under ${kept.grantId}, not ${grantId}`);
            return;
        }
        const offer = contact.offers.find(fits => fits.fields.grant[0] === grantId && fits.fields.grant[1] === shown.grant && fits.fields.reverse[0] === reverseId && fits.fields.reverse[1] === shown.reverse);
        if (offer === undefined) {
            refuseControl(res, 409, 'no-offer', `relay ${relay.id} does not offer ${grantId} at generation ${shown.grant} with ${reverseId} at generation ${shown.reverse} for this invite`);
            return;
        }
        const targetUrl = offer.fields.targetUrl;
        const fromUrl = confirmedOwnAddresses().find(address => originOf(address) === originOf(offer.fields.sourceUrl));
        if (fromUrl === undefined) {
            refuseControl(res, 409, 'address', `relay ${relay.id} holds ${offer.fields.sourceUrl} for this host, not one of its confirmed pairing addresses`);
            return;
        }
        const replaceRevoked = body.replaceRevoked === true;
        const pairId = kept?.pairId ?? newPairId();
        const eligible = checkPairedEligible(pairedPeers.list(), { id: pairId, baseUrl: targetUrl, publicKey: card.publicKey }, replaceRevoked);
        if (!eligible.ok) {
            refuseControl(res, eligible.status, eligible.code, eligible.error);
            return;
        }
        let text = kept?.text;
        if (text === undefined) {
            const blueprint = signPairBlueprint({
                v: PAIR_VERSION, pairId, issuedAt: ts, expires: Math.min(ts + PAIR_TTL_MAX_MS, invite.expires),
                hosts: [{ id: ownHostId(), publicKey: ownPublicKey }, { id: `${card.team}@${canvasOwnerFingerprint(card.publicKey)}`, publicKey: card.publicKey }],
                ops: [[], []], signer: 0,
            }, d.nodePrivateKey, { emptyHalves: true });
            if ('ok' in blueprint) {
                refuseControl(res, 500, 'invalid-blueprint', blueprint.detail);
                return;
            }
            // Only what the card's signature covers: the peer verifies it and nothing else (§4.2).
            const signedCard = {
                name: own.name, session: own.session, team: own.team, capabilities: own.capabilities, expiresAt: own.expiresAt,
                ...(own.records !== undefined ? { records: own.records } : {}), publicKey: own.publicKey, signature: own.signature,
            };
            const proof = inviteProofOf(invite.nonce, { pairId, sourceKeyFp: ownFingerprint, targetKeyFp: invite.fingerprint });
            text = JSON.stringify({ invite: { id: inviteId, fingerprint: invite.fingerprint, proof }, fromUrl, blueprint, card: signedCard });
            if (Buffer.byteLength(text) > PAIR_WIRE_MAX) {
                refuseControl(res, 413, 'card-too-large', `the proposal is ${String(Buffer.byteLength(text))} bytes, over ${String(PAIR_WIRE_MAX)}`);
                return;
            }
            while (relayProposals.size >= RELAY_PROPOSALS_MAX)
                relayProposals.delete(relayProposals.keys().next().value);
            relayProposals.set(inviteId, { pairId, grantId: offer.fields.grant[0], text, expires: invite.expires });
        }
        const proposeUrl = `${targetUrl.replace(/\/+$/, '')}/a2a/pair/propose`;
        const relayUrl = `${relay.baseUrl.replace(/\/+$/, '')}${RELAY_FORWARD_PATH}/${offer.fields.grant[0]}/pair`;
        let answer;
        try {
            answer = await d.peerFetch(relayUrl, {
                method: 'POST', headers: { 'Content-Type': 'application/json', ...d.originClaim({ url: proposeUrl, method: 'POST', body: text }) }, body: text,
                signal: AbortSignal.timeout(PAIR_FETCH_TIMEOUT_MS),
            });
        }
        catch (error) {
            refuseControl(res, 502, 'relay-unreachable', `could not send the proposal through ${relay.id}: ${error instanceof Error ? error.message : String(error)}`);
            return;
        }
        const answerText = await answer.text().catch(() => '');
        if (answer.status !== 200) {
            // R's own refusals and the peer's are both an opaque 404; R answers 409 for a peer that does not declare relayPair (§12).
            const [status, code] = answer.status === 404 ? [502, 'peer-refused'] : answer.status === 409 ? [409, 'peer-unsupported']
                : answer.status === 429 ? [429, 'rate-limited'] : answer.status === 502 ? [502, 'relay-unreachable'] : [502, 'relay-answer'];
            refuseControl(res, status, code, `the proposal through ${relay.id} was answered HTTP ${String(answer.status)}`);
            return;
        }
        let receipt;
        try {
            const value = JSON.parse(answerText);
            if (isRecord(value))
                receipt = value;
        }
        catch { /* refused below */ }
        const state = receipt?.state === 'pending' || receipt?.state === 'paired' ? receipt.state : undefined;
        const signedAt = typeof receipt?.ts === 'string' ? receipt.ts : '';
        // §5.3: the peer signed it under the key the invite names, for this pairing and invite, within the window (a time that
        // reads as no number is outside it).
        if (receipt?.ok !== true || state === undefined || !(Math.abs(now() - Number(signedAt)) <= ORIGIN_CLAIM_SKEW_MS)
            || !pairPendingHolds({ pairId, inviteId, sourceKeyFp: ownFingerprint, targetKeyFp: invite.fingerprint, state, ts: signedAt }, receipt.ack, card.publicKey)) {
            refuseControl(res, 502, 'receipt', `the answer through ${relay.id} is not the peer's signed receipt for ${pairId}`);
            return;
        }
        const peerInput = {
            id: pairId, name: cleanText(card.name, card.team), baseUrl: targetUrl, team: cleanText(card.team, 'peer'), publicKey: card.publicKey,
            audiences: [targetUrl], verifiedCallerUrls: confirmedRootOrigins([targetUrl]),
            // §7.1: the invite the owner got on the peer's own interface or offline is the basis; the card's key is the invite's.
            review: { by: 'browser-owner', at: new Date(now()).toISOString(), basis: given.basis, ...(given.note !== undefined ? { note: given.note } : {}), relay: relay.id },
        };
        const committed = commitHalfAndPair([], peerInput, replaceRevoked);
        if (!committed.ok) {
            refuseControl(res, committed.status, committed.code, committed.error);
            return;
        }
        // A is the sender of the offer's grant and the receiver of the one back.
        const confirmed = confirmRelayGrants(req, pairId, [
            { ...relayGrantTerms(offer.fields.grant, relay.id), role: 'sender', targetPairId: pairId },
            { ...relayGrantTerms(offer.fields.reverse, relay.id), role: 'receiver', sourcePairId: pairId },
        ]);
        if (!confirmed.ok) {
            refuseControl(res, confirmed.status, confirmed.code, confirmed.error);
            return;
        }
        relayProposals.delete(inviteId);
        d.logger?.info(`a2a pair: proposed ${pairId} to ${targetUrl} through ${relay.id} with grants ${confirmed.grants.map(row => row.id).join(' and ')}; the peer reads it ${state}`);
        sendJson(res, 200, { ok: true, pairId, state: 'proposed', peerState: state, applied: [], peer: committed.peer, grants: confirmed.grants, takesEffect: 'at once' });
    };
    ctx_effect(d.ctx, () => registerFace(webServer, {
        kind: 'exact',
        path: '/__dsh_a2a/pair',
        handler: d.controlRoute((req, res) => {
            return (async () => {
                if (req.method !== 'GET' && req.method !== 'POST') {
                    refuseControl(res, 405, 'method', 'GET or POST only');
                    return;
                }
                if (!requireBrowserOwnerOnly(req, res))
                    return;
                if (req.method === 'GET') {
                    const rows = pairedPeers.list();
                    const hostId = ownHostId();
                    const pending = pendingPairs.list().map(entry => {
                        const half = halfFor(entry.proposal.blueprint, { id: hostId, publicKey: ownPublicKey });
                        const validHalf = !('ok' in half);
                        return {
                            pairId: entry.pairId,
                            source: entry.source,
                            fromUrl: entry.proposal.fromUrl,
                            peer: {
                                id: validHalf ? half.other.id : '',
                                name: entry.proposal.peerName,
                                team: entry.proposal.peerTeam,
                                fp8: validHalf ? canvasOwnerFingerprint(half.other.publicKey) : '',
                                fingerprint: validHalf ? (hostKeyFingerprint(half.other.publicKey) ?? '') : '',
                            },
                            ops: validHalf ? half.ops : [],
                            receivedAt: entry.receivedAt,
                            expires: entry.expires,
                            // #1477 3b-5 §5.1: through which relay, and the offer it signed.
                            ...(entry.proposal.relay !== undefined ? { relay: entry.proposal.relay } : {}),
                        };
                    });
                    sendJson(res, 200, {
                        ok: true,
                        own: { hostId, team: d.ownTeam(), fp8: ownFp8, fingerprint: ownFingerprint, addresses: confirmedOwnAddresses() },
                        autoAdmit: d.autoAdmitEnabled?.() === true,
                        canLinkCheck: d.linkCheck !== undefined,
                        pending,
                        paired: rows === undefined ? { ok: false, code: 'unreadable' } : { ok: true, peers: rows },
                    });
                    return;
                }
                const parsed = await readBoundedJson(req, PAIR_WIRE_MAX);
                if (!parsed.ok || !isRecord(parsed.body)) {
                    const code = parsed.ok ? 'body' : parsed.code;
                    refuseControl(res, code === 'too-large' ? 413 : 400, code, code === 'too-large' ? `body exceeds ${String(PAIR_WIRE_MAX)} bytes` : 'expected JSON object body');
                    return;
                }
                const body = parsed.body;
                const action = typeof body.action === 'string' ? body.action : '';
                if (action === 'invite') {
                    const addresses = normalizeAddresses(body.addresses, confirmedOwnAddresses());
                    if (addresses === undefined) {
                        refuseControl(res, 400, 'address', 'invite requires 1 to 8 plain http(s) addresses without credentials');
                        return;
                    }
                    const issued = inviteBook.issue(ownPublicKey, addresses);
                    if (!issued.ok) {
                        refuseControl(res, 400, issued.reason === 'address' ? 'address' : 'write-failed', `could not issue invite (${issued.reason})`);
                        return;
                    }
                    sendJson(res, 200, { ok: true, invite: issued.invite }, { 'Cache-Control': 'no-store' });
                    return;
                }
                // #1477 3b-5 slice 4: what the owner looks at before proposing through a relay (design §3 step 2, §8).
                if (action === 'relay-offers') {
                    const invite = parseInviteInput(body.invite, now());
                    if (invite === undefined) {
                        refuseControl(res, 400, 'invite', 'invite must be an unexpired v1 PairInvite');
                        return;
                    }
                    const contact = await relayContact(body.relayPairId, invite);
                    if (!contact.ok) {
                        refuseControl(res, contact.status, contact.code, contact.error);
                        return;
                    }
                    sendJson(res, 200, {
                        ok: true, relayPairId: contact.relay.id, offers: contact.offers.map(offer => offer.fields),
                        // The card's own key, which the page checks against the invite once more (§8).
                        peer: { team: contact.card.team, name: contact.card.name, fingerprint: hostKeyFingerprint(contact.card.publicKey) ?? '' },
                    }, { 'Cache-Control': 'no-store' });
                    return;
                }
                if (action === 'propose') {
                    const ts = now();
                    const invite = parseInviteInput(body.invite, ts);
                    if (invite === undefined) {
                        refuseControl(res, 400, 'invite', 'invite must be an unexpired v1 PairInvite');
                        return;
                    }
                    // #1477 3b-5 slice 4: through a relay this host is paired with, to the address the relay's offer names.
                    if (body.relayPairId !== undefined) {
                        await proposeThroughRelay(req, res, body, invite);
                        return;
                    }
                    const targetUrl = typeof body.targetUrl === 'string' ? body.targetUrl : invite.addresses[0] ?? '';
                    if (!blueprintHttpUrl(targetUrl) || !invite.addresses.includes(targetUrl)) {
                        refuseControl(res, 400, 'target', 'targetUrl must match one of the addresses in the invite');
                        return;
                    }
                    const ownConfirmed = confirmedOwnAddresses();
                    let ownAddress;
                    if (body.ownAddress === undefined) {
                        ownAddress = ownConfirmed[0] ?? '';
                        if (ownAddress === '') {
                            refuseControl(res, 400, 'address', 'this host has no confirmed pairing address');
                            return;
                        }
                    }
                    else {
                        if (typeof body.ownAddress !== 'string' || !blueprintHttpUrl(body.ownAddress)) {
                            refuseControl(res, 400, 'address', 'ownAddress must be a plain http(s) URL without credentials');
                            return;
                        }
                        const matchedOwn = ownConfirmed.find(addr => sameHostUrl(addr, body.ownAddress));
                        if (matchedOwn === undefined) {
                            refuseControl(res, 400, 'address', 'ownAddress must match one of this host\'s confirmed pairing addresses');
                            return;
                        }
                        ownAddress = matchedOwn;
                    }
                    let ownOps;
                    let peerOps;
                    if (body.ops === undefined) {
                        ownOps = [{ op: 'network.peer.add', params: { url: targetUrl } }];
                        peerOps = [{ op: 'network.peer.add', params: { url: ownAddress } }];
                    }
                    else {
                        if (!isRecord(body.ops)) {
                            refuseControl(res, 400, 'ops', 'ops must be { own, peer }');
                            return;
                        }
                        const parsedOwn = parseOpList(body.ops.own);
                        const parsedPeer = parseOpList(body.ops.peer);
                        if (parsedOwn === undefined || parsedPeer === undefined) {
                            refuseControl(res, 400, 'ops', 'ops.own and ops.peer must each be a non-empty list of valid pair operations');
                            return;
                        }
                        ownOps = parsedOwn;
                        peerOps = parsedPeer;
                    }
                    const ownScopeErr = pairOpsScopeRefusal(ownOps, {
                        peerUrl: targetUrl,
                        allowedLocalAudiences: ownConfirmed,
                    });
                    if (ownScopeErr !== undefined) {
                        refuseControl(res, 400, 'ops-scope', ownScopeErr);
                        return;
                    }
                    const peerScopeErr = pairOpsScopeRefusal(peerOps, {
                        peerUrl: ownAddress,
                        allowedLocalAudiences: invite.addresses,
                    });
                    if (peerScopeErr !== undefined) {
                        refuseControl(res, 400, 'ops-scope', peerScopeErr);
                        return;
                    }
                    const replaceRevoked = body.replaceRevoked === true;
                    // Pre-check our own paired-peers.json and own ops BEFORE fetching or spending the peer's one-time invite.
                    const preUrl = checkPairedEligible(pairedPeers.list(), { baseUrl: targetUrl }, replaceRevoked);
                    if (!preUrl.ok) {
                        refuseControl(res, preUrl.status, preUrl.code, preUrl.error);
                        return;
                    }
                    const dryOwn = simulateHalfOps(ownOps, d.currentNetwork());
                    if (!dryOwn.ok) {
                        refuseControl(res, 409, 'op-conflict', dryOwn.error);
                        return;
                    }
                    const card = await d.fetchCard(targetUrl).catch(() => undefined);
                    if (card === undefined || typeof card.publicKey !== 'string' || typeof card.team !== 'string' || card.team.trim() === '') {
                        refuseControl(res, 502, 'peer-unreachable', `could not fetch a valid signed agent card from ${targetUrl}`);
                        return;
                    }
                    if (!inviteMatchesKey(invite, card.publicKey)) {
                        refuseControl(res, 409, 'key-mismatch', 'the card public key at targetUrl does not match the invite fingerprint');
                        return;
                    }
                    if (hostKeyFingerprint(card.publicKey) === ownFingerprint) {
                        refuseControl(res, 400, 'self-pair', 'a host cannot pair with itself');
                        return;
                    }
                    const pairId = newPairId();
                    const preKey = checkPairedEligible(pairedPeers.list(), { id: pairId, baseUrl: targetUrl, publicKey: card.publicKey }, replaceRevoked);
                    if (!preKey.ok) {
                        refuseControl(res, preKey.status, preKey.code, preKey.error);
                        return;
                    }
                    const peerHostId = `${card.team}@${canvasOwnerFingerprint(card.publicKey)}`;
                    const fields = {
                        v: PAIR_VERSION,
                        pairId,
                        issuedAt: ts,
                        expires: Math.min(ts + PAIR_TTL_MAX_MS, invite.expires),
                        hosts: [{ id: ownHostId(), publicKey: ownPublicKey }, { id: peerHostId, publicKey: card.publicKey }],
                        ops: [ownOps, peerOps],
                        signer: 0,
                    };
                    const signed = signPairBlueprint(fields, d.nodePrivateKey);
                    if ('ok' in signed) {
                        refuseControl(res, 400, 'ops', signed.detail);
                        return;
                    }
                    const proposeUrl = `${targetUrl.replace(/\/+$/, '')}/a2a/pair/propose`;
                    let reply;
                    try {
                        reply = await d.peerFetch(proposeUrl, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ invite: { nonce: invite.nonce, fingerprint: invite.fingerprint }, fromUrl: ownAddress, blueprint: signed }),
                            signal: AbortSignal.timeout(PAIR_FETCH_TIMEOUT_MS),
                        });
                    }
                    catch (error) {
                        refuseControl(res, 502, 'peer-unreachable', `could not deliver pairing proposal to ${targetUrl}: ${error instanceof Error ? error.message : String(error)}`);
                        return;
                    }
                    const replyText = await reply.text().catch(() => '');
                    let replyJson;
                    try {
                        const v = JSON.parse(replyText);
                        if (isRecord(v))
                            replyJson = v;
                    }
                    catch { /* handled below */ }
                    if (reply.status !== 200 || replyJson?.ok !== true || replyJson?.pairId !== pairId) {
                        refuseControl(res, reply.status === 429 ? 429 : 502, reply.status === 429 ? 'rate-limited' : 'peer-refused', `peer ${targetUrl} refused the pairing proposal (HTTP ${String(reply.status)})`);
                        return;
                    }
                    const ownHalf = halfFor(signed, { id: ownHostId(), publicKey: ownPublicKey });
                    if ('ok' in ownHalf) {
                        refuseControl(res, 500, 'wrong-host', ownHalf.detail);
                        return;
                    }
                    const peerInput = {
                        id: pairId,
                        name: cleanText(card.name, card.team),
                        baseUrl: targetUrl,
                        team: cleanText(card.team, 'peer'),
                        publicKey: card.publicKey,
                        audiences: [targetUrl].slice(0, PAIRED_AUDIENCES_MAX),
                        verifiedCallerUrls: confirmedRootOrigins([targetUrl]),
                        review: confirmedReview(),
                    };
                    const committed = commitHalfAndPair(ownHalf.ops, peerInput, replaceRevoked);
                    if (!committed.ok) {
                        refuseControl(res, committed.status, committed.code, committed.error);
                        return;
                    }
                    d.logger?.info(`a2a pair: proposed ${pairId} to ${targetUrl} and applied local half`);
                    sendJson(res, 200, { ok: true, pairId, state: 'proposed', applied: ownHalf.ops, peer: committed.peer, takesEffect: 'at once' });
                    return;
                }
                if (action === 'accept') {
                    const pairId = typeof body.pairId === 'string' ? body.pairId : '';
                    if (!PAIR_ID_RE.test(pairId)) {
                        refuseControl(res, 400, 'id', 'pairId must be pair_<16 hex>');
                        return;
                    }
                    if (body.verifyLink !== undefined && typeof body.verifyLink !== 'boolean') {
                        refuseControl(res, 400, 'body', 'verifyLink must be a boolean');
                        return;
                    }
                    const verifyLink = body.verifyLink === true;
                    const waiting = pendingPairs.list().find(entry => entry.pairId === pairId);
                    if (waiting === undefined) {
                        refuseControl(res, 404, 'unknown', `no pending pairing proposal ${pairId}`);
                        return;
                    }
                    // The 15-minute blueprint TTL gates wire intake; once accepted into PendingPairs, the owner has PENDING_TTL_MS (24h)
                    // to confirm (enforced by pendingPairs.list() above). Re-verify signature & structure as of receipt time.
                    // #1477 3b-5 §9: an entry marked as come through a relay has both halves empty, any other at least one op each.
                    const relay = waiting.proposal.relay;
                    const verified = verifyPairBlueprint(waiting.proposal.blueprint, waiting.receivedAt, { emptyHalves: relay !== undefined });
                    if (!verified.ok) {
                        pendingPairs.take(pairId);
                        refuseControl(res, 409, 'invalid-blueprint', verified.detail);
                        return;
                    }
                    const half = halfFor(verified.blueprint, { id: ownHostId(), publicKey: ownPublicKey });
                    if ('ok' in half) {
                        refuseControl(res, 409, 'wrong-host', half.detail);
                        return;
                    }
                    const scopeErr = pairOpsScopeRefusal(half.ops, {
                        peerUrl: waiting.proposal.fromUrl,
                        allowedLocalAudiences: waiting.proposal.inviteAddresses,
                    });
                    if (scopeErr !== undefined) {
                        refuseControl(res, 409, 'ops-scope', scopeErr);
                        return;
                    }
                    const replaceRevoked = body.replaceRevoked === true;
                    const eligible = checkPairedEligible(pairedPeers.list(), { id: half.pairId, baseUrl: waiting.proposal.fromUrl, publicKey: half.other.publicKey }, replaceRevoked);
                    if (!eligible.ok) {
                        refuseControl(res, eligible.status, eligible.code, eligible.error);
                        return;
                    }
                    // #1477 3b-5 §7.1, §8: a pairing proposed through a relay is written on the owner's own check of the peer's full
                    // fingerprint and address, read over a channel independent of the relay, with the two grants the relay's offer
                    // names. It admits nobody: this host reaches the peer only through the relay.
                    let relayed;
                    if (relay !== undefined) {
                        if (body.admit !== undefined) {
                            refuseControl(res, 409, 'admit-relay', 'a pairing proposed through a relay admits nobody on accept');
                            return;
                        }
                        const checked = reviewInput(body);
                        if (!checked.ok) {
                            refuseControl(res, 400, checked.code, checked.error);
                            return;
                        }
                        const mismatch = reviewMismatch({ publicKey: half.other.publicKey, baseUrl: waiting.proposal.fromUrl, audiences: waiting.proposal.peerAudiences }, { fingerprint: checked.fingerprint, verifiedCallerUrls: checked.addresses });
                        if (mismatch !== undefined) {
                            refuseControl(res, 409, mismatch, `accept refused: ${mismatch}`);
                            return;
                        }
                        const relayRow = pairedPeers.list()?.find(row => row.id === relay.pairId && row.revokedAt === null);
                        const offer = relayRow === undefined ? undefined : readRelayOffer(relay.offer, relayRow.publicKey);
                        if (offer === undefined) {
                            refuseControl(res, 409, 'relay-offer', `the pairing ${relay.pairId} with the relay is no longer in force here`);
                            return;
                        }
                        const terms = (cell) => relayGrantTerms(cell, relay.pairId);
                        relayed = {
                            review: {
                                by: 'browser-owner', at: new Date(now()).toISOString(), basis: checked.basis,
                                ...(checked.note !== undefined ? { note: checked.note } : {}), relay: relay.pairId,
                            },
                            // The origins the owner confirmed, as review-pair writes them (§7.1, §9): a mounted address has no root origin of its own.
                            verifiedCallerUrls: confirmedRootOrigins(checked.addresses),
                            grants: [
                                { ...terms(offer.grant), role: 'receiver', sourcePairId: half.pairId },
                                { ...terms(offer.reverse), role: 'sender', targetPairId: half.pairId },
                            ],
                        };
                    }
                    let validatedAdmission;
                    if (body.admit !== undefined) {
                        if (d.autoAdmitEnabled?.() !== true || d.canvasAdmit === undefined) {
                            refuseControl(res, 403, 'auto-admit-disabled', 'pairReceiverAutoAdmit is off on this host; receiver auto-admission on accept is disabled');
                            return;
                        }
                        const checked = validatePairAutoAdmission(body.admit, {
                            other: half.other,
                            observedFromUrl: waiting.proposal.fromUrl,
                            ownPublicKey,
                        });
                        if (!checked.ok) {
                            refuseControl(res, 400, checked.code, checked.error);
                            return;
                        }
                        if (!d.canvasAdmit.hasCanvas(checked.admission.canvas)) {
                            refuseControl(res, 404, 'admit-canvas', `canvas ${checked.admission.canvas} does not exist on this host`);
                            return;
                        }
                        if (checked.admission.kind === 'requester') {
                            if (d.canvasAdmit.isSuperagentCanvas?.(checked.admission.canvas) !== true) {
                                refuseControl(res, 409, 'admit-target', `canvas ${checked.admission.canvas} is not a superagent team's canvas`);
                                return;
                            }
                            if (d.canvasAdmit.isLocalCliDeposited?.(checked.admission.requester) === true) {
                                refuseControl(res, 400, 'admit-scope', `requester ${checked.admission.requester} is deposited on this host; external requesters must belong to the paired remote host`);
                                return;
                            }
                            if (d.canvasAdmit.fetchCliCard === undefined || d.canvasAdmit.admitRequester === undefined || d.canvasAdmit.hasRequester === undefined) {
                                refuseControl(res, 403, 'auto-admit-disabled', 'requester auto-admission is not wired on this host');
                                return;
                            }
                            // Fresh cryptographic proof that `observedHome` is STILL the signed paired host AND actively serves a valid signed card for this exact CLI handle.
                            const expectedTeam = half.other.id.slice(0, half.other.id.lastIndexOf('@'));
                            const [liveHostCard, liveCliCard] = await Promise.all([
                                d.fetchCard(waiting.proposal.fromUrl).catch(() => undefined),
                                d.canvasAdmit.fetchCliCard(checked.admission.observedHome, checked.admission.requester).catch(() => undefined),
                            ]);
                            if (liveHostCard === undefined || liveHostCard.publicKey !== half.other.publicKey || liveHostCard.team !== expectedTeam) {
                                refuseControl(res, 400, 'admit-scope', `paired host card at ${waiting.proposal.fromUrl} no longer matches the signed paired blueprint`);
                                return;
                            }
                            if (liveCliCard === undefined || liveCliCard.team !== checked.admission.requester) {
                                refuseControl(res, 400, 'admit-scope', `requester ${checked.admission.requester} is not an active signed CLI deposit on paired host ${checked.admission.observedHome}`);
                                return;
                            }
                            // Re-check all mutable state synchronously after the async card fetch so a concurrent reject,
                            // concurrent accept, expiry, or canvas/pairing change cannot commit a stale proposal (TOCTOU).
                            const stillWaiting = pendingPairs.list().find(entry => entry.pairId === pairId);
                            if (stillWaiting === undefined || stillWaiting !== waiting) {
                                refuseControl(res, 404, 'unknown', `no pending pairing proposal ${pairId}`);
                                return;
                            }
                            if (d.autoAdmitEnabled?.() !== true) {
                                refuseControl(res, 403, 'auto-admit-disabled', 'pairReceiverAutoAdmit is off on this host; receiver auto-admission on accept is disabled');
                                return;
                            }
                            if (!d.canvasAdmit.hasCanvas(checked.admission.canvas)) {
                                refuseControl(res, 404, 'admit-canvas', `canvas ${checked.admission.canvas} does not exist on this host`);
                                return;
                            }
                            if (d.canvasAdmit.isSuperagentCanvas?.(checked.admission.canvas) !== true) {
                                refuseControl(res, 409, 'admit-target', `canvas ${checked.admission.canvas} is not a superagent team's canvas`);
                                return;
                            }
                            if (d.canvasAdmit.isLocalCliDeposited?.(checked.admission.requester) === true) {
                                refuseControl(res, 400, 'admit-scope', `requester ${checked.admission.requester} is deposited on this host; external requesters must belong to the paired remote host`);
                                return;
                            }
                            const stillEligible = checkPairedEligible(pairedPeers.list(), { id: half.pairId, baseUrl: waiting.proposal.fromUrl, publicKey: half.other.publicKey }, replaceRevoked);
                            if (!stillEligible.ok) {
                                refuseControl(res, stillEligible.status, stillEligible.code, stillEligible.error);
                                return;
                            }
                        }
                        validatedAdmission = checked.admission;
                    }
                    const peerInput = {
                        id: half.pairId,
                        name: cleanText(waiting.proposal.peerName, waiting.proposal.peerTeam),
                        baseUrl: waiting.proposal.fromUrl,
                        team: cleanText(waiting.proposal.peerTeam, 'peer'),
                        publicKey: half.other.publicKey,
                        audiences: waiting.proposal.peerAudiences.filter(a => blueprintHttpUrl(a)).slice(0, PAIRED_AUDIENCES_MAX),
                        // Directly, the root origins of the address and audiences the proposal carried; through a relay, the ones the owner confirmed.
                        verifiedCallerUrls: relayed?.verifiedCallerUrls ?? confirmedRootOrigins([waiting.proposal.fromUrl, ...waiting.proposal.peerAudiences]),
                        review: relayed?.review ?? confirmedReview(),
                    };
                    let grantedByPair = false;
                    if (validatedAdmission !== undefined && d.canvasAdmit !== undefined) {
                        const dryHalf = simulateHalfOps(half.ops, d.currentNetwork());
                        if (!dryHalf.ok) {
                            refuseControl(res, 409, 'op-conflict', dryHalf.error);
                            return;
                        }
                        if (validatedAdmission.kind === 'member') {
                            const hadBefore = d.canvasAdmit.hasMember(validatedAdmission.canvas, validatedAdmission.member);
                            let admitted = false;
                            try {
                                admitted = d.canvasAdmit.admitMember(validatedAdmission.canvas, validatedAdmission.member, validatedAdmission.ownerKey, half.pairId);
                            }
                            catch (error) {
                                refuseControl(res, 500, 'admit-failed', error instanceof Error ? error.message : String(error));
                                return;
                            }
                            if (!admitted) {
                                refuseControl(res, 409, 'admit-failed', `could not admit ${validatedAdmission.member} onto canvas ${validatedAdmission.canvas} (capacity or key conflict)`);
                                return;
                            }
                            grantedByPair = !hadBefore;
                        }
                        else {
                            const hadBefore = d.canvasAdmit.hasRequester(validatedAdmission.canvas, validatedAdmission.requester);
                            let admitted = false;
                            try {
                                admitted = d.canvasAdmit.admitRequester(validatedAdmission.canvas, validatedAdmission.requester, validatedAdmission.observedHome, half.pairId);
                            }
                            catch (error) {
                                refuseControl(res, 500, 'admit-failed', error instanceof Error ? error.message : String(error));
                                return;
                            }
                            if (!admitted) {
                                refuseControl(res, 409, 'admit-failed', `could not admit requester ${validatedAdmission.requester} onto superagent canvas ${validatedAdmission.canvas} (capacity, existing member, or conflicting pinned home)`);
                                return;
                            }
                            grantedByPair = !hadBefore;
                        }
                    }
                    const committed = commitHalfAndPair(half.ops, peerInput, replaceRevoked);
                    if (!committed.ok) {
                        if (grantedByPair && validatedAdmission !== undefined && d.canvasAdmit !== undefined) {
                            try {
                                d.canvasAdmit.revokePairGrants(half.pairId);
                            }
                            catch { /* best-effort rollback */ }
                        }
                        refuseControl(res, committed.status, committed.code, committed.error);
                        return;
                    }
                    // #1477 3b-5 §6, §8: the pairing first, then the grants, which pin it; when they cannot be written the pairing is
                    // withdrawn and the proposal stays pending.
                    let grantRows;
                    if (relayed !== undefined) {
                        const confirmed = confirmRelayGrants(req, half.pairId, relayed.grants);
                        if (!confirmed.ok) {
                            refuseControl(res, confirmed.status, confirmed.code, confirmed.error);
                            return;
                        }
                        grantRows = confirmed.grants;
                    }
                    pendingPairs.take(pairId);
                    if (validatedAdmission !== undefined)
                        d.canvasAdmit?.onPairChanged?.();
                    let linkCheck;
                    if (verifyLink) {
                        // #1477 3b-5 §10: the check takes its own way, through the relay a sender grant open to check names, else straight (slice 5c).
                        if (d.linkCheck === undefined) {
                            linkCheck = { ok: false, status: 'unavailable', bilateral: true, peer: waiting.proposal.fromUrl, reasons: ['link-check-unavailable'] };
                        }
                        else {
                            try {
                                const raw = await d.linkCheck(waiting.proposal.fromUrl, { bilateral: true });
                                linkCheck = evaluateBilateralLinkCheck(waiting.proposal.fromUrl, raw);
                            }
                            catch (error) {
                                linkCheck = evaluateBilateralLinkCheck(waiting.proposal.fromUrl, {
                                    status: 'error',
                                    peer: waiting.proposal.fromUrl,
                                    error: error instanceof Error ? error.message : String(error),
                                });
                            }
                        }
                    }
                    const admittedTarget = validatedAdmission === undefined
                        ? ''
                        : validatedAdmission.kind === 'member'
                            ? ` (auto-admitted member ${validatedAdmission.member} to ${validatedAdmission.canvas})`
                            : ` (auto-admitted requester ${validatedAdmission.requester} to ${validatedAdmission.canvas})`;
                    const through = grantRows === undefined ? '' : ` through ${relay?.pairId ?? ''} with grants ${grantRows.map(row => row.id).join(' and ')}`;
                    d.logger?.info(`a2a pair: accepted ${pairId} from ${waiting.proposal.fromUrl}${through} and applied local half${admittedTarget}`);
                    sendJson(res, 200, {
                        ok: true,
                        pairId,
                        state: 'accepted',
                        applied: half.ops,
                        peer: committed.peer,
                        ...(validatedAdmission !== undefined ? {
                            admitted: validatedAdmission.kind === 'member'
                                ? {
                                    canvas: validatedAdmission.canvas,
                                    member: validatedAdmission.member,
                                    ownerFingerprint: validatedAdmission.ownerFingerprint,
                                    observedHome: validatedAdmission.observedHome,
                                    grantedByPair,
                                }
                                : {
                                    canvas: validatedAdmission.canvas,
                                    requester: validatedAdmission.requester,
                                    ownerFingerprint: validatedAdmission.ownerFingerprint,
                                    observedHome: validatedAdmission.observedHome,
                                    grantedByPair,
                                },
                        } : {}),
                        ...(grantRows !== undefined ? { grants: grantRows } : {}),
                        ...(linkCheck !== undefined ? { linkCheck } : {}),
                        takesEffect: 'at once',
                    });
                    return;
                }
                if (action === 'reject') {
                    const pairId = typeof body.pairId === 'string' ? body.pairId : '';
                    if (!PAIR_ID_RE.test(pairId)) {
                        refuseControl(res, 400, 'id', 'pairId must be pair_<16 hex>');
                        return;
                    }
                    const taken = pendingPairs.take(pairId);
                    if (taken === undefined) {
                        refuseControl(res, 404, 'unknown', `no pending pairing proposal ${pairId}`);
                        return;
                    }
                    d.logger?.info(`a2a pair: rejected pending proposal ${pairId}`);
                    sendJson(res, 200, { ok: true, pairId, state: 'rejected' });
                    return;
                }
                if (action === 'review-pair') {
                    // #1477 L7 A: the owner reviews a pairing written before the review existed, so that it may serve the pinned-key
                    // path. The owner read the peer's full key fingerprint and its address over a channel independent of the peer and
                    // any relay (`basis`); the book checks both against the row it holds and records who, when and on what, and where
                    // that came from if the owner says so (`note`, #1477 3b-5).
                    const id = typeof body.id === 'string' ? body.id : '';
                    if (!PAIR_ID_RE.test(id)) {
                        refuseControl(res, 400, 'id', 'id must be pair_<16 hex>');
                        return;
                    }
                    const checked = reviewInput(body);
                    if (!checked.ok) {
                        refuseControl(res, 400, checked.code, checked.error);
                        return;
                    }
                    let result;
                    try {
                        result = pairedPeers.review(id, {
                            fingerprint: checked.fingerprint, verifiedCallerUrls: confirmedRootOrigins(checked.addresses), basis: checked.basis,
                            ...(checked.note !== undefined ? { note: checked.note } : {}),
                        });
                    }
                    catch (error) {
                        refuseControl(res, 500, 'write-failed', error instanceof Error ? error.message : String(error));
                        return;
                    }
                    if (!result.ok) {
                        refuseControl(res, statusForPairedRefusal(result.reason), result.reason, `review-pair refused: ${result.reason}`);
                        return;
                    }
                    d.logger?.info(`a2a pair: reviewed ${id} on ${checked.basis}`);
                    sendJson(res, 200, { ok: true, peer: result.peer });
                    return;
                }
                if (action === 'revoke' || action === 'unpair') {
                    const id = typeof body.id === 'string' ? body.id : '';
                    if (!PAIR_ID_RE.test(id)) {
                        refuseControl(res, 400, 'id', 'id must be pair_<16 hex>');
                        return;
                    }
                    if (body.rollbackNetwork !== undefined && typeof body.rollbackNetwork !== 'boolean') {
                        refuseControl(res, 400, 'body', 'rollbackNetwork must be a boolean');
                        return;
                    }
                    const rollbackNetwork = body.rollbackNetwork === true;
                    let rollbackPlan;
                    if (rollbackNetwork) {
                        const rows = pairedPeers.list();
                        if (rows === undefined) {
                            refuseControl(res, 503, 'unreadable', `${action} refused: unreadable`);
                            return;
                        }
                        const target = rows.find(row => row.id === id);
                        if (target === undefined) {
                            refuseControl(res, 404, 'unknown', `${action} refused: unknown`);
                            return;
                        }
                        if (action === 'unpair' && target.revokedAt !== null) {
                            refuseControl(res, 409, 'revoked', `${action} refused: revoked`);
                            return;
                        }
                        rollbackPlan = planPairedNetworkRollback(target.appliedNetwork, d.currentNetwork(), rows.filter(row => row.id !== id && row.revokedAt === null));
                        if (Object.keys(rollbackPlan.patch).length > 0) {
                            const wrote = d.writeNetwork(rollbackPlan.patch);
                            if (!wrote.ok) {
                                refuseControl(res, 500, 'write-failed', wrote.error);
                                return;
                            }
                        }
                    }
                    // INVARIANT: keep the stretch from `d.writeNetwork(rollbackPlan.patch)` above to `pairedPeers.revoke`/`unpair`
                    // below strictly synchronous (NO `await`), so no concurrent config edit can interleave before `restorePatch`.
                    let result;
                    try {
                        result = action === 'revoke'
                            ? pairedPeers.revoke(id, { clearAppliedNetwork: rollbackNetwork })
                            : pairedPeers.unpair(id);
                    }
                    catch (error) {
                        if (rollbackPlan !== undefined && Object.keys(rollbackPlan.restorePatch).length > 0) {
                            d.writeNetwork(rollbackPlan.restorePatch);
                        }
                        refuseControl(res, 500, 'write-failed', error instanceof Error ? error.message : String(error));
                        return;
                    }
                    if (!result.ok) {
                        if (rollbackPlan !== undefined && Object.keys(rollbackPlan.restorePatch).length > 0) {
                            d.writeNetwork(rollbackPlan.restorePatch);
                        }
                        refuseControl(res, statusForPairedRefusal(result.reason), result.reason, `${action} refused: ${result.reason}`);
                        return;
                    }
                    let revokedAdmissions = [];
                    if (d.canvasAdmit !== undefined) {
                        try {
                            revokedAdmissions = d.canvasAdmit.revokePairGrants(id);
                        }
                        catch (error) {
                            d.logger?.warn(`a2a pair: ${action} ${id} updated paired-peers.json, but canvas pair-grant cleanup failed (${error instanceof Error ? error.message : String(error)}); inactive pair grants remain fail-closed`);
                        }
                        d.canvasAdmit.onPairChanged?.();
                    }
                    d.logger?.info(`a2a pair: ${action} ${id}${revokedAdmissions.length > 0 ? ` (revoked ${String(revokedAdmissions.length)} pair-granted canvas admission(s))` : ''}${rollbackPlan !== undefined ? ` (rolled back network: ${String(rollbackPlan.removedPeers.length)} peer(s), ${String(rollbackPlan.removedAudiences.length)} audience(s), ${String(rollbackPlan.restoredClaimByPeer.length)} claim-map entry/entries)` : ''}`);
                    sendJson(res, 200, {
                        ok: true,
                        peer: result.peer,
                        ...(revokedAdmissions.length > 0 ? { revokedAdmissions } : {}),
                        ...(rollbackPlan !== undefined ? {
                            networkRolledBack: {
                                removedPeers: rollbackPlan.removedPeers,
                                removedAudiences: rollbackPlan.removedAudiences,
                                restoredClaimByPeer: rollbackPlan.restoredClaimByPeer,
                                skipped: rollbackPlan.skipped,
                            },
                            takesEffect: 'at once',
                        } : {}),
                    });
                    return;
                }
                if (action === 'link-check') {
                    const id = typeof body.id === 'string' ? body.id : '';
                    if (!PAIR_ID_RE.test(id)) {
                        refuseControl(res, 400, 'id', 'id must be pair_<16 hex>');
                        return;
                    }
                    if (d.linkCheck === undefined) {
                        refuseControl(res, 501, 'link-check-unavailable', 'link-check is not wired on this host');
                        return;
                    }
                    const rows = pairedPeers.list();
                    if (rows === undefined) {
                        refuseControl(res, 503, 'unreadable', 'link-check refused: unreadable');
                        return;
                    }
                    const found = rows.find(row => row.id === id);
                    if (found === undefined) {
                        refuseControl(res, 404, 'unknown', `no paired peer ${id}`);
                        return;
                    }
                    if (found.revokedAt !== null) {
                        refuseControl(res, 409, 'revoked', `paired peer ${id} is revoked`);
                        return;
                    }
                    let linkCheck;
                    try {
                        const raw = await d.linkCheck(found.baseUrl, { bilateral: true });
                        linkCheck = evaluateBilateralLinkCheck(found.baseUrl, raw);
                    }
                    catch (error) {
                        linkCheck = evaluateBilateralLinkCheck(found.baseUrl, {
                            status: 'error',
                            peer: found.baseUrl,
                            error: error instanceof Error ? error.message : String(error),
                        });
                    }
                    sendJson(res, 200, { ok: true, id, peer: found.baseUrl, linkCheck });
                    return;
                }
                refuseControl(res, 400, 'action', 'action must be invite, propose, accept, reject, review-pair, revoke, unpair, or link-check');
            })();
        }),
    }), 'a2a: host pairing control face');
    /**
     * #1477 3b-5 §5.1: a proposal that came through a relay, decided on this branch alone. Any refusal is the same opaque
     * 404 and never falls back to the direct branch. Synchronous throughout: the proof is checked, the invite spent and the
     * entry written in one step, so a retry that arrives meanwhile meets the entry at item 6 and gets a receipt.
     * @param req the request, its relay headers included
     * @param res the answer
     * @param source the address it arrived from: the relay's
     * @param body the body, parsed
     * @param raw the body's exact bytes: A's claim signs their digest
     */
    const relayedPropose = (req, res, source, body, raw) => {
        const refused = (why) => {
            d.logger?.warn(`a2a pair intake: relayed proposal refused (${why}) from ${source}`);
            notFound(res);
        };
        const { invite, fromUrl, blueprint } = body;
        if (!isRecord(invite) || !isRecord(blueprint) || !blueprintHttpUrl(fromUrl)) {
            refused('input');
            return;
        }
        const { id: inviteId, fingerprint, proof } = invite, { pairId } = blueprint;
        if (typeof inviteId !== 'string' || !FINGERPRINT_HEX.test(inviteId) || typeof fingerprint !== 'string' || typeof proof !== 'string' || typeof pairId !== 'string' || !PAIR_ID_RE.test(pairId)) {
            refused('input');
            return;
        }
        const at = now();
        // Items 2 to 5: R's hop and offer, A's card and claim (src/relay-pair-intake.ts).
        const checked = checkRelayedProposal({
            request: { method: req.method ?? '', url: req.url ?? '', rawHeaders: req.rawHeaders }, rawBody: raw, card: body.card, fromUrl,
            ownKeyFp: ownFingerprint, audiences: [d.ownCardUrl(), ...d.currentNetwork().originClaimAudiences], now: at,
        }, id => pairedPeers.list()?.find(peer => peer.id === id));
        if (!checked.ok) {
            refused(checked.reason);
            return;
        }
        const { relayPairId, offer, card, sourceKeyFp } = checked.proposal;
        // §5.3: B's signed receipt; the invite's id is the one this request names.
        const receipt = (state) => {
            const ts = String(at);
            sendJson(res, 200, { ok: true, pairId, state, ts, ack: signPairPending({ pairId, inviteId, sourceKeyFp, targetKeyFp: ownFingerprint, state, ts }, d.nodePrivateKey) });
        };
        // Item 6: the same pairing already here under the same key of A: a retry, answered with a fresh receipt and nothing else.
        const rows = pairedPeers.list();
        if (rows === undefined) {
            refused('unreadable');
            return;
        }
        const row = rows.find(peer => peer.id === pairId);
        const waiting = pendingPairs.list().find(entry => entry.pairId === pairId);
        if (row !== undefined || waiting !== undefined) {
            const held = row !== undefined ? (row.revokedAt === null ? row.publicKey : undefined) : waiting.proposal.blueprint.hosts[waiting.proposal.blueprint.signer].publicKey;
            if (held !== card.publicKey) {
                refused('another pairing by this id');
                return;
            }
            d.logger?.info(`a2a pair intake: relayed proposal ${pairId} again; receipt signed anew (${source})`);
            receipt(row !== undefined ? 'paired' : 'pending');
            return;
        }
        // Item 9, the blueprint: both halves empty, this host's half, signed by A under its card's key and team.
        const verified = verifyPairBlueprint(blueprint, at, { emptyHalves: true });
        if (!verified.ok) {
            refused(`blueprint ${verified.reason}`);
            return;
        }
        const half = halfFor(verified.blueprint, { id: ownHostId(), publicKey: ownPublicKey });
        if ('ok' in half) {
            refused(`blueprint ${half.reason}`);
            return;
        }
        if (verified.blueprint.hosts[verified.blueprint.signer].publicKey !== card.publicKey || half.other.publicKey !== card.publicKey || half.other.id.split('@')[0] !== card.team) {
            refused('signer');
            return;
        }
        // Item 8: A's key and address are new here, so R's own key, paired here, never passes as A's. A tombstone is left to
        // the owner at acceptance (`replaceRevoked`), as on a direct proposal.
        const eligible = checkPairedEligible(rows, { baseUrl: fromUrl, publicKey: card.publicKey }, true);
        if (!eligible.ok) {
            refused(eligible.code);
            return;
        }
        // Items 7 and 9: the proof, the invite spent, the entry written. The cap per source counts R's pairing and A's key.
        const spent = inviteBook.spendByProof({ id: inviteId, fingerprint, proof, pairId, sourceKeyFp });
        if (!spent.ok) {
            refused(`invite ${spent.reason}`);
            return;
        }
        const queued = pendingPairs.add(pairId, `${relayPairId} ${sourceKeyFp}`, {
            blueprint: verified.blueprint, fromUrl, peerName: cleanText(card.name, card.team), peerTeam: cleanText(card.team, 'peer'),
            peerAudiences: [fromUrl], inviteAddresses: spent.invite.addresses, relay: { pairId: relayPairId, offer },
        });
        if (!queued.ok) {
            refused(`pending ${queued.reason}`);
            return;
        }
        d.logger?.info(`a2a pair intake: queued relayed proposal ${pairId} from ${fromUrl} through ${relayPairId} (${source})`);
        receipt('pending');
    };
    ctx_effect(d.ctx, () => registerFace(webServer, {
        kind: 'exact',
        path: '/a2a/pair/propose',
        handler: async (req, res) => {
            if (req.method !== 'POST') {
                notFound(res);
                return;
            }
            // Gate 1 (BEFORE reading body or fetching anything): sliding-window rate limit on observed remote address.
            const source = req.socket.remoteAddress ?? 'unknown';
            const rateRefusal = rateLimit.admit(source);
            if (rateRefusal !== undefined) {
                d.logger?.warn(`a2a pair intake: rate-limited (${rateRefusal}) from ${source}`);
                sendJson(res, 429, { ok: false, error: 'rate-limited' });
                return;
            }
            const parsed = await readBoundedJson(req, PAIR_WIRE_MAX);
            if (!parsed.ok || !isRecord(parsed.body)) {
                d.logger?.warn(`a2a pair intake: malformed or oversize body from ${source}`);
                notFound(res);
                return;
            }
            // #1477 3b-5 §5: a request with a relay header is decided on the relayed branch alone.
            if (carriesRelayHeader(req.rawHeaders)) {
                relayedPropose(req, res, source, parsed.body, parsed.raw);
                return;
            }
            const { invite, fromUrl, blueprint } = parsed.body;
            if (!isRecord(invite) || typeof invite.nonce !== 'string' || typeof invite.fingerprint !== 'string' || !blueprintHttpUrl(fromUrl)) {
                d.logger?.warn(`a2a pair intake: missing invite or invalid fromUrl from ${source}`);
                notFound(res);
                return;
            }
            const verified = verifyPairBlueprint(blueprint, now());
            if (!verified.ok) {
                d.logger?.warn(`a2a pair intake: blueprint refused (${verified.reason}) from ${source}`);
                notFound(res);
                return;
            }
            const half = halfFor(verified.blueprint, { id: ownHostId(), publicKey: ownPublicKey });
            if ('ok' in half) {
                d.logger?.warn(`a2a pair intake: halfFor refused (${half.reason}) from ${source}`);
                notFound(res);
                return;
            }
            // The remote peer must be the signer of the proposal, never a spoofed claim that we signed it.
            if (verified.blueprint.hosts[verified.blueprint.signer].publicKey !== half.other.publicKey) {
                d.logger?.warn(`a2a pair intake: signer is not the proposing host from ${source}`);
                notFound(res);
                return;
            }
            // Fail closed if our own paired-peers.json is unreadable before consuming the invite.
            if (pairedPeers.list() === undefined) {
                d.logger?.warn(`a2a pair intake: paired-peers.json unreadable; refusing proposal from ${source}`);
                notFound(res);
                return;
            }
            // Spend the one-time invite atomically BEFORE making any outbound card fetch (prevents unauthenticated SSRF).
            const spent = inviteBook.spend({ nonce: invite.nonce, fingerprint: invite.fingerprint });
            if (!spent.ok) {
                d.logger?.warn(`a2a pair intake: invite refused (${spent.reason}) from ${source}`);
                notFound(res);
                return;
            }
            // Enforce pairing scope on this host's half: every op may only target the verified proposer or this host's invite addresses.
            const scopeErr = pairOpsScopeRefusal(half.ops, {
                peerUrl: fromUrl,
                allowedLocalAudiences: spent.invite.addresses,
            });
            if (scopeErr !== undefined) {
                d.logger?.warn(`a2a pair intake: out-of-scope ops refused (${scopeErr}) from ${source}`);
                notFound(res);
                return;
            }
            // First-contact trust anchor: fetch the proposer's live signed card from fromUrl and pin exact publicKey + team.
            const card = await d.fetchCard(fromUrl).catch(() => undefined);
            const expectedTeam = half.other.id.split('@')[0];
            if (card === undefined || card.publicKey !== half.other.publicKey || card.team !== expectedTeam) {
                d.logger?.warn(`a2a pair intake: first-contact card verification failed for ${fromUrl} from ${source}`);
                notFound(res);
                return;
            }
            const queued = pendingPairs.add(verified.blueprint.pairId, source, {
                blueprint: verified.blueprint,
                fromUrl,
                peerName: cleanText(card.name, card.team),
                peerTeam: cleanText(card.team, expectedTeam ?? 'peer'),
                peerAudiences: [fromUrl],
                inviteAddresses: spent.invite.addresses,
            });
            if (!queued.ok) {
                d.logger?.warn(`a2a pair intake: pending queue refused (${queued.reason}) from ${source}`);
                notFound(res);
                return;
            }
            d.logger?.info(`a2a pair intake: queued pending proposal ${verified.blueprint.pairId} from ${fromUrl} (${source})`);
            sendJson(res, 200, { ok: true, pairId: verified.blueprint.pairId, state: 'pending' });
        },
    }), 'a2a: host pairing intake face');
}
const ctx_effect = (ctx, fn, label) => { ctx.effect(fn, label); };
