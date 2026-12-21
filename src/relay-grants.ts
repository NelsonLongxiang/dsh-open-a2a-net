/**
 * #1477 3b-2 (L2 A): the relay grants this host's owner confirmed, in `<dsh-home>/a2a/relay-grants.json`, mode 0600,
 * replaced by temp file and rename. A grant lets one host, the relay R, carry requests from one paired host A to another,
 * B, over one hop, for the faces it names. Each of the three hosts keeps its own row for a grant, and only its own owner's
 * confirmation writes it: what another host says about a grant never adds or changes one here, because R is not a root
 * of trust (docs/design/1477-wire-options.md §2). No grant, no relaying: that is the default.
 *
 * What it holds to:
 * - a row names the pairings, in this host's own pairing book, of the two other hosts of the grant, and each must be an
 *   active pairing when the owner approves or confirms it;
 * - a grant's generation only rises: by one when the relay's owner changes it, and to the relay's new value when the
 *   sender's or receiver's owner confirms that change. The current generation is therefore also the highest one seen,
 *   and a relay proof carrying any other one is a replay or an unconfirmed change (L2 A);
 * - a revoked grant is a tombstone: its id is never confirmed again, and relaying again takes a new grant;
 * - a file that cannot be read or parsed, has another version, or holds a row that does not check out reads as
 *   `unreadable`, never as empty, and is not overwritten.
 *
 * Storage only: nothing calls it yet. The owner's entry, and the relay's and receiver's checks, come with the next pieces.
 * One writer process: each change reads the file and replaces it in one synchronous step.
 * @module @nelsonlongxiang/dsh-open-a2a-net/relay-grants
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const RELAY_GRANTS_VERSION = 1
/** A full book refuses a newcomer; dropping an old row could drop a tombstone. */
export const RELAY_GRANTS_MAX = 64
/** The faces a grant may open: only `/a2a/direct` until each other face has its dedupe (#1477 3b-4, acceptance 6). */
export const RELAY_GRANT_SCOPES = ['direct'] as const
export type RelayGrantScope = typeof RELAY_GRANT_SCOPES[number]
/** This host's part in a grant: the relay R, the sender A or the receiver B. */
export type RelayGrantRole = 'relay' | 'sender' | 'receiver'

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

export type RelayGrantRefusal = 'input' | 'unpaired' | 'exists' | 'revoked' | 'unknown' | 'role' | 'stale-generation' | 'full' | 'unreadable'
export type RelayGrantResult = { readonly ok: true; readonly grant: RelayGrant } | { readonly ok: false; readonly reason: RelayGrantRefusal }
/** What this host holds for a grant id. `unreadable` must be treated as refusal, not as `none`. */
export type RelayGrantLookup = { readonly state: 'active' | 'revoked'; readonly grant: RelayGrant } | { readonly state: 'none' | 'unreadable' }

const GRANT_ID = /^grant_[0-9a-f]{16}$/
const PAIR_ID = /^pair_[0-9a-f]{16}$/
/** The pairings a row names, by this host's role: the field it leaves out is this host itself. */
const PAIRS_OF: Readonly<Record<RelayGrantRole, readonly ('relayPairId' | 'sourcePairId' | 'targetPairId')[]>> = {
  relay: ['sourcePairId', 'targetPairId'],
  sender: ['relayPairId', 'targetPairId'],
  receiver: ['relayPairId', 'sourcePairId'],
}
const PAIR_FIELDS = ['relayPairId', 'sourcePairId', 'targetPairId'] as const

const refuse = (reason: RelayGrantRefusal): RelayGrantResult => ({ ok: false, reason })
const time = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value))

/** The terms check out for a role: the two pairings it names and no other, a known non-empty scope, a forward period. */
const validTerms = (role: RelayGrantRole, t: Partial<RelayGrantTerms>): boolean => {
  const named = PAIRS_OF[role]
  if (!PAIR_FIELDS.every(field => { const id = t[field]; return named.includes(field) ? typeof id === 'string' && PAIR_ID.test(id) : id === undefined })) return false
  if (t[named[0]!] === t[named[1]!]) return false
  return Array.isArray(t.scope) && t.scope.length > 0 && new Set(t.scope).size === t.scope.length
    && t.scope.every(face => (RELAY_GRANT_SCOPES as readonly unknown[]).includes(face))
    && time(t.notBefore) && time(t.expiresAt) && Date.parse(t.expiresAt) > Date.parse(t.notBefore)
}

const validRow = (row: unknown): row is RelayGrant => {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return false
  const r = row as Partial<RelayGrant>
  return typeof r.id === 'string' && GRANT_ID.test(r.id) && (r.role === 'relay' || r.role === 'sender' || r.role === 'receiver')
    && validTerms(r.role, r) && Number.isSafeInteger(r.generation) && (r.generation as number) >= 1
    && r.review !== null && typeof r.review === 'object' && r.review.by === 'browser-owner' && time(r.review.at)
    && (r.revokedAt === null || time(r.revokedAt))
}

/** Only the fields of a row, so nothing else a caller passes is ever written. */
const termsOf = (role: RelayGrantRole, t: RelayGrantTerms): RelayGrantTerms => ({
  ...Object.fromEntries(PAIRS_OF[role].map(field => [field, t[field]])),
  scope: [...t.scope], notBefore: t.notBefore, expiresAt: t.expiresAt,
})

