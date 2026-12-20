/**
 * #1308: runs the retention planner (#990) against the team state and moves what it names out of the document.
 *
 * The planner and `JsonRepositories.prune` were on main with nothing calling them, so a team's `state.json` only grew
 * (18.6 MB in a day on one node, and the host ran out of heap parsing it at boot). This module is the missing caller:
 *
 *  1. plan with the existing rules (what is open, undelivered, running, pending or transitively named never goes);
 *  2. copy every row the plan names into a per-day archive first — `archive/state-<day>.jsonl`, one JSON object per line,
 *     named by the day the row ended — so nothing that is removed is lost;
 *  3. remove them from the document in one write.
 *
 * Order matters: a row is removed only after its archive line is on disk. When the archive cannot be written nothing is
 * removed (a document that is too large is recoverable by hand; a lost ticket is not). `keepDays: 0` switches it off and
 * leaves the document exactly as it is.
 *
 * Rows are grouped by day, and a day's lines are appended to that day's file, so repeated runs on one day extend one
 * file instead of making many. An empty plan touches neither the document nor the archive.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/state-retention-runner
 */
import { appendFileSync, closeSync, mkdirSync, openSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { planStateRetention, RETENTION_MIN_MS, type RetentionPlan } from './state-retention.ts'
import type { JsonRepositories } from './store.ts'

const DAY = 24 * 60 * 60 * 1000

/**
 * What the archive asks the filesystem for. Exported so a test can pin it: Windows ignores these bits, so on that platform
 * checking the call is the only way to notice them being widened.
 */
export const RUNNER_ARCHIVE_MODES = { dir: 0o700, file: 0o600 } as const

export interface RetentionRun {
  /** A write happened: rows were archived and removed. */
  readonly pruned: boolean
  readonly tickets: number
  readonly triggers: number
  readonly decisions: number
  readonly outbox: number
  readonly threads: number
  /** Which archive files were appended to. */
  readonly archives: readonly string[]
  /** Why nothing was done: the switch is off, nothing was old enough, or the archive could not be written. */
  readonly reason?: 'disabled' | 'nothing-to-prune' | 'archive-write-failed' | 'store-unreadable'
}

/** One archived row: enough to find it again and to read it back whole. */
interface ArchiveLine { readonly kind: 'ticket' | 'trigger' | 'decision' | 'outbox' | 'thread'; readonly day: string; readonly archivedAt: string; readonly row: unknown }

/**
 * Whether a file ends on a newline. A missing file, an empty one, or one that cannot be read counts as "ends on a newline":
 * nothing needs closing off. Reads one byte from the end rather than the whole archive, which grows without bound.
 */
function endsWithNewline(path: string): boolean {
  let fd: number | undefined
  try {
    const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0
    if (size === 0) return true
    const buffer = Buffer.alloc(1)
    fd = openSync(path, 'r')
    readSync(fd, buffer, 0, 1, size - 1)
    return buffer[0] === 0x0a
  } catch { return true } finally { if (fd !== undefined) closeSync(fd) }
}

const dayOf = (iso: string | undefined, fallback: number): string => {
  const t = typeof iso === 'string' ? Date.parse(iso) : Number.NaN
  return new Date(Number.isFinite(t) ? t : fallback).toISOString().slice(0, 10)
}

/**
 * Move what ended before `now - keepDays` out of the team state document.
 * @param store the team's store (its document is rewritten once by `prune`)
 * @param root the team's directory; the archive is `<root>/archive/`
 */
export function applyStateRetention(store: JsonRepositories, options: { readonly root: string; readonly now: number; readonly keepDays: number; readonly held?: ReadonlySet<string> }): RetentionRun {
  const none = (reason: RetentionRun['reason']): RetentionRun => ({ pruned: false, tickets: 0, triggers: 0, decisions: 0, outbox: 0, threads: 0, archives: [], reason })
  if (!Number.isFinite(options.keepDays) || options.keepDays < 0) throw new RangeError('keepDays must be 0 (off) or a positive number of days')
  if (options.keepDays === 0) return none('disabled')
  if (store.loadError !== undefined) return none('store-unreadable')

  const input = store.retentionInput()
  const plan = planStateRetention(input, { now: options.now, keepMs: options.keepDays * DAY, ...(options.held !== undefined ? { held: options.held } : {}) })
  const planThreads = plan.threads ?? []
  const total = plan.tickets.length + plan.triggers.length + plan.decisions.length + plan.outbox.length + planThreads.length
  if (total === 0) return none('nothing-to-prune')

  const lines: ArchiveLine[] = []
  const byId = <T extends { readonly id: string }>(rows: ReadonlyArray<T>, id: string): T | undefined => rows.find(r => r.id === id)
  for (const id of plan.tickets) {
    const row = byId(input.tickets, id)
    if (row !== undefined) lines.push({ kind: 'ticket', day: dayOf(row.ended?.at, options.now), archivedAt: new Date(options.now).toISOString(), row })
  }
  for (const id of plan.decisions) {
    const row = byId(input.decisions, id)
    if (row !== undefined) lines.push({ kind: 'decision', day: dayOf(row.at, options.now), archivedAt: new Date(options.now).toISOString(), row })
  }
  for (const id of plan.triggers) {
    const row = byId(input.triggers, id)
    if (row !== undefined) lines.push({ kind: 'trigger', day: dayOf(row.at, options.now), archivedAt: new Date(options.now).toISOString(), row })
  }
  for (const id of plan.outbox) {
    const row = input.outbox.find(r => r.message.id === id)
    if (row !== undefined) lines.push({ kind: 'outbox', day: dayOf(row.sentAt ?? row.droppedAt ?? row.queuedAt, options.now), archivedAt: new Date(options.now).toISOString(), row })
  }
  for (const key of planThreads) {
    const row = input.threads.find(th => th.key === key)
    if (row !== undefined) lines.push({ kind: 'thread', day: dayOf(row.lastAt ?? row.createdAt, options.now), archivedAt: new Date(options.now).toISOString(), row })
  }

  // Group by day so one day's rows land in one file, in a stable order.
  const files = new Map<string, ArchiveLine[]>()
  for (const line of lines) {
    const name = `state-${line.day}.jsonl`
    const group = files.get(name) ?? []
    group.push(line)
    files.set(name, group)
  }
  const archiveDir = join(options.root, 'archive')
  try {
    mkdirSync(archiveDir, { recursive: true, mode: RUNNER_ARCHIVE_MODES.dir })
    for (const [name, group] of [...files.entries()].sort()) {
      const path = join(archiveDir, name)
      // A full disk or a crash mid-append can leave a line with no trailing newline. Appending straight onto it would glue
      // the first row of this run to that fragment, and the fragment's own row is already gone from the document, so the
      // line would never read back. Close the fragment off first: it stays its own (unparseable) line, and a reader that
      // skips what it cannot parse keeps every complete row on either side. The mode is set when the file is created;
      // an existing file keeps its own, which is why a reopened archive is not rewritten here.
      appendFileSync(path, endsWithNewline(path) ? '' : '\n', { mode: RUNNER_ARCHIVE_MODES.file, flush: true })
      appendFileSync(path, group.map(line => JSON.stringify(line) + '\n').join(''), { mode: RUNNER_ARCHIVE_MODES.file, flush: true })
    }
  } catch {
    // Nothing was removed: the document keeps every row, and the next run tries again.
    return none('archive-write-failed')
  }

  store.prune(plan)
  return { pruned: true, tickets: plan.tickets.length, triggers: plan.triggers.length, decisions: plan.decisions.length, outbox: plan.outbox.length, threads: planThreads.length, archives: [...files.keys()].sort() }
}

/** The smallest keep window the runner accepts, the planner's own floor. */
export const RETENTION_RUNNER_MIN_DAYS = RETENTION_MIN_MS / DAY
export type { RetentionPlan }
