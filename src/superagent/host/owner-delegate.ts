/**
 * Owner delegates: the "user" scope of the control API. A delegate is a named token the owner issued for an agent that
 * acts as the owner (decision cards, rules, outbound recovery: every operation that otherwise needs the logged-in DSH
 * browser owner). It rides `X-DSH-Owner-Delegate` next to the control key; the browser-owner proof accepts it.
 *
 * - The store keeps only each token's SHA-256, its name, when it was issued and when it ends; a revoked or expired
 *   token stops at once (the file is read on every check).
 * - Issuing writes the store file under `<dsh-home>/a2a/`, so it takes this machine's account (`a2a-net user issue`):
 *   whoever can write that directory already owns the host.
 * - Every accepted use is appended to `owner-delegates-audit.jsonl` with the delegate's name, method and path.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/owner-delegate
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import { appendFileSync, readFileSync } from 'node:fs'
import { listAuditArchives, rotateAuditIfNeeded, type AuditLimits } from './audit-rotation.ts'
import type { IncomingMessage } from 'node:http'
import { forEachJsonlTailLine } from './jsonl-tail.ts'
import { validOwnerScope, type OwnerAction } from './owner-delegate-scope.ts'

/** The request header that carries a delegate token. */
export const OWNER_DELEGATE_HEADER = 'x-dsh-owner-delegate'
/** Optional caller attribution header (#951 S3, e.g. `user-serve:<instance>` or CLI label); never grants authority. */
export const OWNER_DELEGATE_CALLER_HEADER = 'x-dsh-owner-caller'

const CALLER_MAX = 80
/** Maximum audit rows returned by {@link readOwnerDelegateAudit}. */
export const OWNER_DELEGATE_AUDIT_LIMIT_MAX = 200
/** Default audit rows returned by {@link readOwnerDelegateAudit}. */
export const OWNER_DELEGATE_AUDIT_LIMIT_DEFAULT = 50

/** Sanitize an optional caller header (#951 S3). Invalid or empty values are omitted without affecting authorization. */
export function readOwnerDelegateCaller(raw: string | string[] | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = raw.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\[\]]/gu, '').trim()
  return cleaned !== '' && [...cleaned].length <= CALLER_MAX ? cleaned : undefined
}

/** One parsed row from `owner-delegates-audit.jsonl` (#951 S3). */
export interface OwnerDelegateAuditEntry {
  readonly at: string
  readonly id: string | null
  readonly name: string
  readonly method: string
  readonly path: string
  readonly action?: string
  readonly target?: string
  readonly caller?: string
  readonly request_id?: string
  readonly outcome?: string
  readonly [key: string]: unknown
}

/**
 * Read recent owner-delegate audit lines, optionally filtered to one delegate (#951 S3, #990 bounded tail).
 * Walks backwards from EOF in bounded chunks instead of loading the entire audit file into V8 heap,
 * segment by segment: the live file first, then its archive segments newest first (#1092 follow-up),
 * so a rotated history stays readable without ever loading a whole segment into heap.
 * Returns newest entries first; absent files or malformed lines fail safe as skipped/empty.
 */
export function readOwnerDelegateAudit(
  auditPath: string,
  options: { readonly delegateId?: string; readonly limit?: number; readonly maxScanBytes?: number; readonly maxSegments?: number; /** Keeps only the rows this accepts; the limit counts the rows kept (#931 R2c: one team's rows among all the node's). */ readonly match?: (row: OwnerDelegateAuditEntry) => boolean } = {},
): OwnerDelegateAuditEntry[] {
  const rawLimit = options.limit ?? OWNER_DELEGATE_AUDIT_LIMIT_DEFAULT
  const limit = Number.isInteger(rawLimit) ? Math.min(OWNER_DELEGATE_AUDIT_LIMIT_MAX, Math.max(1, rawLimit)) : OWNER_DELEGATE_AUDIT_LIMIT_DEFAULT
  const filterId = typeof options.delegateId === 'string' && options.delegateId.trim() !== '' ? options.delegateId.trim() : undefined
  const matched: OwnerDelegateAuditEntry[] = []
  const segments = [auditPath, ...listAuditArchives(auditPath)].slice(0, Math.max(1, options.maxSegments ?? 12))
  const scan = options.maxScanBytes !== undefined ? { maxScanBytes: options.maxScanBytes } : undefined
  for (const segment of segments) {
    if (matched.length >= limit) break
    forEachJsonlTailLine(
      segment,
      (raw) => {
        let parsed: unknown
        try { parsed = JSON.parse(raw) } catch { return true }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return true
        const row = parsed as Record<string, unknown>
        if (typeof row.at !== 'string' || (row.id !== null && typeof row.id !== 'string') || typeof row.name !== 'string' || typeof row.method !== 'string' || typeof row.path !== 'string') return true
        if (filterId !== undefined) {
          const hit = filterId === 'browser-owner' ? row.id === null && row.name === 'browser-owner' : row.id === filterId
          if (!hit) return true
        }
        if (options.match !== undefined) { let kept = false; try { kept = options.match(row as OwnerDelegateAuditEntry) === true } catch { kept = false }; if (!kept) return true }
        matched.push(row as OwnerDelegateAuditEntry)
        return matched.length < limit
      },
      scan,
    )
  }
  return matched
}

