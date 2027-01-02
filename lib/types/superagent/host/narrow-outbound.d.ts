import { type RecoveryBinding, type RecoveryProposal, type RecoveryPermit } from '../../request-recovery.ts';
import { type OutboundRecord, type OutboundRequests } from './outbound.ts';
import type { LegacyApproval } from './legacy-outbound-approval.ts';
export interface NarrowIdentity {
    caller: string;
    cliKey: string;
    senderHome: string;
    senderKey: string;
}
export interface NarrowRecoveryDeps {
    outbound: OutboundRequests;
    approval: (record: Readonly<OutboundRecord>) => LegacyApproval | undefined;
    identity: () => NarrowIdentity | undefined;
    proposal: (binding: RecoveryBinding) => Promise<RecoveryProposal>;
    transport: (permit: RecoveryPermit, mode: 'send' | 'query', stillApproved: () => boolean) => Promise<{
        accepted: boolean;
        ready?: boolean;
    }>;
    now: () => number;
}
export declare class NarrowOutboundRecovery {
    private readonly d;
    constructor(d: NarrowRecoveryDeps);
    private original;
    private matches;
    prepare(card: string, task: string, receiver: {
        home: string;
        key: string;
        session: string;
    }, reconciliation: string): Promise<RecoveryProposal>;
    run(card: string, task: string, raw: unknown, retry: boolean): Promise<{
        ok: boolean;
        state: string;
        task: string;
        query?: 'ready' | 'unknown' | 'unavailable';
        phase?: string;
        error?: string;
    }>;
}
