import type { Ledger, ProcessInfo } from './protocol.ts';
import type { TerminalAct } from './rules.ts';
export type End = {
    reason: 'closed' | 'shell-exit' | 'deadline' | 'memory' | 'host-gone' | 'cleanup-unconfirmed';
    exitCode?: number;
    leftovers?: ProcessInfo[];
};
export type Outcome = 'started' | 'read' | 'sent' | 'interrupted' | 'taken' | 'closed' | 'failed' | 'uncertain' | 'denied' | 'gap' | 'stale-hand' | 'conflict';
export interface Entry {
    address: string;
    actor: string;
    act: TerminalAct;
    epoch: number;
    seq?: number;
    bytes?: number;
    fromHand?: string;
    toHand?: string;
}
interface Recorded extends Entry {
    id: number;
    outcome: Outcome | 'pending';
}
export declare class TerminalLedger {
    private readonly db;
    constructor(path: string);
    /** Reserve before dispatch. A crash cannot make an uncertain write look safe to replay. */
    begin(requestId: string, e: Entry, at?: number): number;
    finish(id: number, outcome: Outcome): void;
    replay(actor: string, requestId: string): Recorded | undefined;
    exists(address: string): boolean;
    end(address: string, end: End): void;
    ended(address: string): End;
    /** A descending cursor stays stable while new operations arrive. No unbounded history in memory. */
    page({ address, member, before, limit }: Ledger): {
        before?: number | undefined;
        entries: {
            summary: string;
            id: number;
            outcome: Outcome | "pending";
            address: string;
            actor: string;
            act: TerminalAct;
            epoch: number;
            seq?: number;
            bytes?: number;
            fromHand?: string;
            toHand?: string;
        }[];
    };
    close(): void;
}
export {};
