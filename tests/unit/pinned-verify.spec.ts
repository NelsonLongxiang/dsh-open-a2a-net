/**
 * #1477 Slice 3b-1b — the pinned-key verifier (src/pinned-verify.ts), against C-min §3.1–§3.3.
 * Rulings: O1, O2, O4, O5 A (#1477 comment 7856696953); L7 A, L8 A (comment 7872545050).
 *
 * Signatures are real: `signOriginClaim` makes them, so a valid Sig2 or Sig3 verifies under the key that
 * signed it. Where a single active row matters, the book is a real `paired-peers.json` read by
 * `PairedTrust`; the table of the book's other answers uses a stand-in that answers what the case chooses.
 */
import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { encodePublicKey } from '../../src/card.ts'
import { signOriginClaim } from '../../src/origin-claim.ts'
import { hostKeyFingerprint } from '../../src/pair-intake.ts'
import { PairedPeers } from '../../src/paired-peers.ts'
import { PairedTrust, type PairedTrustCaller, type PairedTrustLookup, type PairedTrustReader, type PairedTrustRefusal } from '../../src/paired-trust.ts'
import {
  PinnedKeyVerifier, pinnedClaim, pinnedGoesOnline, warmCardFor, type PinnedClaimDeps, type PinnedCounterSink, type PinnedSwitch, type PinnedVerifyInput,
} from '../../src/pinned-verify.ts'
import type { CardCacheEntry } from '../../src/runtime.ts'
import type { A2aPeerCard } from '../../src/types.ts'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const AT = Date.parse('2026-12-19T00:00:00.000Z')
const SKEW = 5 * 60_000
const SELF = 'https://self.example.invalid'
const PEER = 'https://peer.example.invalid'
const PAIR_ID = 'pair_0000000000000001'

/** One ed25519 identity: the private key that signs and the base64 key a card or a pairing pins. */
function identity() {
  const pair = generateKeyPairSync('ed25519')
  return { privateKey: pair.privateKey as KeyObject, publicKey: encodePublicKey(pair.publicKey) }
}

/** A switch the test flips by hand, counting how often it is read. */
function manualSwitch(initial: PinnedSwitch) {
  let state = initial
  let reads = 0
  return { source: { read: () => { reads += 1; return state } }, flip: (next: PinnedSwitch) => { state = next }, reads: () => reads }
}

/** A counter sink that records each call, so a case can say which counter moved. */
function recordingCounters() {
  const calls: string[] = []
  const sink: PinnedCounterSink = {
    verified: () => { calls.push('verified') },
    keyConflict: () => { calls.push('keyConflict') },
    revokedRefused: () => { calls.push('revokedRefused') },
  }
  return { sink, calls }
}

