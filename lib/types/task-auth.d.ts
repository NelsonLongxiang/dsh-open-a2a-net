import { type TaskDelegation } from './task-delegation.ts';
/** The admission basis (closed set, design §2.2). */
export type Via = 'host-face' | 'joined-session' | 'canvas-member' | 'peer-org' | 'cli-deposit' | 'open';
/** The exact rule that admitted a caller (closed set, design §2.2). */
export type AdmissionRule = 'scope-off' | 'host-face' | 'local-exempt'
/** Roster teams are removed (#282): no decision produces it; records born before still carry it and must stay readable. */
 | 'roster-shared' | 'canvas-shared' | 'remote-ref-samezone' | 'remote-ref-foreign' | 'remote-ref-cli' | 'peer-org' | 'node-fact' | 'cli-deposit'
/**
 * Owner ruling 2026-11-14 (option B): a session on a host the operator linked asks a superagent team at its canvas
 * address. The team owner decides whether it takes the request (M12 sender card); the host only checks the link.
 */
 | 'superagent-intake' | 'request-recovery';
/** Every rule's basis — the mapping the authorization record stores beside the rule. */
export declare const VIA_OF: Readonly<Record<AdmissionRule, Via>>;
/**
 * One admission decision. `basis` lists every shared team that held; `rule`
 * is the first branch of the decision that hit (deterministic, so a record
 * built from it is reproducible).
 */
export type Admission = {
    readonly ok: true;
    readonly via: Via;
    readonly rule: AdmissionRule;
    readonly basis: readonly string[];
} | {
    readonly ok: false;
    readonly refusal: string;
    readonly next?: string;
};
/** The refusal text of a decision, or undefined when admitted — the shape the faces have always read. */
export declare const refusalOf: (admission: Admission) => string | undefined;
/** The next step of a refused decision, or undefined. */
export declare const nextOf: (a: Admission) => string | undefined;
/** One cached peer card's published canvas org (gh#71). */
export interface PeerOrgEntry {
    readonly team?: unknown;
    readonly members?: unknown;
}
/**
 * This host's records, read at decision time. Every field the admission
 * rules consult and nothing else — the caller's self-description never
 * appears here (gh#7 N3, V5).
 */
export interface AdmissionRecords {
    readonly zone: string;
    readonly teamScope: boolean;
    id8(id: string): string;
    canvasTeamOf(name: string): string;
    joined(): readonly string[];
    /** Caller-only proof projection; targets still use the complete local registry. */
    callerJoined?(): readonly string[];
    canvasNames(): readonly string[];
    /** Canvas names the session sits in. */
    canvasTeamsOf(sessionId: string): readonly string[];
    canvasMembersOf(name: string): readonly string[];
    callerCanvasMembersOf?(name: string): readonly string[];
    canvasRemoteMembersOf(name: string): readonly string[];
    /** The canvasOrg lists of the warm peer-card cache. */
    peerOrgs(): Iterable<readonly PeerOrgEntry[]>;
    /** Those of the hosts this one lists alone: not of one that was only referred to, or that a session has looked at. */
    listedPeerOrgs?(): Iterable<readonly PeerOrgEntry[]>;
    liveNodeIds(): readonly string[];
    cliDeposited(handle: string): boolean;
    /** An operator-pinned CLI home, absent for ambiguous/unlinked CLI refs. */
    cliHomeOf?(handle: string): string | undefined;
    /**
     * superagent-root-team S5: the CLI identities on other hosts the operator linked to a canvas as requesters (a root
     * team's identity a child team admitted). A remote CLI's operator link, like a remote member; never a member.
     */
    canvasRequestersOf?(name: string): readonly string[];
}
/** The canvas teams whose operator linked this remote CLI handle: as a remote member or as a requester (S5). */
export declare function remoteCliBasis(r: AdmissionRecords, caller: string): string[];
/** Bound signer evidence and a fresh full-card online check, never caller self-description. */
export interface RemoteCliProof {
    readonly origin: string;
    readonly viaUrl: string;
    readonly bound: boolean;
    readonly online: boolean;
    readonly key?: string;
}
/**
 * W1/W2 shared-team admission core: a same-zone zone/id8 caller passes when
 * it holds a team this host's records also hold. The caller's basis is its
 * canvas memberships (W2②); a handle that
 * resolves to no local session is a cross-host member whose basis is this
 * host's remote member refs (#43) and the warm cache's two-way canvasOrg
 * (gh#71 ②). F5: with a target, the intersection is at target level, where a
 * team on a listed peer's card that names both ends counts for a local caller too.
 */
