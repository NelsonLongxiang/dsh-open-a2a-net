/**
 * #838 Slice 2a, second piece: the state a host keeps while a pairing is only proposed — the one-time invite it hands out
 * for first contact, the bounded list of proposals waiting for its owner, and the rate at which it takes requests in.
 *
 * State machines only: everything is in memory under an injected clock. No file, no request, no route, no configuration, and
 * nothing here is a pairing record (that is paired-peers.ts). Nothing calls this module yet.
 *
 * It does NOT establish trust. An invite says which key the other side must find on the card it fetches; spending one shows
 * that the presenter holds the code, not who the presenter is. A pending proposal is whatever a caller sent, within bounds.
 * Trust comes from the first-contact step that fetches the card and verifies the signature (a later slice).
 * @module @nelsonlongxiang/dsh-open-a2a-net/pair-intake
 */
import { createHash, createPublicKey, randomBytes } from 'node:crypto'
import { PAIR_TTL_MAX_MS } from './pair-blueprint.ts'
import { inviteIdOf, inviteProofHolds } from './relay-pair-proof.ts'
import { blueprintHttpUrl } from './superagent/host/staffing.ts'

export const INVITE_VERSION = 1
/** An invite lives as long as the longest paired blueprint that can travel with it. */
export const INVITE_TTL_MS = PAIR_TTL_MAX_MS
export const INVITE_ADDRESSES_MAX = 8
export const PENDING_TTL_MS = 24 * 60 * 60_000
export const PENDING_MAX = 20
export const PENDING_PER_SOURCE_MAX = 3
/** Request intake rate: the design asks for a limit and names no figure, so these are this module's choice. */
export const PAIR_RATE_WINDOW_MS = 60_000
export const PAIR_RATE_PER_SOURCE = 5
export const PAIR_RATE_TOTAL = 30

/** What the issuing host hands out, out of band. It carries no key and no credential. */
export interface PairInvite {
  readonly v: typeof INVITE_VERSION
  /** One-time random value; only the issuing book can spend it. */
  readonly nonce: string
  /** Full SHA-256 (64 hex) of the issuing host's public key: the 8-hex host id is too short to pin a key. */
  readonly fingerprint: string
  /** Where the issuing host may be reached; http(s), without credentials. */
  readonly addresses: readonly string[]
  /** Epoch milliseconds; the invite is no longer good at this instant. */
  readonly expires: number
}

/**
 * The full fingerprint of a base64 SPKI ed25519 public key.
 * @param publicKey the key as a card carries it
 * @returns 64 hex characters, or undefined when it is not an ed25519 key
 */
export function hostKeyFingerprint(publicKey: string): string | undefined {
  try {
    const der = Buffer.from(publicKey, 'base64')
    if (createPublicKey({ key: der, format: 'der', type: 'spki' }).asymmetricKeyType !== 'ed25519') return undefined
    return createHash('sha256').update(der).digest('hex')
  } catch { return undefined }
}

/**
 * The first-contact check on the receiving side: the card fetched from an invite's address must carry the invited key.
 * @param invite the invite as received
 * @param cardPublicKey the public key on the fetched card
 */
export function inviteMatchesKey(invite: Pick<PairInvite, 'fingerprint'>, cardPublicKey: string): boolean {
  const found = hostKeyFingerprint(cardPublicKey)
  return found !== undefined && found === invite.fingerprint
}

export type InviteRefusal = 'unknown' | 'used' | 'expired' | 'fingerprint' | 'proof'
export type InviteSpend = { readonly ok: true; readonly invite: PairInvite } | { readonly ok: false; readonly reason: InviteRefusal }

/**
 * The invites one host has handed out. The reasons a spend is refused are for this host's own record: a later route must not
 * tell a remote presenter which one it was.
 */
export class PairInviteBook {
  /** By the invite's id (`inviteIdOf`): a presenter names it by the nonce, or through a relay by the id (3b-5 §5.2). */
  private readonly held = new Map<string, { readonly invite: PairInvite; spent: boolean }>()

  /**
   * @param now this host's clock, epoch milliseconds
   * @param nonce the source of one-time values; random unless a test supplies its own
   */
  constructor(private readonly now: () => number, private readonly nonce: () => string = () => randomBytes(16).toString('hex')) {}

  /**
   * Hand out one invite for this host.
   * @param publicKey this host's public key
   * @param addresses where this host may be reached
   */
  issue(publicKey: string, addresses: readonly string[]): { readonly ok: true; readonly invite: PairInvite } | { readonly ok: false; readonly reason: 'key' | 'address' } {
    this.prune()
    const fingerprint = hostKeyFingerprint(publicKey)
    if (fingerprint === undefined) return { ok: false, reason: 'key' }
    if (addresses.length === 0 || addresses.length > INVITE_ADDRESSES_MAX || !addresses.every(address => blueprintHttpUrl(address))) return { ok: false, reason: 'address' }
    const invite: PairInvite = Object.freeze({ v: INVITE_VERSION, nonce: this.nonce(), fingerprint, addresses: Object.freeze([...addresses]), expires: this.now() + INVITE_TTL_MS })
    this.held.set(inviteIdOf(invite.nonce), { invite, spent: false })
    return { ok: true, invite }
  }

  /**
   * Spend an invite: at most one call succeeds for a nonce. The check and the mark are one synchronous step, so two
   * presenters cannot both pass. A wrong fingerprint is refused without spending the invite.
   * @param presented the nonce and the fingerprint the presenter read from the code
   */
  spend(presented: { readonly nonce: string; readonly fingerprint: string }): InviteSpend {
    return this.take(inviteIdOf(presented.nonce), presented.fingerprint, () => true)
  }

