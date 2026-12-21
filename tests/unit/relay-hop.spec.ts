// @vitest-environment node
/** #1477 3b-3b (L1 A, L3 A): the relay's proof for one hop — the frozen vectors of docs/design/1477-relay-hop.md §4, tampering, one hop. */
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  readRelayHop, relayHopCanonical, relayRequestCanonical, RELAY_GEN_HEADER, RELAY_GRANT_HEADER, RELAY_ID_HEADER, RELAY_SIG_HEADER, RELAY_TS_HEADER,
  signRelayHop, verifyRelayHop, type RelayRequest,
} from '../../src/relay-hop.ts'

// The frozen vectors (spec §4), computed from the spec with plain Node crypto: Ed25519 signatures are deterministic.
const SEED = '202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f'
const RELAY = createPrivateKey({ key: Buffer.from('302e020100300506032b657004220420' + SEED, 'hex'), format: 'der', type: 'pkcs8' })
const RELAY_PUBLIC = 'MCowBQYDK2VwAyEAKay64UG8yvCyLhqU000LxzYeUm0L/hLIl5S8kyKWbdc='
const B = 'https://host-b.example.invalid'
const BODY_SHA = 'caX50EubN9N7B6mvNLFkskAL8GJUM7OzVb-eWwhYveg'
const SIG2 = 'JqL6Xry3vbNeOdDtGi4rxxkuTekxB4XBQtJiGX7wxD5XQlhsOeBCi01paHZDlFYMbstLfrwoV/K33TXVk8yrBQ=='
const SIG3 = 'MJByNgXExnt/tsnE8Vt/+glY2qhuXmOewDBYiQt/rH962V070XTtKB7Y3dTK7jTeAJ2s7Fh0MugwKraNYxYpBg=='
/** A's request as the relay received it: A's end-to-end headers, and headers no signature covers. */
const REQUEST: RelayRequest = {
  method: 'POST',
  url: '/a2a/direct',
  rawHeaders: [
    'Host', 'relay.example.invalid', 'Content-Type', 'application/json', 'X-A2A-Caller', 'zone-a', 'X-A2A-Caller-Url', 'https://host-a.example.invalid',
    'X-A2A-Caller-Ts', '1766275200000', 'X-A2A-Caller-Aud', B, 'X-A2A-Caller-Sig2', SIG2, 'X-A2A-Body-Sha256', BODY_SHA, 'X-A2A-Caller-Sig3', SIG3,
    'X-API-Key', 'peer-key',
  ],
}
const REQUEST_CANONICAL = '["a2a-relay-request/1","https://host-b.example.invalid","POST","/a2a/direct","caX50EubN9N7B6mvNLFkskAL8GJUM7OzVb-eWwhYveg",["x-a2a-caller","zone-a"],["x-a2a-caller-aud","https://host-b.example.invalid"],["x-a2a-caller-sig2","JqL6Xry3vbNeOdDtGi4rxxkuTekxB4XBQtJiGX7wxD5XQlhsOeBCi01paHZDlFYMbstLfrwoV/K33TXVk8yrBQ=="],["x-a2a-caller-sig3","MJByNgXExnt/tsnE8Vt/+glY2qhuXmOewDBYiQt/rH962V070XTtKB7Y3dTK7jTeAJ2s7Fh0MugwKraNYxYpBg=="],["x-a2a-caller-ts","1766275200000"],["x-a2a-caller-url","https://host-a.example.invalid"]]'
const REQUEST_SHA = 'LDc0GASvhrvsHfC7zKzuEKJDYT3G4MszWACVmg5IAbk'
const HOP = { relayKeyId: 'pair_00000000000000b2', grantId: 'grant_00000000000000c3', generation: 3 }
const TS = 1766275201000
const HOP_CANONICAL = '["a2a-relay-hop/1","pair_00000000000000b2","https://host-b.example.invalid","LDc0GASvhrvsHfC7zKzuEKJDYT3G4MszWACVmg5IAbk","grant_00000000000000c3","3","1766275201000"]'
const SIG = 'gBjpP1A8Y/B1nNwD6zKUEf9HnZX0Uk+3Nv9yas5tA+VOnVBCOcVJJclnAiF/tN5DMLR94FDovG7Fu5PpawbUCg=='
const HOP_HEADERS = { [RELAY_ID_HEADER]: HOP.relayKeyId, [RELAY_GRANT_HEADER]: HOP.grantId, [RELAY_GEN_HEADER]: '3', [RELAY_TS_HEADER]: String(TS), [RELAY_SIG_HEADER]: SIG }
const WINDOW = 5 * 60_000