export declare function sameZoneAdmission(r: AdmissionRecords, caller: string, targetTeam?: string): Admission;
/**
 * W1: the joined-face gate for the LOCAL dispatch candidate — only a
 * zone/id8 label of THIS zone is judged (the shared-team core); every other
 * label is outside this gate.
 */
export declare function joinedFaceAdmission(r: AdmissionRecords, callerSession: string | undefined, targetTeam?: string): Admission | undefined;
/**
 * #139: the admission an in-process dispatch is recorded under (design §2.4):
 * the joined face's shared-team verdict, or `local-exempt` for the callers
 * dispatchLocalCandidate does not gate (the initiator face, a foreign-zone
 * label, an agent-less call). A refused joined face never dispatches.
 */
export declare function localCandidateAdmission(r: AdmissionRecords, callerSession: string | undefined, targetTeam?: string): Admission;
/** Inbound admission for the peer faces (/a2a/direct, /a2a/log): caller_session is the contract. */
export declare function callerAdmission(r: AdmissionRecords, caller: string, targetTeam?: string, cliProof?: RemoteCliProof): Admission;
/**
 * superagent p1-mail-admission (M-2): the admission `caller` would get delivering to `targetTeam` NOW — the same rules
 * the settlement judge rechecks with (local face: localCandidateAdmission; otherwise callerAdmission). A remote CLI is
 * judged on its operator link and pinned home only, as recheckRemoteCliAuthorization does: being online and the signer
 * binding are facts of one delivery, not of the link.
 */
export declare function recheckCallerAdmission(r: AdmissionRecords, caller: string, targetTeam: string, local: boolean): Admission;
/** Revalidate only mutable operator authority, not already-verified birth-time identity or liveness. */
export declare function recheckRemoteCliAuthorization(r: AdmissionRecords, auth: TaskAuthorization): Admission;
/**
 * The inputs of the allowlist version (design §2.3): only operator-controlled
 * records the admission rules really read. The peer-card canvasOrg is left
 * out on purpose — it is the remote's self-description and churns with the
 * cache; a peer-org record carries its org entry in `basis` instead.
 */
export interface AllowlistInputs {
    readonly zone: string;
    readonly scope: readonly [teamScope: boolean, originClaimWindow: boolean];
    readonly joined: readonly string[];
    readonly canvas: readonly (readonly [team: string, members: readonly string[]])[];
    readonly cli: readonly string[];
    readonly cliHome?: readonly (readonly [handle: string, origin: string])[];
    readonly links: readonly string[];
}
/**
 * The canonical JSON the version hashes: fixed key order, arrays sorted and
 * deduplicated, no whitespace. Strings sort by UTF-16 code unit (JavaScript's
 * default `sort`) and are NOT Unicode-normalized: another implementation must
 * do the same to reproduce a version.
 */
export declare function canonicalAllowlist(inputs: AllowlistInputs): string;
/** `al1:` + the first 16 hex of sha256 over the canonical inputs. */
export declare function allowlistVersion(inputs: AllowlistInputs): string;
/**
 * How strongly the caller's identity was proven at birth:
 * - `origin-claim`: a bound, audience-correct envelope verified on a root-origin card for this caller.
 * - `claim-mismatch`: bound proof names another caller, or root-origin derivation failed.
 * - `legacy-window`: no envelope, admitted inside the OriginClaim window.
 * - `unbound`: a v1 signature proves only key possession, not origin.
 * - `cli-identity`: a deposited CLI key proves the local CLI handle, not market issuer origin.
 * - `in-process`: a local delivery inside this host (S4).
 * - `none`: no identity evidence at all.
 */
export type AuthProof = 'origin-claim' | 'claim-mismatch' | 'legacy-window' | 'unbound' | 'cli-identity' | 'in-process' | 'none';
/**
 * Frozen on an inbound ledger row when it is born, archived with it, never
 * mutated: the answer to "on what authority did this host take this task".
 */
