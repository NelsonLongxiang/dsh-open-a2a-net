/**
 * #838 Slice 2a, third piece, and the record #952 P1 describes (docs/design/952-host-pairing-and-origin-claim-convergence.md
 * §2.1): the hosts this one is paired with, in `<dsh-home>/a2a/paired-peers.json`, mode 0600, replaced by temp file and
 * rename. A record's `id` is the `pairId` of the proposal it came from, so a pending proposal needs no new field.
 *
 * Storage only. Nothing calls this module yet: no route, no configuration, no inbound verification reads it. It does NOT
 * establish trust — it keeps what a caller says the owner confirmed, so the confirmation has to happen before `add`.
 *
 * What it does hold to:
 * - a revoked record is a tombstone: it is not removed by `unpair`, and only a pairing the owner confirmed again replaces it;
 * - a pinned key is never updated in place: another key for a known host is refused until that record is unpaired or revoked;
 * - a file that cannot be read or parsed, has another version, or holds a row that does not check out reads as `unreadable`,
 *   never as empty — an empty answer would forget the tombstones — and is not overwritten.
 *
 * One writer process: each change reads the file and replaces it in one synchronous step.
 * @module @nelsonlongxiang/dsh-open-a2a-net/paired-peers
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { canvasOwnerFingerprint } from './canvas-id.ts'
import { sameHostUrl } from './live-net-config.ts'
import { hostKeyFingerprint } from './pair-intake.ts'
import { blueprintHttpUrl } from './superagent/host/staffing.ts'

export const PAIRED_PEERS_VERSION = 1
/** A full book refuses a newcomer; dropping an old row could drop a tombstone. */
export const PAIRED_PEERS_MAX = 256
export const PAIRED_AUDIENCES_MAX = 8
export const PAIRED_TEXT_MAX = 128

export interface PairedPeer {
  /** `pair_<16 hex>`: the proposal this record came from. */
  readonly id: string
  readonly name: string
  readonly baseUrl: string
  readonly team: string
  /** Pinned base64 SPKI ed25519 public key. */
  readonly publicKey: string
  /** The 8-hex canvas owner fingerprint of that key, for display; the pin is the key itself. */
  readonly fingerprint: string
  readonly audiences: readonly string[]
  readonly pairedAt: string
  readonly revokedAt: string | null
}

export type PairedInput = Pick<PairedPeer, 'id' | 'name' | 'baseUrl' | 'team' | 'publicKey' | 'audiences'>

/** What this host holds about a caller's address. `unreadable` must be treated as refusal, not as `none`. */
export type PairedLookup =
  | { readonly state: 'active' | 'revoked'; readonly peer: PairedPeer }
  | { readonly state: 'none' | 'unreadable' }

export type PairedRefusal = 'input' | 'exists' | 'revoked' | 'full' | 'unknown' | 'unreadable'
export type PairedResult = { readonly ok: true; readonly peer: PairedPeer } | { readonly ok: false; readonly reason: PairedRefusal }

const refuse = (reason: PairedRefusal): PairedResult => ({ ok: false, reason })
const text = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '' && value.length <= PAIRED_TEXT_MAX
const time = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value))

const validInput = (r: Partial<PairedInput>): boolean =>
  typeof r.id === 'string' && /^pair_[0-9a-f]{16}$/.test(r.id) && text(r.name) && text(r.team)
  && blueprintHttpUrl(r.baseUrl) && typeof r.publicKey === 'string' && hostKeyFingerprint(r.publicKey) !== undefined
  && Array.isArray(r.audiences) && r.audiences.length <= PAIRED_AUDIENCES_MAX && r.audiences.every(a => blueprintHttpUrl(a))

const validRow = (row: unknown): row is PairedPeer => {
  const r = row as Partial<PairedPeer> | null
  return r !== null && typeof r === 'object' && validInput(r) && r.fingerprint === canvasOwnerFingerprint(r.publicKey)
    && time(r.pairedAt) && (r.revokedAt === null || time(r.revokedAt))
}

/** Same ed25519 key, however its base64 is written. */
const sameKey = (a: string, b: string): boolean => hostKeyFingerprint(a) === hostKeyFingerprint(b)

export class PairedPeers {
  /**
   * @param path `<dsh-home>/a2a/paired-peers.json`
   * @param now this host's clock, epoch milliseconds
   */
  constructor(private readonly path: string, private readonly now: () => number = () => Date.now()) {}

