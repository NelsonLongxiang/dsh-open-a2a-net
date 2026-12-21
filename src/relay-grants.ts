/**
 * #1477 3b-2 (L2 A): the relay grants this host's owner confirmed, in `<dsh-home>/a2a/relay-grants.json`, mode 0600,
 * replaced by temp file and rename. A grant lets one host, the relay R, carry requests from one paired host A to another,
 * B, over one hop, for the faces it names. Each of the three hosts keeps its own row for a grant, and only its own owner's
 * confirmation writes it: what another host says about a grant never adds or changes one here, because R is not a root
 * of trust (docs/design/1477-wire-options.md §2). No grant, no relaying: that is the default.
 *
 * What it holds to:
 * - a row names the pairings, in this host's own pairing book, of the two other hosts of the grant, and pins each one as
 *   it stood when the owner approved or confirmed the terms: its full key fingerprint and its pairing time. A pairing id
 *   is chosen by the host that proposed the pairing and is free again after an unpair, so a grant holds only while both
 *   pairings still stand as pinned (C-min §4.3 item 3: the endpoint pair is a pair of keys). An unpaired, re-paired or
 *   re-keyed host never inherits a grant;
 * - a grant's generation only rises: by one when the relay's owner changes it, and to the relay's new value when the
 *   sender's or receiver's owner confirms that change. The current generation is therefore also the highest one seen,
 *   and a relay proof carrying any other one is a replay or an unconfirmed change (L2 A);
 * - a revoked grant is a tombstone: its id is never confirmed again, and relaying again takes a new grant. Tombstones do
 *   not count against the grants in force, and the newest RELAY_GRANT_TOMBSTONES_MAX of them are kept;
 * - a file that cannot be read or parsed, has another version, or holds a row that does not check out reads as
 *   `unreadable`, never as empty, and is not overwritten.
 *
 * The owner's entry (src/faces/relay-grant.ts) writes it; the relay's forwarding and the sender's and the receiver's
 * checks read it.
 * One writer process: each change reads the file and replaces it in one synchronous step.
 * @module @nelsonlongxiang/dsh-open-a2a-net/relay-grants
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const RELAY_GRANTS_VERSION = 1
/** At most this many grants in force; revoking one frees its place. */
export const RELAY_GRANTS_MAX = 64
/** The newest tombstones kept; past this, the oldest one is dropped, and only then could its id be confirmed again. */
export const RELAY_GRANT_TOMBSTONES_MAX = 256
/**
 * The faces a grant may name: `direct` (business), `pair` (first contact through the relay) and `check` (the link check
 * through it). The relay forwards all three (3b-5 slice 2); a receiver takes `pair` once its card declares `relayPair`
 * (slice 3) and `check` once it declares `relayCheck` (slice 5), and the relay answers 409 until then. Known from 3b-5
 * slice 1 on, so that a book naming them, tombstones included, still reads on this version
 * (docs/design/1477-relay-first-contact.md §12).
 */
export const RELAY_GRANT_SCOPES = ['direct', 'pair', 'check'] as const
export type RelayGrantScope = typeof RELAY_GRANT_SCOPES[number]
/** This host's part in a grant: the relay R, the sender A or the receiver B. */
export type RelayGrantRole = 'relay' | 'sender' | 'receiver'

/** A pairing as a grant pins it: the full key fingerprint (64 hex) and the pairing time of an active pairing. */
export interface RelayGrantPairing {
  readonly keyFp: string
  readonly pairedAt: string
}

