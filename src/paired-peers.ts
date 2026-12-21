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
import { isRootOriginUrl, originOf } from './origin-claim.ts'
import { hostKeyFingerprint } from './pair-intake.ts'
import { blueprintHttpUrl, type NetworkSettings } from './superagent/host/staffing.ts'

export const PAIRED_PEERS_VERSION = 1
/** A full book refuses a newcomer; dropping an old row could drop a tombstone. */
export const PAIRED_PEERS_MAX = 256
export const PAIRED_AUDIENCES_MAX = 8
export const PAIRED_CLAIM_CHANGES_MAX = 8
export const PAIRED_TEXT_MAX = 128

export interface PairedClaimChange {
  readonly peerUrl: string
  /** Previous `originClaimByPeer[peerUrl]` value before pairing (`null` when absent). */
  readonly from: string | null
  /** Value written by this pairing; rollback only reverts when live config still equals `to`. */
  readonly to: string
}

export interface PairedNetworkDelta {
  /** Peer URLs newly added to `peers` by this pairing (not pre-existing). */
  readonly addedPeers?: readonly string[]
  /** Audience URLs newly added to `originClaimAudiences` by this pairing (not pre-existing). */
  readonly addedAudiences?: readonly string[]
  /** `originClaimByPeer` entries written by this pairing, with before/after values. */
  readonly claimByPeerChanges?: readonly PairedClaimChange[]
}

export interface PairedNetworkRollbackSkip {
  readonly kind: 'peer' | 'audience' | 'claimByPeer'
  readonly value: string
  readonly reason: 'absent' | 'changed' | 'in-use-by-active-pair' | 'referenced-by-claim-map'
}

export type PairNetworkPatch = Partial<Pick<NetworkSettings, 'peers' | 'originClaimAudiences' | 'originClaimByPeer'>>

export interface PairedNetworkRollbackPlan {
  readonly patch: PairNetworkPatch
  readonly restorePatch: PairNetworkPatch
  readonly removedPeers: readonly string[]
  readonly removedAudiences: readonly string[]
  readonly restoredClaimByPeer: readonly { readonly peerUrl: string; readonly restoredTo: string | null }[]
  readonly skipped: readonly PairedNetworkRollbackSkip[]
}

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
  /** #838 S2d: optional net network-config delta applied by this pairing, for opt-in rollback on unpair/revoke. */
  readonly appliedNetwork?: PairedNetworkDelta
  /**
   * #1477 C-min (O3 A): the canonical root origins of this peer that the owner confirmed while pairing.
   * Optional and absent on rows written before the trust field existed; absence means "not confirmed for
   * the pinned-key path", never "any address goes". Written only by a pairing confirmation, never at
   * run time from a request (no TOFU).
   */
  readonly verifiedCallerUrls?: readonly string[]
  /**
   * #1477 L7 A: the owner's review of this pairing for the pinned-key path. Present once the owner confirmed the pairing
   * (from this field on) or reviewed it on `/__dsh_a2a/pair` (`review-pair`); a row without it is unreviewed and may not
   * serve that path. Optional, as every trust field: a required one would leave each host unable to read, revoke or roll
   * back the rows it already holds (docs/design/1477-paired-record-inventory.md F2c).
   */
  readonly review?: PairedReview
}

/**
 * #1477 L7 A: where the owner checked a peer's full key fingerprint and address. Each is independent of the peer and of any
 * relay. `pairing-confirmation`: the owner confirmed this pairing on this host's pairing surface; `peer-host-ui`: the owner
 * read them on the peer host's own interface; `offline`: checked with the peer's owner outside the network. What a request
 * states, a cached card or a relayed message is never one.
 */
export const PAIRED_REVIEW_BASES = ['pairing-confirmation', 'peer-host-ui', 'offline'] as const
export type PairedReviewBasis = typeof PAIRED_REVIEW_BASES[number]
/** What a review of a pairing written before L7 may rest on: its original confirmation kept no evidence to rest on. */
export const PAIRED_REVIEW_PAIR_BASES: readonly PairedReviewBasis[] = ['peer-host-ui', 'offline']

