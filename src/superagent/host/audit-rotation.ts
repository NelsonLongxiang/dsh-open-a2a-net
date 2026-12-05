/**
 * Retention for the owner-delegate audit file (#1092 follow-up): the live
 * `owner-delegates-audit.jsonl` is rolled into a dated archive segment once it
 * reaches 50 MB or its last write is 30 days old, whichever comes first.
 *
 * Rotation renames the live file aside; it never deletes. Archive segments stay
 * next to it, so the history remains readable through the same bounded tail
 * read, one segment at a time.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/audit-rotation
 */
import { readdirSync, renameSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

/** Roll the live file once it reaches this size (50 MiB). */
export const AUDIT_MAX_BYTES = 50 * 1024 * 1024
/** Roll the live file once its last write is older than this (30 days). */
export const AUDIT_MAX_AGE_MS = 30 * 86_400_000

/** Thresholds; both default to the constants above. Tests pass smaller ones. */
export interface AuditLimits {
  readonly maxBytes?: number
  readonly maxAgeMs?: number
}

/** What one rotation check did. */
export interface RotationOutcome {
  readonly rotated: boolean
  /** The archive segment the live file was renamed to, when it rotated. */
  readonly archivePath?: string
}

/** `owner-delegates-audit.jsonl.20261205T194000123Z.jsonl` — same directory, sortable, never reused. */
export function auditArchiveName(auditPath: string, at: Date): string {
  const stamp = at.toISOString().replace(/[-:.]/g, '')
  return `${basename(auditPath)}.${stamp}.jsonl`
}

/** Archive segments of that audit file, newest first (the stamp sorts as text). */
export function listAuditArchives(auditPath: string): string[] {
  const dir = dirname(auditPath)
  const prefix = `${basename(auditPath)}.`
  let names: string[]
  try { names = readdirSync(dir) } catch { return [] }
  return names
    .filter(name => name.startsWith(prefix) && name.endsWith('.jsonl') && name !== basename(auditPath))
    .sort()
    .reverse()
    .map(name => join(dir, name))
}

/**
 * Roll the live file aside when it crossed either threshold.
 * @param auditPath - the live audit file.
 * @param now - the wall clock the caller already uses for its rows.
 * @param limits - size and age thresholds (defaults: 50 MiB, 30 days).
 * @returns whether it rotated, and where the segment went.
 */
export function rotateAuditIfNeeded(auditPath: string, now: Date, limits: AuditLimits = {}): RotationOutcome {
  const maxBytes = limits.maxBytes ?? AUDIT_MAX_BYTES
  const maxAgeMs = limits.maxAgeMs ?? AUDIT_MAX_AGE_MS
  let info
  try { info = statSync(auditPath) } catch { return { rotated: false } }
  if (!info.isFile() || info.size === 0) return { rotated: false }
  const tooBig = info.size >= maxBytes
  const tooOld = now.getTime() - info.mtimeMs >= maxAgeMs
  if (!tooBig && !tooOld) return { rotated: false }
  let archivePath = join(dirname(auditPath), auditArchiveName(auditPath, now))
  // Two rotations inside the same millisecond would collide; keep the first and step forward.
  for (let n = 2; exists(archivePath) && n < 1000; n += 1) archivePath = `${archivePath.replace(/\.jsonl$/, '')}-${n}.jsonl`
  try { renameSync(auditPath, archivePath); return { rotated: true, archivePath } } catch { return { rotated: false } }
}

function exists(path: string): boolean {
  try { statSync(path); return true } catch { return false }
}