export interface TaskAuthorization {
    readonly v: 1;
    /** The caller_session the admission rules judged. */
    readonly caller: string;
    readonly proof: AuthProof;
    /** Signed claim identity/origin retained for audit even when proof is low-trust unbound or CLI; its presence alone is not trust. */
    readonly claim?: {
        readonly caller: string;
        readonly origin: string;
    };
    readonly ingress: 'wire' | 'local';
    readonly via: Via;
    /** Signed courier host's card URL for a remote CLI, distinct from the closed-set admission via. */
    readonly carrier_url?: string;
    /** Host card key frozen for a body-bound remote CLI request delivered to a team canvas. */
    readonly carrier_key?: string;
    /** Verified original CLI card key; the carrier host key is a different principal. */
    readonly caller_key?: string;
    readonly admission_rule: AdmissionRule;
    /** Every shared team that held (cache-owed ones as `peer-org:<team>`). */
    readonly basis: readonly string[];
    readonly allowlist_version: string;
    /** The team the task was delivered to. */
    readonly target: string;
    /** Where the receipt is owed. */
    readonly receipt_target: string;
    readonly received_at: number;
    /** Audit only: the target was running another turn when the task arrived (never used to attribute turns). */
    readonly target_busy?: true;
}
/** Bounds a persisted record must respect; anything outside them is malformed, not truncated. */
export declare const AUTH_STRING_CAP = 256;
export declare const AUTH_BASIS_CAP = 64;
/** A record born more than this far in the future is a forgery or a broken clock, not a birth. */
export declare const AUTH_CLOCK_SKEW_MS: number;
/** Does a verified claim's signed zone cover the judged caller (the same name, or `<zone>/…`)? */
export declare const claimCovers: (caller: string, claimCaller: string) => boolean;
/** The facts of one delivery that the admission decision does not carry. */
export interface AuthorizationFacts {
    readonly caller: string;
    readonly proof: AuthProof;
    readonly claim?: {
        readonly caller: string;
        readonly origin: string;
    };
    readonly carrierUrl?: string;
    readonly carrierKey?: string;
    readonly callerKey?: string;
    readonly ingress: 'wire' | 'local';
    readonly allowlistVersion: string;
    readonly target: string;
    readonly receiptTarget: string;
    readonly receivedAt: number;
    readonly targetBusy?: boolean;
}
/** The one constructor of a record: from an admitted decision and the delivery's facts. Frozen. */
export declare function buildAuthorization(admission: Extract<Admission, {
    ok: true;
}>, facts: AuthorizationFacts): TaskAuthorization;
/**
 * #114 S5: the canonical JSON of one authorization record — the single
 * implementation `authRef` hashes. Fixed key order (the {@link
 * TaskAuthorization} declaration order), absent optional fields omitted,
 * `basis` sorted and deduplicated (it is a set: the order admission found its
 * teams in is not part of the authority), no whitespace. Persisted key order
 * never matters, so a restored record yields the same ref as its original.
 */
export declare function canonicalAuthorization(auth: TaskAuthorization): string;
/**
 * #114 S5: the auto-receipt envelope's `authRef` — the first 16 hex of
 * sha256 over {@link canonicalAuthorization}. Pins which inbound record a
 * host-synthesized receipt answers; recorded for audit, judged by S4.
 */
export declare function authorizationRef(auth: TaskAuthorization): string;
/**
 * Restore-side allowlist for one persisted record (design §2.5): all of it or
 * none of it — a record with any field outside its closed set or bounds, or
 * any combination admission could never have produced, is dropped whole (the
 * row is kept, as a pre-S2 row), never partially adopted. Later slices (S4
 * settlement) trust what survives, so a corrupt or hand-edited tasks.json
 * must not be able to plant a plausible record.
 * @param now - the restore clock, for the future-birth bound.
 */