export interface RelayGrant {
  /** `grant_<16 hex>`, made where the relay's owner approves the grant; the sender and the receiver confirm the same id. */
  readonly id: string
  readonly role: RelayGrantRole
  /** The pairing with the relay, in this host's pairing book; absent where this host is the relay. */
  readonly relayPairId?: string
  /** The pairing with the sender; absent where this host is the sender. */
  readonly sourcePairId?: string
  /** The pairing with the receiver; absent where this host is the receiver. */
  readonly targetPairId?: string
  /**
   * The grant the other way, on the relay, when its owner approved the endpoint pair at once (#1477 3b-5,
   * docs/design/1477-relay-first-contact.md §8): only such a pair is offered to its two hosts.
   */
  readonly reverseId?: string
  /** The two pairings above, by pairing id, as they stood when this host's owner approved or confirmed the current terms. */
  readonly pinned: Readonly<Record<string, RelayGrantPairing>>
  readonly scope: readonly RelayGrantScope[]
  /** ISO times: a relay proof's time must fall within them (L2 A, rule 4). */
  readonly notBefore: string
  readonly expiresAt: string
  /** From 1; only rises (see the module notes). */
  readonly generation: number
  /** This host's owner approved or confirmed the current terms, at this ISO time. */
  readonly review: { readonly by: 'browser-owner'; readonly at: string }
  readonly revokedAt: string | null
}

/** The terms an owner approves or confirms: the two other hosts' pairings, the faces and the period. */
export type RelayGrantTerms = Pick<RelayGrant, 'relayPairId' | 'sourcePairId' | 'targetPairId' | 'scope' | 'notBefore' | 'expiresAt'>

export type RelayGrantRefusal = 'input' | 'unpaired' | 'revoked' | 'unknown' | 'role' | 'stale-generation' | 'full' | 'unreadable' | 'audit'
/**
 * Runs once the book has taken a change, with the rows it is about to write, before it writes them; `false` leaves the book
 * as it was, refused as `audit`. The owner's entry writes its audit line here, so the line names what is written (#1581).
 */
export type RelayGrantCommit = (rows: readonly [RelayGrant, ...RelayGrant[]]) => boolean
export type RelayGrantRefused = { readonly ok: false; readonly reason: RelayGrantRefusal }
export type RelayGrantResult = { readonly ok: true; readonly grant: RelayGrant } | RelayGrantRefused
/** What the sender's or the receiver's owner confirms: the relay's id and generation, this host's role, and the terms. */
export type RelayGrantConfirmation = RelayGrantTerms & { readonly id: string; readonly role: 'sender' | 'receiver'; readonly generation: number }
/** Grants confirmed in one step (#1477 3b-5): each row as written, in the order given. */
export type RelayGrantsResult = { readonly ok: true; readonly grants: readonly [RelayGrant, ...RelayGrant[]] } | RelayGrantRefused
/** An endpoint pair approved at once: the grant from the source to the target, and the one back. */
export type RelayGrantPairResult = { readonly ok: true; readonly grant: RelayGrant; readonly reverse: RelayGrant } | RelayGrantRefused
/**
 * What this host holds for a grant id. `unpaired`: a pairing the grant names was undone or made again since, so it no longer
 * holds. Only `active` lets a request through; `unreadable` must be treated as refusal, not as `none`.
 */
export type RelayGrantLookup = { readonly state: 'active' | 'revoked' | 'unpaired'; readonly grant: RelayGrant } | { readonly state: 'none' | 'unreadable' }

/** A relay grant id, made where the relay's owner approves the grant. */
export const GRANT_ID = /^grant_[0-9a-f]{16}$/
/** A pairing id, as this host's pairing book holds it. */
export const PAIR_ID = /^pair_[0-9a-f]{16}$/
const KEY_FP = /^[0-9a-f]{64}$/
/** The pairings a row names, by this host's role: the field it leaves out is this host itself. */
const PAIRS_OF: Readonly<Record<RelayGrantRole, readonly ('relayPairId' | 'sourcePairId' | 'targetPairId')[]>> = {
  relay: ['sourcePairId', 'targetPairId'],
  sender: ['relayPairId', 'targetPairId'],
  receiver: ['relayPairId', 'sourcePairId'],
}
const PAIR_FIELDS = ['relayPairId', 'sourcePairId', 'targetPairId'] as const

