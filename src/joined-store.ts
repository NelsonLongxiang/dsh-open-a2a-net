/**
 * Persisted session-node join intent (`<dsh-home>/a2a/joined.json`). A join
 * is a user gesture over a durable session, but the node it mounts lives and
 * dies with the session's Agent instance — page reloads and host restarts
 * dispose Agents, which silently dropped every join. The store keeps the
 * intent across those lifecycles: the plugin remounts the node whenever the
 * session's Agent comes back, until the user leaves (the only intent
 * remover; disposal alone never unpersists).
 * @module @nelsonlongxiang/dsh-open-a2a-net/joined-store
 */

import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

/**
 * Hard cap on remembered join intents. Ids of deleted sessions linger
 * harmlessly (no Agent ever comes back for them); the cap bounds the file,
 * keeping the most recent intents (peer-store's bound rationale).
 *
 * #1408: 64 was below what a long-lived team host joins (archived and deleted
 * ids are kept on purpose, see the archive prune), so the oldest intents —
 * the long-standing seats — fell off the end, silently, and the host only
 * showed it after a restart. 512 keeps the file small (a few tens of KB) and
 * the {@link JoinedSessions.setProtected} order evicts dead ids first.
 */
export const JOIN_CAP = 512

/** The persisted intent document (whole-file read/write, small by design). */
export interface JoinedSnapshot {
  readonly sessions: readonly string[]
}

/**
 * Bounded set of session ids whose user joined them to the A2A network,
 * with whole-file persistence. Pure of any registry knowledge: callers ask
 * {@link has} when an Agent appears and record {@link add} / {@link remove}
 * on the join and leave operations.
 */
export class JoinedSessions {
  /** Session ids, most recently joined first. */
  private ids: string[] = []
  private readonly listeners = new Set<() => void>()
  /** #1408: whether the last read found a file it could not take as a join document. */
  private corrupt = false
  /** #1408: entries the cap evicts only after every unprotected one; undefined keeps the plain most-recent cut. */
  private protectedEntry: ((id: string) => boolean) | undefined

  /**
   * @param path - persistence file (`<dsh-home>/a2a/joined.json`); empty = no persistence.
   */
  constructor(private readonly path: string) {
    this.clearInterruptedWrites()
    this.restore()
  }

  /**
   * Whether the session's join intent is remembered.
   * @param id - the session id to check.
   * @returns whether the intent is present.
   */
  has(id: string): boolean {
    return this.ids.includes(id)
  }

  /**
   * Every remembered join intent, most recently joined first.
   * @returns the remembered session ids.
   */
  list(): readonly string[] {
    return [...this.ids]
  }

  /**
   * #1408: whether the persisted file existed at the last read but was not a
   * join document (unparsable, truncated by a crash mid-write, or another
   * shape). The intents then read as empty — the store's long-standing
   * contract — and callers that delete things for want of an intent must
   * hold off: an empty reading is not the user leaving. The unreadable bytes
   * are kept beside the file (`joined.json.corrupt-<hash>`) for recovery.
   * @returns whether the last read found the file corrupt.
   */
  isCorrupt(): boolean {
    return this.corrupt
  }

  /**
   * #1408: tell the cap which intents to keep longest. When an add pushes the
   * set past {@link JOIN_CAP}, the oldest unprotected intents go first; a
   * protected one goes only when nothing else is left to evict, so the bound
   * always holds. The intent just added is never the one evicted. A throwing
   * predicate counts as unprotected.
   * @param predicate - whether an intent must be kept (live, on a canvas, a team seat); undefined restores the plain cut.
   */
  setProtected(predicate: ((id: string) => boolean) | undefined): void {
    this.protectedEntry = predicate
  }

  /**
   * Remember one join intent, most-recent first, bounded by {@link JOIN_CAP}
   * (the oldest intent beyond the cap is forgotten, unprotected ones first).
   * @param id - the joined session id.
   */
  add(id: string): void {
    const before = this.ids.join('\n')
    this.ids = this.bounded([id, ...this.ids.filter(entry => entry !== id)])
    this.persist()
    if (this.ids.join('\n') !== before) this.notify()
  }

  /**
   * Forget one join intent (the leave operation; a no-op when absent).
   * @param id - the session id whose intent is removed.
   */
  remove(id: string): void {
    if (!this.has(id)) return
    this.ids = this.ids.filter(entry => entry !== id)
    this.persist()
    this.notify()
  }

