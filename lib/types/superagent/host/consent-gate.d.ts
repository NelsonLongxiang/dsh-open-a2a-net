export type ConsentKind = 'blueprint' | 'issue' | 'router-rules' | 'member-rules';
export type ConsentDecision = 'approve' | 'reject';
export type ConsentActor = {
    readonly kind: 'owner-ui';
    readonly by: string;
} | {
    readonly kind: 'model' | 'rpc' | 'a2a-owner-proxy' | 'text' | 'delegate';
    readonly by: string;
};
export type ConsentStatus = 'pending' | 'approved' | 'rejected' | 'executing' | 'executed' | 'uncertain' | 'cancelled';
export interface ConsentRecord {
    readonly kind: ConsentKind;
    readonly proposalId: string;
    readonly contentHash: string;
    readonly session: string;
    readonly summary?: string;
    readonly preview?: string;
    readonly status: ConsentStatus;
    readonly registeredAt: string;
    readonly decidedAt?: string;
    readonly decidedBy?: string;
    readonly claimedAt?: string;
    readonly settledAt?: string;
    readonly outcomeNote?: string;
}
export type ConsentDecideResult = {
    readonly ok: true;
    readonly record: ConsentRecord;
} | {
    readonly ok: false;
    readonly code: 'forbidden-actor' | 'unknown' | 'content-changed' | 'already-decided';
    readonly error: string;
};
export type ConsentGateRefusalCode = 'not-confirmed' | 'rejected' | 'content-changed' | 'in-flight' | 'already-executed' | 'uncertain-outcome' | 'cancelled';
export type ConsentVerifyResult = {
    readonly ok: true;
    readonly record: ConsentRecord;
} | {
    readonly ok: false;
    readonly code: ConsentGateRefusalCode;
    readonly error: string;
};
/** Deterministic SHA-256 over `{ kind, proposalId, payload }` with recursively sorted object keys. */
export declare function consentPayloadHash(kind: ConsentKind, proposalId: string, payload: unknown): string;
export declare function isConsentKind(raw: unknown): raw is ConsentKind;
export declare class StructuredConsentGate {
    private readonly now;
    private readonly path?;
    private readonly records;
    /** Why the persisted records could not be read; the gate then never writes the file. */
    readonly loadError: string | undefined;
    constructor(now?: () => Date, path?: string | undefined);
    private load;
    private persist;
    /**
     * #967 S1 review: a pending proposal that has no record (it was proposed while the gate was off, or its record was lost)
     * gets a pending record for its current content, so the owner can confirm it in the UI. An existing record is never
     * replaced: a decision, or an execution state, stays as it is.
     */
    ensurePending(input: Parameters<StructuredConsentGate['register']>[0]): ConsentRecord;
    private key;
    /** Register (or reset on re-proposal) a pending consent record bound to a canonical content hash and owner preview. */
    register(input: {
        readonly kind: ConsentKind;
        readonly proposalId: string;
        readonly contentHash: string;
        readonly session: string;
        readonly summary?: string;
        readonly preview?: string;
    }): ConsentRecord;
    /**
     * Record an explicit approve/reject decision. Only a browser owner UI action (`actor.kind === 'owner-ui'`)
     * is accepted; any model, RPC, delegate, proxy, or text actor is refused (`forbidden-actor`).
     */
    decide(input: {
        readonly kind: ConsentKind;
        readonly proposalId: string;
        readonly contentHash: string;
        readonly decision: ConsentDecision;
        readonly actor: ConsentActor;
    }): ConsentDecideResult;
    /** Verify that the owner explicitly approved the exact current content hash via UI (read-only check). */
    verify(kind: ConsentKind, proposalId: string, currentContentHash: string): ConsentVerifyResult;
    /**
     * Atomically verify and claim exclusive execution ownership BEFORE any side effect runs (`approved -> executing`).
     * Concurrent callers for the same proposal are synchronously refused with `in-flight`.
     */
    claim(kind: ConsentKind, proposalId: string, currentContentHash: string): ConsentVerifyResult;
    /** Mark a claimed execution as completed (`executing -> executed`, terminal; cannot be replayed). */
    complete(kind: ConsentKind, proposalId: string): ConsentRecord | undefined;
    /**
     * Mark a claimed execution as indeterminate (`executing -> uncertain`, terminal).
     * Never reverts to `approved`, preventing silent double-execution after transport failure or partial side effects.
     */
    markUncertain(kind: ConsentKind, proposalId: string, note: string): ConsentRecord | undefined;
    /**
     * Mark a claimed execution as cancelled (`executing -> cancelled`, terminal).
     * Never reverts to `approved`; fresh owner confirmation is required to retry.
     */
    markCancelled(kind: ConsentKind, proposalId: string, note: string): ConsentRecord | undefined;
    /**
     * #967: close the records nothing is left to decide on (`why` names the reason): `pending` or `approved` -> `cancelled`.
     * An execution under way or over, and an owner's rejection, are left as they are.
     */
    closeDead(why: (record: ConsentRecord) => string | undefined): number;
    /** Consume a verified consent record after execution so it cannot be replayed. */
    consume(kind: ConsentKind, proposalId: string): void;
    /** Read-only snapshot of stored consent records, optionally filtered by session. */
    list(session?: string): readonly ConsentRecord[];
    get(kind: ConsentKind, proposalId: string): ConsentRecord | undefined;
}
