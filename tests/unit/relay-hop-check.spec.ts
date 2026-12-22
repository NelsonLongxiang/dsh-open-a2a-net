// @vitest-environment node
/** #1477 3b-3b-ii: B takes a relayed request only under a grant its owner confirmed, from the relay and the sender it names. */
import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { PairedPeer } from '../../src/paired-peers.ts'
import type { RelayGrant, RelayGrantLookup } from '../../src/relay-grants.ts'
import type { OriginClaimVerdict } from '../../src/origin-claim.ts'
import { checkRelayHop, relayedClaim, type RelayHopCheckDeps, type RelayHopCheckInput } from '../../src/relay-hop-check.ts'
import type { RelayHopFields, RelayRequest } from '../../src/relay-hop.ts'

// The frozen vector of docs/design/1477-relay-hop.md §4: R's proof for one request to B, valid at TS.
const RELAY_PUBLIC = 'MCowBQYDK2VwAyEAKay64UG8yvCyLhqU000LxzYeUm0L/hLIl5S8kyKWbdc='
const B = 'https://host-b.example.invalid'
const TS = 1766275201000
const FIELDS: RelayHopFields = {
  relayKeyId: 'pair_00000000000000b2', audience: B, requestSha256: 'LDc0GASvhrvsHfC7zKzuEKJDYT3G4MszWACVmg5IAbk',
  grantId: 'grant_00000000000000c3', generation: '3', ts: String(TS),
}
const SIG = 'gBjpP1A8Y/B1nNwD6zKUEf9HnZX0Uk+3Nv9yas5tA+VOnVBCOcVJJclnAiF/tN5DMLR94FDovG7Fu5PpawbUCg=='
const SOURCE = 'pair_00000000000000a1'
const DAY = 86_400_000

const iso = (t: number) => new Date(t).toISOString()
const grant = (over: Partial<RelayGrant> = {}): RelayGrant => ({
  id: FIELDS.grantId, role: 'receiver', relayPairId: FIELDS.relayKeyId, sourcePairId: SOURCE,
  pinned: { [FIELDS.relayKeyId]: { keyFp: 'f'.repeat(64), pairedAt: iso(TS - 2 * DAY) }, [SOURCE]: { keyFp: 'e'.repeat(64), pairedAt: iso(TS - 2 * DAY) } },
  scope: ['direct'], notBefore: iso(TS - DAY), expiresAt: iso(TS + 30 * DAY), generation: 3,
  review: { by: 'browser-owner', at: iso(TS - DAY) }, revokedAt: null, ...over,
})
const relay = (over: Partial<PairedPeer> = {}): PairedPeer => ({
  id: FIELDS.relayKeyId, name: 'host-r', baseUrl: 'https://host-r.example.invalid', team: 'zone-r', publicKey: RELAY_PUBLIC,
  fingerprint: 'ffffffff', audiences: [], pairedAt: iso(TS - 2 * DAY), revokedAt: null,
  verifiedCallerUrls: ['https://host-r.example.invalid'], review: { by: 'browser-owner', at: iso(TS - 2 * DAY), basis: 'pairing-confirmation' }, ...over,
})
const input = (over: Partial<RelayHopCheckInput> = {}): RelayHopCheckInput => ({
  fields: FIELDS, signature: SIG, sourcePairId: SOURCE, scope: 'direct', audiences: [B + '/'], now: TS, ...over,
})
/** `peer` null: this host holds no pairing by the relay's id. */
const deps = (lookup: RelayGrantLookup = { state: 'active', grant: grant() }, peer: PairedPeer | null = relay()): RelayHopCheckDeps => ({
  grant: id => (id === FIELDS.grantId ? lookup : { state: 'none' }),
  peer: id => (id === FIELDS.relayKeyId ? peer ?? undefined : undefined),
})

