// @vitest-environment node
/**
 * #1477 Slice 3b-1a — local pairing trust record (src/paired-trust.ts) and the trust field the
 * owner's pairing confirmation writes (`verifiedCallerUrls`, O3 A).
 *
 * What each group fixes:
 * - O2 A and O3 A are ruled (统筹, #1477 comment 7856696953). Their cases state the ruled
 *   behaviour in full, so the implementation has to satisfy them as written. Changing an
 *   assertion in those two groups means changing a ruled decision, not fixing a test.
 * - R1–R8 are the stored-shape compatibility matrix (docs/design/1477-paired-record-inventory.md
 *   §4, #1489): each shape remains readable, and the trust lookup answers it as this slice
 *   decided. Nothing here trusts a row it cannot read.
 * - L7 is ruled A (#1477 comment 7872545050): a row serves the pinned-key path only with the owner's
 *   review beside its address list. A confirmation writes both, so a row these cases confirm carries
 *   both (`input` adds the review the confirmation would). The L7 group states the review: who may
 *   give it, on what, what it records, and that an unreviewed row keeps its pairing management.
 */
import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { encodePublicKey } from '../../src/card.ts'
import { canvasOwnerFingerprint } from '../../src/canvas-id.ts'
import { hostKeyFingerprint } from '../../src/pair-intake.ts'
import { PAIRED_REVIEW_BASES, PAIRED_REVIEW_PAIR_BASES, PairedPeers, type PairedInput, type PairedReview } from '../../src/paired-peers.ts'
import { PAIRED_VERIFIED_CALLER_URLS_MAX, PairedTrust, type PairedTrustCaller } from '../../src/paired-trust.ts'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const key = () => encodePublicKey(generateKeyPairSync('ed25519').publicKey)
const id = (n: number) => 'pair_' + n.toString(16).padStart(16, '0')
const AT = Date.parse('2026-12-19T00:00:00.000Z')
const host = (n: number) => `https://host-${String(n)}.example.invalid`

/** The review a pairing confirmation writes (L7 A). */
const CONFIRMED = { by: 'browser-owner', at: '2026-12-19T00:00:00.000Z', basis: 'pairing-confirmation' } as const

/** One row of the book as `PairedPeers.add` takes it. A row given confirmed addresses carries the confirmation's review too. */
const input = (n: number, over: Partial<PairedInput> = {}): PairedInput => ({
  id: id(n), name: 'peer-' + String(n), baseUrl: host(n), team: 'zone-' + String(n), publicKey: key(),
  audiences: [host(n)], ...(over.verifiedCallerUrls !== undefined ? { review: CONFIRMED } : {}), ...over,
})

/** A private book with the skeleton reader opened on the same file. */
function book() {
  const dir = mkdtempSync(join(tmpdir(), 'paired-trust-'))
  dirs.push(dir)
  const path = join(dir, 'a2a', 'paired-peers.json')
  mkdirSync(join(dir, 'a2a'), { recursive: true })
  return { path, peers: new PairedPeers(path, () => AT), trust: new PairedTrust(path) }
}

/** What a request states about its sender. Values are the sender's claims. */
const caller = (team: string, callerUrl: string, keyFp?: string): PairedTrustCaller => ({ team, callerUrl, ...(keyFp !== undefined ? { keyFp } : {}) })

