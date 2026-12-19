// @vitest-environment node
/**
 * #1477 Slice 3b-1a — local pairing trust record (src/paired-trust.ts).
 *
 * SKELETON. Every case here is skipped on purpose. The module declares types and one read
 * signature; the lookup body is not written until L7 (whether rows written before this slice
 * may serve the pinned-key path) is ruled.
 *
 * What each group fixes:
 * - O2 A and O3 A are ruled (统筹, #1477 comment 7856696953). Their cases state the ruled
 *   behaviour in full, so the implementation has to satisfy them as written. Changing an
 *   assertion in those two groups means changing a ruled decision, not fixing a test.
 * - The L7 group holds only named places. The decision is open, so these cases assert nothing
 *   about the answer; each one names the question its final form has to settle.
 *
 * Skip reasons say which ruling unblocks the group, so `vitest list` reads as a to-do list.
 */
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { encodePublicKey } from '../../src/card.ts'
import { PairedPeers, type PairedInput } from '../../src/paired-peers.ts'
import { PAIRED_VERIFIED_CALLER_URLS_MAX, PairedTrust, type PairedTrustCaller } from '../../src/paired-trust.ts'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const key = () => encodePublicKey(generateKeyPairSync('ed25519').publicKey)
const id = (n: number) => 'pair_' + n.toString(16).padStart(16, '0')
const AT = Date.parse('2026-12-19T00:00:00.000Z')
const host = (n: number) => `https://host-${String(n)}.example.invalid`

/** One row of the book as `PairedPeers.add` takes it. */
const input = (n: number, over: Partial<PairedInput> = {}): PairedInput => ({
  id: id(n), name: 'peer-' + String(n), baseUrl: host(n), team: 'zone-' + String(n), publicKey: key(),
  audiences: [host(n)], ...over,
})

/** A private book with the skeleton reader opened on the same file. */
function book() {
  const dir = mkdtempSync(join(tmpdir(), 'paired-trust-'))
  dirs.push(dir)
  const path = join(dir, 'a2a', 'paired-peers.json')
  return { path, peers: new PairedPeers(path, () => AT), trust: new PairedTrust(path) }
}

/** What a request states about its sender. Values are the sender's claims. */
const caller = (team: string, callerUrl: string, keyFp?: string): PairedTrustCaller => ({ team, callerUrl, ...(keyFp !== undefined ? { keyFp } : {}) })

describe('#1477 3b-1a paired trust record — O3 A: confirmed root origins only', () => {
  it.skip('keeps a verifiedCallerUrls list the owner confirmed, as canonical root origins', () => {
    // O3 A: the list holds canonical root origins only. A path, a query, a fragment or user info is not one.
    const { peers, path, trust } = book()
    void peers; void path
    const accepted = [host(1), 'https://alias-1.example.invalid']
    const refused = [host(1) + '/mount', host(1) + '?q=1', host(1) + '#top', 'https://u:p@host-1.example.invalid', 'ftp://host-1.example.invalid', 'not a url']
    expect(accepted.every(url => new URL(url).origin === url)).toBe(true)
    expect(refused.length).toBe(6)
    expect(trust.lookupForPinnedKey(caller('zone-1', host(1)))).toBeDefined()
  })

  it.skip(`refuses a verifiedCallerUrls list longer than ${String(PAIRED_VERIFIED_CALLER_URLS_MAX)}`, () => {
    // O3 A: at most PAIRED_VERIFIED_CALLER_URLS_MAX entries, the bound pairing audiences already have.
    expect(PAIRED_VERIFIED_CALLER_URLS_MAX).toBe(8)
    const { trust } = book()
    expect(trust.lookupForPinnedKey(caller('zone-1', host(1)))).toBeDefined()
  })

  it.skip('never adds a caller URL at run time from what a request states (no TOFU)', () => {
    // O3 A: the list is written only when the owner confirms a pairing. A request naming an address
    // that is not on the row must leave the file byte for byte as it was.
    const { peers, trust } = book()
    peers.add(input(1))
    const before = JSON.stringify(peers.list())
    void trust.lookupForPinnedKey(caller('zone-1', 'https://never-confirmed.example.invalid'))
    expect(JSON.stringify(peers.list())).toBe(before)
  })

  it.skip('refuses a caller whose address is not one of the confirmed roots, with url-not-allowed', () => {
    // O3 A: an address outside the confirmed list is refused by name. It does not fall through to
    // the pairing address, to an online card, or to any other check.
    const { peers, trust } = book()
    peers.add(input(1))
    expect(trust.lookupForPinnedKey(caller('zone-1', 'https://other.example.invalid'))).toEqual({ state: 'url-not-allowed' })
  })
})