describe('#1477 3b-3b-ii: B checks a relayed request against its grant and pairings', () => {
  it('takes the frozen vector under the receiver grant that names this relay and this sender', () => {
    expect(checkRelayHop(input(), deps())).toEqual({ ok: true, grantId: FIELDS.grantId, relayPairId: FIELDS.relayKeyId })
  })

  it('refuses, naming why, when any one check fails', () => {
    const other = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
    const cases: Array<[string, RelayHopCheckInput, RelayHopCheckDeps, string]> = [
      ['no grant by that id', input({ fields: { ...FIELDS, grantId: 'grant_00000000000000c4' } }), deps(), 'grant'],
      ['a revoked grant', input(), deps({ state: 'revoked', grant: grant({ revokedAt: iso(TS - 1) }) }), 'grant'],
      ['a grant whose pairings changed', input(), deps({ state: 'unpaired', grant: grant() }), 'grant'],
      ['an unreadable book', input(), deps({ state: 'unreadable' }), 'grant'],
      ['a grant held here as the sender', input(), deps({ state: 'active', grant: grant({ role: 'sender', relayPairId: FIELDS.relayKeyId, sourcePairId: undefined, targetPairId: 'pair_00000000000000d4' }) }), 'grant'],
      ['a grant that names another relay', input(), deps({ state: 'active', grant: grant({ relayPairId: 'pair_00000000000000b3' }) }), 'relay-pairing'],
      ['the relay unpaired', input(), deps(undefined, null), 'relay-pairing'],
      ['the relay revoked', input(), deps(undefined, relay({ revokedAt: iso(TS - 1) })), 'relay-pairing'],
      ['the relay not reviewed', input(), deps(undefined, relay({ review: undefined })), 'relay-pairing'],
      ['the relay with no confirmed address', input(), deps(undefined, relay({ verifiedCallerUrls: undefined })), 'relay-pairing'],
      ['a proof under another key', input(), deps(undefined, relay({ publicKey: other })), 'bad-sig'],
      ['a proof for another request', input({ fields: { ...FIELDS, requestSha256: 'A'.repeat(43) } }), deps(), 'bad-sig'],
      ['a proof past the window', input({ now: TS + 5 * 60_000 + 1 }), deps(), 'stale'],
      ['a generation this host has not confirmed', input(), deps({ state: 'active', grant: grant({ generation: 4 }) }), 'generation'],
      ['a proof before the grant begins', input(), deps({ state: 'active', grant: grant({ notBefore: iso(TS + 1) }) }), 'period'],
      ['a proof after the grant ends', input(), deps({ state: 'active', grant: grant({ expiresAt: iso(TS - 1) }) }), 'period'],
      ['a proof for another host', input({ audiences: ['https://host-x.example.invalid'] }), deps(), 'audience'],
      ['a request from another sender', input({ sourcePairId: 'pair_00000000000000a2' }), deps(), 'source'],
      ['a face the grant does not open', input(), deps({ state: 'active', grant: grant({ scope: ['pair', 'check'] }) }), 'scope'],
    ]
    for (const [name, i, d, reason] of cases) expect(checkRelayHop(i, d), name).toEqual({ ok: false, reason })
  })

  it('checks the grant before the relay, and the relay before its proof', () => {
    // An unknown grant is refused as such even when nothing else holds, so a relay learns nothing about other checks.
    expect(checkRelayHop(input({ fields: { ...FIELDS, grantId: 'grant_00000000000000c4', requestSha256: 'A'.repeat(43) }, now: 0 }), deps())).toEqual({ ok: false, reason: 'grant' })
    expect(checkRelayHop(input({ now: 0 }), deps(undefined, relay({ revokedAt: iso(TS - 1) })))).toEqual({ ok: false, reason: 'relay-pairing' })
  })
})