describe('#1477 3b-1a paired trust record — O3 A: confirmed root origins only', () => {
  it('keeps a verifiedCallerUrls list the owner confirmed, as canonical root origins', () => {
    // O3 A: the list holds canonical root origins only. A path, a query, a fragment or user info is not one.
    const { peers } = book()
    const accepted = [host(1), 'https://alias-1.example.invalid']
    const refused = [host(1) + '/mount', host(1) + '?q=1', host(1) + '#top', 'https://u:p@host-1.example.invalid', 'ftp://host-1.example.invalid', 'not a url']
    expect(accepted.every(url => new URL(url).origin === url)).toBe(true)
    expect(refused.length).toBe(6)
    const added = peers.add(input(1, { verifiedCallerUrls: accepted }))
    expect(added.ok).toBe(true)
    for (const bad of refused) {
      expect(peers.add(input(2, { verifiedCallerUrls: [bad] })).ok).toBe(false)
    }
  })

  it(`refuses a verifiedCallerUrls list longer than ${String(PAIRED_VERIFIED_CALLER_URLS_MAX)}`, () => {
    // O3 A: at most PAIRED_VERIFIED_CALLER_URLS_MAX entries, the bound pairing audiences already have.
    expect(PAIRED_VERIFIED_CALLER_URLS_MAX).toBe(8)
    const { peers } = book()
    const nine = Array.from({ length: 9 }, (_, i) => `https://a${String(i)}.example.invalid`)
    expect(peers.add(input(1, { verifiedCallerUrls: nine })).ok).toBe(false)
    expect(peers.add(input(1, { verifiedCallerUrls: nine.slice(0, 8) })).ok).toBe(true)
  })

  it('never adds a caller URL at run time from what a request states (no TOFU)', () => {
    // O3 A: the list is written only when the owner confirms a pairing. A request naming an address
    // that is not on the row must leave the file byte for byte as it was.
    const { peers, path, trust } = book()
    peers.add(input(1, { verifiedCallerUrls: [host(1)] }))
    const before = readFileSync(path, 'utf8')
    expect(trust.lookupForPinnedKey(caller('zone-1', 'https://never-confirmed.example.invalid'))).toEqual({ state: 'url-not-allowed' })
    expect(readFileSync(path, 'utf8')).toBe(before)
  })

  it('refuses a caller whose address is not one of the confirmed roots, with url-not-allowed', () => {
    // O3 A: an address outside the confirmed list is refused by name. It does not fall through to
    // the pairing address, to an online card, or to any other check.
    const { peers, trust } = book()
    peers.add(input(1, { verifiedCallerUrls: [host(1)] }))
    expect(trust.lookupForPinnedKey(caller('zone-1', 'https://other.example.invalid'))).toEqual({ state: 'url-not-allowed' })
  })
})