const refuse = (reason: RelayGrantRefusal): RelayGrantRefused => ({ ok: false, reason })
const time = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value))
/** An instant every host reads alike: ISO-8601 with `Z` or an offset. The owner writes the period so; the book stores `toISOString`. */
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/

/** The terms check out for a role: the two pairings it names and no other, a known non-empty scope, a forward period. */
const validTerms = (role: RelayGrantRole, t: Partial<RelayGrantTerms>): boolean => {
  const named = PAIRS_OF[role]
  if (!PAIR_FIELDS.every(field => { const id = t[field]; return named.includes(field) ? typeof id === 'string' && PAIR_ID.test(id) : id === undefined })) return false
  if (t[named[0]!] === t[named[1]!]) return false
  return Array.isArray(t.scope) && t.scope.length > 0 && new Set(t.scope).size === t.scope.length
    && t.scope.every(face => (RELAY_GRANT_SCOPES as readonly unknown[]).includes(face))
    && time(t.notBefore) && time(t.expiresAt) && Date.parse(t.expiresAt) > Date.parse(t.notBefore)
}

/** Terms as an owner gives them: valid, with the period in instants every host reads alike. */
/**
 * An instant as an owner gives it: ISO-8601 with `Z` or an offset, which the book also stores in that form, so no later
 * than the end of UTC year 9999; past it `toISOString` writes six digits, which `confirm` would not take back (#1610 review).
 */
const instant = (value: unknown): value is string => typeof value === 'string' && INSTANT.test(value) && !Number.isNaN(Date.parse(value))
  && INSTANT.test(new Date(value).toISOString())
const validInput = (role: RelayGrantRole, t: Partial<RelayGrantTerms>): boolean => validTerms(role, t) && instant(t.notBefore) && instant(t.expiresAt)

const validPairing = (value: unknown): value is RelayGrantPairing => value !== null && typeof value === 'object'
  && typeof (value as RelayGrantPairing).keyFp === 'string' && KEY_FP.test((value as RelayGrantPairing).keyFp) && time((value as RelayGrantPairing).pairedAt)

/** A row pins exactly the two pairings its role names. */
const validPinned = (role: RelayGrantRole, r: Partial<RelayGrant>): boolean => {
  const pinned = r.pinned
  if (pinned === null || typeof pinned !== 'object' || Array.isArray(pinned)) return false
  const ids = PAIRS_OF[role].map(field => r[field])
  return Object.keys(pinned).length === ids.length && ids.every(id => typeof id === 'string' && Object.keys(pinned).includes(id) && validPairing(pinned[id]))
}

const inForce = (rows: readonly RelayGrant[]): number => rows.filter(row => row.revokedAt === null).length

const validRow = (row: unknown): row is RelayGrant => {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return false
  const r = row as Partial<RelayGrant>
  return typeof r.id === 'string' && GRANT_ID.test(r.id) && (r.role === 'relay' || r.role === 'sender' || r.role === 'receiver')
    && validTerms(r.role, r) && validPinned(r.role, r) && Number.isSafeInteger(r.generation) && (r.generation as number) >= 1
    && r.review !== null && typeof r.review === 'object' && r.review.by === 'browser-owner' && time(r.review.at)
    && (r.revokedAt === null || time(r.revokedAt))
}

/** Only the fields of a row, so nothing else a caller passes is ever written. */
const termsOf = (role: RelayGrantRole, t: RelayGrantTerms): RelayGrantTerms => ({
  ...Object.fromEntries(PAIRS_OF[role].map(field => [field, t[field]])),
  scope: [...t.scope], notBefore: new Date(t.notBefore).toISOString(), expiresAt: new Date(t.expiresAt).toISOString(),
})