/** One issued delegate, as stored (never the token itself). */
export interface OwnerDelegateRecord {
  readonly id: string
  readonly name: string
  readonly sha256: string
  readonly createdAt: string
  readonly expiresAt: string | null
  readonly revokedAt: string | null
  readonly scope?: readonly OwnerAction[]
}

/** What a check of a presented token found. */
export type OwnerDelegateCheck =
  | { readonly ok: true; readonly id: string; readonly name: string; readonly scope?: readonly OwnerAction[] }
  | { readonly ok: false; readonly reason: 'absent' | 'unknown' | 'revoked' | 'expired' | 'store' }

/**
 * The records as the store file has them, those included whose scope names what this version does not know: a host that went
 * back to an older version keeps them for when it is brought up again. They are for writing the file anew, not for judging by.
 */
function storedDelegates(text: string | undefined): Array<Omit<OwnerDelegateRecord, 'scope'> & { readonly scope?: unknown }> {
  let value: unknown
  try { value = JSON.parse(text ?? '') } catch { return [] }
  const rows = (value as { delegates?: unknown } | null)?.delegates
  if (!Array.isArray(rows)) return []
  return rows.filter((row): row is OwnerDelegateRecord => {
    const r = row as Record<string, unknown> | null
    return r !== null && typeof r === 'object' && typeof r.id === 'string' && typeof r.name === 'string'
      && typeof r.sha256 === 'string' && /^[0-9a-f]{64}$/.test(r.sha256) && typeof r.createdAt === 'string'
      && (r.expiresAt === null || typeof r.expiresAt === 'string') && (r.revokedAt === null || typeof r.revokedAt === 'string')
  })
}

/**
 * Parse the store file's text; anything malformed reads as no delegates (fail closed).
 * @param text - the file's contents.
 * @returns the records.
 */
export function parseOwnerDelegates(text: string): OwnerDelegateRecord[] {
  return storedDelegates(text).filter((row): row is OwnerDelegateRecord => !Object.hasOwn(row, 'scope') || validOwnerScope(row.scope))
}

/** The host's delegate book: reads the store on every check, appends the audit line on every accepted use. */
export class OwnerDelegates {
  /**
   * @param storePath - `<dsh-home>/a2a/owner-delegates.json`.
   * @param auditPath - `<dsh-home>/a2a/owner-delegates-audit.jsonl`.
   * @param now - the clock.
   * @param limits - audit retention thresholds (default: 50 MiB or 30 days, whichever comes first).
   */
  constructor(
    private readonly storePath: string,
    private readonly auditPath: string,
    private readonly now: () => Date = () => new Date(),
    private readonly limits: AuditLimits = {},
  ) {}

