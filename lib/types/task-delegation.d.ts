/**
 * `#125` P2a: Explicit canvas-task handoff chain (`TaskRecord.delegations`) and pure validation.
 *
 * Preserves `#139`'s single-holder settlement security boundary: once a canvas task records
 * `deliveredTo`, un-delegated canvas peers are still refused (`settler-off-chain`). Only the
 * current active holder (initially `deliveredTo`, or the tail of a validated `delegations` chain)
 * may explicitly hand off the task to a current member of the same canvas team, up to
 * {@link HANDOFF_MAX_HOPS} hops without cycles.
 * @module @nelsonlongxiang/dsh-open-a2a-net/task-delegation
 */
/** Maximum delegation chain length (hops from `deliveredTo` to active holder) permitted on a single task (#125 P2a). */
export declare const HANDOFF_MAX_HOPS = 4;
/** Maximum total delegation entries persisted on a single task (#125 P2a). */
export declare const TASK_DELEGATIONS_CAP = 4;
/** Maximum length for any string field stored inside a persisted delegation entry. */
export declare const DELEGATION_FIELD_CAP = 256;
/** How a delegation entry was authorized. */
export type DelegationBy = 'holder' | 'owner-override';
/** Proof tier carried when the delegation entry was recorded. */
export type DelegationProof = 'in-process' | 'origin-claim';
/** One immutable hop in a canvas task's explicit handoff chain. */
export interface TaskDelegation {
    /** Transferring holder (hop 0 MUST equal `row.deliveredTo`; hop k MUST equal hop k-1's `to`). */
    readonly from: string;
    /** Receiving canvas member handle (current member of `canvas` at handoff time). */
    readonly to: string;
    /** Canvas team address (`<zone>/canvas/<name>`) under which membership was verified. */
    readonly canvas: string;
    /** Local receiver session id when handed off in-process on the same host. */
    readonly toSessionId?: string;
    /** Cross-host receiver host card public key (reserved for P2b; only valid with `proof: 'origin-claim'`). */
    readonly toPeerKey?: string;
    /** Cross-host receiver host process label (reserved for P2b; only valid with `proof: 'origin-claim'`). */
    readonly toPeerHost?: string;
    /** Epoch milliseconds when the handoff was recorded. */
    readonly at: number;
    /** Authentication proof of the handoff (`'in-process'` for P2a same-host handoffs). */
    readonly proof: DelegationProof;
    /** Who authorized the handoff (`'holder'` for current holder; `'owner-override'` reserved for owner control). */
    readonly by: DelegationBy;
}
/** Explicit refusal codes for invalid, unauthorized, cyclic, or over-limit handoffs. */
export type DelegationRefusalCode = 'task-not-found' | 'task-not-pending' | 'already-answered' | 'not-canvas-task' | 'no-delivered-holder' | 'not-current-holder' | 'target-not-in-canvas' | 'handoff-cycle' | 'handoff-hop-limit' | 'cross-host-handoff-unsupported' | 'invalid-delegation';
export type DelegationResult = {
    readonly ok: true;
    readonly delegation: TaskDelegation;
    readonly delegations: readonly TaskDelegation[];
    readonly holder: string;
} | {
    readonly ok: false;
    readonly code: DelegationRefusalCode;
    readonly error: string;
};
export interface ActiveDelegationHolder {
    /** The single currently authorized member handle (or `row.team` when no `deliveredTo`). */
    readonly holder: string;
    /** Local session id bound to the active holder, if known. */
    readonly sessionId?: string;
    /** True only when a non-empty, structurally valid delegation chain is active. */
    readonly delegated: boolean;
    /** Tail hop of the validated delegation chain, when `delegated === true`. */
    readonly last?: TaskDelegation;
}
/**
 * Validate a candidate `delegations` array structurally against `deliveredTo` and `expectedCanvas`.
 * Returns a frozen copy when every hop is valid, contiguous (`from` === previous holder), acyclic,
 * and within {@link HANDOFF_MAX_HOPS}; otherwise returns `undefined` (fail-closed: never truncates).
 */