describe('#1477 3b-1a paired trust record — O2 A: one row, or ambiguous', () => {
  it.skip('selects one row by the locator fingerprint when a team is held by several hosts', () => {
    // O2 A: X-A2A-Caller-KeyFp is a locator. Among active rows that share a team, it selects the
    // one whose pinned key has that fingerprint.
    const { peers, trust } = book()
    const first = input(1, { team: 'shared' })
    const second = input(2, { team: 'shared' })
    peers.add(first)
    peers.add(second)
    const byKey = trust.lookupForPinnedKey(caller('shared', host(1), '00'.repeat(32)))
    const other = trust.lookupForPinnedKey(caller('shared', host(2), '11'.repeat(32)))
    expect(byKey).toBeDefined()
    expect(other).toBeDefined()
    expect(first.publicKey).not.toBe(second.publicKey)
  })

  it.skip('refuses as ambiguous when several active rows share the team and no locator is sent', () => {
    // O2 A: without the locator, several active rows for one team refuse as ambiguous. No key is
    // tried in turn.
    const { peers, trust } = book()
    peers.add(input(1, { team: 'shared' }))
    peers.add(input(2, { team: 'shared' }))
    expect(trust.lookupForPinnedKey(caller('shared', host(1)))).toEqual({ state: 'ambiguous' })
  })

  it.skip('refuses as key-fp-mismatch when the locator names no key pinned on the selected row', () => {
    // O2 A: the locator selects; it never stands in for the signature. A fingerprint that is not the
    // one pinned on the row refuses by name.
    const { peers, trust } = book()
    peers.add(input(1))
    expect(trust.lookupForPinnedKey(caller('zone-1', host(1), 'ff'.repeat(32)))).toEqual({ state: 'key-fp-mismatch' })
  })

  it.skip('the locator never replaces signature verification', () => {
    // O2 A: a matching locator selects a row and nothing more. Whether the request is signed by
    // that row's key is the verifier's work (3b-1b), not the lookup's.
    const { peers, trust } = book()
    const held = input(1)
    peers.add(held)
    const found = trust.lookupForPinnedKey(caller('zone-1', host(1), '00'.repeat(32)))
    expect(found).toBeDefined()
    expect('verified' in found).toBe(false)
  })
})

describe('#1477 3b-1a paired trust record — refusals that hold whatever L7 says', () => {
  it.skip('an unreadable book refuses as unreadable, never as none', () => {
    // Holds today for PairedPeers.list() and must hold for the pinned-key path: a file that cannot be
    // trusted is a refusal. An empty answer would forget the tombstones.
    const { peers, trust } = book()
    peers.add(input(1))
    expect(trust.lookupForPinnedKey(caller('zone-1', host(1)))).toBeDefined()
  })

  it.skip('a tombstone refuses as revoked even when its address is still named elsewhere', () => {
    // A revoked record is a tombstone and wins over any other row for its address.
    const { peers, trust } = book()
    peers.add(input(1))
    peers.revoke(id(1))
    expect(trust.lookupForPinnedKey(caller('zone-1', host(1)))).toEqual({ state: 'revoked' })
  })

  it.skip('a caller nothing is held for refuses as none', () => {
    const { trust } = book()
    expect(trust.lookupForPinnedKey(caller('zone-none', host(9)))).toEqual({ state: 'none' })
  })
})

describe('#1477 3b-1a paired trust record — L7: rows written before the trust fields (NOT RULED)', () => {
  // Decision L7 is open: may a row written before this slice, which carries no verifiedCallerUrls
  // and no record of who confirmed its addresses, serve the pinned-key path?
  // The protocol review (docs/design/1477-pairing-relay-protocol.md §4 item 2) fixes the direction —
  // suitability must be shown by the original confirmation, and missing information goes to an
  // explicit review; a confirmation is never made up from a cache or from what a request says.
  // It does not fix the entry, the evidence accepted, or the refusal code.
  // These cases assert nothing on purpose. Each names the question its final form settles.

  it.skip('L7-a: whether a pre-slice row serves the pinned-key path, and under what answer', () => {})
  it.skip('L7-b: the entry by which an owner reviews a pre-slice row, and who may call it', () => {})
  it.skip('L7-c: which sources count as independent confirmation, and which are refused', () => {})
  it.skip('L7-d: what is recorded at review, and that the record holds no invite code', () => {})
  it.skip('L7-e: that pairing management, revoke and rollback keep working for an unreviewed row', () => {})
})