/** #1477 L7 A: who reviewed a pairing for the pinned-key path, when, on what and (3b-5) where that came from. Never an invite code. */
export interface PairedReview {
  /** The host's logged-in browser owner, the only caller the pairing surface admits. */
  readonly by: 'browser-owner'
  /** ISO time. */
  readonly at: string
  readonly basis: PairedReviewBasis
  /**
   * #1477 3b-5: the owner's own detail on the basis (whose interface, when), beside its kind in `basis`. The full fingerprint checked is
   * the one of the key this row pins, and the addresses checked are the `verifiedCallerUrls` the same review wrote, so the
   * review does not copy them (docs/design/1477-relay-first-contact.md §7.2).
   */
  readonly note?: string
  /**
   * #1477 3b-5: this host's pairing with the relay the pairing was first made through, when it was (docs/design/
   * 1477-relay-first-contact.md §7.2). A later review keeps it.
   */
  readonly relay?: string
}

/** #1477 3b-5: the longest `note` an owner may give a review. */
export const PAIRED_REVIEW_NOTE_MAX = 200
/** A run of exactly 32 hex digits on its own: the shape of an invite code (`src/pair-intake.ts`). A 64-hex fingerprint is none. */
const INVITE_CODE_SHAPE = /(?:^|[^0-9a-f])[0-9a-f]{32}(?:[^0-9a-f]|$)/i
/**
 * #1477 3b-5: a note the book writes on a review: 1 to 200 characters (code points) of plain text, with no control, format or
 * line-separating character, and nothing shaped like an invite code. Reading takes any text, so a note never makes the book
 * unreadable.
 */
export const validReviewNote = (note: unknown): note is string => typeof note === 'string' && note.length > 0
  && [...note].length <= PAIRED_REVIEW_NOTE_MAX && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(note) && !INVITE_CODE_SHAPE.test(note)

export type PairedInput = Pick<PairedPeer, 'id' | 'name' | 'baseUrl' | 'team' | 'publicKey' | 'audiences' | 'appliedNetwork' | 'verifiedCallerUrls' | 'review'>

/** What this host holds about a caller's address. `unreadable` must be treated as refusal, not as `none`. */
export type PairedLookup =
  | { readonly state: 'active' | 'revoked'; readonly peer: PairedPeer }
  | { readonly state: 'none' | 'unreadable' }

export type PairedRefusal = 'input' | 'exists' | 'revoked' | 'full' | 'unknown' | 'unreadable' | 'review-fingerprint' | 'review-address'
export type PairedResult = { readonly ok: true; readonly peer: PairedPeer } | { readonly ok: false; readonly reason: PairedRefusal }

const refuse = (reason: PairedRefusal): PairedResult => ({ ok: false, reason })
const text = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '' && value.length <= PAIRED_TEXT_MAX
const time = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value))
const ALLOWED_DELTA_KEYS = new Set(['addedPeers', 'addedAudiences', 'claimByPeerChanges'])
const ALLOWED_CLAIM_CHANGE_KEYS = new Set(['peerUrl', 'from', 'to'])

const uniqueHostUrls = (items: unknown, max: number): items is readonly string[] => {
  if (!Array.isArray(items) || items.length > max) return false
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    if (!blueprintHttpUrl(item)) return false
    for (let j = 0; j < i; j++) if (sameHostUrl(items[j] as string, item)) return false
  }
  return true
}

const sameRootOrigin = (a: string, b: string): boolean => {
  try { return new URL(a).origin === new URL(b).origin } catch { return false }
}

/**
 * #1477 C-min (O3 A): a `verifiedCallerUrls` list holds canonical root origins only, at most
 * `PAIRED_AUDIENCES_MAX`, with no duplicate origin. Absent is valid (rows written before the field).
 */
const validVerifiedCallerUrls = (value: unknown): boolean => {
  if (value === undefined) return true
  if (!Array.isArray(value) || value.length > PAIRED_AUDIENCES_MAX) return false
  for (let i = 0; i < value.length; i++) {
    const item = value[i]
    if (typeof item !== 'string' || !isRootOriginUrl(item)) return false
    for (let j = 0; j < i; j++) if (sameRootOrigin(item, value[j] as string)) return false
  }
  return true
}