  /** Every record, tombstones included; undefined when the file cannot be trusted. A missing file is an empty book. */
  list(): readonly PairedPeer[] | undefined {
    let raw: string
    try { raw = readFileSync(this.path, 'utf8') } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : undefined
    }
    try {
      const book = JSON.parse(raw) as { version?: unknown; peers?: unknown } | null
      if (book?.version !== PAIRED_PEERS_VERSION || !Array.isArray(book.peers) || !book.peers.every(validRow)) return undefined
      return book.peers as PairedPeer[]
    } catch { return undefined }
  }

  /**
   * What is held for a caller's address (same origin and mount path). A tombstone wins over any other row for it.
   * @param url the address the caller states
   */
  lookup(url: string): PairedLookup {
    const rows = this.list()
    if (rows === undefined) return { state: 'unreadable' }
    const held = rows.filter(row => sameHostUrl(row.baseUrl, url))
    const dead = held.find(row => row.revokedAt !== null)
    if (dead !== undefined) return { state: 'revoked', peer: dead }
    return held[0] === undefined ? { state: 'none' } : { state: 'active', peer: held[0] }
  }

  /** Whether `id` is currently held as an active (non-revoked) pairing; unreadable files fail closed (false). */
  isActive(id: string): boolean {
    const rows = this.list()
    if (rows === undefined) return false
    return rows.some(row => row.id === id && row.revokedAt === null)
  }

  /**
   * Keep one pairing the owner confirmed. A host is known by its address or by its key: either one already held refuses.
   * A disk failure throws and changes nothing.
   * @param input what was confirmed
   * @param options `replaceRevoked`: the owner has confirmed this pairing anew, so the tombstones it matches are cleared
   */
  add(input: PairedInput, options: { readonly replaceRevoked?: boolean } = {}): PairedResult {
    if (!validInput(input)) return refuse('input')
    const rows = this.list()
    if (rows === undefined) return refuse('unreadable')
    const matches = (row: PairedPeer): boolean => sameHostUrl(row.baseUrl, input.baseUrl) || sameKey(row.publicKey, input.publicKey)
    if (rows.some(row => row.id === input.id || (row.revokedAt === null && matches(row)))) return refuse('exists')
    if (options.replaceRevoked !== true && rows.some(matches)) return refuse('revoked')
    const kept = rows.filter(row => !matches(row))
    if (kept.length >= PAIRED_PEERS_MAX) return refuse('full')
    const peer: PairedPeer = {
      id: input.id, name: input.name, baseUrl: input.baseUrl, team: input.team, publicKey: input.publicKey,
      fingerprint: canvasOwnerFingerprint(input.publicKey), audiences: [...input.audiences],
      pairedAt: new Date(this.now()).toISOString(), revokedAt: null,
    }
    this.save([...kept, peer])
    return { ok: true, peer }
  }

  /**
   * Break the link for safety: the record stays as a tombstone. Revoking again keeps the first time.
   * @param id the record
   */
  revoke(id: string): PairedResult {
    const rows = this.list()
    if (rows === undefined) return refuse('unreadable')
    const found = rows.find(row => row.id === id)
    if (found === undefined) return refuse('unknown')
    if (found.revokedAt !== null) return { ok: true, peer: found }
    const peer: PairedPeer = { ...found, revokedAt: new Date(this.now()).toISOString() }
    this.save(rows.map(row => row === found ? peer : row))
    return { ok: true, peer }
  }

  /**
   * Take an active record away (a migration rollback): the host reads as never paired. A tombstone is refused.
   * @param id the record
   */
  unpair(id: string): PairedResult {
    const rows = this.list()
    if (rows === undefined) return refuse('unreadable')
    const found = rows.find(row => row.id === id)
    if (found === undefined) return refuse('unknown')
    if (found.revokedAt !== null) return refuse('revoked')
    this.save(rows.filter(row => row !== found))
    return { ok: true, peer: found }
  }

  private save(peers: readonly PairedPeer[]): void {
    mkdirSync(dirname(this.path), { recursive: true })
    const tmp = `${this.path}.${String(process.pid)}.${randomBytes(6).toString('hex')}.tmp`
    try { writeFileSync(tmp, JSON.stringify({ version: PAIRED_PEERS_VERSION, peers }), { mode: 0o600, flag: 'wx' }); renameSync(tmp, this.path) } finally { rmSync(tmp, { force: true }) }
  }
}
