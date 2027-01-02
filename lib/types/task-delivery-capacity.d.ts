/** #713: pure, detached observations, not delivery admission or retry authority.
 * The caller must provide its actual ledger health; this module never reads or mutates a ledger.
 * TaskLedger.reserveDelivery and deliveryCapacityState use it (#713 A1); a full window throws DeliveryCapacityError.
 */
import { type TaskDelivery } from './task-delivery.ts';
declare const UNAVAILABLE_REASONS: readonly ["health-unavailable", "ledger-damaged", "not-conserved", "correspondence-damaged", "persistence-failed", "invalid-clock", "invalid-entries"];
export type DeliveryCapacityUnavailableReason = typeof UNAVAILABLE_REASONS[number];
export type DeliveryCapacitySnapshot = {
    status: 'unavailable';
    reason: DeliveryCapacityUnavailableReason;
} | {
    status: 'observed';
    observedAt: number;
    capacity: number;
    retentionMs: number;
    stored: number;
    retained: number;
    expiredUntracked: number;
    taskBound: number;
    saturated: boolean;
    /** Denominator: retained, not stored or receipt-owing tasks. */
    retainedByState: Record<TaskDelivery['state'], number>;
    /** Possible expiry under the current rule, never a promise of a free slot or safe retry. */
    earliestPossibleExpiryAt: number | null;
};
export interface DeliveryCapacityInput {
    deliveries: readonly TaskDelivery[];
    /** All still-stored tasks, including dead rows, not just unanswered receipt debt. */
    taskIds: ReadonlySet<string>;
    now: number;
    /** `conserved`: the ledger's read-only conservation verdict (#746 review R2): a failed one is not a healthy window. */
    health: {
        ledgerDamaged: boolean;
        deliveryRestoreError: boolean;
        persistenceOK: boolean;
        conserved: boolean;
    };
}
/** Exact existing retention predicate, shared with TaskLedger.reserveDelivery; no state-based early eviction. */
export declare function deliveryRetainedByRule(row: Pick<TaskDelivery, 'taskId' | 'createdAt'>, taskIds: ReadonlySet<string>, now: number): boolean;
export declare function deliveryCapacitySnapshot(input: DeliveryCapacityInput): DeliveryCapacitySnapshot;
/**
 * #746 review R1: a possible-expiry time as text, total over every accepted value. A safe-integer millisecond count past
 * what a Date can hold is shown as that number, never thrown on and never clamped (a far-future record stays retained).
 */
export declare function formatPossibleExpiry(ms: number): string;
/** A bounded wire DTO, not an Error spread. Missing legacy fields remain unknown, never healthy zero. */
export declare function parseDeliveryCapacitySnapshot(raw: unknown): DeliveryCapacitySnapshot | undefined;
/**
 * #713: the host-wide retained correspondence window is full. Thrown by reserve before anything is enqueued for this
 * occurrence; the message is unchanged for existing readers, `code` and the bounded `capacity` view are the typed part.
 */
export declare class DeliveryCapacityError extends Error {
    readonly capacity: DeliveryCapacitySnapshot;
    readonly code: "correspondence-capacity";
    constructor(capacity: DeliveryCapacitySnapshot);
}
/**
 * #713 A2: the typed part of a capacity refusal as it travels (local result, wire JSON, client decode, forward). `notSent`
 * holds only for this occurrence: reserve refused before anything was enqueued. The view is the receiving host's, never
 * the caller's or the network's; an undecodable view stays `unknown`.
 */
export interface CapacityRefusal {
    readonly code: 'correspondence-capacity';
    readonly notSent: true;
    readonly capacity: DeliveryCapacitySnapshot | 'unknown';
}
export declare function capacityRefusalOf(error: unknown): CapacityRefusal | undefined;
/** Strict wire decode: exactly the three keys; anything else is not a capacity refusal (a peer cannot smuggle fields in). */
export declare function parseCapacityRefusal(raw: unknown): CapacityRefusal | undefined;
/** The caller-facing text. It names the host-wide window, says nothing was sent, and never advises a workaround. */
export declare function capacityRefusalNote(refusal: CapacityRefusal): string;
/**
 * #713 A2: what an exhausted multi-candidate route says about capacity refusals. The typed refusal rides along only when
 * it was the one and only failure; otherwise just the count, so one host's full window never reads as everyone's.
 * `counted` is candidates whose own answer was already a count (a forwarded multi-candidate route, #747 review R1).
 */
export declare function capacityRefusalFields(refusals: readonly CapacityRefusal[], failures: number, counted?: number): {
    refusal?: CapacityRefusal;
    capacityRefusals?: number;
};
/** #747 review R1: a peer's count-only capacity fact, bounded: a positive safe integer no larger than any route could see. */
export declare function parseCapacityCount(raw: unknown): number | undefined;
/**
 * #747 review R2: does a failure body carry any evidence that the message was accepted (or may have been)? Such a body is
 * never a not-sent capacity refusal: the stronger fact wins, and contradictory input reads as unknown.
 */
export declare function deliveryEvidence(raw: {
    acceptance?: unknown;
    delivered?: unknown;
    routed?: unknown;
}): boolean;
export {};