/** The request as B receives it: A's request as the relay received it, with the relay's headers added. */
const forwarded = (hop: Readonly<Record<string, string>> = HOP_HEADERS): RelayRequest => ({ ...REQUEST, rawHeaders: [...REQUEST.rawHeaders, ...Object.entries(hop).flat()] })
/** The raw headers with every header of this name set to a value, added when absent, or dropped when the value is undefined. */
function withHeader(raw: readonly string[], name: string, value: string | undefined): string[] {
  const out: string[] = []
  let found = false
  for (let i = 0; i + 1 < raw.length; i += 2) {
    if ((raw[i] ?? '').toLowerCase() !== name.toLowerCase()) { out.push(raw[i] ?? '', raw[i + 1] ?? ''); continue }
    found = true
    if (value !== undefined) out.push(raw[i] ?? '', value)
  }
  if (!found && value !== undefined) out.push(name, value)
  return out
}
const input = { ok: false, reason: 'input' }

describe('#1477 3b-3b the relay hop', () => {
  it('reproduces the frozen vectors: key, request text and digest, signed text and signature', () => {
    expect(createPublicKey(RELAY).export({ format: 'der', type: 'spki' }).toString('base64')).toBe(RELAY_PUBLIC)
    expect(relayRequestCanonical(REQUEST)).toBe(REQUEST_CANONICAL)
    expect(signRelayHop(HOP, REQUEST, RELAY, TS)).toEqual({ ok: true, headers: HOP_HEADERS })
    const read = readRelayHop(forwarded())
    expect(read).toEqual({ ok: true, signature: SIG, fields: { relayKeyId: HOP.relayKeyId, audience: B, requestSha256: REQUEST_SHA, grantId: HOP.grantId, generation: '3', ts: String(TS) } })
    if (!read.ok) return
    expect(relayHopCanonical(read.fields)).toBe(HOP_CANONICAL)
    expect(verifyRelayHop(read.fields, read.signature, RELAY_PUBLIC, TS)).toBe('ok')
  })

  it('digests every x-a2a-caller header by lower-case name in name order, the body digest, the method and the path, and nothing else', () => {
    const shuffled = [
      'X-API-KEY', 'another', 'x-a2a-caller-sig3', SIG3, 'x-a2a-caller-ts', '1766275200000', 'x-a2a-caller', 'zone-a', 'X-A2A-BODY-SHA256', BODY_SHA,
      'x-a2a-caller-url', 'https://host-a.example.invalid', 'x-a2a-caller-sig2', SIG2, 'X-A2A-CALLER-AUD', B,
    ]
    for (const request of [
      { ...REQUEST, rawHeaders: shuffled },
      { ...REQUEST, method: 'post' },
      { ...REQUEST, url: '/a2a/direct?trace=1' },
      { ...REQUEST, url: 'https://relay.example.invalid/a2a/direct' },
      { ...REQUEST, rawHeaders: withHeader(withHeader(REQUEST.rawHeaders, 'Host', 'elsewhere.example.invalid'), 'X-A2A-Guard', '{"hopBudget":3}') },
    ]) expect(relayRequestCanonical(request)).toBe(REQUEST_CANONICAL)
  })

  it('no longer verifies when anything the digest or the proof covers changes, or under another key', () => {
    const raw = forwarded().rawHeaders
    const changed: ReadonlyArray<readonly [string, RelayRequest]> = [
      ['a caller header', { ...REQUEST, rawHeaders: withHeader(raw, 'X-A2A-Caller-Ts', '1766275200001') }],
      ['an added caller header', { ...REQUEST, rawHeaders: withHeader(raw, 'X-A2A-Caller-KeyFp', '0123abcd') }],
      ['a dropped caller header', { ...REQUEST, rawHeaders: withHeader(raw, 'X-A2A-Caller-Sig2', undefined) }],
      ['the body digest', { ...REQUEST, rawHeaders: withHeader(raw, 'X-A2A-Body-Sha256', BODY_SHA.slice(0, -1) + 'A') }],
      ['a dropped body digest', { ...REQUEST, rawHeaders: withHeader(raw, 'X-A2A-Body-Sha256', undefined) }],
      ['the path', { ...REQUEST, url: '/a2a/canvas-op', rawHeaders: raw }],
      ['the method', { ...REQUEST, method: 'PUT', rawHeaders: raw }],
      ['the audience', { ...REQUEST, rawHeaders: withHeader(raw, 'X-A2A-Caller-Aud', 'https://host-c.example.invalid') }],
      ['the relay pairing', { ...REQUEST, rawHeaders: withHeader(raw, RELAY_ID_HEADER, 'pair_00000000000000b3') }],
      ['the grant', { ...REQUEST, rawHeaders: withHeader(raw, RELAY_GRANT_HEADER, 'grant_00000000000000c4') }],
      ['the generation', { ...REQUEST, rawHeaders: withHeader(raw, RELAY_GEN_HEADER, '4') }],
      ['the time', { ...REQUEST, rawHeaders: withHeader(raw, RELAY_TS_HEADER, String(TS + 1)) }],
    ]
    for (const [what, request] of changed) {
      const read = readRelayHop(request)
      expect(read.ok, what).toBe(true)
      if (read.ok) expect(verifyRelayHop(read.fields, read.signature, RELAY_PUBLIC, TS), what).toBe('bad-sig')
    }
    const other = generateKeyPairSync('ed25519')
    const read = readRelayHop(forwarded())
    if (!read.ok) throw new Error(read.reason)
    expect(verifyRelayHop(read.fields, read.signature, other.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'), TS)).toBe('bad-sig')
    const byOther = signRelayHop(HOP, REQUEST, other.privateKey, TS)
    if (!byOther.ok) throw new Error(byOther.reason)
    const readOther = readRelayHop(forwarded(byOther.headers))
    if (!readOther.ok) throw new Error(readOther.reason)
    expect(verifyRelayHop(readOther.fields, readOther.signature, RELAY_PUBLIC, TS)).toBe('bad-sig')
  })

  it('carries one hop: the relay signs no request that already carries a relay header, and B reads the five headers once each and no other', () => {
    for (const name of ['X-A2A-Relay-Id', 'X-A2A-Relay-Grant', 'X-A2A-Relay-Gen', 'X-A2A-Relay-Ts', 'X-A2A-Relay-Sig', 'x-a2a-relay-via', 'X-A2A-Relay']) {
      expect(signRelayHop(HOP, { ...REQUEST, rawHeaders: withHeader(REQUEST.rawHeaders, name, 'x') }, RELAY, TS), name).toEqual(input)
    }
    expect(signRelayHop(HOP, forwarded(), RELAY, TS)).toEqual(input)
    expect(signRelayHop(HOP, { ...REQUEST, rawHeaders: [...REQUEST.rawHeaders, 'x-a2a-caller-ts', '1766275200000'] }, RELAY, TS)).toEqual(input)
    expect(readRelayHop(REQUEST)).toEqual({ ok: false, reason: 'none' })
    expect(readRelayHop({ ...REQUEST, rawHeaders: [...REQUEST.rawHeaders, 'X-A2A-Relay', '1'] })).toEqual(input)
    const raw = forwarded().rawHeaders
    const refused: ReadonlyArray<readonly [string, readonly string[]]> = [
      ['a second relay id, even the same one', [...raw, 'X-A2A-Relay-Id', HOP.relayKeyId]],
      ['a second proof', [...raw, ...Object.entries(HOP_HEADERS).flat()]],
      ['a relay header the proof does not cover', [...raw, 'X-A2A-Relay-Hops', '1']],
      ['a bare relay header', [...raw, 'X-A2A-Relay', '1']],
      ['a caller header twice', [...raw, 'x-a2a-caller-ts', '1766275200000']],
      ['the body digest twice', [...raw, 'X-A2A-Body-Sha256', BODY_SHA]],
      ...Object.keys(HOP_HEADERS).map(name => [`no ${name}`, withHeader(raw, name, undefined)] as const),
    ]
    for (const [what, rawHeaders] of refused) expect(readRelayHop({ ...REQUEST, rawHeaders }), what).toEqual(input)
  })

  it('reads only well-formed values, signs only a well-formed hop, and holds the time to the OriginClaim window', () => {
    const raw = forwarded().rawHeaders
    const bad: ReadonlyArray<readonly [string, string | undefined]> = [
      [RELAY_GEN_HEADER, '0'], [RELAY_GEN_HEADER, '03'], [RELAY_GEN_HEADER, '9007199254740992'], [RELAY_GEN_HEADER, '-1'], [RELAY_GEN_HEADER, '1.5'],
      [RELAY_TS_HEADER, '0'], [RELAY_TS_HEADER, '01766275201000'], [RELAY_TS_HEADER, ''],
      [RELAY_ID_HEADER, 'pair_00000000000000B2'], [RELAY_GRANT_HEADER, 'grant_0000000000000c3'], [RELAY_SIG_HEADER, SIG.slice(4)],
      ['X-A2A-Caller-Aud', 'not an origin'], ['X-A2A-Caller-Aud', undefined],
    ]
    for (const [name, value] of bad) expect(readRelayHop({ ...REQUEST, rawHeaders: withHeader(raw, name, value) }), `${name}: ${String(value)}`).toEqual(input)
    const max = readRelayHop({ ...REQUEST, rawHeaders: withHeader(raw, RELAY_GEN_HEADER, '9007199254740991') })
    expect(max.ok ? max.fields.generation : max.reason).toBe('9007199254740991')
    for (const hop of [{ ...HOP, generation: 0 }, { ...HOP, generation: 1.5 }, { ...HOP, generation: 2 ** 53 }, { ...HOP, relayKeyId: 'pair_1' }, { ...HOP, grantId: 'grant_1' }]) {
      expect(signRelayHop(hop, REQUEST, RELAY, TS), JSON.stringify(hop)).toEqual(input)
    }
    for (const now of [0, Number.NaN, 1.5]) expect(signRelayHop(HOP, REQUEST, RELAY, now), String(now)).toEqual(input)
    // A URL whose host cannot be read has no path to digest.
    expect(signRelayHop(HOP, { ...REQUEST, url: 'http://[::1/a2a/direct' }, RELAY, TS)).toEqual(input)
    expect(signRelayHop(HOP, { ...REQUEST, method: '' }, RELAY, TS)).toEqual(input)
    expect(signRelayHop(HOP, { ...REQUEST, rawHeaders: withHeader(REQUEST.rawHeaders, 'X-A2A-Caller-Aud', undefined) }, RELAY, TS)).toEqual(input)
    const read = readRelayHop(forwarded())
    if (!read.ok) throw new Error(read.reason)
    for (const now of [TS - WINDOW, TS + WINDOW]) expect(verifyRelayHop(read.fields, read.signature, RELAY_PUBLIC, now)).toBe('ok')
    for (const now of [TS - WINDOW - 1, TS + WINDOW + 1]) expect(verifyRelayHop(read.fields, read.signature, RELAY_PUBLIC, now)).toBe('stale')
    // A time that is not a number is outside the window, never inside it.
    for (const now of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) expect(verifyRelayHop(read.fields, read.signature, RELAY_PUBLIC, now)).toBe('stale')
    expect(verifyRelayHop({ ...read.fields, ts: 'x' }, read.signature, RELAY_PUBLIC, TS)).toBe('stale')
  })
})
