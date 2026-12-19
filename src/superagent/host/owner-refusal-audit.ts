/**
 * #1213: a trace of the owner-delegate surface's authentication and authorization refusals (401, 403).
 *
 * What it keeps: when, which method and path (the path only: the query string can carry `api_key`), the status, the refusal's
 * code (and for a token the reason), which credential was presented and a fingerprint of it (the first 12 hex digits of its
 * SHA-256). What it never keeps: a token or key in the clear, any other header, or any of the request's body (it is never read).
 *
 * It is its own file, `owner-refusals-audit.jsonl`: every line of `owner-delegates-audit.jsonl` means "an accepted use", and
 * that file and the way its lines are read stay as they were. Its size is bounded: at most REFUSAL_MAX_PER_WINDOW lines per
 * window (the rest are counted and said in one line when the next window opens), and the file is moved to `.1` (replacing the
 * old one) when it reaches REFUSAL_FILE_MAX_BYTES, so at most two files and about twice that size stay on disk.
 * A trace that cannot be written never changes the refusal it is about.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/owner-refusal-audit
 */
import { createHash } from 'node:crypto'
import { appendFileSync, renameSync, statSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'

/** Lines kept per window; refusals past it are counted, not written. */
export const REFUSAL_MAX_PER_WINDOW = 30
/** The window, in milliseconds. */
export const REFUSAL_WINDOW_MS = 60_000
/** The live file is moved to `.1` once it reaches this size (1 MiB). */
export const REFUSAL_FILE_MAX_BYTES = 1024 * 1024

/** What was refused: the status, the code the refusal carried, and for a token why. */
export interface OwnerRefusal {
  readonly status: 401 | 403
  readonly code: string
  readonly reason?: string
}

export interface RefusalLimits {
  readonly maxPerWindow?: number
  readonly windowMs?: number
  readonly maxBytes?: number
}

type Req = Pick<IncomingMessage, 'headers'> & Partial<Pick<IncomingMessage, 'method' | 'url'>>

/** The first 12 hex digits of the SHA-256 of a credential: enough to tell two apart, nothing to guess it from. */
export function credentialFingerprint(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex').slice(0, 12)
}

const first = (value: string | string[] | undefined): string => (Array.isArray(value) ? (value[0] ?? '') : (value ?? ''))

export class OwnerRefusalAudit {
  private windowStart = 0
  private written = 0
  private dropped = 0
  private readonly seen = new WeakSet<object>()

  /**
   * @param path - `<dsh-home>/a2a/owner-refusals-audit.jsonl`.
   * @param now - the clock.
   * @param limits - the rate and size bounds (tests pass small ones).
   */
  constructor(private readonly path: string, private readonly now: () => Date = () => new Date(), private readonly limits: RefusalLimits = {}) {}

  /**
   * Keep one refused request. The same request object is kept once, however many layers refuse it.
   * @returns whether a line was written (false: already kept, over the rate bound, or the file could not be written).
   */
  record(request: Req, refusal: OwnerRefusal): boolean {
    if (this.seen.has(request)) return false
    this.seen.add(request)
    try {
      const at = this.now()
      const windowMs = this.limits.windowMs ?? REFUSAL_WINDOW_MS
      if (at.getTime() - this.windowStart >= windowMs) {
        this.windowStart = at.getTime()
        this.written = 0
        if (this.dropped > 0) {
          this.append({ at: at.toISOString(), event: 'refusals-dropped', dropped: this.dropped, windowMs })
          this.dropped = 0
        }
      }
      if (this.written >= (this.limits.maxPerWindow ?? REFUSAL_MAX_PER_WINDOW)) { this.dropped++; return false }
      this.written++
      const delegate = first(request.headers['x-dsh-owner-delegate'])
      const key = first(request.headers['x-api-key'])
      const secret = delegate !== '' ? delegate : key
      let path = '/'
      try { path = new URL(request.url ?? '/', 'http://x').pathname.slice(0, 200) } catch { /* a malformed url keeps '/' */ }
      this.append({
        at: at.toISOString(), status: refusal.status, code: refusal.code,
        ...(refusal.reason === undefined ? {} : { reason: refusal.reason }),
        method: (request.method ?? '').slice(0, 10), path,
        cred: delegate !== '' ? 'delegate' : key !== '' ? 'control-key' : 'none',
        ...(secret === '' ? {} : { fp: credentialFingerprint(secret) }),
      })
      return true
    } catch { return false }
  }

  private append(row: Record<string, unknown>): void {
    try {
      if (statSync(this.path).size >= (this.limits.maxBytes ?? REFUSAL_FILE_MAX_BYTES)) renameSync(this.path, `${this.path}.1`)
    } catch { /* no file yet, or it cannot be moved: the append below decides */ }
    appendFileSync(this.path, `${JSON.stringify(row)}\n`, { encoding: 'utf8', mode: 0o600 })
  }
}