  /**
   * Check a presented token.
   * @param token - the header's value.
   * @returns which delegate it is, or why not.
   */
  check(token: string): OwnerDelegateCheck {
    if (token === '') return { ok: false, reason: 'absent' }
    let text: string
    try { text = readFileSync(this.storePath, 'utf8') } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { ok: false, reason: 'unknown' } : { ok: false, reason: 'store' }
    }
    const digest = createHash('sha256').update(token, 'utf8').digest()
    const found = parseOwnerDelegates(text).find(row => timingSafeEqual(Buffer.from(row.sha256, 'hex'), digest))
    if (found === undefined) return { ok: false, reason: 'unknown' }
    if (found.revokedAt !== null) return { ok: false, reason: 'revoked' }
    if (found.expiresAt !== null && Date.parse(found.expiresAt) <= this.now().getTime()) return { ok: false, reason: 'expired' }
    return { ok: true, id: found.id, name: found.name, ...(found.scope === undefined ? {} : { scope: found.scope }) }
  }

  /** Re-read the book before a scheduled action so revocation or expiry stops it. */
  scheduledDelegateActive(id: string): boolean {
    try {
      const found = parseOwnerDelegates(readFileSync(this.storePath, 'utf8')).find(row => row.id === id)
      return found !== undefined && found.revokedAt === null
        && (found.expiresAt === null || Date.parse(found.expiresAt) > this.now().getTime())
    } catch { return false }
  }

  /** Whether a delegate is the owner's no more: revoked, expired, or gone from the book. As long as the book cannot be read nobody knows. */
  ended(id: string): boolean {
    try {
      const text = readFileSync(this.storePath, 'utf8'), found = parseOwnerDelegates(text).find(row => row.id === id)
      if (found === undefined) return Array.isArray((JSON.parse(text) as { readonly delegates?: unknown } | null)?.delegates)
      return found.revokedAt !== null || (found.expiresAt !== null && Date.parse(found.expiresAt) <= this.now().getTime())
    } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' }
  }

  /** Write a release timer audit without presenting a new owner proof. */
  auditReleaseTimer(extra: Readonly<Record<string, unknown>>): boolean {
    return this.audit({ id: null, name: 'host-timer' }, { method: 'TIMER', url: '/__dsh_a2a/user/session/release' }, { ...extra, actor: { id: null, name: 'host-timer' } })
  }

  /**
   * Record one accepted use. An audit that cannot be written refuses the use (the owner must be able to see it).
   * @param who - the delegate.
   * @param request - the request it authorized.
   * @param extra - what the route did (#951): action, target, sizes; never the text itself.
   * @returns whether the line was written.
   */
  audit(who: { readonly id: string | null; readonly name: string }, request: Pick<IncomingMessage, 'method' | 'url'>, extra?: Readonly<Record<string, unknown>>): boolean {
    const path = new URL(request.url ?? '/', 'http://x').pathname
    // Extra fields (#951: action, target, sizes, digest) follow the fixed ones and can never replace them; no extra = the old line byte for byte.
    const more = Object.fromEntries(Object.entries(extra ?? {}).filter(([key]) => !['at', 'id', 'name', 'method', 'path'].includes(key)))
    try {
      // Retention (#1092 follow-up): roll a full or stale live file aside before appending, so the
      // segment that crossed the threshold is archived rather than grown further. A rotation that
      // cannot happen leaves this write unaffected; a write that fails still reports false.
      rotateAuditIfNeeded(this.auditPath, this.now(), this.limits)
      appendFileSync(this.auditPath, `${JSON.stringify({ at: this.now().toISOString(), id: who.id, name: who.name, method: request.method ?? '', path, ...more })}\n`, { encoding: 'utf8', mode: 0o600 })
      return true
    } catch { return false }
  }
}

/**
 * Issue a delegate into the store file (the browser owner's face and `a2a-net user issue` write the same shape).
 * @param storePath - the store file.
 * @param name - who it is for.
 * @param days - lifetime in days; 0 or less = no end.
 * @param io - file access and randomness.
 * @param io.read - read the store, or undefined when absent.
 * @param io.write - replace the store atomically.
 * @param io.random - a fresh random token and id.
 * @param io.now - the clock.
 * @returns the new record and its token (shown once, never stored).
 */
export function issueOwnerDelegate(storePath: string, name: string, days: number, io: {
  readonly read: (path: string) => string | undefined
  readonly write: (path: string, text: string) => void
  readonly random: () => { readonly token: string; readonly id: string }
  readonly now: () => Date
}, scope?: readonly OwnerAction[]): { readonly record: OwnerDelegateRecord; readonly token: string } {
  if (scope !== undefined && !validOwnerScope(scope)) throw new Error('invalid owner delegate scope')
  const rows = storedDelegates(io.read(storePath))
  const { token, id } = io.random()
  const at = io.now()
  const record: OwnerDelegateRecord = {
    id, name, sha256: createHash('sha256').update(token, 'utf8').digest('hex'), createdAt: at.toISOString(),
    expiresAt: days > 0 ? new Date(at.getTime() + days * 86_400_000).toISOString() : null, revokedAt: null,
    ...(scope === undefined ? {} : { scope: [...scope] }),
  }
  io.write(storePath, `${JSON.stringify({ delegates: [...rows, record] }, null, 2)}\n`)
  return { record, token }
}

/**
 * Revoke a delegate by id.
 * @param storePath - the store file.
 * @param id - the delegate.
 * @param io - file access and the clock.
 * @param io.read - read the store.
 * @param io.write - replace the store atomically.
 * @param io.now - the clock.
 * @returns whether a live delegate with that id was revoked.
 */
export function revokeOwnerDelegate(storePath: string, id: string, io: {
  readonly read: (path: string) => string | undefined
  readonly write: (path: string, text: string) => void
  readonly now: () => Date
}): boolean {
  const rows = storedDelegates(io.read(storePath))
  let hit = false
  const next = rows.map(row => { if (row.id !== id || row.revokedAt !== null) return row; hit = true; return { ...row, revokedAt: io.now().toISOString() } })
  if (hit) io.write(storePath, `${JSON.stringify({ delegates: next }, null, 2)}\n`)
  return hit
}