export class RelayGrants {
  /**
   * @param path `<dsh-home>/a2a/relay-grants.json`
   * @param pairedActive whether a pairing id is active in this host's pairing book (`PairedPeers.isActive`)
   * @param now this host's clock, epoch milliseconds
   */
  constructor(
    private readonly path: string,
    private readonly pairedActive: (pairId: string) => boolean,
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
    return { state: grant.revokedAt === null ? 'active' : 'revoked', grant }
  }

  /**
   * The relay's owner approves a grant: a new id at generation 1.
   * @param terms the sender's and the receiver's pairings, the faces and the period
   */
  approve(terms: RelayGrantTerms): RelayGrantResult {
    if (!validTerms('relay', terms)) return refuse('input')
    if (!PAIRS_OF.relay.every(field => this.pairedActive(terms[field]!))) return refuse('unpaired')
    const rows = this.list()
    if (rows === undefined) return refuse('unreadable')
    if (rows.length >= RELAY_GRANTS_MAX) return refuse('full')
    let id = `grant_${randomBytes(8).toString('hex')}`
    while (rows.some(row => row.id === id)) id = `grant_${randomBytes(8).toString('hex')}`
    return this.put(rows, { id, role: 'relay', ...termsOf('relay', terms), generation: 1, review: this.review(), revokedAt: null })
  }

  /**
   * The sender's or the receiver's owner confirms a grant the relay's owner approved, or a change of it: the same id at a
   * higher generation replaces the terms. A lower or equal generation is refused, and so is a revoked id.
   * @param input the relay's id and generation, this host's role, and the terms as this host's pairings name them
   */
  confirm(input: RelayGrantTerms & { readonly id: string; readonly role: 'sender' | 'receiver'; readonly generation: number }): RelayGrantResult {
    if (typeof input.id !== 'string' || !GRANT_ID.test(input.id) || (input.role !== 'sender' && input.role !== 'receiver')
      || !Number.isSafeInteger(input.generation) || input.generation < 1 || !validTerms(input.role, input)) return refuse('input')
    if (!PAIRS_OF[input.role].every(field => this.pairedActive(input[field]!))) return refuse('unpaired')
    const rows = this.list()
    if (rows === undefined) return refuse('unreadable')
    const held = rows.find(row => row.id === input.id)
    if (held !== undefined) {
      if (held.revokedAt !== null) return refuse('revoked')
      if (held.role !== input.role) return refuse('role')
      if (input.generation <= held.generation) return refuse('stale-generation')
    } else if (rows.length >= RELAY_GRANTS_MAX) return refuse('full')
    return this.put(rows, { id: input.id, role: input.role, ...termsOf(input.role, input), generation: input.generation, review: this.review(), revokedAt: null })
  }

  /**
   * The relay's owner changes the faces or the period of a grant it approved: the next generation, which the sender's and
   * the receiver's owners then confirm. The pairings a grant names never change; that is a new grant.
   * @param id the grant
   * @param change the new faces, start or end
   */
  change(id: string, change: Partial<Pick<RelayGrantTerms, 'scope' | 'notBefore' | 'expiresAt'>>): RelayGrantResult {
    const rows = this.list()
    if (rows === undefined) return refuse('unreadable')
    const held = rows.find(row => row.id === id)
    if (held === undefined) return refuse('unknown')
    if (held.revokedAt !== null) return refuse('revoked')
    if (held.role !== 'relay') return refuse('role')
    const terms: RelayGrantTerms = {
      ...termsOf('relay', held), scope: change.scope ?? held.scope, notBefore: change.notBefore ?? held.notBefore, expiresAt: change.expiresAt ?? held.expiresAt,
    }
    if (!validTerms('relay', terms) || held.generation >= Number.MAX_SAFE_INTEGER) return refuse('input')
    return this.put(rows, { ...held, ...termsOf('relay', terms), generation: held.generation + 1, review: this.review() })
  }

  /**
   * Revoke a grant here, at once: the row stays as a tombstone. Revoking again keeps the first time.
   * @param id the grant
   */
  revoke(id: string): RelayGrantResult {
    const rows = this.list()
    if (rows === undefined) return refuse('unreadable')
    const held = rows.find(row => row.id === id)
    if (held === undefined) return refuse('unknown')
    if (held.revokedAt !== null) return { ok: true, grant: held }
    return this.put(rows, { ...held, revokedAt: new Date(this.now()).toISOString() })
  }

  private review(): RelayGrant['review'] {
    return { by: 'browser-owner', at: new Date(this.now()).toISOString() }
  }

  /** Write `grant` in place of the row with its id, or after the others. A disk failure throws and changes nothing. */
  private put(rows: readonly RelayGrant[], grant: RelayGrant): RelayGrantResult {
    const next = rows.some(row => row.id === grant.id) ? rows.map(row => row.id === grant.id ? grant : row) : [...rows, grant]
    mkdirSync(dirname(this.path), { recursive: true })
    const tmp = `${this.path}.${String(process.pid)}.${randomBytes(6).toString('hex')}.tmp`
    try { writeFileSync(tmp, JSON.stringify({ version: RELAY_GRANTS_VERSION, grants: next }), { mode: 0o600, flag: 'wx' }); renameSync(tmp, this.path) } finally { rmSync(tmp, { force: true }) }
    return { ok: true, grant }
  }
}