const validNetworkDelta = (value: unknown): value is PairedNetworkDelta | undefined => {
  if (value === undefined) return true
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const keys = Object.keys(value)
  if (keys.some(k => !ALLOWED_DELTA_KEYS.has(k))) return false
  const d = value as Partial<PairedNetworkDelta>
  if (d.addedPeers !== undefined && !uniqueHostUrls(d.addedPeers, PAIRED_AUDIENCES_MAX)) return false
  if (d.addedAudiences !== undefined && !uniqueHostUrls(d.addedAudiences, PAIRED_AUDIENCES_MAX)) return false
  if (d.claimByPeerChanges !== undefined) {
    if (!Array.isArray(d.claimByPeerChanges) || d.claimByPeerChanges.length > PAIRED_CLAIM_CHANGES_MAX) return false
    for (let i = 0; i < d.claimByPeerChanges.length; i++) {
      const c = d.claimByPeerChanges[i] as Partial<PairedClaimChange> | null
      if (c === null || typeof c !== 'object' || Array.isArray(c)) return false
      if (Object.keys(c).some(k => !ALLOWED_CLAIM_CHANGE_KEYS.has(k))) return false
      if (!blueprintHttpUrl(c.peerUrl) || !blueprintHttpUrl(c.to)) return false
      if (c.from !== null && !blueprintHttpUrl(c.from)) return false
      for (let j = 0; j < i; j++) {
        if (sameHostUrl((d.claimByPeerChanges[j] as PairedClaimChange).peerUrl, c.peerUrl)) return false
      }
    }
  }
  return true
}

const cloneNetworkDelta = (delta: PairedNetworkDelta | undefined): PairedNetworkDelta | undefined => {
  if (delta === undefined) return undefined
  const addedPeers = delta.addedPeers !== undefined && delta.addedPeers.length > 0 ? [...delta.addedPeers] : undefined
  const addedAudiences = delta.addedAudiences !== undefined && delta.addedAudiences.length > 0 ? [...delta.addedAudiences] : undefined
  const claimByPeerChanges = delta.claimByPeerChanges !== undefined && delta.claimByPeerChanges.length > 0
    ? delta.claimByPeerChanges.map(c => ({ peerUrl: c.peerUrl, from: c.from, to: c.to }))
    : undefined
  if (addedPeers === undefined && addedAudiences === undefined && claimByPeerChanges === undefined) return undefined
  return {
    ...(addedPeers !== undefined ? { addedPeers } : {}),
    ...(addedAudiences !== undefined ? { addedAudiences } : {}),
    ...(claimByPeerChanges !== undefined ? { claimByPeerChanges } : {}),
  }
}

/** #838 S2d: compute the net network-config delta introduced by one pairing write (omitting pre-existing entries). */
export function computePairedNetworkDelta(
  before: Pick<NetworkSettings, 'peers' | 'originClaimAudiences' | 'originClaimByPeer'>,
  after: Pick<NetworkSettings, 'peers' | 'originClaimAudiences' | 'originClaimByPeer'>,
): PairedNetworkDelta | undefined {
  const addedPeers = after.peers.filter(url => !before.peers.some(prev => sameHostUrl(prev, url)))
  const addedAudiences = after.originClaimAudiences.filter(aud => !before.originClaimAudiences.some(prev => sameHostUrl(prev, aud)))
  const claimByPeerChanges: PairedClaimChange[] = []
  for (const [peerUrl, to] of Object.entries(after.originClaimByPeer)) {
    const prev = before.originClaimByPeer[peerUrl]
    if (prev === undefined || !sameHostUrl(prev, to)) {
      claimByPeerChanges.push({ peerUrl, from: prev ?? null, to })
    }
  }
  return cloneNetworkDelta({
    ...(addedPeers.length > 0 ? { addedPeers } : {}),
    ...(addedAudiences.length > 0 ? { addedAudiences } : {}),
    ...(claimByPeerChanges.length > 0 ? { claimByPeerChanges } : {}),
  })
}