// The request of that vector as A signed it, and as R forwards it with the proof.
const REQUEST: RelayRequest = {
  method: 'POST', url: '/a2a/direct',
  rawHeaders: [
    'Host', 'relay.example.invalid', 'Content-Type', 'application/json', 'X-A2A-Caller', 'zone-a', 'X-A2A-Caller-Url', 'https://host-a.example.invalid',
    'X-A2A-Caller-Ts', '1766275200000', 'X-A2A-Caller-Aud', B, 'X-A2A-Caller-Sig2', 'JqL6Xry3vbNeOdDtGi4rxxkuTekxB4XBQtJiGX7wxD5XQlhsOeBCi01paHZDlFYMbstLfrwoV/K33TXVk8yrBQ==',
    'X-A2A-Body-Sha256', 'caX50EubN9N7B6mvNLFkskAL8GJUM7OzVb-eWwhYveg', 'X-A2A-Caller-Sig3', 'MJByNgXExnt/tsnE8Vt/+glY2qhuXmOewDBYiQt/rH962V070XTtKB7Y3dTK7jTeAJ2s7Fh0MugwKraNYxYpBg==',
    'X-API-Key', 'peer-key',
  ],
}
const HOP = ['X-A2A-Relay-Id', FIELDS.relayKeyId, 'X-A2A-Relay-Grant', FIELDS.grantId, 'X-A2A-Relay-Gen', FIELDS.generation, 'X-A2A-Relay-Ts', FIELDS.ts, 'X-A2A-Relay-Sig', SIG]
const RELAYED: RelayRequest = { ...REQUEST, rawHeaders: [...REQUEST.rawHeaders, ...HOP] }
const PINNED: OriginClaimVerdict = {
  ok: true, caller: 'zone-a', callerUrl: 'https://host-a.example.invalid', bound: true, bodyBound: true, verifiedVia: 'paired-pin', pairId: SOURCE,
  card: { name: 'zone-a', team: 'zone-a', session: '', capabilities: {}, expiresAt: TS + 60_000, publicKey: 'MCowBQYDK2VwAyEA', signature: '' },
}
const host = { ...deps(), audiences: [B + '/'], now: TS }
const refusedFor = (why: string) => ({ verdict: { ok: false, reason: 'relay-hop' }, why })

describe('#1477 3b-3b-ii: the host decides a relayed request in one place', () => {
  it('leaves a request with no relay header to the host, and takes a relayed one under its grant', () => {
    expect(relayedClaim(REQUEST, 'direct', PINNED, host)).toBeUndefined()
    expect(relayedClaim(REQUEST, undefined, undefined, host)).toBeUndefined()
    expect(relayedClaim(RELAYED, 'direct', PINNED, host)).toEqual({ verdict: { ...PINNED, relay: { grantId: FIELDS.grantId, relayPairId: FIELDS.relayKeyId } } })
  })

  it('takes a relayed request only under a grant open to the face it came to (3b-5 slice 5: link-check is `check`)', () => {
    expect(relayedClaim(RELAYED, 'check', PINNED, host)).toEqual(refusedFor('scope'))
    const checks = { ...host, grant: () => ({ state: 'active' as const, grant: grant({ scope: ['direct', 'check'] }) }) }
    expect(relayedClaim(RELAYED, 'check', PINNED, checks)).toEqual({ verdict: { ...PINNED, relay: { grantId: FIELDS.grantId, relayPairId: FIELDS.relayKeyId } } })
    const pairOnly = { ...host, grant: () => ({ state: 'active' as const, grant: grant({ scope: ['pair'] }) }) }
    expect(relayedClaim(RELAYED, 'direct', PINNED, pairOnly)).toEqual(refusedFor('scope'))
  })

  it('refuses a relayed request on a face that is not open to relays, off the pinned path, or from a CLI, telling the caller only relay-hop', () => {
    expect(relayedClaim(RELAYED, undefined, PINNED, host)).toEqual(refusedFor('not-open'))
    expect(relayedClaim({ ...RELAYED, rawHeaders: [...RELAYED.rawHeaders, 'X-A2A-Relay-Id', FIELDS.relayKeyId] }, 'direct', PINNED, host)).toEqual(refusedFor('input'))
    expect(relayedClaim(RELAYED, 'direct', undefined, host)).toEqual(refusedFor('unpinned'))
    const { verifiedVia: _online, ...online } = PINNED as Extract<OriginClaimVerdict, { ok: true }>
    expect(relayedClaim(RELAYED, 'direct', online, host)).toEqual(refusedFor('unpinned'))
    expect(relayedClaim(RELAYED, 'direct', { ...PINNED, cli: true } as OriginClaimVerdict, host)).toEqual(refusedFor('unpinned'))
    expect(relayedClaim(RELAYED, 'direct', PINNED, { ...host, grant: () => ({ state: 'none' }) })).toEqual(refusedFor('grant'))
  })

  it("answers with A's own refusal when A's claim fails on the pinned path, as on a direct request", () => {
    const failed: OriginClaimVerdict = { ok: false, reason: 'paired-bad-sig' }
    expect(relayedClaim(RELAYED, 'direct', failed, host)).toEqual({ verdict: failed })
  })
})