export class RelayGrants {
  /**
   * @param path `<dsh-home>/a2a/relay-grants.json`
   * @param pairing an active pairing in this host's pairing book, by id, as a grant pins it; undefined when there is none
   * @param now this host's clock, epoch milliseconds
   */
  constructor(
    private readonly path: string,
    private readonly pairing: (pairId: string) => RelayGrantPairing | undefined,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** Every row, tombstones included; undefined when the file cannot be trusted. A missing file is an empty book. */
  list(): readonly RelayGrant[] | undefined {
    let raw: string
    try { raw = readFileSync(this.path, 'utf8') } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : undefined
    }
    try {
      const book = JSON.parse(raw) as { version?: unknown; grants?: unknown } | null
      if (book?.version !== RELAY_GRANTS_VERSION || !Array.isArray(book.grants) || !book.grants.every(validRow)) return undefined
      const ids = book.grants.map(row => (row as RelayGrant).id)
      return new Set(ids).size === ids.length ? book.grants as RelayGrant[] : undefined
    } catch { return undefined }
  }

  /**
   * What is held for a grant id.
   * @param id the id a relay proof names
   */
  lookup(id: string): RelayGrantLookup {
    const rows = this.list()
    if (rows === undefined) return { state: 'unreadable' }
    const grant = rows.find(row => row.id === id)
    if (grant === undefined) return { state: 'none' }
    return { state: this.stateOf(grant), grant }
  }

  /**
   * The relay's owner approves a grant: a new id at generation 1.
   * @param terms the sender's and the receiver's pairings, the faces and the period
   */
  approve(terms: RelayGrantTerms, commit?: RelayGrantCommit): RelayGrantResult {
    if (!validInput('relay', terms)) return refuse('input')
    const pinned = this.pin('relay', terms)
    if (pinned === undefined) return refuse('unpaired')
    const rows = this.list()
    if (rows === undefined) return refuse('unreadable')
    if (inForce(rows) >= RELAY_GRANTS_MAX) return refuse('full')
    let id = `grant_${randomBytes(8).toString('hex')}`
    while (rows.some(row => row.id === id)) id = `grant_${randomBytes(8).toString('hex')}`
    return this.put(rows, commit, { id, role: 'relay', ...termsOf('relay', terms), pinned, generation: 1, review: this.review(), revokedAt: null })
  }

  /**
   * The relay's owner approves an endpoint pair at once (#1477 3b-5, design §8): the grant from the source to the target
   * and the one back, on the same terms, at generation 1, each naming the other as `reverseId`. Both rows are written in
   * one step, or neither; each is then changed and revoked on its own.
   * @param terms the source's and the target's pairings, the faces and the period, for the grant from the source
   */
  approvePair(terms: RelayGrantTerms, commit?: RelayGrantCommit): RelayGrantPairResult {
    if (!validInput('relay', terms)) return refuse('input')
    const pinned = this.pin('relay', terms)
    if (pinned === undefined) return refuse('unpaired')
    const rows = this.list()
    if (rows === undefined) return refuse('unreadable')
    if (inForce(rows) + 2 > RELAY_GRANTS_MAX) return refuse('full')
    const taken = new Set(rows.map(row => row.id))
    const fresh = (): string => {
      let id = `grant_${randomBytes(8).toString('hex')}`
      while (taken.has(id)) id = `grant_${randomBytes(8).toString('hex')}`
      taken.add(id)
      return id
    }
    const id = fresh(), reverseId = fresh(), review = this.review()
    const back: RelayGrantTerms = { ...terms, sourcePairId: terms.targetPairId, targetPairId: terms.sourcePairId }
    const grant: RelayGrant = { id, role: 'relay', ...termsOf('relay', terms), reverseId, pinned, generation: 1, review, revokedAt: null }
    const reverse: RelayGrant = { id: reverseId, role: 'relay', ...termsOf('relay', back), reverseId: id, pinned, generation: 1, review, revokedAt: null }
    const written = this.put(rows, commit, grant, reverse)
    return written.ok ? { ok: true, grant, reverse } : written
  }

