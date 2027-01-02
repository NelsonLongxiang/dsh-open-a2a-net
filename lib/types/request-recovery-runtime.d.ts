/** Runtime adapter for owner-reconciled single-request recovery; no discovery/team mutation. */
import { type KeyObject } from 'node:crypto';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { A2aPeerCard } from './types.ts';
import type { TaskLedger } from './task-ledger.ts';
import { type IdempotencyStore } from './idempotency-store.ts';
import { RequestRecoveryStore, type RecoveryBinding, type RecoveryPermit, type RecoveryClaim } from './request-recovery.ts';
export interface RequestRecoveryRuntimeDeps {
    key: KeyObject;
    home: () => string;
    ledger: TaskLedger;
    idempotency: IdempotencyStore;
    store: RequestRecoveryStore;
    peer: (home: string) => Promise<A2aPeerCard | undefined>;
    linked: (home: string, key: string) => boolean;
    cli: (home: string, caller: string) => Promise<A2aPeerCard | undefined>;
    localCli: (caller: string) => A2aPeerCard | undefined;
    target: (team: string) => Agent | undefined;
    /** Load the receiver when it sleeps, and wait for it. */
    awaken: (session: string) => Promise<void>;
    targetValid: (agent: Agent, team: string) => boolean;
    post: (home: string, path: string, body: Record<string, unknown>) => Promise<Record<string, unknown>>;
    now?: () => number;
}
export declare class RequestRecoveryRuntime {
    private readonly d;
    readonly key: string;
    constructor(d: RequestRecoveryRuntimeDeps);
    identity(caller: string): {
        caller: string;
        cliKey: string;
        senderHome: string;
        senderKey: string;
    } | undefined;
    private peer;
    proposal(binding: RecoveryBinding): Promise<import("./request-recovery.ts").RecoveryProposal>;
    /** `still` says whether the owner is still proved. It is asked after the waits (the receiver's wake, the sender's card): no permit is given when it is not. */
    grant(raw: unknown, reconciliation: string, checked: boolean, still: () => boolean): Promise<RecoveryPermit | undefined>;
    inspect(raw: unknown, input: {
        caller: string;
        hostKey: string;
        home: string;
        team: string;
        message: string;
        taskId: string;
        contextId: string;
        noWait: boolean;
        callback?: string;
    }): Promise<{
        binding: RecoveryBinding;
        claim: RecoveryClaim;
    }>;
    consume(raw: unknown, claim: RecoveryClaim, agent: Agent): RecoveryBinding;
    confirm(binding: RecoveryBinding): void;
    outcome(task: string, fingerprint: string): "unknown" | "ready" | "accepted" | undefined;
    fences(caller: string, team: string, message: string, task: string): boolean;
    revoke(requestId: string): void;
    authority(requestId: string, caller: string, target: string, taskId: string | undefined): boolean;
    receipt(binding: RecoveryBinding, caller: string, message: string): boolean;
    transport(raw: RecoveryPermit, mode: 'send' | 'query', current: () => boolean): Promise<{
        accepted: boolean;
        ready?: boolean;
    }>;
}