describe('#1477 3b-1a paired trust record — O2 A: one row, or ambiguous', () => {
  it('selects one row by the locator fingerprint when a team is held by several hosts', () => {
    // O2 A: X-A2A-Caller-KeyFp is a locator. Among active rows that share a team, it selects the
    // one whose pinned key has that fingerprint.
    const { peers, trust } = book()
    const first = input(1, { team: 'shared', verifiedCallerUrls: [host(1)] })
    const second = input(2, { team: 'shared', verifiedCallerUrls: [host(2)] })
    peers.add(first)
    peers.add(second)
    const fp1 = hostKeyFingerprint(first.publicKey)!
    const fp2 = hostKeyFingerprint(second.publicKey)!
    const byKey = trust.lookupForPinnedKey(caller('shared', host(1), fp1))
    const other = trust.lookupForPinnedKey(caller('shared', host(2), fp2))
    expect(byKey).toMatchObject({ state: 'active', row: { id: id(1) } })
    expect(other).toMatchObject({ state: 'active', row: { id: id(2) } })
    expect(first.publicKey).not.toBe(second.publicKey)
  })

  it('refuses as ambiguous when several of the team\'s active rows hold the stated address and no locator is sent', () => {
    // O2 A: without the locator, (team, callerUrl) selects; several active rows at that address refuse
    // as ambiguous. No key is tried in turn. Two mounts on one origin both hold its root origin.
    const { peers, trust } = book()
    expect(peers.add(input(1, { team: 'shared', baseUrl: host(1) + '/a', audiences: [host(1) + '/a'] })).ok).toBe(true)
    expect(peers.add(input(2, { team: 'shared', baseUrl: host(1) + '/b', audiences: [host(1) + '/b'] })).ok).toBe(true)
    expect(trust.lookupForPinnedKey(caller('shared', host(1)))).toEqual({ state: 'ambiguous' })
  })

  it('without a locator the stated address selects among the team\'s rows, and never answers none', () => {
    // O2 A: the default team lets several hosts share a team name, so the address picks the row. A row it
    // picks still needs its review (L7 A); an address no row of the team holds is refused, not sent online.
    const { peers, trust } = book()
    peers.add(input(1, { team: 'shared', verifiedCallerUrls: [host(1)] }))
    peers.add(input(2, { team: 'shared', verifiedCallerUrls: [host(2)] }))
    peers.add(input(3, { team: 'shared' }))
    expect(trust.lookupForPinnedKey(caller('shared', host(1)))).toMatchObject({ state: 'active', row: { id: id(1) } })
    expect(trust.lookupForPinnedKey(caller('shared', host(2)))).toMatchObject({ state: 'active', row: { id: id(2) } })
    expect(trust.lookupForPinnedKey(caller('shared', host(3)))).toEqual({ state: 'unreviewed' })
    expect(trust.lookupForPinnedKey(caller('shared', host(4)))).toEqual({ state: 'url-not-allowed' })
  })

  it('accepts the 8-hex canvas owner fingerprint as the locator too (C-min §2.1)', () => {
    // C-min §2.1: X-A2A-Caller-KeyFp carries either the 64-hex host key fingerprint or the 8-hex
    // canvas owner fingerprint. Either one narrows the candidates; neither verifies a signature.
    const { peers, trust } = book()
    const held = input(1, { verifiedCallerUrls: [host(1)] })
    peers.add(held)
    expect(trust.lookupForPinnedKey(caller('zone-1', host(1), canvasOwnerFingerprint(held.publicKey)))).toMatchObject({ state: 'active', row: { id: id(1) } })
    expect(trust.lookupForPinnedKey(caller('zone-1', host(1), 'zz')).state).toBe('key-fp-mismatch')
  })

  it('refuses as ambiguous when the locator names more than one pinned key', () => {
    // O2 A: several rows that the locator cannot separate refuse as ambiguous; a key is never tried in turn.
    // add() refuses a second active row with the same key, so the book is written directly.
    const { path, trust } = book()
    const publicKey = key()
    const row = (n: number) => ({
      id: id(n), name: 'peer-' + String(n), baseUrl: host(n), team: 'shared', publicKey,
      fingerprint: canvasOwnerFingerprint(publicKey), audiences: [host(n)], pairedAt: '2026-12-19T00:00:00.000Z', revokedAt: null,
      verifiedCallerUrls: [host(n)],
    })
    writeFileSync(path, JSON.stringify({ version: 1, peers: [row(1), row(2)] }))
    expect(trust.lookupForPinnedKey(caller('shared', host(1), hostKeyFingerprint(publicKey)!))).toEqual({ state: 'ambiguous' })
  })

  it('refuses a locator of any other shape, and the 8-hex value is the first 8 hex of the 64-hex one', () => {
    // C-min §2.1: the locator is the 8-hex or the 64-hex fingerprint, lower case. Anything else
    // names no row. The prefix relation is what lets one comparison serve both shapes.
    const { peers, trust } = book()
    const held = input(1, { verifiedCallerUrls: [host(1)] })
    peers.add(held)
    const fp64 = hostKeyFingerprint(held.publicKey)!
    expect(fp64.startsWith(canvasOwnerFingerprint(held.publicKey))).toBe(true)
    for (const bad of [fp64.slice(0, 16), fp64.toUpperCase(), fp64 + '0', 'zz'.repeat(4)]) {
      expect(trust.lookupForPinnedKey(caller('zone-1', host(1), bad)), bad).toEqual({ state: 'key-fp-mismatch' })
    }
    expect(trust.lookupForPinnedKey(caller('zone-1', host(1), fp64.slice(0, 8)))).toMatchObject({ state: 'active', row: { id: id(1) } })
  })

  it('refuses as key-fp-mismatch when the locator names no key pinned on the selected row', () => {
    // O2 A: the locator selects; it never stands in for the signature. A fingerprint that is not the
    // one pinned on the row refuses by name.
    const { peers, trust } = book()
    peers.add(input(1))
    expect(trust.lookupForPinnedKey(caller('zone-1', host(1), 'ff'.repeat(32)))).toEqual({ state: 'key-fp-mismatch' })
  })

  it('the locator never replaces signature verification', () => {
    // O2 A: a matching locator selects a row and nothing more. Whether the request is signed by
    // that row's key is the verifier's work (3b-1b), not the lookup's.
    const { peers, trust } = book()
    const held = input(1, { verifiedCallerUrls: [host(1)] })
    peers.add(held)
    const found = trust.lookupForPinnedKey(caller('zone-1', host(1), hostKeyFingerprint(held.publicKey)!))
    expect(found).toMatchObject({ state: 'active', row: { id: id(1), publicKey: held.publicKey } })
    expect('verified' in found).toBe(false)
  })
})

