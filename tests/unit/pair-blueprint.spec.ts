// @vitest-environment node
/** #838 Slice 2a, first piece: the paired blueprint object. Pure: it proves wholeness and consistency, never trust. */
import { generateKeyPairSync, sign as rawSign, type KeyObject } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { canvasOwnerFingerprint } from '../../src/canvas-id.ts'
import { encodePublicKey } from '../../src/card.ts'
import { BLUEPRINT_OPS_MAX } from '../../src/superagent/host/staffing.ts'
import { PAIR_TTL_MAX_MS, PAIR_WIRE_MAX, halfFor, signPairBlueprint, verifyPairBlueprint, type PairBlueprint, type PairOpInput, type SignedPairBlueprint } from '../../src/pair-blueprint.ts'

const NOW = 1_800_000_000_000
const make = (team: string) => { const { privateKey, publicKey } = generateKeyPairSync('ed25519'); const pub = encodePublicKey(publicKey); return { privateKey, pub, id: team + '@' + canvasOwnerFingerprint(pub) } }
const A = make('alpha'), B = make('beta')
const opsA: PairOpInput[] = [{ op: 'network.peer.add', params: { url: 'http://b.example:3081' } }, { op: 'network.audience.add', params: { url: 'http://a.alias.example:3081' } }]
const opsB: PairOpInput[] = [{ op: 'network.peer.add', params: { url: 'http://a.example:3081' } }]
const fields = (over: Partial<PairBlueprint> = {}): PairBlueprint => ({ v: 1, pairId: 'pair_0123456789abcdef', issuedAt: NOW, expires: NOW + 10 * 60_000, hosts: [{ id: A.id, publicKey: A.pub }, { id: B.id, publicKey: B.pub }], ops: [opsA, opsB], signer: 0, ...over })
const signed = (over: Partial<PairBlueprint> = {}, key: KeyObject = A.privateKey): SignedPairBlueprint => { const out = signPairBlueprint(fields(over), key); if (!('signature' in out)) throw new Error('sign refused: ' + JSON.stringify(out)); return out }
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const reason = (value: unknown, now = NOW + 1000) => { const out = verifyPairBlueprint(value, now); return out.ok ? 'ok' : out.reason }

describe('a signed pair', () => {
  it('verifies, from the object and from its JSON text, and signs from either host', () => {
    expect(reason(signed())).toBe('ok')
    expect(reason(JSON.stringify(signed()))).toBe('ok')
    expect(reason(signed({ signer: 1 }, B.privateKey))).toBe('ok')
  })

  it('a different order of the same fields is the same signature', () => {
    const s = signed()
    const reordered = { signature: s.signature, signer: s.signer, ops: s.ops.map(half => half.map(o => ({ params: o.params, op: o.op }))), hosts: s.hosts.map(h => ({ publicKey: h.publicKey, id: h.id })), expires: s.expires, issuedAt: s.issuedAt, pairId: s.pairId, v: s.v }
    expect(reason(reordered)).toBe('ok')
  })

  it('a change to any field after signing breaks the signature', () => {
    const base = signed()
    const edits: Array<[string, (b: any) => void]> = [
      ['an op url', b => { b.ops[0][0].params.url = 'http://evil.example:1' }],
      ['an op added', b => { b.ops[1].push({ op: 'network.peer.add', params: { url: 'http://x.example:1' } }) }],
      ['the halves swapped', b => { b.ops.reverse() }],
      ['pairId', b => { b.pairId = 'pair_ffffffffffffffff' }],
      ['expires later', b => { b.expires += 1000 }],
      ['issuedAt', b => { b.issuedAt += 1 }],
      ['signer flipped', b => { b.signer = 1 }],
    ]
    for (const [name, edit] of edits) { const b = clone(base); edit(b); expect(reason(b), name).toBe('signature') }
  })

  it('a signature made by someone else, or by the other host while the object names the first, does not verify', () => {
    const stranger = make('gamma')
    expect(signPairBlueprint(fields(), stranger.privateKey)).toMatchObject({ ok: false, reason: 'signer' })
    const forged = clone(signed()); forged.signature = (signed({ signer: 1 }, B.privateKey)).signature
    expect(reason(forged)).toBe('signature')
  })

  it('the same content signed WITHOUT the domain tag is not a pair: a signature made for another purpose cannot be replayed as one', () => {
    const s = signed()
    const sorted = (value: unknown): string => Array.isArray(value) ? '[' + value.map(sorted).join(',') + ']' : typeof value === 'object' && value !== null ? '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + sorted((value as Record<string, unknown>)[k])).join(',') + '}' : JSON.stringify(value)
    const { signature: _drop, v: _v, ...body } = s
    const untagged = rawSign(null, Buffer.from(sorted(body), 'utf8'), A.privateKey).toString('base64')
    expect(reason({ ...s, signature: untagged })).toBe('signature')
  })
})

