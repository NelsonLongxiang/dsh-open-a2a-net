/** Structured, host-private audit trail. Never persist input, output, paths, tool errors or a digest of typed text. */
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { dirname } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Ledger, ProcessInfo } from './protocol.ts'
import type { TerminalAct } from './rules.ts'

export type End = { reason: 'closed' | 'shell-exit' | 'deadline' | 'memory' | 'host-gone' | 'cleanup-unconfirmed'; exitCode?: number; leftovers?: ProcessInfo[] }
export type Outcome = 'started' | 'read' | 'sent' | 'interrupted' | 'taken' | 'closed' | 'failed' | 'uncertain' | 'denied' | 'gap' | 'stale-hand' | 'conflict'
export interface Entry {
  address: string
  actor: string
  act: TerminalAct
  epoch: number
  seq?: number
  bytes?: number
  fromHand?: string
  toHand?: string
}
interface Recorded extends Entry { id: number; at: number; outcome: Outcome | 'pending' }

const labels = { start: '开', read: '看', type: '打字', take: '接手', stop: '停' }
function summary(row: Recorded): string {
  if (row.outcome === 'interrupted') return '中断'
  return labels[row.act] + (row.bytes == null ? '' : `（${row.bytes} 字节）`)
}

export class TerminalLedger {
  private readonly db: DatabaseSync
  constructor(path: string) {
    // No SQLite import, file or directory until the first authorized operation.
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    // The host may already have an a2a directory with a broader umask.
    closeSync(openSync(path, 'a', 0o600))
    this.db = new DatabaseSync(path)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS operations (
        id INTEGER PRIMARY KEY, at INTEGER NOT NULL, address TEXT NOT NULL, actor TEXT NOT NULL,
        requestId TEXT NOT NULL, act TEXT NOT NULL, epoch INTEGER NOT NULL, seq INTEGER, bytes INTEGER,
        fromHand TEXT, toHand TEXT, outcome TEXT NOT NULL DEFAULT 'pending', UNIQUE(actor, requestId)
      );
      CREATE INDEX IF NOT EXISTS by_terminal ON operations(address, id);
      CREATE INDEX IF NOT EXISTS by_member ON operations(address, actor, id);
      CREATE TABLE IF NOT EXISTS endings (
        address TEXT PRIMARY KEY, at INTEGER NOT NULL, reason TEXT NOT NULL, exitCode INTEGER
      );
      CREATE TABLE IF NOT EXISTS stop_signers (
        operation INTEGER PRIMARY KEY, fingerprint TEXT NOT NULL
      );
    `)
  }

  /** Reserve before dispatch. A crash cannot make an uncertain write look safe to replay. */
  begin(requestId: string, e: Entry, at = Date.now()): number {
    return Number(this.db.prepare(`INSERT INTO operations
      (at, address, actor, requestId, act, epoch, seq, bytes, fromHand, toHand)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(at, e.address, e.actor, requestId, e.act, e.epoch, e.seq ?? null, e.bytes ?? null,
        e.fromHand ?? null, e.toHand ?? null).lastInsertRowid)
  }

  finish(id: number, outcome: Outcome): void {
    this.db.prepare('UPDATE operations SET outcome = ? WHERE id = ?').run(outcome, id)
  }

  /** Durable identity check for private disk receipts. Never part of page(), receipt(), or the screen. */
  rememberStop(id: number, fingerprint: string): void {
    this.db.prepare('INSERT INTO stop_signers(operation, fingerprint) VALUES (?, ?)').run(id, fingerprint)
  }

  signedStop(address: string, actor: string, requestId: string, fingerprint: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM operations o
      JOIN stop_signers s ON s.operation = o.id JOIN endings e ON e.address = o.address
      WHERE o.actor = ? AND o.requestId = ? AND o.address = ? AND o.act = 'stop' AND o.outcome = 'closed'
        AND s.fingerprint = ? AND e.reason = 'closed'`).get(actor, requestId, address, fingerprint)
  }

  replay(actor: string, requestId: string): Recorded | undefined {
    return this.db.prepare('SELECT * FROM operations WHERE actor = ? AND requestId = ?').get(actor, requestId) as unknown as Recorded | undefined
  }

  /** A lost response can be checked by its signer. An absent row is not proof that nothing is in flight. */
  receipt(address: string, actor: string, requestId: string) {
    const row = this.replay(actor, requestId)
    if (row?.address !== address) return { outcome: 'not-recorded' }
    const { act, epoch, seq, outcome, at } = row
    return { act, epoch, seq, outcome, at }
  }

  exists(address: string): boolean {
    return this.db.prepare("SELECT 1 FROM operations WHERE address = ? AND act = 'start' AND outcome = 'started' LIMIT 1").get(address) !== undefined
  }

  end(address: string, end: End): void {
    this.db.prepare('INSERT OR REPLACE INTO endings VALUES (?, ?, ?, ?)').run(address, Date.now(), end.reason, end.exitCode ?? null)
  }

  ended(address: string): End {
    const row = this.db.prepare('SELECT reason, exitCode FROM endings WHERE address = ?').get(address)
    return row ? { reason: row.reason as End['reason'], ...(typeof row.exitCode === 'number' ? { exitCode: row.exitCode } : {}) }
      : { reason: 'host-gone' }
  }

  /** A descending cursor stays stable while new operations arrive. No unbounded history in memory. */
  page({ address, member, before = Number.MAX_SAFE_INTEGER, limit = 25 }: Ledger) {
    const rows = this.db.prepare(`SELECT id, at, actor, act, epoch, seq, bytes, fromHand, toHand, outcome
      FROM operations WHERE address = ? AND id < ? ${member ? 'AND actor = ?' : ''} ORDER BY id DESC LIMIT ?`)
      .all(address, before, ...member ? [member] : [], limit + 1) as unknown as Recorded[]
    const entries = rows.slice(0, limit).map(row => ({ ...row, summary: summary(row) }))
    return { entries, ...(rows.length > limit ? { before: entries.at(-1)!.id } : {}) }
  }

  close(): void { this.db.close() }
}
