import type { TaskRecord } from './task-ledger-rows.ts';
/** One relayed task still open when pinned keys went off. */
export interface RelayRollbackTask {
    readonly taskId: string;
    readonly team: string;
    readonly peer: string;
    readonly relayGrantId: string;
    readonly startedAt: number;
}
/** The reconciliation list as written. */
export interface RelayRollbackList {
    readonly version: 1;
    readonly at: string;
    readonly tasks: readonly RelayRollbackTask[];
}
/**
 * The relayed tasks still open: inbound rows that recorded a relay grant (docs/design/1477-relay-back.md §2) and are not
 * settled, whether still running or with a result not yet delivered.
 * @param rows the ledger's open rows
 */
export declare function relayRollbackTasks(rows: readonly TaskRecord[]): RelayRollbackTask[];
/**
 * Write the list, replacing the previous one.
 * @param path the list's file
 * @param tasks the relayed tasks still open
 * @param now the rollback's time, epoch milliseconds
 * @returns the list as written
 */
export declare function writeRelayRollback(path: string, tasks: readonly RelayRollbackTask[], now: number): RelayRollbackList;