describe('#1477 3b-5 §9 a pair proposed through a relay', () => {
  it('carries no operation when the reader says so, and only then: the blueprint itself never says it', () => {
    const empty = signPairBlueprint(fields({ ops: [[], []] }), A.privateKey, { emptyHalves: true })
    if (!('signature' in empty)) throw new Error(empty.detail)
    expect(verifyPairBlueprint(empty, NOW + 1000, { emptyHalves: true }).ok).toBe(true)
    expect(reason(empty)).toBe('ops')
    expect(signPairBlueprint(fields({ ops: [[], []] }), A.privateKey)).toMatchObject({ ok: false, reason: 'ops' })
    for (const ops of [[opsA, []], [[], opsB], [opsA, opsB], [[], {}]]) {
      expect(signPairBlueprint(fields({ ops: ops as never }), A.privateKey, { emptyHalves: true }), JSON.stringify(ops)).toMatchObject({ ok: false, reason: 'ops' })
    }
  })
})

describe('time', () => {
  it('expired, not yet valid, and too long a life are refused', () => {
    const s = signed()
    expect(reason(s, s.expires)).toBe('expired')
    expect(reason(s, s.expires + 1)).toBe('expired')
    expect(reason(s, NOW - 6 * 60_000)).toBe('not-yet')
    expect(reason(s, NOW - 4 * 60_000)).toBe('ok')
    expect(signPairBlueprint(fields({ expires: NOW + PAIR_TTL_MAX_MS + 1 }), A.privateKey)).toMatchObject({ ok: false, reason: 'ttl' })
    expect(signPairBlueprint(fields({ expires: NOW }), A.privateKey)).toMatchObject({ ok: false, reason: 'ttl' })
    expect(signed({ expires: NOW + PAIR_TTL_MAX_MS }).expires).toBe(NOW + PAIR_TTL_MAX_MS)
  })
})

