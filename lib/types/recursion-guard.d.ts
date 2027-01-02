/**
 * Recursion guard (#60, first step: the hop budget) per
 * docs/protocol/recursion-guard.md. State rides the payload: the origin
 * mints the envelope with a full budget, every forwarded leg decrements,
 * and a zero-budget arrival is refused with a STRUCTURED budget-exhausted
 * error — silent swallowing is forbidden. The visited set (protocol §4.3)
 * is the SECOND step and is deliberately absent here.
 *
 * Wire form: the X-A2A-Guard header carries a base64 JSON payload
 * { visitToken, hopBudget, deadlineAt? }. An ABSENT header means a
 * non-forwarding origin: the receiver grants the default one-shot budget
 * and records guardMode 'default' (protocol §6 — old peers are
 * constrained, not broken). Parse cost is O(1) for the budget path.
 * @module @nelsonlongxiang/dsh-open-a2a-net/recursion-guard
 */
export declare const DEFAULT_HOP_BUDGET = 4;
/** Wire code for a zero-budget arrival (cluster-C registry, after -32006). */
export declare const WIRE_ERROR_BUDGET_EXHAUSTED = -32007;
/** The guard payload as it travels on the wire. */
export interface RecursionGuard {
    readonly visitToken: string;
    readonly hopBudget: number;
    readonly deadlineAt?: number;
}
export type GuardVerdict = {
    readonly kind: 'ok';
    readonly guard: RecursionGuard;
    readonly mode: 'explicit' | 'default';
} | {
    readonly kind: 'budget-exhausted';
};
/**
 * Ingress check: parse the header, validate the budget, fail closed. A
 * malformed payload falls back to the default budget (a guard that cannot
 * be evaluated must not reject honest first-hop traffic; the budget bound
 * still applies). hopBudget <= 0 on arrival ⇒ budget-exhausted.
 */
export declare function checkGuardAtIngress(header: string | undefined): GuardVerdict;
/** Mint the outbound guard for a first-hop dispatch (full budget at origin). */
export declare function mintGuard(): RecursionGuard;
/** Serialize for the X-A2A-Guard header. */
export declare function guardHeader(guard: RecursionGuard): string;
/**
 * The ingress refusal path (gh#60): budget-exhausted answers the structured
 * error, records the receiptless ledger row, and reports true (the caller
 * returns). The whole response lives here so the ingress seam stays ONE
 * line (the index.ts ratchet pays-as-it-goes: no net line growth).
 */
export declare function refuseIfBudgetExhausted(req: {
    headers: Record<string, unknown>;
}, res: {
    writeHead: (status: number, headers: Record<string, string | number>) => void;
    end: (body: string) => void;
}, team: string, caller: string, taskId: string, ledger: {
    trackReceiptless: (taskId: string, team: string, peer: string, contextId?: string, brief?: string) => void;
}): boolean;