export declare function parseAuthorization(raw: unknown, now?: number): TaskAuthorization | undefined;
/** `off`: no judgement. `observe` (default): judge and record, settle as before. `enforce`: an off-chain settlement is refused. */
export type SettlementMode = 'off' | 'observe' | 'enforce';
/** How a settler stands on the task's authorization chain. */
export type ChainRole = 'target' | 'target-member' | 'delegated-member' | 'host-face' | 'compat' | 'legacy';
/** Why a settlement is (or would be) refused — closed set (design §4.4). */
export type SettlementReason = 'settler-off-chain' | 'settler-unverified' | 'on-behalf-mismatch' | 'echo-off-chain';
/** Who carried the receipt to this host (design §4.1). */
export interface Settler {
    /** The caller_session of the message that carries the receipt. */
    readonly caller: string;
    readonly proof: AuthProof;
    /** The origin of a VERIFIED OriginClaim's card URL (claim-mismatch included), absent without one. */
    readonly claimOrigin?: string;
    /** The public key of that claim's verified card (#139): the host identity, whatever address spelling signed it. */
    readonly claimKey?: string;
    readonly ingress: 'wire' | 'local';
}
/** The ledger row a receipt correlates, as far as the judgement reads it. */
export interface SettlementRow {
    readonly team: string;
    readonly peer: string;
    readonly direction?: 'inbound' | 'outbound';
    readonly auth?: TaskAuthorization;
    /** #139: the public key of the peer card the row was dispatched to (remote outbound rows). */
    readonly peerKey?: string;
    /** #139: that card's session label, the peer host's process label. */
    readonly peerHost?: string;
    /** #139: the member that actually received the task (canvas and bare-zone deliveries). */
    readonly deliveredTo?: string;
    readonly forwarded?: true;
    readonly receiverMembers?: readonly string[];
    /** #125 P2a: bounded explicit canvas handoff chain rooted at `deliveredTo`. */
    readonly delegations?: readonly TaskDelegation[];
}
/** Facts from outside the row. */
export interface SettlementFacts {
    /** This host's process label: the caller its own auto-receipts carry. */
    readonly hostLabel: string;
    /** A canvas team's members (session ids and handles), undefined for any other team. */
    membersOf(team: string): readonly string[] | undefined;
    /** The receipt envelope's onBehalfOf (S5), when present. */
    readonly onBehalfOf?: string;
    /** The row was matched by a content echo, not a receipt header (weak evidence). */
    readonly echo?: boolean;
}
/** #139 (design §4.4): what the wire response tells a sender whose receipt enforce refused. */
export interface SettlementRefusal {
    readonly status: 'refused';
    readonly reason: SettlementReason;
    readonly task_id: string;
}
export type SettlementVerdict = {
    readonly ok: true;
    readonly role: ChainRole;
} | {
    readonly ok: false;
    readonly reason: SettlementReason;
};
/**
 * Is this settler on the task's authorization chain? Pure. The chain:
 * - `target`: the settler IS the team the task went to (an inbound row: its
 *   record's target). Where that target lives decides how it may speak: a
 *   LOCAL row's target (an inbound row, or an outbound row delivered on this
 *   host) lives here, so it settles in-process only; a REMOTE row's target
 *   settles over the wire with an OriginClaim that covers it AND comes from
 *   the row's peer origin (a zone name alone is self-signable — review of
 *   PR #140 P1-1/P1-3);
 * - `target-member`: the team is a canvas and the settler the member that
 *   received the task (`deliveredTo`, #139) — one of its current members for
 *   a row born before the field — under the same where-it-lives rule;
 * - `host-face`: the target's host settling on its behalf — an envelope
 *   `onBehalfOf` naming the target (a member, or for a bare zone team one of
 *   that zone's faces — the one that received it once `deliveredTo` is
 *   known), carried locally by THIS host's process label, or across hosts by
 *   the peer's process label (its card's session once recorded) with a
 *   verified claim from the row's peer: its origin, or its card key (#139);
 * - `compat`: an older host's auto-receipt (no onBehalfOf, its process label —
 *   never a session face) with a verified claim from the row's peer origin
 *   (design §6);
 * - `legacy`: an inbound row born before S2 (no record) — allowed, counted.
 * A remote target or member without a covering claim is `settler-unverified`;
 * an onBehalfOf for someone else is `on-behalf-mismatch`; anything else is
 * off-chain (`echo-off-chain` for an echo match).
 */
export declare function judgeSettlement(row: SettlementRow, settler: Settler, facts: SettlementFacts): SettlementVerdict;