describe('#1477 3b-1a paired trust record — refusals that hold whatever L7 says', () => {
  it('an unreadable book refuses as unreadable, never as none', () => {
    // Holds today for PairedPeers.list() and must hold for the pinned-key path: a file that cannot be
    // trusted is a refusal. An empty answer would forget the tombstones.
    const { path, peers, trust } = book()
    writeFileSync(path, '{not-json')
    expect(trust.lookupForPinnedKey(caller('zone-1', host(1)))).toEqual({ state: 'unreadable' })
    expect(peers.list()).toBeUndefined()
  })

  it('a tombstone for the stated address refuses as revoked', () => {
    // A revoked record is a tombstone and wins over any other row for its address.
    const { peers, trust } = book()
    peers.add(input(1, { verifiedCallerUrls: [host(1)] }))
    peers.revoke(id(1))
    expect(trust.lookupForPinnedKey(caller('zone-1', host(1)))).toEqual({ state: 'revoked' })
  })

  it('a revoked pairing at a mounted address refuses as revoked for its root origin, confirmed or not', () => {
    // A confirmation at a mounted address stores no confirmed root; the tombstone still holds the root origin
    // of every address the row held, so the caller is refused, never sent the online way.
    const { peers, trust } = book()
    peers.add(input(1, { baseUrl: host(1) + '/mount', audiences: [host(1) + '/mount'], verifiedCallerUrls: [] }))
    peers.add(input(2, { baseUrl: host(2) + '/mount', audiences: [host(2) + '/mount'] }))
    expect(peers.revoke(id(1)).ok && peers.revoke(id(2)).ok).toBe(true)
    expect(trust.lookupForPinnedKey(caller('zone-1', host(1)))).toEqual({ state: 'revoked' })
    expect(trust.lookupForPinnedKey(caller('zone-2', host(2)))).toEqual({ state: 'revoked' })
  })

  it('a tombstone the locator names refuses as revoked, whatever address and team the request states', () => {
    const { peers, trust } = book()
    const row = input(1, { verifiedCallerUrls: [host(1)] })
    peers.add(row)
    peers.revoke(id(1))
    expect(trust.lookupForPinnedKey(caller('zone-other', host(5), hostKeyFingerprint(row.publicKey)!))).toEqual({ state: 'revoked' })
    expect(trust.lookupForPinnedKey(caller('zone-other', host(5)))).toEqual({ state: 'none' })
  })

  it('a caller nothing is held for refuses as none', () => {
    const { trust } = book()
    expect(trust.lookupForPinnedKey(caller('zone-none', host(9)))).toEqual({ state: 'none' })
  })
})

