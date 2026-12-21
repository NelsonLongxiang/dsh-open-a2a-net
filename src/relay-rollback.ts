/**
 * #1477 L8 A (ruling on #1477, comment 7872545050; docs/design/1477-wire-options.md §8): when the owner turns pinned keys
 * off, a request that came through a relay and is not yet admitted is refused, and the relayed tasks this host still has
 * open finish under the decision they entered with. Those tasks, listed at that moment, are the owner's reconciliation
 * list. It is one file, `a2a/relay-rollback.json`; the next rollback replaces it.
 */
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { TaskRecord } from './task-ledger-rows.ts'

/** One relayed task still open when pinned keys went off. */
export interface RelayRollbackTask {
  readonly taskId: string
  readonly team: string
  readonly peer: string
  readonly relayGrantId: string
  readonly startedAt: number
}

/** The reconciliation list as written. */
export interface RelayRollbackList {
  readonly version: 1
  readonly at: string
  readonly tasks: readonly RelayRollbackTask[]
}

/**
 * The relayed tasks still open: inbound rows that recorded a relay grant (docs/design/1477-relay-back.md §2) and are not
 * settled, whether still running or with a result not yet delivered.
 * @param rows the ledger's open rows
 */
export function relayRollbackTasks(rows: readonly TaskRecord[]): RelayRollbackTask[] {
  return rows.flatMap(row => row.direction === 'inbound' && row.relayGrantId !== undefined && row.status === 'pending'
    ? [{ taskId: row.taskId, team: row.team, peer: row.peer, relayGrantId: row.relayGrantId, startedAt: row.startedAt }]
    : [])
}

/**
 * Write the list, replacing the previous one.
 * @param path the list's file
 * @param tasks the relayed tasks still open
 * @param now the rollback's time, epoch milliseconds
 * @returns the list as written
 */
export function writeRelayRollback(path: string, tasks: readonly RelayRollbackTask[], now: number): RelayRollbackList {
  const list: RelayRollbackList = { version: 1, at: new Date(now).toISOString(), tasks }
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${String(process.pid)}.tmp`
  try { writeFileSync(tmp, JSON.stringify(list), { mode: 0o600, flag: 'wx' }); renameSync(tmp, path) } finally { rmSync(tmp, { force: true }) }
  return list
}
