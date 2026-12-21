// @vitest-environment node
/** #838 S2a-2: the one-time invite and the bounded pending list, in memory under an injected clock. */
import { createHash, generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { encodePublicKey } from '../../src/card.ts'
import {
  hostKeyFingerprint, inviteMatchesKey, INVITE_ADDRESSES_MAX, INVITE_TTL_MS, PairInviteBook,
  PendingPairs, PENDING_MAX, PENDING_PER_SOURCE_MAX, PENDING_TTL_MS,
  PairRateLimit, PAIR_RATE_PER_SOURCE, PAIR_RATE_TOTAL, PAIR_RATE_WINDOW_MS,
} from '../../src/pair-intake.ts'
import { inviteIdOf, inviteProofOf } from '../../src/relay-pair-proof.ts'

const key = () => encodePublicKey(generateKeyPairSync('ed25519').publicKey)
const mine = key()
const ADDRESS = 'http://host-a.example:3000'

function clock(start = 1_000_000) {
  let at = start
  return { now: () => at, add: (ms: number) => { at += ms } }
}
function issued(time = clock()) {
  const book = new PairInviteBook(time.now)
  const out = book.issue(mine, [ADDRESS])
  if (!out.ok) throw new Error(out.reason)
  return { book, time, invite: out.invite, spend: () => book.spend({ nonce: out.invite.nonce, fingerprint: out.invite.fingerprint }) }
}

describe('#838 S2a-2 invite', () => {
  it('states the lifetime and the limits of the design', () => {
    expect([INVITE_TTL_MS, PENDING_TTL_MS, PENDING_MAX, PENDING_PER_SOURCE_MAX]).toEqual([15 * 60_000, 24 * 3_600_000, 20, 3])
  })

  it('carries the full key fingerprint, the addresses and an expiry, and no key', () => {
    const { invite, time } = issued()
    expect(Object.keys(invite).sort()).toEqual(['addresses', 'expires', 'fingerprint', 'nonce', 'v'])
    expect(invite.fingerprint).toBe(createHash('sha256').update(Buffer.from(mine, 'base64')).digest('hex'))
    expect(invite.nonce).toMatch(/^[0-9a-f]{32}$/)
    expect(invite.expires).toBe(time.now() + INVITE_TTL_MS)
    expect(JSON.stringify(invite)).not.toContain(mine)
    expect(issued().invite.nonce).not.toBe(invite.nonce)
  })

  it('is spent once: the second presenter is told it is used', () => {
    const { spend, invite } = issued()
    expect(spend()).toEqual({ ok: true, invite })
    expect(spend()).toEqual({ ok: false, reason: 'used' })
  })

  it('is good until just before 15 minutes and gone at 15 minutes', () => {
    const early = issued()
    early.time.add(INVITE_TTL_MS - 1)
    expect(early.spend().ok).toBe(true)
    const late = issued()
    late.time.add(INVITE_TTL_MS)
    expect(late.spend()).toEqual({ ok: false, reason: 'expired' })
  })

  it('forgets an expired invite at the next issue, and keeps a spent one until then', () => {
    const { book, time, spend } = issued()
    spend()
    time.add(INVITE_TTL_MS - 1)
    book.issue(mine, [ADDRESS])
    expect(spend()).toEqual({ ok: false, reason: 'used' })
    time.add(1)
    book.issue(mine, [ADDRESS])
    expect(spend()).toEqual({ ok: false, reason: 'unknown' })
  })

  it('a wrong fingerprint or an unheld nonce is refused and does not spend the invite', () => {
    const { book, invite, spend } = issued()
    expect(book.spend({ nonce: invite.nonce, fingerprint: hostKeyFingerprint(key())! })).toEqual({ ok: false, reason: 'fingerprint' })
    expect(book.spend({ nonce: invite.nonce, fingerprint: invite.fingerprint.slice(0, 8) })).toEqual({ ok: false, reason: 'fingerprint' })
    expect(book.spend({ nonce: '0'.repeat(32), fingerprint: invite.fingerprint })).toEqual({ ok: false, reason: 'unknown' })
    expect(spend().ok).toBe(true)
  })

  it('an invite is not good at a book that did not issue it', () => {
    const { invite } = issued()
    expect(new PairInviteBook(() => 0).spend({ nonce: invite.nonce, fingerprint: invite.fingerprint })).toEqual({ ok: false, reason: 'unknown' })
  })

  it('refuses to be issued without an ed25519 key or with unusable addresses', () => {
    const book = new PairInviteBook(() => 0)
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
    for (const bad of ['', 'not-a-key', rsa]) expect(book.issue(bad, [ADDRESS])).toEqual({ ok: false, reason: 'key' })
    for (const bad of [[], ['ftp://host-a.example'], ['http://user:pw@host-a.example'], [ADDRESS, 'nonsense'], Array.from({ length: INVITE_ADDRESSES_MAX + 1 }, () => ADDRESS)])
      expect(book.issue(mine, bad), JSON.stringify(bad)).toEqual({ ok: false, reason: 'address' })
    expect(book.issue(mine, Array.from({ length: INVITE_ADDRESSES_MAX }, () => ADDRESS)).ok).toBe(true)
  })

  it('the receiving side accepts only the card that carries the invited key', () => {
    const { invite } = issued()
    expect(inviteMatchesKey(invite, mine)).toBe(true)
    expect(inviteMatchesKey(invite, key())).toBe(false)
    expect(inviteMatchesKey(invite, 'not-a-key')).toBe(false)
    expect(inviteMatchesKey({ fingerprint: invite.fingerprint.slice(0, 8) }, mine)).toBe(false)
  })
})

describe('#1477 3b-5 §5.2 an invite spent through a relay, by its id and a proof', () => {
  const pairId = 'pair_00000000000000e1'
  const sourceKeyFp = hostKeyFingerprint(key())!
  const byProof = (book: PairInviteBook, invite: { readonly nonce: string; readonly fingerprint: string }, over: Partial<Parameters<PairInviteBook['spendByProof']>[0]> = {}) =>
    book.spendByProof({ id: inviteIdOf(invite.nonce), fingerprint: invite.fingerprint, proof: inviteProofOf(invite.nonce, { pairId, sourceKeyFp, targetKeyFp: invite.fingerprint }), pairId, sourceKeyFp, ...over })

  it('spends it once, after which neither its id nor its nonce spends it', () => {
    const { book, invite, spend } = issued()
    expect(byProof(book, invite)).toEqual({ ok: true, invite })
    expect(byProof(book, invite)).toEqual({ ok: false, reason: 'used' })
    expect(spend()).toEqual({ ok: false, reason: 'used' })
  })

  it('a proof for another pairing, another key or another nonce, or not in lower-case hex, does not spend it', () => {
    const { book, invite, spend } = issued()
    const proof = inviteProofOf(invite.nonce, { pairId, sourceKeyFp, targetKeyFp: invite.fingerprint })
    for (const over of [
      { pairId: 'pair_00000000000000e2' }, { sourceKeyFp: hostKeyFingerprint(key())! },
      { proof: inviteProofOf('0'.repeat(32), { pairId, sourceKeyFp, targetKeyFp: invite.fingerprint }) }, { proof: proof.toUpperCase() },
    ]) expect(byProof(book, invite, over), JSON.stringify(over)).toEqual({ ok: false, reason: 'proof' })
    expect(byProof(book, invite, { fingerprint: hostKeyFingerprint(key())! })).toEqual({ ok: false, reason: 'fingerprint' })
    // The nonce is not the id: R, which sees only the id, cannot spend the invite at the direct face either.
    for (const id of [invite.nonce, inviteIdOf('0'.repeat(32))]) expect(byProof(book, invite, { id })).toEqual({ ok: false, reason: 'unknown' })
    expect(spend()).toEqual({ ok: true, invite })
  })

  it('is gone at 15 minutes by its id as by its nonce', () => {
    const { book, invite, time } = issued()
    time.add(INVITE_TTL_MS)
    expect(byProof(book, invite)).toEqual({ ok: false, reason: 'expired' })
  })
})

describe('#838 S2a-2 pending proposals', () => {
  const id = (n: number) => 'pair_' + String(n).padStart(16, '0')
  const fill = (list: PendingPairs<string>, count: number, from = 0) => {
    for (let n = from; n < from + count; n++) expect(list.add(id(n), '192.0.2.' + String(n), 'p' + String(n)).ok, String(n)).toBe(true)
  }

  it('takes three from one source and refuses the fourth, while another source still fits', () => {
    const list = new PendingPairs<string>(clock().now)
    for (let n = 0; n < 3; n++) expect(list.add(id(n), '192.0.2.1', 'x').ok).toBe(true)
    expect(list.add(id(3), '192.0.2.1', 'x')).toEqual({ ok: false, reason: 'source-full' })
    expect(list.add(id(3), '192.0.2.2', 'x').ok).toBe(true)
    expect(list.list()).toHaveLength(4)
  })

  it('takes the 20th and refuses the 21st without pushing any older one out', () => {
    const list = new PendingPairs<string>(clock().now)
    fill(list, 19)
    expect(list.add(id(19), '192.0.2.200', 'last').ok).toBe(true)
    expect(list.add(id(20), '192.0.2.201', 'over')).toEqual({ ok: false, reason: 'full' })
    expect(list.list().map(entry => entry.pairId)).toEqual(Array.from({ length: 20 }, (_, n) => id(n)))
  })

  it('does not replace an id that is already waiting', () => {
    const list = new PendingPairs<string>(clock().now)
    list.add(id(1), '192.0.2.1', 'first')
    expect(list.add(id(1), '192.0.2.2', 'second')).toEqual({ ok: false, reason: 'duplicate' })
    expect(list.list().map(entry => entry.proposal)).toEqual(['first'])
  })

  it('keeps an entry until just before 24 hours and drops it at 24 hours, which frees its places', () => {
    const time = clock()
    const list = new PendingPairs<string>(time.now)
    fill(list, 20)
    time.add(PENDING_TTL_MS - 1)
    expect(list.list()).toHaveLength(20)
    expect(list.add(id(99), '192.0.2.99', 'x')).toEqual({ ok: false, reason: 'full' })
    time.add(1)
    expect(list.add(id(99), '192.0.2.99', 'x').ok).toBe(true)
    expect(list.list().map(entry => entry.pairId)).toEqual([id(99)])
  })

  it('take removes exactly one and returns it; an expired or unknown id returns nothing', () => {
    const time = clock()
    const list = new PendingPairs<string>(time.now)
    fill(list, 3)
    expect(list.take(id(1))).toMatchObject({ pairId: id(1), proposal: 'p1', source: '192.0.2.1', receivedAt: time.now(), expires: time.now() + PENDING_TTL_MS })
    expect(list.take(id(1))).toBeUndefined()
    expect(list.list().map(entry => entry.pairId)).toEqual([id(0), id(2)])
    time.add(PENDING_TTL_MS)
    expect(list.take(id(0))).toBeUndefined()
  })

  it('what list returns cannot change what is waiting', () => {
    const list = new PendingPairs<string>(clock().now)
    fill(list, 2)
    ;(list.list() as unknown[]).length = 0
    expect(list.list()).toHaveLength(2)
  })
})

describe('#838 S2a-3 request rate', () => {
  it('admits five a minute from one source, refuses the sixth, and leaves other sources alone', () => {
    const limit = new PairRateLimit(clock().now)
    expect([PAIR_RATE_WINDOW_MS, PAIR_RATE_PER_SOURCE, PAIR_RATE_TOTAL]).toEqual([60_000, 5, 30])
    for (let n = 0; n < 5; n++) expect(limit.admit('192.0.2.1'), String(n)).toBeUndefined()
    expect(limit.admit('192.0.2.1')).toBe('source-rate')
    expect(limit.admit('192.0.2.2')).toBeUndefined()
  })

  it('admits the 30th in a minute and refuses the 31st, whatever the source', () => {
    const limit = new PairRateLimit(clock().now)
    for (let n = 0; n < 30; n++) expect(limit.admit('192.0.2.' + String(n)), String(n)).toBeUndefined()
    expect(limit.admit('192.0.2.200')).toBe('total-rate')
  })

  it('frees a place when a request is a full minute old, and refusals take none', () => {
    const time = clock()
    const limit = new PairRateLimit(time.now)
    for (let n = 0; n < 5; n++) limit.admit('192.0.2.1')
    time.add(PAIR_RATE_WINDOW_MS - 1)
    for (let n = 0; n < 20; n++) expect(limit.admit('192.0.2.1')).toBe('source-rate')
    time.add(1)
    for (let n = 0; n < 5; n++) expect(limit.admit('192.0.2.1'), String(n)).toBeUndefined()
    expect(limit.admit('192.0.2.1')).toBe('source-rate')
  })
})