/** A real book holding one pairing with PEER at `key`. Confirmed by the owner (addresses and review) unless `reviewed` is false. */
function pairedBook(key: { publicKey: string }, reviewed = true) {
  const dir = mkdtempSync(join(tmpdir(), 'pinned-verify-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'a2a'), { recursive: true })
  const path = join(dir, 'a2a', 'paired-peers.json')
  const peers = new PairedPeers(path, () => AT)
  const added = peers.add({
    id: PAIR_ID, name: 'peer', baseUrl: PEER, team: 'peer', publicKey: key.publicKey, audiences: [PEER], verifiedCallerUrls: [PEER],
    ...(reviewed ? { review: { by: 'browser-owner', at: '2026-12-19T00:00:00.000Z', basis: 'pairing-confirmation' } as const } : {}),
  })
  expect(added.ok).toBe(true)
  return { peers, trust: new PairedTrust(path) }
}

/** A stand-in book that answers what the case chooses and records what it was asked. */
function bookWith(answer: PairedTrustLookup | ((caller: PairedTrustCaller) => PairedTrustLookup)) {
  const seen: PairedTrustCaller[] = []
  const trust: PairedTrustReader = {
    lookupForPinnedKey: caller => { seen.push(caller); return typeof answer === 'function' ? answer(caller) : answer },
  }
  return { trust, seen }
}

/** What a request from PEER states, signed for real by `key`: Sig2, and Sig3 when a body is sent. */
function request(key: { privateKey: KeyObject }, body?: Uint8Array, over: Partial<PinnedVerifyInput> = {}): PinnedVerifyInput {
  const method = body === undefined ? 'GET' : 'POST'
  const headers = signOriginClaim(
    { url: SELF + '/a2a/direct', method, ...(body !== undefined ? { body } : {}) },
    { caller: 'peer', callerUrl: PEER, privateKey: key.privateKey, unbound: false, now: AT },
  )
  return {
    caller: 'peer', callerUrl: PEER, ts: AT, audience: headers['X-A2A-Caller-Aud'] ?? '', method, path: '/a2a/direct',
    sig2: headers['X-A2A-Caller-Sig2'],
    ...(body !== undefined ? { sig3: headers['X-A2A-Caller-Sig3'], bodySha256: headers['X-A2A-Body-Sha256'], rawBody: body } : {}),
    audiences: [SELF], now: AT, ...over,
  }
}

/** The request with some stated fields left out, as a sender that never sent them. */
function without(input: PinnedVerifyInput, ...keys: ReadonlyArray<keyof PinnedVerifyInput>): PinnedVerifyInput {
  const copy: Record<string, unknown> = { ...input }
  for (const key of keys) delete copy[key]
  return copy as unknown as PinnedVerifyInput
}

const BODY = new TextEncoder().encode('{"kind":"message"}')

describe('#1477 3b-1b pinned verification — O5 A and L8 A: the switch', () => {
  it('with the switch off the request goes online and the book is not consulted', () => {
    const key = identity()
    const { sink, calls } = recordingCounters()
    const { trust, seen } = bookWith({ state: 'none' })
    const verdict = new PinnedKeyVerifier(manualSwitch('off').source, sink).verify(request(key), trust)
    expect(verdict).toEqual({ ok: false, reason: 'not-enabled' })
    expect(pinnedGoesOnline(verdict)).toBe(true)
    expect(seen).toEqual([])
    expect(calls).toEqual([])
  })

  it('turning the switch on opens the path and turning it off closes it again, on the same verifier', () => {
    const key = identity()
    const { trust } = pairedBook(key)
    const flag = manualSwitch('off')
    const verifier = new PinnedKeyVerifier(flag.source, recordingCounters().sink)
    expect(verifier.verify(request(key), trust)).toEqual({ ok: false, reason: 'not-enabled' })
    flag.flip('on')
    expect(verifier.verify(request(key), trust).ok).toBe(true)
    flag.flip('off')
    expect(verifier.verify(request(key), trust)).toEqual({ ok: false, reason: 'not-enabled' })
  })

  it('L8 A: the switch is read once per request, when it arrives', () => {
    const key = identity()
    const { trust } = pairedBook(key)
    const on = manualSwitch('on')
    new PinnedKeyVerifier(on.source, recordingCounters().sink).verify(request(key, BODY), trust)
    expect(on.reads()).toBe(1)
    const off = manualSwitch('off')
    new PinnedKeyVerifier(off.source, recordingCounters().sink).verify(request(key), trust)
    expect(off.reads()).toBe(1)
  })

  it('L8 A: a flip while a request is being verified leaves its verdict as it was at arrival; the next request goes online', () => {
    const key = identity()
    const { trust: real } = pairedBook(key)
    const flag = manualSwitch('on')
    const { trust } = bookWith(caller => { flag.flip('off'); return real.lookupForPinnedKey(caller) })
    const { sink, calls } = recordingCounters()
    const verifier = new PinnedKeyVerifier(flag.source, sink)
    expect(verifier.verify(request(key), trust)).toMatchObject({ ok: true, pairId: PAIR_ID })
    expect(verifier.verify(request(key), trust)).toEqual({ ok: false, reason: 'not-enabled' })
    expect(calls).toEqual(['verified'])
  })
})

describe('#1477 3b-1b pinned verification — O1 A: Sig3 for a body, Sig2 without, v1 never', () => {
  it('a bodyless request with a valid Sig2 verifies under the pinned key, and only the pinned counter moves', () => {
    const key = identity()
    const { trust } = pairedBook(key)
    const { sink, calls } = recordingCounters()
    expect(new PinnedKeyVerifier(manualSwitch('on').source, sink).verify(request(key), trust))
      .toEqual({ ok: true, caller: 'peer', callerUrl: PEER, bodyBound: false, pairId: PAIR_ID, publicKey: key.publicKey })
    expect(calls).toEqual(['verified'])
  })

  it('a request with a body and a valid Sig3 verifies and is bodyBound', () => {
    const key = identity()
    const { trust } = pairedBook(key)
    expect(new PinnedKeyVerifier(manualSwitch('on').source, recordingCounters().sink).verify(request(key, BODY), trust))
      .toEqual({ ok: true, caller: 'peer', callerUrl: PEER, bodyBound: true, pairId: PAIR_ID, publicKey: key.publicKey })
  })

  it('Sig3 over an empty body binds it too', () => {
    const key = identity()
    const { trust } = pairedBook(key)
    expect(new PinnedKeyVerifier(manualSwitch('on').source, recordingCounters().sink).verify(request(key, new Uint8Array(0)), trust))
      .toMatchObject({ ok: true, bodyBound: true })
  })

  it('no body bytes and no Sig3 is verified on Sig2 and is not bodyBound, as on the online path (downstream gates read bodyBound)', () => {
    const key = identity()
    const { trust } = pairedBook(key)
    expect(new PinnedKeyVerifier(manualSwitch('on').source, recordingCounters().sink).verify({ ...request(key), rawBody: new Uint8Array(0) }, trust))
      .toMatchObject({ ok: true, bodyBound: false })
  })

  it('a body with only Sig2 is refused paired-sig-version: no downgrade', () => {
    const key = identity()
    const { trust } = pairedBook(key)
    const { sink, calls } = recordingCounters()
    expect(new PinnedKeyVerifier(manualSwitch('on').source, sink).verify(without(request(key, BODY), 'sig3', 'bodySha256'), trust))
      .toEqual({ ok: false, reason: 'paired-sig-version' })
    expect(calls).toEqual([])
  })

  it('a request with no bound form, as a v1-only sender sends it, is refused paired-sig-version', () => {
    const key = identity()
    const { trust } = pairedBook(key)
    expect(new PinnedKeyVerifier(manualSwitch('on').source, recordingCounters().sink).verify(without(request(key), 'sig2'), trust))
      .toEqual({ ok: false, reason: 'paired-sig-version' })
    expect(new PinnedKeyVerifier(manualSwitch('on').source, recordingCounters().sink).verify(request(key, undefined, { sig2: '' }), trust))
      .toEqual({ ok: false, reason: 'paired-sig-version' })
  })

  it('Sig3 over other bytes, with a malformed digest or with no bytes is refused body-mismatch', () => {
    const key = identity()
    const { trust } = pairedBook(key)
    const verifier = new PinnedKeyVerifier(manualSwitch('on').source, recordingCounters().sink)
    expect(verifier.verify(request(key, BODY, { rawBody: new TextEncoder().encode('{"kind":"other"}') }), trust)).toEqual({ ok: false, reason: 'body-mismatch' })
    expect(verifier.verify(request(key, BODY, { bodySha256: 'not-a-digest' }), trust)).toEqual({ ok: false, reason: 'body-mismatch' })
    expect(verifier.verify(without(request(key, BODY), 'rawBody'), trust)).toEqual({ ok: false, reason: 'body-mismatch' })
  })

  it('a signature under another key is refused paired-bad-sig and nothing is counted', () => {
    const key = identity()
    const { trust } = pairedBook(key)
    const { sink, calls } = recordingCounters()
    const verifier = new PinnedKeyVerifier(manualSwitch('on').source, sink)
    expect(verifier.verify(request(identity()), trust)).toEqual({ ok: false, reason: 'paired-bad-sig' })
    expect(verifier.verify(request(identity(), BODY), trust)).toEqual({ ok: false, reason: 'paired-bad-sig' })
    expect(calls).toEqual([])
  })

  it('a signature over another path is refused paired-bad-sig', () => {
    const key = identity()
    const { trust } = pairedBook(key)
    expect(new PinnedKeyVerifier(manualSwitch('on').source, recordingCounters().sink).verify(request(key, undefined, { path: '/a2a/other' }), trust))
      .toEqual({ ok: false, reason: 'paired-bad-sig' })
  })

  it('a timestamp outside ±5 minutes is refused bad-ts; the edge itself verifies', () => {
    const key = identity()
    const { trust } = pairedBook(key)
    const verifier = new PinnedKeyVerifier(manualSwitch('on').source, recordingCounters().sink)
    expect(verifier.verify(request(key, undefined, { now: AT + SKEW + 1 }), trust)).toEqual({ ok: false, reason: 'bad-ts' })
    expect(verifier.verify(request(key, undefined, { now: AT - SKEW - 1 }), trust)).toEqual({ ok: false, reason: 'bad-ts' })
    expect(verifier.verify(request(key, undefined, { ts: Number.NaN }), trust)).toEqual({ ok: false, reason: 'bad-ts' })
    expect(verifier.verify(request(key, undefined, { now: AT + SKEW }), trust).ok).toBe(true)
  })

  it('an audience that is not this host is refused wrong-audience', () => {
    const key = identity()
    const { trust } = pairedBook(key)
    const verifier = new PinnedKeyVerifier(manualSwitch('on').source, recordingCounters().sink)
    expect(verifier.verify(request(key, undefined, { audiences: ['https://other.example.invalid'] }), trust)).toEqual({ ok: false, reason: 'wrong-audience' })
    expect(verifier.verify(request(key, undefined, { audience: '', audiences: [''] }), trust)).toEqual({ ok: false, reason: 'wrong-audience' })
  })

  it('a caller that is not a team name is refused bad-caller-shape', () => {
    const key = identity()
    const row = pairedBook(key).trust.lookupForPinnedKey({ team: 'peer', callerUrl: PEER })
    const { trust } = bookWith(row)
    expect(new PinnedKeyVerifier(manualSwitch('on').source, recordingCounters().sink).verify(request(key, undefined, { caller: 'pe er' }), trust))
      .toEqual({ ok: false, reason: 'bad-caller-shape' })
  })
})

describe('#1477 3b-1b pinned verification — O2 A: the locator selects, it never verifies', () => {
  it('the book is asked with what the request states, locator included', () => {
    const keyFp = 'ab'.repeat(32)
    const { trust, seen } = bookWith({ state: 'none' })
    new PinnedKeyVerifier(manualSwitch('on').source, recordingCounters().sink).verify(request(identity(), undefined, { keyFp }), trust)
    expect(seen).toEqual([{ team: 'peer', callerUrl: PEER, keyFp }])
  })

  it('a locator naming the pinned key verifies; one naming another key is refused paired-bad-sig', () => {
    const key = identity()
    const { trust } = pairedBook(key)
    const verifier = new PinnedKeyVerifier(manualSwitch('on').source, recordingCounters().sink)
    expect(verifier.verify(request(key, undefined, { keyFp: hostKeyFingerprint(key.publicKey) }), trust).ok).toBe(true)
    expect(verifier.verify(request(key, undefined, { keyFp: hostKeyFingerprint(identity().publicKey) }), trust)).toEqual({ ok: false, reason: 'paired-bad-sig' })
  })
})

describe('#1477 3b-1b pinned verification — O4 A: a key conflict refuses and counts', () => {
  it('a valid cached card with another key is refused paired-key-conflict, even under a valid signature', () => {
    const key = identity()
    const { trust } = pairedBook(key)
    const { sink, calls } = recordingCounters()
    expect(new PinnedKeyVerifier(manualSwitch('on').source, sink).verify(request(key, BODY, { cachedCardKey: identity().publicKey }), trust))
      .toEqual({ ok: false, reason: 'paired-key-conflict' })
    expect(calls).toEqual(['keyConflict'])
  })

  it('a peer that changed its key, signing with the new key while its new card is cached, is refused paired-key-conflict and counted', () => {
    const pinned = identity()
    const rotated = identity()
    const { trust } = pairedBook(pinned)
    const { sink, calls } = recordingCounters()
    expect(new PinnedKeyVerifier(manualSwitch('on').source, sink).verify(request(rotated, BODY, { cachedCardKey: rotated.publicKey }), trust))
      .toEqual({ ok: false, reason: 'paired-key-conflict' })
    expect(calls).toEqual(['keyConflict'])
  })

  it('a cached card with the pinned key verifies', () => {
    const key = identity()
    const { trust } = pairedBook(key)
    const { sink, calls } = recordingCounters()
    expect(new PinnedKeyVerifier(manualSwitch('on').source, sink).verify(request(key, BODY, { cachedCardKey: key.publicKey }), trust).ok).toBe(true)
    expect(calls).toEqual(['verified'])
  })
})

describe('#1477 3b-1b pinned verification — what the book answers', () => {
  const answers: ReadonlyArray<readonly [PairedTrustRefusal, string, readonly string[]]> = [
    ['unreadable', 'paired-store-unreadable', []],
    ['none', 'not-paired', []],
    ['revoked', 'paired-revoked', ['revokedRefused']],
    ['ambiguous', 'paired-ambiguous', []],
    ['url-not-allowed', 'paired-url-not-allowed', []],
    ['key-fp-mismatch', 'paired-bad-sig', []],
    ['unreviewed', 'paired-unreviewed', []],
  ]
  it.each(answers)('book %s → %s, under a valid signature', (state, reason, counted) => {
    const { sink, calls } = recordingCounters()
    const verdict = new PinnedKeyVerifier(manualSwitch('on').source, sink).verify(request(identity()), bookWith({ state }).trust)
    expect(verdict).toEqual({ ok: false, reason })
    expect(pinnedGoesOnline(verdict)).toBe(state === 'none')
    expect(calls).toEqual(counted)
  })

  it('an unpaired caller goes online: for it the pinned path changes nothing', () => {
    const { trust } = pairedBook(identity())
    const stranger = identity()
    const headers = signOriginClaim({ url: SELF + '/a2a/direct', method: 'GET' }, { caller: 'stranger', callerUrl: 'https://stranger.example.invalid', privateKey: stranger.privateKey, unbound: false, now: AT })
    const input: PinnedVerifyInput = {
      caller: 'stranger', callerUrl: 'https://stranger.example.invalid', ts: AT, audience: SELF, method: 'GET', path: '/a2a/direct',
      sig2: headers['X-A2A-Caller-Sig2'], audiences: [SELF], now: AT,
    }
    const { sink, calls } = recordingCounters()
    const verdict = new PinnedKeyVerifier(manualSwitch('on').source, sink).verify(input, trust)
    expect(verdict).toEqual({ ok: false, reason: 'not-paired' })
    expect(pinnedGoesOnline(verdict)).toBe(true)
    expect(calls).toEqual([])
  })

  it('L7 A: a pairing without the owner\'s review is refused paired-unreviewed until the owner reviews it', () => {
    const key = identity()
    const { peers, trust } = pairedBook(key, false)
    const verifier = new PinnedKeyVerifier(manualSwitch('on').source, recordingCounters().sink)
    expect(verifier.verify(request(key), trust)).toEqual({ ok: false, reason: 'paired-unreviewed' })
    expect(peers.review(PAIR_ID, { fingerprint: hostKeyFingerprint(key.publicKey) ?? '', verifiedCallerUrls: [PEER], basis: 'peer-host-ui' }).ok).toBe(true)
    expect(verifier.verify(request(key), trust)).toMatchObject({ ok: true, pairId: PAIR_ID })
  })

  it('a revoked pairing is refused paired-revoked and counted, even under a valid signature', () => {
    const key = identity()
    const { peers, trust } = pairedBook(key)
    expect(peers.revoke(PAIR_ID).ok).toBe(true)
    const { sink, calls } = recordingCounters()
    expect(new PinnedKeyVerifier(manualSwitch('on').source, sink).verify(request(key), trust)).toEqual({ ok: false, reason: 'paired-revoked' })
    expect(calls).toEqual(['revokedRefused'])
  })
})

/** An inbound request as the host's wrapper sees it: lower-case headers and no socket, so only the configured audiences count. */
function inbound(headers: Record<string, string>, method = 'GET'): IncomingMessage {
  return { headers: Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value])), method, url: '/a2a/direct' } as unknown as IncomingMessage
}

