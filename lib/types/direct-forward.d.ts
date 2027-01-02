import { type OutboundBirth, type TaskLedger, type TaskRecord } from './task-ledger.ts';
import { type TaskAuthorization } from './task-auth.ts';
import type { A2aPeerCard, A2aRouteResult } from './types.ts';
export interface ForwardRequest {
    team: string;
    message: string;
    caller: string;
    taskId: string;
    contextId?: string;
    noWait: boolean;
    localCliProof: boolean;
    guarded: boolean;
    auth?: TaskAuthorization;
}
/** An early receipt waits at most this long for its forward row to be born (#298). */
export declare const BIRTH_WAIT_CAP_MS = 60000;
/** Birth barrier exists only for eligible, actively dispatched tasks; receipts never reserve a slot. */
export declare class ForwardBirths {
    private readonly waitCapMs;
    private readonly pending;
    constructor(waitCapMs?: number);
    /**
     * Resolves when the birth is released or after the cap, whichever is first. After the cap the receipt
     * is judged by the normal rules against whatever row exists then — never accepted in advance (#298).
     */
    wait(taskId: string): Promise<void> | undefined;
    begin(taskId: string): (() => void) | undefined;
}
export interface DirectForwardDeps {
    births: ForwardBirths;
    enabled(): boolean;
    isolated(): boolean;
    deposited(handle: string): boolean;
    scope(handle: string, team: string): Promise<{
        ok: true;
    } | {
        ok: false;
        error: string;
    }>;
    scopeHint?: boolean;
    candidates(team: string, failures: string[], caller: string): Promise<{
        urls: string[];
        card(url: string): Promise<A2aPeerCard | undefined>;
    }>;
    /** #57 probe: where the held cards say the team is, as a next hop; read-only, never dials. */
    locate?(team: string): {
        next: string;
    };
    dispatch(url: string, request: ForwardRequest, guard: string): Promise<A2aRouteResult>;
    ledger: TaskLedger;
    /** What arrived at that host, or may have, and with what it was answered: the words, for the teams that hear them. */
    said?(message: {
        readonly task: string;
        readonly at: number;
        readonly from: string;
        readonly team: string;
        readonly to: string;
        readonly text: string;
        readonly peer: string;
        readonly birth: OutboundBirth;
    }, result: A2aRouteResult): void;
    activity(team: string, peer: string, ok: boolean): void;
    /** Records a forward allowed to skip team-scope as the receipt of an admitted task (via=receipt-of-admitted), with its kind. */
    audit?(via: 'receipt-of-admitted', taskId: string, team: string, kind: AdmittedReceipt['kind']): void;
    /** A receipt of an admitted task over the bypass's per-kind bounds: judged by team-scope, and warned. */
    bypassRefused?(taskId: string, team: string, kind: AdmittedReceipt['kind'], reason: string): void;
    /** The bypass's bounds (config), defaults when absent. */
    receiptBypassLimits?(): ReceiptBypassLimits;
    now?(): number;
}
/** The bypass's bounds on non-settling receipts (observer ruling 2026-11-23, bound 2); from config, with defaults. */
export interface ReceiptBypassLimits {
    progressMax: number;
    progressIntervalMs: number;
    attentionMax: number;
}
export declare const RECEIPT_BYPASS_DEFAULTS: ReceiptBypassLimits;
/** A receipt the bypass may carry: its task, its kind and, for an attention, its question id. */
export interface AdmittedReceipt {
    taskId: string;
    kind: 'result' | 'attention' | 'acknowledged' | 'progress';
    questionId?: string;
}
/**
 * Observer ruling 2026-11-23 (ticket c981a2f2, as the owner's delegate; revocable): a formal receipt for an inbound task
 * this host admitted answers that admission, so the sender's team-scope does not judge it again (3.65: the request came in,
 * its receipt could not go back). Only when every condition holds:
 * - the message is exactly this task's receipt: a receipt header and at most one envelope line, no artifacts, and its
 *   transport id is the one that receipt kind rides (`receiptTaskId`) — no free text, files or other ids (bound 3);
 * - this host's ledger holds that task inbound and still owed (bound 1: once it is settled, nothing more passes);
 * - the sender is the identity it is owed by, and the target is exactly the receipt target recorded at admission (the
 *   address the forward resolves, owner qualifier included).
 * The per-kind counts (bound 2) are kept by the forwarder. Anything else is judged by team-scope as before (default refuse).
 */