/**
 * #838 S2d: plan a safe, fail-closed inverse network patch for rolling back one pairing's `appliedNetwork`.
 * Never removes pre-existing config, never clobbers entries manually edited after pairing, and never removes
 * peers/audiences still referenced by remaining `originClaimByPeer` entries or other active pairings.
 */
export function planPairedNetworkRollback(
  delta: PairedNetworkDelta | undefined,
  current: Pick<NetworkSettings, 'peers' | 'originClaimAudiences' | 'originClaimByPeer'>,
  otherActivePeers: readonly PairedPeer[],
): PairedNetworkRollbackPlan {
  if (delta === undefined) {
    return { patch: {}, restorePatch: {}, removedPeers: [], removedAudiences: [], restoredClaimByPeer: [], skipped: [] }
  }
  const skipped: PairedNetworkRollbackSkip[] = []
  const restoredClaimByPeer: { readonly peerUrl: string; readonly restoredTo: string | null }[] = []
  const removedAudiences: string[] = []
  const removedPeers: string[] = []

  // Step 1: revert originClaimByPeer entries ONLY when the live value still matches what this pairing wrote.
  const nextClaimByPeer: Record<string, string> = { ...current.originClaimByPeer }
  let claimChanged = false
  for (const change of delta.claimByPeerChanges ?? []) {
    const liveKey = Object.keys(nextClaimByPeer).find(k => sameHostUrl(k, change.peerUrl))
    const liveValue = liveKey === undefined ? undefined : nextClaimByPeer[liveKey]
    if (liveKey === undefined || liveValue === undefined) {
      skipped.push({ kind: 'claimByPeer', value: change.peerUrl, reason: 'absent' })
      continue
    }
    if (!sameHostUrl(liveValue, change.to)) {
      skipped.push({ kind: 'claimByPeer', value: change.peerUrl, reason: 'changed' })
      continue
    }
    if (change.from === null) delete nextClaimByPeer[liveKey]
    else nextClaimByPeer[liveKey] = change.from
    claimChanged = true
    restoredClaimByPeer.push({ peerUrl: change.peerUrl, restoredTo: change.from })
  }

  // Step 2: remove added audiences not owned by any other active pairing.
  const otherAudiences = otherActivePeers.flatMap(peer => peer.appliedNetwork?.addedAudiences ?? [])
  let nextAudiences = [...current.originClaimAudiences]
  for (const aud of delta.addedAudiences ?? []) {
    if (!nextAudiences.some(existing => sameHostUrl(existing, aud))) {
      skipped.push({ kind: 'audience', value: aud, reason: 'absent' })
      continue
    }
    if (otherAudiences.some(other => sameHostUrl(other, aud))) {
      skipped.push({ kind: 'audience', value: aud, reason: 'in-use-by-active-pair' })
      continue
    }
    nextAudiences = nextAudiences.filter(existing => !sameHostUrl(existing, aud))
    removedAudiences.push(aud)
  }

  // Step 3: remove added peers not referenced by remaining originClaimByPeer entries or other active pairings.
  const remainingClaimKeys = Object.keys(nextClaimByPeer)
  const otherPeerUrls = otherActivePeers.flatMap(peer => [peer.baseUrl, ...(peer.appliedNetwork?.addedPeers ?? [])])
  let nextPeers = [...current.peers]
  for (const url of delta.addedPeers ?? []) {
    if (!nextPeers.some(existing => sameHostUrl(existing, url))) {
      skipped.push({ kind: 'peer', value: url, reason: 'absent' })
      continue
    }
    if (remainingClaimKeys.some(claimKey => sameHostUrl(claimKey, url))) {
      skipped.push({ kind: 'peer', value: url, reason: 'referenced-by-claim-map' })
      continue
    }
    if (otherPeerUrls.some(other => sameHostUrl(other, url))) {
      skipped.push({ kind: 'peer', value: url, reason: 'in-use-by-active-pair' })
      continue
    }
    nextPeers = nextPeers.filter(existing => !sameHostUrl(existing, url))
    removedPeers.push(url)
  }

  const patch: PairNetworkPatch = {
    ...(removedPeers.length > 0 ? { peers: nextPeers } : {}),
    ...(removedAudiences.length > 0 ? { originClaimAudiences: nextAudiences } : {}),
    ...(claimChanged ? { originClaimByPeer: nextClaimByPeer } : {}),
  }
  const restorePatch: PairNetworkPatch = {
    ...(removedPeers.length > 0 ? { peers: [...current.peers] } : {}),
    ...(removedAudiences.length > 0 ? { originClaimAudiences: [...current.originClaimAudiences] } : {}),
    ...(claimChanged ? { originClaimByPeer: { ...current.originClaimByPeer } } : {}),
  }
  return { patch, restorePatch, removedPeers, removedAudiences, restoredClaimByPeer, skipped }
}

