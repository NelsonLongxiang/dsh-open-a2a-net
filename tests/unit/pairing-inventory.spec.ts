// @vitest-environment node
/** #952 Stage 0: the read-only pre-migration inventory of today's hand-written peer links. */
import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { canvasOwnerFingerprint } from '../../src/canvas-id.ts'
import { pairingInventory, type InventoryCardRow } from '../../src/pairing-inventory.ts'

const key = () => generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
const A = 'http://a.example:3081', B = 'http://b.example:3081'
const KA = key(), KB = key(), OWN = key()
const card = (publicKey: string | undefined, team = 'zone-x') => ({ team, ...(publicKey !== undefined ? { publicKey } : {}) })
const UNKNOWN_NET = { liveNetConfig: 'unknown', blueprintTargetHost: 'unknown' }
const base = { originClaimByPeer: {}, originClaimAudiences: [] as string[], cards: [] as InventoryCardRow[] }

describe('pairingInventory', () => {
  it('lists each link with the team and key fingerprint of the card this host already holds', () => {
    const inv = pairingInventory({ ...base, peers: [A, B], cards: [{ url: A, card: card(KA, 'zone-a') }, { url: B, card: card(KB, 'zone-b') }], ownPublicKey: OWN })
    expect(inv.ownFingerprint).toBe(canvasOwnerFingerprint(OWN))
    expect(inv.edges).toEqual([
      { baseUrl: A, alsoWrittenAs: [], cardState: 'cached', team: 'zone-a', fingerprint: canvasOwnerFingerprint(KA), netConfig: UNKNOWN_NET, notes: [] },
      { baseUrl: B, alsoWrittenAs: [], cardState: 'cached', team: 'zone-b', fingerprint: canvasOwnerFingerprint(KB), netConfig: UNKNOWN_NET, notes: [] },
    ])
    expect(inv.summary).toEqual({ links: 2, withFingerprint: 2, withoutFingerprint: 0, withClaimOverride: 0, audiences: 0 })
  })

  it('a peer with no cached card, a failed fetch or a card without a key says unknown and never guesses', () => {
    const inv = pairingInventory({ ...base, peers: [A, B, 'http://c.example:3081'], cards: [{ url: B, card: undefined, miss: true }, { url: 'http://c.example:3081', card: card(undefined) }] })
    expect(inv.edges.map(e => [e.cardState, e.fingerprint])).toEqual([['not-cached', 'unknown'], ['last-fetch-failed', 'unknown'], ['no-key', 'unknown']])
    expect(inv.edges[0]!.notes.join(' ')).toContain('Do not pair on a fingerprint you have not read from the peer itself')
    expect(inv.edges[1]!.notes.join(' ')).toContain('failed')
    expect(inv.edges[2]!.notes.join(' ')).toContain('cannot be pinned')
    expect(inv.summary).toMatchObject({ withFingerprint: 0, withoutFingerprint: 3 })
    expect(inv.ownFingerprint).toBe('unknown')
  })

  it('one peer written two ways is one link, and the card is found under either spelling', () => {
    const inv = pairingInventory({ ...base, peers: [A, A + '/'], cards: [{ url: A + '/', card: card(KA) }] })
    expect(inv.edges).toHaveLength(1)
    expect(inv.edges[0]).toMatchObject({ baseUrl: A, alsoWrittenAs: [A + '/'], cardState: 'cached', fingerprint: canvasOwnerFingerprint(KA) })
    expect(inv.edges[0]!.notes.join(' ')).toContain('settle on one spelling')
    expect(inv.summary.links).toBe(1)
  })

  it('finds the cached card when the cache key is spelled differently from peers (trailing slash either way)', () => {
    expect(pairingInventory({ ...base, peers: [A], cards: [{ url: A + '/', card: card(KA, 'zone-a') }] }).edges[0]).toMatchObject({ cardState: 'cached', team: 'zone-a', fingerprint: canvasOwnerFingerprint(KA) })
    expect(pairingInventory({ ...base, peers: [A + '/'], cards: [{ url: A, card: card(KA) }] }).edges[0]).toMatchObject({ cardState: 'cached', fingerprint: canvasOwnerFingerprint(KA) })
  })

  it('shows the per-peer claim URL that only serves this link, matched whatever the key\'s spelling', () => {
    const inv = pairingInventory({ ...base, peers: [A, B], originClaimByPeer: { [A + '/']: 'http://self.tailnet:3081' } })
    expect(inv.edges[0]).toMatchObject({ claimOverride: 'http://self.tailnet:3081' })
    expect(inv.edges[0]!.notes.join(' ')).toContain('originClaimByPeer')
    expect(inv.edges[1]).not.toHaveProperty('claimOverride')
    expect(inv.summary.withClaimOverride).toBe(1)
  })

  it('says so when two links show one fingerprint (one host under two addresses) and when peers is empty', () => {
    const same = pairingInventory({ ...base, peers: [A, B], cards: [{ url: A, card: card(KA) }, { url: B, card: card(KA) }] })
    expect(same.notes.join(' ')).toContain('same fingerprint')
    const none = pairingInventory({ ...base, peers: [] })
    expect(none.edges).toEqual([])
    expect(none.notes.join(' ')).toContain('no hand-written link to migrate')
  })

  it('states that pairing is not built, counts audiences, and never outputs a key or a credential', () => {
    const inv = pairingInventory({ ...base, peers: [A], originClaimAudiences: ['http://x.example:1', 'http://y.example:1'], cards: [{ url: A, card: card(KA) }], ownPublicKey: OWN })
    expect(inv.notes[0]).toContain('not built')
    expect(inv.summary.audiences).toBe(2)
    const text = JSON.stringify(inv)
    expect(text).not.toContain(KA)
    expect(text).not.toContain(OWN)
    expect(text).not.toMatch(/apiKey|linkKeys|privateKey/)
  })

  it('does not change what it was given', () => {
    const peers = [A, A + '/'], byPeer = { [A]: 'http://s.example:1' }
    pairingInventory({ ...base, peers, originClaimByPeer: byPeer })
    expect(peers).toEqual([A, A + '/'])
    expect(byPeer).toEqual({ [A]: 'http://s.example:1' })
  })

  it('#838 T3: each link says whether the peer takes a live network change, from its cached card only', () => {
    const inv = pairingInventory({ ...base, peers: [A, B, 'http://c.example:3081', 'http://d.example:3081'], cards: [
      { url: A, card: { ...card(KA), capabilities: { liveNetConfig: true, blueprintTargetHost: true }, version: '0.8.9' } },
      { url: B, card: { ...card(KB), capabilities: { route: true }, version: '0.8.4' } },
      { url: 'http://c.example:3081', card: { ...card(key()), capabilities: { route: true }, version: '0.8.8' } },
    ] })
    expect(inv.edges.map(e => e.netConfig)).toEqual([
      { liveNetConfig: 'supported', blueprintTargetHost: 'supported' },
      { liveNetConfig: 'unsupported', blueprintTargetHost: 'unsupported' },
      { liveNetConfig: 'unknown', blueprintTargetHost: 'unknown' },
      { liveNetConfig: 'unknown', blueprintTargetHost: 'unknown' },
    ])
    // only a provably old peer gets a note; a peer that declares the bits, or merely does not, adds none
    expect(inv.edges[0]!.notes).toEqual([])
    expect(inv.edges[1]!.notes.join(' ')).toContain('takes effect after that host restarts')
    expect(inv.edges[2]!.notes).toEqual([])
    expect(inv.edges[3]!.cardState).toBe('not-cached')
  })
})