  /**
   * The sender's or the receiver's owner confirms a grant the relay's owner approved, or a change of it: the same id at a
   * higher generation replaces the terms. A lower or equal generation is refused, and so is a revoked id.
   * @param input the relay's id and generation, this host's role, and the terms as this host's pairings name them
   */
  confirm(input: RelayGrantConfirmation, commit?: RelayGrantCommit): RelayGrantResult {
    const done = this.confirmAll([input], commit)
    return done.ok ? { ok: true, grant: done.grants[0] } : done
  }

  /**
   * Confirm grants in one step, all of them or none (#1477 3b-5): B confirms the grant to it and the one back as its owner
   * accepts a pairing proposed through the relay (docs/design/1477-relay-first-contact.md §8). Each is checked as `confirm`
   * checks one, and two of the same id are refused.
   * @param inputs each grant as `confirm` takes it
   */
  confirmAll(inputs: readonly [RelayGrantConfirmation, ...RelayGrantConfirmation[]], commit?: RelayGrantCommit): RelayGrantsResult {
    const pins: Record<string, RelayGrantPairing>[] = []
    for (const input of inputs) {
      if (typeof input.id !== 'string' || !GRANT_ID.test(input.id) || (input.role !== 'sender' && input.role !== 'receiver')
        || !Number.isSafeInteger(input.generation) || input.generation < 1 || !validInput(input.role, input)) return refuse('input')
      const pinned = this.pin(input.role, input)
      if (pinned === undefined) return refuse('unpaired')
      pins.push(pinned)
    }
    if (new Set(inputs.map(input => input.id)).size !== inputs.length) return refuse('input')
    const rows = this.list()
    if (rows === undefined) return refuse('unreadable')
    let fresh = 0
    for (const input of inputs) {
      const held = rows.find(row => row.id === input.id)
      if (held === undefined) { fresh += 1; continue }
      if (held.revokedAt !== null) return refuse('revoked')
      if (held.role !== input.role) return refuse('role')
      if (input.generation <= held.generation) return refuse('stale-generation')
      // The pairings a grant names never change: a higher generation that names others is not this grant.
      if (PAIRS_OF[input.role].some(field => held[field] !== input[field])) return refuse('input')
    }
    if (inForce(rows) + fresh > RELAY_GRANTS_MAX) return refuse('full')
    const review = this.review()
    const grants = inputs.map((input, i): RelayGrant => ({
      id: input.id, role: input.role, ...termsOf(input.role, input), pinned: pins[i]!, generation: input.generation, review, revokedAt: null,
    })) as unknown as readonly [RelayGrant, ...RelayGrant[]]
    const written = this.put(rows, commit, ...grants)
    return written.ok ? { ok: true, grants } : written
  }

  /**
   * The relay's owner changes the faces or the period of a grant it approved: the next generation, which the sender's and
   * the receiver's owners then confirm. The pairings a grant names never change; that is a new grant.
   * @param id the grant
   * @param change the new faces, start or end
   */
  change(id: string, change: Partial<Pick<RelayGrantTerms, 'scope' | 'notBefore' | 'expiresAt'>>, commit?: RelayGrantCommit): RelayGrantResult {
    const rows = this.list()
    if (rows === undefined) return refuse('unreadable')
    const held = rows.find(row => row.id === id)
    if (held === undefined) return refuse('unknown')
    if (held.revokedAt !== null) return refuse('revoked')
    if (held.role !== 'relay') return refuse('role')
    if (this.stateOf(held) === 'unpaired') return refuse('unpaired')
    // What the owner leaves out is kept as this host has read it all along: a period 0.8.13 wrote without a zone, or a year
    // past 9999 that 0.8.14 to 0.8.16 wrote with six digits. Only what the owner gives this time must be an instant (#1583,
    // #1586 and #1610 reviews).
    const kept = termsOf('relay', held)
    const terms: RelayGrantTerms = {
      ...kept, scope: change.scope ?? kept.scope, notBefore: change.notBefore ?? kept.notBefore, expiresAt: change.expiresAt ?? kept.expiresAt,
    }
    const given = [change.notBefore, change.expiresAt].filter(time => time !== undefined && time !== null)
    if (!validTerms('relay', terms) || !given.every(time => instant(time)) || held.generation >= Number.MAX_SAFE_INTEGER) return refuse('input')
    // A change changes something, by value: one that leaves the terms as they are would only make the sender and the
    // receiver confirm again.
    const next = termsOf('relay', terms)
    if (next.notBefore === kept.notBefore && next.expiresAt === kept.expiresAt && [...next.scope].sort().join() === [...kept.scope].sort().join()) return refuse('input')
    return this.put(rows, commit, { ...held, ...next, generation: held.generation + 1, review: this.review() })
  }