export declare function admittedReceipt(ledger: TaskLedger, caller: string, target: string, message: string, transportId: string): AdmittedReceipt | undefined;
/** The bounds from config: a non-finite or negative value falls back to the default, never to no limit (NaN compares false). */
export declare function receiptBypassLimitsFrom(progressMax: number, progressIntervalMs: number, attentionMax?: number): ReceiptBypassLimits;
/**
 * #57 target-side `remote-ref-cli` admission refusal guidance, authored locally by the home host
 * from the closed set of exact refusal strings emitted by `callerAdmission` (`src/task-auth.ts`).
 * Never echoes peer prose: anything outside the exact four causes for `caller` returns `undefined`.
 */
export declare function remoteCliRefusalNext(caller: string, plainTeam: string, error: string): string | undefined;
export interface ForwardPreflightCheck {
    readonly id: 'local' | 'forwardDirect' | 'isolated' | 'localCliProof' | 'deposit' | 'senderScope' | 'candidate';
    readonly ok: boolean;
    readonly detail?: string;
}
export interface ForwardPreflightResult {
    readonly ok: boolean;
    readonly handle: string;
    readonly team: string;
    readonly localMatch: boolean;
    readonly willForward: boolean;
    readonly checks: readonly ForwardPreflightCheck[];
    readonly reason?: string;
    readonly next?: string;
}
export interface ForwardPreflightRequest {
    readonly team: string;
    readonly caller: string;
    readonly localCliProof: boolean;
}
/**
 * #57 S1 read-only forward preflight dependencies.
 * Deliberately excludes dispatch, ledger, births and activity so preflight cannot send messages or mutate ledger state.
 */
export interface ForwardPreflightDeps {
    enabled(): boolean;
    isolated(): boolean;
    deposited(handle: string): boolean;
    localMatch?(team: string): boolean;
    scope(handle: string, team: string): Promise<{
        ok: true;
    } | {
        ok: false;
        error: string;
    }>;
    scopeHint?: boolean;
    candidates(team: string, failures: string[], caller: string): Promise<{
        urls: string[];
        card(url: string): Promise<A2aPeerCard | undefined>;
    }>;
}
/**
 * #57 S1: read-only H-side preflight for one CLI identity targeting `request.team`.
 * Shares the exact gate semantics with `createDirectForward`, sends no messages, writes no ledger rows,
 * and never exposes peer URLs or peer lists in its response.
 */
export declare function preflightDirectForward(d: ForwardPreflightDeps, request: ForwardPreflightRequest): Promise<ForwardPreflightResult>;
export declare function createDirectForward(d: DirectForwardDeps): (request: ForwardRequest) => Promise<A2aRouteResult>;
/**
 * #282 S3 (same team authorizes): the admission basis for a receipt delivered to a local CLI mailbox
 * from a member the home never linked — only for that CLI's own pending forward (owing a receipt, or sync-answered with
 * its receipt still to come), only from a receiver
 * frozen at birth, only when the body-bound (Sig3) claim's card key is the frozen peer key. Anything else:
 * undefined. Trust assumption (design D2): the selected owner host is honest about its own canvas — it may
 * list any label as a receiver, including one of this host's session labels in the same zone.
 */
export declare function forwardReceiptBasis(row: TaskRecord | undefined, caller: string, cliHandle: string, claim: {
    readonly caller: string;
    readonly bound: boolean;
    readonly bodyBound?: true;
    readonly card: {
        readonly publicKey: string;
    };
}): string | undefined;
/**
 * The answer to work this host gave away: a receipt to the one who asked, signed over its very words by the key of the host that
 * took the work. That host need not be known here: a name that a listed host delegates leads to a third.
 */
export declare function answersOurs(row: TaskRecord | undefined, target: string, claim: {
    readonly bound: boolean;
    readonly bodyBound?: true;
    readonly card: {
        readonly publicKey: string;
    };
}): boolean;
/**
 * Design v5 (v5-B2): a superagent team's receipt to one of this host's own requests, sent from the team host's process face
 * on its canvas's behalf. It is admitted as the answer to that request alone: the row is this host's pending outbound
 * request to a canvas, sent by the very session or CLI the receipt is delivered to, or from the workbench under its name;
 * the envelope answers on behalf of that canvas, spelled as the row names it; and the delivery is body-bound-signed by the
 * key the row was born on, from the process label the row recorded (when it did). Nothing else the team host sends rides this.
 */
export declare function teamReceiptBasis(row: TaskRecord | undefined, caller: string, target: string, onBehalfOf: string | undefined, claim: {
    readonly bound: boolean;
    readonly bodyBound?: true;
    readonly card: {
        readonly publicKey: string;
    };
}): string | undefined;