/** #1477 L7 A: a review names the browser owner, a time and a known basis; a note and a relay (3b-5) are text. Absent is valid (unreviewed). */
const validReview = (value: unknown): boolean => {
  if (value === undefined) return true
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const r = value as Partial<PairedReview>
  return r.by === 'browser-owner' && time(r.at) && (PAIRED_REVIEW_BASES as readonly unknown[]).includes(r.basis)
    && (r.note === undefined || typeof r.note === 'string') && (r.relay === undefined || typeof r.relay === 'string')
}

/** A review as the book stores it: its known fields only, so nothing else rides along (no invite code). */
const storedReview = (r: PairedReview): PairedReview => ({
  by: r.by, at: r.at, basis: r.basis, ...(r.note !== undefined ? { note: r.note } : {}), ...(r.relay !== undefined ? { relay: r.relay } : {}),
})

/**
 * #1477 L7 A: whether the owner's check holds for a pairing: the full fingerprint is that of its key, and each address
 * checked is the origin of its address or of one of its audiences.
 * @param row the pairing, written or about to be
 * @param review the 64-hex fingerprint and the origins the owner checked
 * @returns why it does not hold, or undefined
 */
export function reviewMismatch(row: Pick<PairedPeer, 'publicKey' | 'baseUrl' | 'audiences'>, review: { readonly fingerprint: string; readonly verifiedCallerUrls: readonly string[] }):
  'review-fingerprint' | 'review-address' | undefined {
  if (hostKeyFingerprint(row.publicKey) !== review.fingerprint) return 'review-fingerprint'
  const held = [row.baseUrl, ...row.audiences].map(url => originOf(url))
  return review.verifiedCallerUrls.every(url => held.includes(originOf(url))) ? undefined : 'review-address'
}