  /**
   * Revoke a grant here, at once: the row stays as a tombstone. Revoking again keeps the first time.
   * @param id the grant
   */
  revoke(id: string, commit?: RelayGrantCommit): RelayGrantResult {
    const rows = this.list()
    if (rows === undefined) return refuse('unreadable')
    const held = rows.find(row => row.id === id)
    if (held === undefined) return refuse('unknown')
    if (held.revokedAt !== null) return { ok: true, grant: held }
    return this.put(rows, commit, { ...held, revokedAt: new Date(this.now()).toISOString() })
  }

  /** The pairings a role's terms name, pinned as they stand now; undefined when one is not an active pairing here. */
  private pin(role: RelayGrantRole, terms: RelayGrantTerms): Record<string, RelayGrantPairing> | undefined {
    const pinned: Record<string, RelayGrantPairing> = {}
    for (const field of PAIRS_OF[role]) {
      const id = terms[field]!
      const now = this.pairing(id)
      if (now === undefined) return undefined
      pinned[id] = { keyFp: now.keyFp, pairedAt: now.pairedAt }
    }
    return pinned
  }

  /**
   * A row's state: `revoked`; `active` while both pairings it pins still stand here as pinned; else `unpaired`.
   * @param grant a row of this book
   */
  stateOf(grant: RelayGrant): 'active' | 'revoked' | 'unpaired' {
    if (grant.revokedAt !== null) return 'revoked'
    return Object.entries(grant.pinned).every(([id, was]) => {
      const now = this.pairing(id)
      return now !== undefined && now.keyFp === was.keyFp && now.pairedAt === was.pairedAt
    }) ? 'active' : 'unpaired'
  }

  private review(): RelayGrant['review'] {
    return { by: 'browser-owner', at: new Date(this.now()).toISOString() }
  }

  /**
   * Write each of `grants` in place of the row with its id, or after the others, keeping the newest tombstones (any of
   * `grants` among them when it is one), once `commit` (when given) agrees. A disk failure throws and changes nothing.
   */
  private put(rows: readonly RelayGrant[], commit: RelayGrantCommit | undefined, ...grants: readonly [RelayGrant, ...RelayGrant[]]): RelayGrantResult {
    if (commit !== undefined && !commit(grants)) return refuse('audit')
    const by = new Map(grants.map(grant => [grant.id, grant]))
    const all = [...rows.map(row => by.get(row.id) ?? row), ...grants.filter(grant => !rows.some(row => row.id === grant.id))]
    const older = all.filter(row => row.revokedAt !== null && !by.has(row.id)).sort((a, b) => Date.parse(b.revokedAt!) - Date.parse(a.revokedAt!))
    const dropped = new Set(older.slice(RELAY_GRANT_TOMBSTONES_MAX - grants.filter(grant => grant.revokedAt !== null).length).map(row => row.id))
    const next = all.filter(row => !dropped.has(row.id))
    mkdirSync(dirname(this.path), { recursive: true })
    const tmp = `${this.path}.${String(process.pid)}.${randomBytes(6).toString('hex')}.tmp`
    try { writeFileSync(tmp, JSON.stringify({ version: RELAY_GRANTS_VERSION, grants: next }), { mode: 0o600, flag: 'wx' }); renameSync(tmp, this.path) } finally { rmSync(tmp, { force: true }) }
    return { ok: true, grant: grants[0] }
  }
}