export declare function parseDelegations(raw: unknown, deliveredTo: string | undefined, expectedCanvas: string, warn?: (message: string) => void): readonly TaskDelegation[] | undefined;
/**
 * Resolve the single currently active holder of a task row (fail-closed).
 * If `row.delegations` is absent or structurally invalid, falls back to `row.deliveredTo ?? row.team`.
 */
export declare function activeDelegationHolder(row: {
    readonly team: string;
    readonly deliveredTo?: string;
    readonly receiverSessionId?: string;
    readonly delegations?: readonly TaskDelegation[];
}): ActiveDelegationHolder;
/** Input for an explicit same-host canvas task handoff (P2a). */
export interface LocalDelegationInput {
    readonly from: string;
    readonly fromSessionId?: string;
    readonly to: string;
    readonly toSessionId?: string;
}
/**
 * Validate a same-host explicit handoff from the current active holder to a current member
 * of the same canvas team, enforcing single-active-holder authority, canvas membership,
 * acyclicity, and {@link HANDOFF_MAX_HOPS}.
 */
export declare function validateLocalDelegation(row: {
    readonly team: string;
    readonly peer: string;
    readonly direction?: 'inbound' | 'outbound';
    readonly status: 'pending' | 'dead';
    readonly deliveredTo?: string;
    readonly receiverSessionId?: string;
    readonly answeredAt?: number;
    readonly delegations?: readonly TaskDelegation[];
} | undefined, input: LocalDelegationInput, canvasMembers: readonly string[], now: number): DelegationResult;
/** Input for an explicit cross-host canvas task handoff (P2b). */
export interface CrossHostDelegationInput {
    readonly from: string;
    readonly fromSessionId?: string;
    readonly to: string;
    /** Verified Ed25519 public key from the receiving host's signed peer card. */
    readonly toPeerKey: string;
    /** Verified host process label (`card.session`) from the receiving host's signed peer card. */
    readonly toPeerHost?: string;
}
/** Wire payload attached to `/a2a/direct` (body-bound OriginClaim Sig2) during a cross-host handoff (#125 P2b). */
export interface WireHandoffPayload {
    readonly task_id: string;
    readonly canvas: string;
    readonly delivered_to: string;
    readonly receipt_target: string;
    /** Origin URL where `receipt_target` lives (must match the authenticated sender's OriginClaim origin in 2-host P2b). */
    readonly receipt_origin?: string;
    readonly delegations: readonly TaskDelegation[];
}
/** Host-side facts verified by `/a2a/direct` before accepting a cross-host handoff payload. */
export interface WireHandoffValidationContext {
    readonly taskId: string;
    readonly caller: string;
    readonly targetTeam: string;
    readonly callback: string;
    readonly claimOrigin: string;
    readonly ownPublicKey: string;
    readonly ownHostLabel: string;
    /** Returns normalized member handles for `canvas` from local canvasStore or verified sender card `canvasOrg`. */
    canvasMembersOf(canvas: string): readonly string[] | undefined;
}
export type WireHandoffResult = {
    readonly ok: true;
    readonly handoff: WireHandoffPayload;
    readonly tail: TaskDelegation;
} | {
    readonly ok: false;
    readonly code: DelegationRefusalCode;
    readonly error: string;
};
/**
 * Validate a cross-host explicit handoff from the current active holder on this host to a current
 * remote member of the same canvas team, pinning the receiving host's verified `toPeerKey` and `toPeerHost`.
 */
export declare function validateCrossHostDelegation(row: {
    readonly team: string;
    readonly peer: string;
    readonly direction?: 'inbound' | 'outbound';
    readonly status: 'pending' | 'dead';
    readonly deliveredTo?: string;
    readonly receiverSessionId?: string;
    readonly answeredAt?: number;
    readonly delegations?: readonly TaskDelegation[];
} | undefined, input: CrossHostDelegationInput, canvasMembers: readonly string[], now: number): DelegationResult;
/**
 * Receiver-side fail-closed validation of a body-bound `OriginClaim` cross-host `handoff` payload (#125 P2b).
 * Rejects any forged, tampered, mismatched, cyclic, over-cap, non-member, or wrong-host handoff before delivery.
 */
export declare function validateWireHandoff(raw: unknown, ctx: WireHandoffValidationContext): WireHandoffResult;