/** A request from PEER as today's senders sign it: the bound form, with the v1 signature beside it. */
function signedInbound(key: { privateKey: KeyObject }, body?: Uint8Array): IncomingMessage {
  const method = body === undefined ? 'GET' : 'POST'
  return inbound(signOriginClaim(
    { url: SELF + '/a2a/direct', method, ...(body !== undefined ? { body } : {}) },
    { caller: 'peer', callerUrl: PEER, privateKey: key.privateKey, unbound: true, now: AT },
  ), method)
}

/** One card-cache entry for PEER's team, read at `at`. */
const cached = (card: Partial<A2aPeerCard> & { publicKey: string }, at = AT): CardCacheEntry =>
  ({ at, card: { name: 'peer', team: 'peer', session: 's', capabilities: {}, expiresAt: AT + 3_600_000, signature: 'signed', ...card } })

function claimDeps(trust: PairedTrustReader, over: Partial<PinnedClaimDeps> = {}): PinnedClaimDeps {
  return {
    verifier: new PinnedKeyVerifier(manualSwitch('on').source, recordingCounters().sink), trust,
    cardCache: new Map(), cardCacheTtlMs: 60_000, audiences: [SELF], loopbackArrival: true, now: AT, ...over,
  }
}

describe('#1477 3b-1b-ii the host request path (pinnedClaim)', () => {
  it('a verified request has the online verdict shape, marked paired-pin, with an unsigned identity card when no warm card holds the key', () => {
    const key = identity()
    const { trust } = pairedBook(key)
    const verdict = pinnedClaim(signedInbound(key, BODY), claimDeps(trust, { rawBody: BODY }))
    expect(verdict).toMatchObject({ ok: true, caller: 'peer', callerUrl: PEER, bound: true, bodyBound: true, verifiedVia: 'paired-pin', pairId: PAIR_ID })
    expect(verdict?.ok === true ? verdict.card : undefined).toMatchObject({ team: 'peer', publicKey: key.publicKey, signature: '' })
  })

  it('no envelope, or a CLI deposited here, goes online and the book is not asked', () => {
    const { trust, seen } = bookWith({ state: 'unreadable' })
    expect(pinnedClaim(inbound({}), claimDeps(trust))).toBeUndefined()
    expect(pinnedClaim(signedInbound(identity()), claimDeps(trust, { cliDeposited: url => url === PEER }))).toBeUndefined()
    expect(seen).toEqual([])
  })

  it('the switch off and an unpaired caller go online; every refusal stays a refusal', () => {
    const key = identity()
    const { trust } = pairedBook(key)
    expect(pinnedClaim(signedInbound(key), claimDeps(trust, { verifier: new PinnedKeyVerifier(manualSwitch('off').source, recordingCounters().sink) }))).toBeUndefined()
    expect(pinnedClaim(signedInbound(key), claimDeps(bookWith({ state: 'none' }).trust))).toBeUndefined()
    expect(pinnedClaim(signedInbound(identity()), claimDeps(trust))).toEqual({ ok: false, reason: 'paired-bad-sig' })
    expect(pinnedClaim(signedInbound(key), claimDeps(bookWith({ state: 'unreadable' }).trust))).toEqual({ ok: false, reason: 'paired-store-unreadable' })
  })

  it('O4 A: a warm card for the address, spelled with a trailing slash or not, is checked against the pinned key and used when it holds it', () => {
    const key = identity()
    const { trust } = pairedBook(key)
    expect(pinnedClaim(signedInbound(key), claimDeps(trust, { cardCache: new Map([[PEER + '/', cached({ publicKey: identity().publicKey })]]) })))
      .toEqual({ ok: false, reason: 'paired-key-conflict' })
    const same = cached({ publicKey: key.publicKey, peers: ['https://self.example.invalid'] })
    const verdict = pinnedClaim(signedInbound(key), claimDeps(trust, { cardCache: new Map([[PEER, same]]) }))
    expect(verdict?.ok === true ? verdict.card : undefined).toBe(same.card)
    const renamed = pinnedClaim(signedInbound(key), claimDeps(trust, { cardCache: new Map([[PEER, cached({ publicKey: key.publicKey, team: 'renamed' })]]) }))
    expect(renamed?.ok === true ? renamed.card : undefined).toMatchObject({ team: 'peer', signature: '' })
  })

  it('warmCardFor takes the newest card inside the cache window that has not expired, at the same address only', () => {
    const older = identity().publicKey
    const newer = identity().publicKey
    const cache = new Map<string, CardCacheEntry>([
      [PEER, cached({ publicKey: older }, AT - 10)],
      [PEER + '/', cached({ publicKey: newer }, AT - 5)],
      ['https://other.example.invalid', cached({ publicKey: identity().publicKey }, AT)],
    ])
    expect(warmCardFor(cache, PEER, AT, 60_000)?.publicKey).toBe(newer)
    expect(warmCardFor(new Map([[PEER, cached({ publicKey: older }, AT - 60_000)]]), PEER, AT, 60_000)).toBeUndefined()
    expect(warmCardFor(new Map([[PEER, cached({ publicKey: older, expiresAt: AT })]]), PEER, AT, 60_000)).toBeUndefined()
    expect(warmCardFor(new Map([[PEER, { at: AT, card: undefined }]]), PEER, AT, 60_000)).toBeUndefined()
    expect(warmCardFor(cache, 'https://peer.example.invalid/mounted', AT, 60_000)).toBeUndefined()
  })
})