const validInput = (r: Partial<PairedInput>): boolean =>
  typeof r.id === 'string' && /^pair_[0-9a-f]{16}$/.test(r.id) && text(r.name) && text(r.team)
  && blueprintHttpUrl(r.baseUrl) && typeof r.publicKey === 'string' && hostKeyFingerprint(r.publicKey) !== undefined
  && Array.isArray(r.audiences) && r.audiences.length <= PAIRED_AUDIENCES_MAX && r.audiences.every(a => blueprintHttpUrl(a))
  && validNetworkDelta(r.appliedNetwork) && validVerifiedCallerUrls(r.verifiedCallerUrls) && validReview(r.review)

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
    if (!validInput(input) || (input.review?.note !== undefined && !validReviewNote(input.review.note))
      || (input.review?.relay !== undefined && !/^pair_[0-9a-f]{16}$/.test(input.review.relay))) return refuse('input')
    const rows = this.list()
    if (rows === undefined) return refuse('unreadable')
    const matches = (row: PairedPeer): boolean => sameHostUrl(row.baseUrl, input.baseUrl) || sameKey(row.publicKey, input.publicKey)
    if (rows.some(row => row.id === input.id || (row.revokedAt === null && matches(row)))) return refuse('exists')
    if (options.replaceRevoked !== true && rows.some(matches)) return refuse('revoked')
    const kept = rows.filter(row => !matches(row))
    if (kept.length >= PAIRED_PEERS_MAX) return refuse('full')
    const appliedNetwork = cloneNetworkDelta(input.appliedNetwork)
    const peer: PairedPeer = {
      id: input.id, name: input.name, baseUrl: input.baseUrl, team: input.team, publicKey: input.publicKey,
      fingerprint: canvasOwnerFingerprint(input.publicKey), audiences: [...input.audiences],
      pairedAt: new Date(this.now()).toISOString(), revokedAt: null,
      ...(appliedNetwork !== undefined ? { appliedNetwork } : {}),
      ...(input.verifiedCallerUrls !== undefined ? { verifiedCallerUrls: [...input.verifiedCallerUrls] } : {}),
      ...(input.review !== undefined ? { review: storedReview(input.review) } : {}),
    }
    this.save([...kept, peer])
    return { ok: true, peer }
  }

  /**
   * #1477 L7 A: record the owner's review of an active pairing, so that it may serve the pinned-key path: the root origins
   * the owner confirmed, and who reviewed it, when, on what. The fingerprint must be the full one of the key pinned on the
   * row and each origin one the row already holds (its address or an audience). Reviewing again replaces both; nothing
   * else on the row changes, and a refusal writes nothing.
   * @param id the record
   * @param review the 64-hex fingerprint and the root origins the owner checked, and where (`PAIRED_REVIEW_PAIR_BASES`);
   * the owner's note on where that came from, if any (3b-5)
   */
  review(id: string, review: { readonly fingerprint: string; readonly verifiedCallerUrls: readonly string[]; readonly basis: PairedReviewBasis; readonly note?: string }): PairedResult {
    if (!/^[0-9a-f]{64}$/.test(review.fingerprint) || review.verifiedCallerUrls.length === 0
      || !validVerifiedCallerUrls(review.verifiedCallerUrls) || !PAIRED_REVIEW_PAIR_BASES.includes(review.basis)
      || (review.note !== undefined && !validReviewNote(review.note))) return refuse('input')
    const rows = this.list()
    if (rows === undefined) return refuse('unreadable')
    const found = rows.find(row => row.id === id)
    if (found === undefined) return refuse('unknown')
    if (found.revokedAt !== null) return refuse('revoked')
    const mismatch = reviewMismatch(found, review)
    if (mismatch !== undefined) return refuse(mismatch)
    const peer: PairedPeer = {
      ...found,
      verifiedCallerUrls: review.verifiedCallerUrls.map(url => originOf(url)),
      review: storedReview({
        by: 'browser-owner', at: new Date(this.now()).toISOString(), basis: review.basis, ...(review.note !== undefined ? { note: review.note } : {}),
        ...(found.review?.relay !== undefined ? { relay: found.review.relay } : {}),
      }),
    }
    this.save(rows.map(row => row === found ? peer : row))
    return { ok: true, peer }
  }

  /**
   * Break the link for safety: the record stays as a tombstone. Revoking again keeps the first time.
   * @param id the record
   * @param options `clearAppliedNetwork`: strip the stored network undo delta once rolled back so later retries never double-revert
   */
  revoke(id: string, options: { readonly clearAppliedNetwork?: boolean } = {}): PairedResult {
    const rows = this.list()
    if (rows === undefined) return refuse('unreadable')
    const found = rows.find(row => row.id === id)
    if (found === undefined) return refuse('unknown')
    const clearDelta = options.clearAppliedNetwork === true
    if (found.revokedAt !== null) {
      if (!clearDelta || found.appliedNetwork === undefined) return { ok: true, peer: found }
      const { appliedNetwork: _dropped, ...rest } = found
      this.save(rows.map(row => row === found ? rest : row))
      return { ok: true, peer: rest }
    }
    const { appliedNetwork, ...base } = found
    const peer: PairedPeer = {
      ...base,
      revokedAt: new Date(this.now()).toISOString(),
      ...(!clearDelta && appliedNetwork !== undefined ? { appliedNetwork } : {}),
    }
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