describe('#1477 3b-1a paired trust record — R1–R8 stored shapes remain readable', () => {
  it('R1/R2/R5: a row with a path baseUrl, audiences and an appliedNetwork delta stays readable and is never trusted from its own baseUrl', () => {
    const { peers, trust } = book()
    const base = host(1) + '/mount'
    const added = peers.add(input(1, { baseUrl: base, audiences: [base], verifiedCallerUrls: [host(1)], appliedNetwork: { addedPeers: [base] } }))
    expect(added.ok).toBe(true)
    expect(trust.lookupForPinnedKey(caller('zone-1', host(1)))).toMatchObject({ state: 'active', row: { id: id(1), baseUrl: base } })
  })

  it('R3: an empty audiences list stays readable', () => {
    const { peers, trust } = book()
    expect(peers.add(input(1, { audiences: [] })).ok).toBe(true)
    expect(trust.lookupForPinnedKey(caller('zone-1', host(1), hostKeyFingerprint(peers.list()![0]!.publicKey)!))).toEqual({ state: 'unreviewed' })
  })

  it('R4: two rows for one team stay readable; the stated address or a locator picks one', () => {
    const { peers, trust } = book()
    const a = input(1, { team: 'shared', verifiedCallerUrls: [host(1)] })
    const b = input(2, { team: 'shared', verifiedCallerUrls: [host(2)] })
    expect(peers.add(a).ok && peers.add(b).ok).toBe(true)
    expect(trust.lookupForPinnedKey(caller('shared', host(1)))).toMatchObject({ state: 'active', row: { id: id(1) } })
    expect(trust.lookupForPinnedKey(caller('shared', host(1), hostKeyFingerprint(a.publicKey)!))).toMatchObject({ state: 'active', row: { id: id(1) } })
    expect(trust.lookupForPinnedKey(caller('shared', host(2), hostKeyFingerprint(b.publicKey)!))).toMatchObject({ state: 'active', row: { id: id(2) } })
  })

  it('R6/R7: a tombstone reads as revoked; unpair removes the row so the caller reads as none', () => {
    const { peers, trust } = book()
    peers.add(input(1, { verifiedCallerUrls: [host(1)] }))
    expect(peers.unpair(id(1)).ok).toBe(true)
    expect(trust.lookupForPinnedKey(caller('zone-1', host(1)))).toEqual({ state: 'none' })
    peers.add(input(2, { verifiedCallerUrls: [host(2)] }))
    peers.revoke(id(2))
    expect(trust.lookupForPinnedKey(caller('zone-2', host(2)))).toEqual({ state: 'revoked' })
  })

  it('R8: an unreadable book (bad version or a row that does not check out) refuses as unreadable', () => {
    const { path, peers, trust } = book()
    writeFileSync(path, JSON.stringify({ version: 2, peers: [] }))
    expect(peers.list()).toBeUndefined()
    expect(trust.lookupForPinnedKey(caller('zone-1', host(1)))).toEqual({ state: 'unreadable' })
  })

  it('refuses a stored review that is not the owner\'s or names an unknown basis (fail closed)', () => {
    const { path, trust } = book()
    const publicKey = key()
    const row = {
      id: id(1), name: 'peer-1', baseUrl: host(1), team: 'zone-1', publicKey,
      fingerprint: canvasOwnerFingerprint(publicKey), audiences: [host(1)], pairedAt: '2026-12-19T00:00:00.000Z', revokedAt: null,
      verifiedCallerUrls: [host(1)],
    }
    for (const review of [
      true, { by: 'browser-owner', at: '2026-12-19T00:00:00.000Z', basis: 'relay' }, { by: 'peer', at: '2026-12-19T00:00:00.000Z', basis: 'offline' },
      { by: 'browser-owner', at: '2026-12-19T00:00:00.000Z', basis: 'offline', note: 7 },
    ]) {
      writeFileSync(path, JSON.stringify({ version: 1, peers: [{ ...row, review }] }))
      expect(trust.lookupForPinnedKey(caller('zone-1', host(1)))).toEqual({ state: 'unreadable' })
    }
  })

  it('refuses a stored verifiedCallerUrls that is not a list of canonical root origins (fail closed)', () => {
    const { path, trust } = book()
    const publicKey = key()
    const row = {
      id: id(1), name: 'peer-1', baseUrl: host(1), team: 'zone-1', publicKey,
      fingerprint: canvasOwnerFingerprint(publicKey), audiences: [host(1)], pairedAt: '2026-12-19T00:00:00.000Z', revokedAt: null,
      verifiedCallerUrls: [host(1) + '/mount'],
    }
    writeFileSync(path, JSON.stringify({ version: 1, peers: [row] }))
    expect(trust.lookupForPinnedKey(caller('zone-1', host(1)))).toEqual({ state: 'unreadable' })
  })
})

