/** Owner-reconciled, one-request recovery. Never creates standing team membership or infers non-delivery from absence. */
import { type KeyObject } from 'node:crypto';
export declare const RECOVERY_PERMIT_MAX_MS: number;
export declare const REQUEST_RECOVERY_CAP = 128;
export interface RecoveryBinding {
    version: 1;
    requestId: string;
    ticketId: string;
    originalCards: readonly string[];
    originalTasks: readonly string[];
    approvalDigest: string;
    approvalAt: string;
    senderReconciliation: string;
    caller: string;
    cliKey: string;
    senderHome: string;
    senderKey: string;
    receiverHome: string;
    receiverKey: string;
    receiverSession: string;
    target: string;
    message: string;
    taskId: string;
    contextId: string;
}
export interface RecoveryProposal {
    binding: RecoveryBinding;
    signature: string;
}
export interface RecoveryPermit {
    proposal: RecoveryProposal;
    issuedAt: number;
    expiresAt: number;
    reconciliation: string;
    signature: string;
}
export interface RecoveryClaim {
    caller: string;
    hostKey: string;
    home: string;
    cliKey: string;
    targetSession: string;
    receiverKey: string;
    team: string;
    message: string;
    taskId: string;
    contextId: string;
    noWait: boolean;
    callback?: string;
}
export declare const recoveryDigest: (v: unknown) => string;
export declare function parseRecoveryBinding(raw: unknown): RecoveryBinding | undefined;
export declare function recoveryPayload(binding: RecoveryBinding): string;
export declare function verifyRecoveryProposal(raw: unknown): RecoveryProposal | undefined;
export declare function signRecoveryProposal(binding: RecoveryBinding, k: KeyObject): RecoveryProposal;
export declare function verifyRecoveryPermit(raw: unknown): RecoveryPermit | undefined;
export declare function recoveryClaimMatches(b: RecoveryBinding, c: RecoveryClaim): boolean;
export declare function recoveryFingerprint(b: RecoveryBinding): string;
/** One host writes this file. A disk-CAS lock protects independent in-process instances and a crash never grants replay. */
export declare class RequestRecoveryStore {
    private readonly path;
    private readonly now;
    constructor(path: string, now?: () => number);
    private read;
    private update;
    grant(raw: unknown, receiver: KeyObject, reconciliation: string, checkedNotAdmitted: boolean, ttl?: number): RecoveryPermit;
    inspect(raw: unknown, claim: RecoveryClaim): RecoveryBinding;
    consume(raw: unknown, claim: RecoveryClaim): RecoveryBinding;
    confirm(requestId: string): void;
    outcome(taskId: string, fingerprint: string): 'ready' | 'unknown' | 'accepted' | undefined;
    authority(requestId: string, caller: string, target: string, receiverKey: string, taskId: string, receiverSession: string, home: string, peerLinked?: (home: string, key: string) => boolean): boolean;
    revoke(requestId: string): void;
    /** These tombstones remain bounded and never silently GC old unknown effects. */
    fences(caller: string, team: string, message: string, taskId: string): boolean;
}