describe('the two hosts', () => {
  it('an id that does not carry the fingerprint of its own key, a bad id, a non-ed25519 key, or one host twice are refused', () => {
    const wrongFp = fields({ hosts: [{ id: 'alpha@00000000', publicKey: A.pub }, { id: B.id, publicKey: B.pub }] })
    expect(signPairBlueprint(wrongFp, A.privateKey)).toMatchObject({ ok: false, reason: 'key' })
    expect(signPairBlueprint(fields({ hosts: [{ id: 'no-fingerprint', publicKey: A.pub }, { id: B.id, publicKey: B.pub }] }), A.privateKey)).toMatchObject({ ok: false, reason: 'host' })
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
    expect(signPairBlueprint(fields({ hosts: [{ id: 'alpha@' + canvasOwnerFingerprint(rsa), publicKey: rsa }, { id: B.id, publicKey: B.pub }] }), A.privateKey)).toMatchObject({ ok: false })
    expect(signPairBlueprint(fields({ hosts: [{ id: A.id, publicKey: A.pub }, { id: A.id, publicKey: A.pub }] }), A.privateKey)).toMatchObject({ ok: false, reason: 'host' })
  })

  it('only the operations a pair may carry, with credential-free URLs, one list per host, within the executor limit', () => {
    const bad: Array<[string, PairOpInput[]]> = [
      ['a network.set', [{ op: 'network.set' as never, params: { announce: 'true' } }]],
      ['a canvas op', [{ op: 'canvas.member.add' as never, params: { url: 'http://x.example:1' } }]],
      ['credentials in a url', [{ op: 'network.peer.add', params: { url: 'http://u:p@x.example:1' } }]],
      ['a url that is not http(s)', [{ op: 'network.peer.add', params: { url: 'ftp://x.example' } }]],
      ['an extra param', [{ op: 'network.peer.add', params: { url: 'http://x.example:1', extra: 'x' } }]],
      ['byPeer without a url', [{ op: 'network.originClaimByPeer.set', params: { peer: 'http://x.example:1' } }]],
      ['no operations', []],
      ['too many', Array.from({ length: BLUEPRINT_OPS_MAX + 1 }, (_, i) => ({ op: 'network.peer.add' as const, params: { url: 'http://h' + String(i) + '.example:1' } }))],
    ]
    for (const [name, half] of bad) expect(signPairBlueprint(fields({ ops: [half, opsB] }), A.privateKey), name).toMatchObject({ ok: false, reason: 'ops' })
    // an empty claim url removes the entry: allowed for byPeer.set
    expect(signed({ ops: [[{ op: 'network.originClaimByPeer.set', params: { peer: 'http://b.example:3081', url: '' } }], opsB] }).ops[0]).toHaveLength(1)
    expect(signed({ ops: [Array.from({ length: BLUEPRINT_OPS_MAX }, (_, i) => ({ op: 'network.peer.add' as const, params: { url: 'http://h' + String(i) + '.example:1' } })), opsB] }).ops[0]).toHaveLength(BLUEPRINT_OPS_MAX)
  })

  it('shapes it does not know, unknown fields, other versions, oversize text and junk never throw', () => {
    const s = signed()
    for (const junk of [null, undefined, 7, 'x', '{', [], {}, { ...s, v: 2 }, { ...s, extra: 1 }, { ...s, pairId: 'nope' }, { ...s, hosts: [s.hosts[0]] }, { ...s, ops: [[]] }, { ...s, signature: 5 }, { ...s, issuedAt: 'now' }]) expect(() => verifyPairBlueprint(junk, NOW)).not.toThrow()
    expect(reason({ ...s, v: 2 })).toBe('version')
    expect(reason({ ...s, extra: 1 })).toBe('malformed')
    expect(reason('x'.repeat(PAIR_WIRE_MAX + 1))).toBe('too-large')
    expect(reason('{')).toBe('malformed')
  })
})

describe('halfFor', () => {
  it('gives each host its own half and never the other host\'s operations', () => {
    const s = signed()
    const mine = halfFor(s, { id: A.id, publicKey: A.pub })
    const theirs = halfFor(s, { id: B.id })
    expect(mine).toMatchObject({ targetHost: A.id, ops: opsA, other: { id: B.id }, pairId: s.pairId, expires: s.expires })
    expect(theirs).toMatchObject({ targetHost: B.id, ops: opsB, other: { id: A.id } })
    expect(JSON.stringify((mine as { ops: unknown }).ops)).not.toContain('http://a.example:3081')
  })

  it('a host the pair does not name, or one whose key is not the one named, gets nothing', () => {
    const s = signed()
    expect(halfFor(s, { id: make('gamma').id })).toMatchObject({ ok: false, reason: 'own-host' })
    expect(halfFor(s, { id: A.id, publicKey: B.pub })).toMatchObject({ ok: false, reason: 'own-key' })
  })
})