describe('#1477 3b-1a paired trust record — the trust field is written only with a confirmation', () => {
  it('a row written without verifiedCallerUrls keeps its old shape (no field added)', () => {
    const { path, peers } = book()
    expect(peers.add(input(1)).ok).toBe(true)
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { peers: Array<Record<string, unknown>> }
    expect(raw.peers[0]).not.toHaveProperty('verifiedCallerUrls')
  })

  it('revoke and unpair keep the confirmed list unchanged', () => {
    const { peers } = book()
    peers.add(input(1, { verifiedCallerUrls: [host(1)] }))
    const revoked = peers.revoke(id(1))
    expect(revoked.ok && revoked.peer.verifiedCallerUrls).toEqual([host(1)])
    peers.add(input(2, { verifiedCallerUrls: [host(2)] }))
    expect(peers.unpair(id(2)).ok).toBe(true)
  })

  it('a pre-slice row (no verifiedCallerUrls) is refused as unreviewed, and list() still shows it', () => {
    const { peers, trust } = book()
    peers.add(input(1))
    expect(peers.list()).toHaveLength(1)
    expect(trust.lookupForPinnedKey(caller('zone-1', host(1)))).toEqual({ state: 'unreviewed' })
  })
})

describe('#1477 3b-1a paired trust record — L7 A: the owner reviews a row written before the review', () => {
  // Ruled 2026-12-19 (#1477 comment 7872545050). A row without the owner's review never serves the
  // pinned-key path, whatever else it holds; the owner's review on the pairing surface (`review-pair`,
  // PairedPeers.review, tests/unit/pair-face.spec.ts) gives it one, checked against the row itself.
  const fp = (publicKey: string) => hostKeyFingerprint(publicKey) as string

  it('L7-a: confirmed addresses without the owner\'s review are refused as unreviewed too', () => {
    const { peers, trust } = book()
    const { review: _none, ...noReview } = input(1, { verifiedCallerUrls: [host(1)] })
    peers.add(noReview)
    expect(trust.lookupForPinnedKey(caller('zone-1', host(1)))).toEqual({ state: 'unreviewed' })
  })

  it('L7-b: a review of an unreviewed row makes it serve the pinned-key path, for the addresses it confirms', () => {
    const { peers, trust } = book()
    const row = input(1, { audiences: [host(1), host(9)] })
    peers.add(row)
    const reviewed = peers.review(row.id, { fingerprint: fp(row.publicKey), verifiedCallerUrls: [host(1)], basis: 'peer-host-ui' })
    expect(reviewed.ok).toBe(true)
    expect(trust.lookupForPinnedKey(caller('zone-1', host(1)))).toMatchObject({ state: 'active', row: { id: row.id } })
    expect(trust.lookupForPinnedKey(caller('zone-1', host(9)))).toEqual({ state: 'url-not-allowed' })
  })

  it('L7-c: only a channel independent of the peer and any relay counts; the original confirmation cannot be claimed after the fact', () => {
    expect(PAIRED_REVIEW_BASES).toEqual(['pairing-confirmation', 'peer-host-ui', 'offline'])
    expect(PAIRED_REVIEW_PAIR_BASES).toEqual(['peer-host-ui', 'offline'])
    const { path, peers, trust } = book()
    const row = input(1)
    peers.add(row)
    const before = readFileSync(path, 'utf8')
    for (const basis of ['pairing-confirmation', 'request', 'card-cache', 'relay', '']) {
      expect(peers.review(row.id, { fingerprint: fp(row.publicKey), verifiedCallerUrls: [host(1)], basis: basis as 'offline' })).toEqual({ ok: false, reason: 'input' })
    }
    // The fingerprint must be the full one of the key the row pinned, and each address one the row holds.
    expect(peers.review(row.id, { fingerprint: fp(row.publicKey).slice(0, 8), verifiedCallerUrls: [host(1)], basis: 'offline' })).toEqual({ ok: false, reason: 'input' })
    expect(peers.review(row.id, { fingerprint: fp(key()), verifiedCallerUrls: [host(1)], basis: 'offline' })).toEqual({ ok: false, reason: 'review-fingerprint' })
    expect(peers.review(row.id, { fingerprint: fp(row.publicKey), verifiedCallerUrls: [host(2)], basis: 'offline' })).toEqual({ ok: false, reason: 'review-address' })
    expect(peers.review(row.id, { fingerprint: fp(row.publicKey), verifiedCallerUrls: [host(1), host(2)], basis: 'offline' })).toEqual({ ok: false, reason: 'review-address' })
    expect(peers.review(row.id, { fingerprint: fp(row.publicKey), verifiedCallerUrls: [], basis: 'offline' })).toEqual({ ok: false, reason: 'input' })
    expect(peers.review(id(7), { fingerprint: fp(row.publicKey), verifiedCallerUrls: [host(1)], basis: 'offline' })).toEqual({ ok: false, reason: 'unknown' })
    expect(readFileSync(path, 'utf8')).toBe(before)
    expect(trust.lookupForPinnedKey(caller('zone-1', host(1)))).toEqual({ state: 'unreviewed' })
  })

  it('L7-d: a review records who, when and on what beside the confirmed origins, and nothing else', () => {
    const { path, peers } = book()
    const row = input(1, { baseUrl: host(1) + '/mount', audiences: [host(1) + '/mount'] })
    peers.add(row)
    peers.review(row.id, { fingerprint: fp(row.publicKey), verifiedCallerUrls: [host(1)], basis: 'offline' })
    const stored = (JSON.parse(readFileSync(path, 'utf8')) as { peers: Record<string, unknown>[] }).peers[0]!
    expect(stored.review).toEqual({ by: 'browser-owner', at: new Date(AT).toISOString(), basis: 'offline' })
    expect(stored.verifiedCallerUrls).toEqual([host(1)])
    expect(Object.keys(stored).sort()).toEqual(['audiences', 'baseUrl', 'fingerprint', 'id', 'name', 'pairedAt', 'publicKey', 'review', 'revokedAt', 'team', 'verifiedCallerUrls'])
    expect(readFileSync(path, 'utf8')).not.toMatch(/invite|nonce/i)
  })

  it('3b-5: a review may say where its basis came from (`note`); the book keeps that and nothing else, and a review again replaces it', () => {
    const { path, peers, trust } = book()
    const row = input(1, { verifiedCallerUrls: [host(1)], review: { ...CONFIRMED, note: 'read on host-1 itself', extra: 'dropped' } as PairedReview })
    expect(peers.add(row).ok).toBe(true)
    const stored = () => (JSON.parse(readFileSync(path, 'utf8')) as { peers: Record<string, unknown>[] }).peers[0]!
    expect(stored().review).toEqual({ ...CONFIRMED, note: 'read on host-1 itself' })
    expect(trust.lookupForPinnedKey(caller('zone-1', host(1))).state).toBe('active')
    peers.review(row.id, { fingerprint: fp(row.publicKey), verifiedCallerUrls: [host(1)], basis: 'peer-host-ui', note: 'on its own interface, 12-21' })
    expect(stored().review).toEqual({ by: 'browser-owner', at: new Date(AT).toISOString(), basis: 'peer-host-ui', note: 'on its own interface, 12-21' })
    peers.review(row.id, { fingerprint: fp(row.publicKey), verifiedCallerUrls: [host(1)], basis: 'offline' })
    expect(stored().review).toEqual({ by: 'browser-owner', at: new Date(AT).toISOString(), basis: 'offline' })
  })

  it('3b-5: a review names the relay a pairing was first made through (`relay`); the book writes a pairing id there, and a review again keeps it', () => {
    const { path, peers, trust } = book()
    const RELAY = id(9)
    expect(peers.add(input(2, { verifiedCallerUrls: [host(2)], review: { ...CONFIRMED, relay: 'relay-r' } }))).toEqual({ ok: false, reason: 'input' })
    const row = input(1, { verifiedCallerUrls: [host(1)], review: { ...CONFIRMED, basis: 'offline', relay: RELAY } })
    expect(peers.add(row).ok).toBe(true)
    const stored = () => (JSON.parse(readFileSync(path, 'utf8')) as { peers: Record<string, unknown>[] }).peers[0]!
    expect(stored().review).toEqual({ ...CONFIRMED, basis: 'offline', relay: RELAY })
    expect(trust.lookupForPinnedKey(caller('zone-1', host(1))).state).toBe('active')
    peers.review(row.id, { fingerprint: fp(row.publicKey), verifiedCallerUrls: [host(1)], basis: 'peer-host-ui' })
    expect(stored().review).toEqual({ by: 'browser-owner', at: new Date(AT).toISOString(), basis: 'peer-host-ui', relay: RELAY })
    // Reading takes any text there, so a row is never unreadable for it.
    writeFileSync(path, JSON.stringify({ version: 1, peers: [{ ...stored(), review: { ...CONFIRMED, relay: 'r' } }] }))
    expect(trust.lookupForPinnedKey(caller('zone-1', host(1))).state).toBe('active')
  })

  it('3b-5: the book itself keeps the note rules when it writes: an invite code, too long, a line break, not text is refused, nothing written', () => {
    const { path, peers } = book()
    const row = input(1)
    expect(peers.add(row).ok).toBe(true)
    const before = readFileSync(path, 'utf8')
    const review = { fingerprint: fp(row.publicKey), verifiedCallerUrls: [host(1)], basis: 'offline' as const }
    for (const note of ['invite ' + 'ab'.repeat(16), 'x'.repeat(201), '\u{1F642}'.repeat(201), 'two\nlines', 'a\u2028b', 'right\u202eleft', '', 7]) {
      expect(peers.review(row.id, { ...review, note: note as string }), String(note)).toEqual({ ok: false, reason: 'input' })
      expect(peers.add(input(2, { verifiedCallerUrls: [host(2)], review: { ...CONFIRMED, note: note as string } })), String(note)).toEqual({ ok: false, reason: 'input' })
    }
    expect(readFileSync(path, 'utf8')).toBe(before)
    // 200 characters, counted as code points: an emoji is one.
    expect(peers.review(row.id, { ...review, note: '\u{1F642}'.repeat(200) }).ok).toBe(true)
  })

  it('3b-5: reading takes any text as a note, even one the book would not write now, so a note never makes the book unreadable', () => {
    const { path, trust } = book()
    const publicKey = key()
    const row = {
      id: id(1), name: 'peer-1', baseUrl: host(1), team: 'zone-1', publicKey,
      fingerprint: canvasOwnerFingerprint(publicKey), audiences: [host(1)], pairedAt: '2026-12-19T00:00:00.000Z', revokedAt: null,
      verifiedCallerUrls: [host(1)],
    }
    for (const note of ['a\u2028b', 'right\u202eleft', 'invite ' + 'ab'.repeat(16), 'x'.repeat(300), '']) {
      writeFileSync(path, JSON.stringify({ version: 1, peers: [{ ...row, review: { by: 'browser-owner', at: '2026-12-19T00:00:00.000Z', basis: 'offline', note } }] }))
      expect(trust.lookupForPinnedKey(caller('zone-1', host(1))).state, JSON.stringify(note)).toBe('active')
    }
  })

  it('L7-e: an unreviewed row is listed, revoked and unpaired as before, and a tombstone is not reviewed', () => {
    const { peers, trust } = book()
    const first = input(1), second = input(2)
    peers.add(first)
    peers.add(second)
    expect(peers.list()?.map(row => row.id)).toEqual([first.id, second.id])
    expect(peers.revoke(first.id).ok).toBe(true)
    expect(trust.lookupForPinnedKey(caller('zone-1', host(1)))).toEqual({ state: 'revoked' })
    expect(peers.review(first.id, { fingerprint: fp(first.publicKey), verifiedCallerUrls: [host(1)], basis: 'offline' })).toEqual({ ok: false, reason: 'revoked' })
    expect(peers.unpair(second.id).ok).toBe(true)
    expect(trust.lookupForPinnedKey(caller('zone-2', host(2)))).toEqual({ state: 'none' })
  })
})