  /**
   * Spend an invite named by its id, with the proof that the presenter holds its nonce (3b-5 §5.2): a proposal through a
   * relay carries no nonce. The same rules as `spend`; a proof that does not hold is refused without spending the invite.
   * @param presented the invite's id and the fingerprint the presenter read from the code; the proof, and the pairing and
   *   the presenter's key fingerprint it binds
   */
  spendByProof(presented: { readonly id: string; readonly fingerprint: string; readonly proof: string; readonly pairId: string; readonly sourceKeyFp: string }): InviteSpend {
    const bound = { pairId: presented.pairId, sourceKeyFp: presented.sourceKeyFp, targetKeyFp: presented.fingerprint }
    return this.take(presented.id, presented.fingerprint, nonce => inviteProofHolds(nonce, bound, presented.proof))
  }

  private take(id: string, fingerprint: string, holds: (nonce: string) => boolean): InviteSpend {
    const entry = this.held.get(id)
    if (entry === undefined) return { ok: false, reason: 'unknown' }
    if (entry.invite.expires <= this.now()) return { ok: false, reason: 'expired' }
    if (entry.spent) return { ok: false, reason: 'used' }
    if (fingerprint !== entry.invite.fingerprint) return { ok: false, reason: 'fingerprint' }
    if (!holds(entry.invite.nonce)) return { ok: false, reason: 'proof' }
    entry.spent = true
    return { ok: true, invite: entry.invite }
  }

  /** Forget expired invites; a spent one is kept until then so that a replay reads as used. */
  private prune(): void {
    for (const [id, entry] of this.held) if (entry.invite.expires <= this.now()) this.held.delete(id)
  }
}

export interface PendingPair<T> {
  readonly pairId: string
  /** The address the proposal was observed to come from; never one the sender reports about itself. */
  readonly source: string
  readonly receivedAt: number
  /** Epoch milliseconds; the entry is gone at this instant. */
  readonly expires: number
  readonly proposal: T
}

export type PendingRefusal = 'duplicate' | 'source-full' | 'full'

/** Proposals waiting for the owner. A full list refuses the newcomer; it never pushes an older one out. */
export class PendingPairs<T> {
  private entries: Array<PendingPair<T>> = []

  /** @param now this host's clock, epoch milliseconds */
  constructor(private readonly now: () => number) {}

  /**
   * Take in one proposal, or say why not. Adding writes nothing anywhere else.
   * @param pairId the proposal's id; an id already waiting is not replaced
   * @param source the observed address of the sender
   * @param proposal what to show the owner
   */
  add(pairId: string, source: string, proposal: T): { readonly ok: true; readonly entry: PendingPair<T> } | { readonly ok: false; readonly reason: PendingRefusal } {
    const waiting = this.list()
    if (waiting.some(entry => entry.pairId === pairId)) return { ok: false, reason: 'duplicate' }
    if (waiting.filter(entry => entry.source === source).length >= PENDING_PER_SOURCE_MAX) return { ok: false, reason: 'source-full' }
    if (waiting.length >= PENDING_MAX) return { ok: false, reason: 'full' }
    const receivedAt = this.now()
    const entry: PendingPair<T> = Object.freeze({ pairId, source, receivedAt, expires: receivedAt + PENDING_TTL_MS, proposal })
    this.entries.push(entry)
    return { ok: true, entry }
  }

  /** What is still waiting, oldest first; expired entries are dropped here. */
  list(): ReadonlyArray<PendingPair<T>> {
    const now = this.now()
    this.entries = this.entries.filter(entry => entry.expires > now)
    return [...this.entries]
  }

  /**
   * Take one entry off the list (answered, refused or withdrawn).
   * @returns the entry, or undefined when it is not waiting
   */
  take(pairId: string): PendingPair<T> | undefined {
    const found = this.list().find(entry => entry.pairId === pairId)
    if (found !== undefined) this.entries = this.entries.filter(entry => entry !== found)
    return found
  }
}

export type PairRateRefusal = 'source-rate' | 'total-rate'

/**
 * How often requests are taken in, over a sliding minute: pairing proposals by default ({@link PAIR_RATE_PER_SOURCE} per
 * address, {@link PAIR_RATE_TOTAL} in all), or another route's limits. It is the first gate: a route asks it before it
 * reads a request or fetches anything. Only admitted requests are counted, so at most `total` entries are ever held,
 * whatever the number of sources. A restart forgets the counts.
 */
export class PairRateLimit {
  private hits: Array<{ readonly source: string; readonly at: number }> = []

  /**
   * @param now this host's clock, epoch milliseconds
   * @param limits requests per sliding minute from one address, and in all
   */
  constructor(
    private readonly now: () => number,
    private readonly limits: { readonly perSource: number; readonly total: number } = { perSource: PAIR_RATE_PER_SOURCE, total: PAIR_RATE_TOTAL },
  ) {}

  /**
   * Count one request, or say why it is turned away.
   * @param source the observed address of the sender
   * @returns undefined when admitted
   */
  admit(source: string): PairRateRefusal | undefined {
    const now = this.now()
    this.hits = this.hits.filter(hit => hit.at > now - PAIR_RATE_WINDOW_MS)
    if (this.hits.filter(hit => hit.source === source).length >= this.limits.perSource) return 'source-rate'
    if (this.hits.length >= this.limits.total) return 'total-rate'
    this.hits.push({ source, at: now })
    return undefined
  }
}