  /**
   * #114 S6: observe changes — the listener runs after every write that
   * changed the store (never on restore or reload). A throwing listener
   * cannot break the write.
   * @returns the unsubscribe function.
   */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try { listener() } catch { /* a listener's failure is its own */ }
    }
  }

  /**
   * F7 (wake-intent self-heal): re-read the persisted snapshot into memory.
   * A boot-time transient (e.g. the workspace registry briefly reporting a
   * session archived) can prune the in-memory intent while the file still
   * holds it — the file is the durable source of the user's gesture, so the
   * reload restores memory to match it. Callers use this as a one-shot
   * fallback when a wake finds no in-memory match.
   */
  reload(): void {
    this.restore()
  }

  /** Cut a most-recent-first list to the cap: unprotected intents leave from the oldest end first. */
  private bounded(ids: string[]): string[] {
    if (ids.length <= JOIN_CAP) return ids
    const keep = this.protectedEntry
    if (keep === undefined) return ids.slice(0, JOIN_CAP)
    const out = [...ids]
    let excess = out.length - JOIN_CAP
    // Index 0 is the intent being added: it stays.
    for (let index = out.length - 1; index > 0 && excess > 0; index -= 1) {
      let guarded = false
      try { guarded = keep(out[index]!) } catch { guarded = false }
      if (guarded) continue
      out.splice(index, 1)
      excess -= 1
    }
    return excess > 0 ? out.slice(0, JOIN_CAP) : out
  }

  /** Load a persisted snapshot on construction, if present. */
  private restore(): void {
    if (this.path === '') return
    // An absent file is a store nobody wrote yet (or one an operator removed): no intents to read, nothing corrupt.
    if (!existsSync(this.path)) { this.corrupt = false; return }
    let raw: string
    try {
      raw = readFileSync(this.path, 'utf8')
    } catch {
      // Present but unreadable: the intents are unknown, which callers must not read as "none".
      this.corrupt = true
      return
    }
    let sessions: unknown
    try {
      sessions = (JSON.parse(raw) as JoinedSnapshot | null)?.sessions
    } catch {
      sessions = undefined
    }
    if (!Array.isArray(sessions)) {
      // A corrupt store is not fatal: the user re-joins; nothing else is lost. It is said, though (#1408), and kept.
      this.markCorrupt(raw)
      return
    }
    this.corrupt = false
    this.ids = sessions.filter((entry): entry is string => typeof entry === 'string' && entry !== '').slice(0, JOIN_CAP)
  }

  /** #1408: flag the corrupt reading and keep its bytes once per distinct content (a reload re-reads the same file). */
  private markCorrupt(raw: string): void {
    this.corrupt = true
    try {
      const copy = `${this.path}.corrupt-${createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 12)}`
      if (!existsSync(copy)) writeFileSync(copy, raw, { mode: 0o600 })
    } catch {
      // Keeping the bytes is a courtesy for recovery; the flag is what callers act on.
    }
  }

  /** #1408: the sibling temporaries a write leaves when the host dies between writing and renaming them (boot only). */
  private clearInterruptedWrites(): void {
    if (this.path === '') return
    const prefix = `${basename(this.path)}.tmp-`
    try {
      for (const name of readdirSync(dirname(this.path))) {
        if (name.startsWith(prefix)) { try { unlinkSync(join(dirname(this.path), name)) } catch { /* a leftover is harmless */ } }
      }
    } catch {
      // No directory yet: nothing was ever written.
    }
  }

  /**
   * Persist the intent set (no-op when no path was configured). #1408: the
   * write goes to a sibling temporary file, flushed to disk and renamed over
   * the store (canvas-store's order), so a host killed mid-write (an
   * out-of-memory abort, a power cut) leaves the old document or the new one,
   * never a truncated one.
   */
  private persist(): void {
    if (this.path === '') return
    const body = JSON.stringify({ sessions: [...this.ids] } satisfies JoinedSnapshot)
    const temp = `${this.path}.tmp-${randomUUID()}`
    try {
      mkdirSync(dirname(this.path), { recursive: true })
    } catch {
      // An unwritable home must not break joining; the intent degrades to memory-only.
      return
    }
    try {
      writeFileSync(temp, body, { mode: 0o600, flag: 'wx' })
      const fd = openSync(temp, 'r+'); try { fsyncSync(fd) } finally { closeSync(fd) }
      renameSync(temp, this.path)
      if (process.platform !== 'win32') {
        // The rename itself reaches the disk with the directory; a failure here leaves the new document in place.
        try { const dir = openSync(dirname(this.path), 'r'); try { fsyncSync(dir) } finally { closeSync(dir) } } catch { /* best effort */ }
      }
      return
    } catch {
      try { unlinkSync(temp) } catch { /* nothing was left behind */ }
    }
    // A rename the platform refused (a Windows reader holding the file open): fall back to the in-place write.
    try {
      writeFileSync(this.path, body, { mode: 0o600 })
    } catch {
      // An unwritable home must not break joining; the intent degrades to memory-only.
    }
  }
}
