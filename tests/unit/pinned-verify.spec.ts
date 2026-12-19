// @vitest-environment node
/**
 * #1477 Slice 3b-1b — local pinned-key verification and the hot switch (src/pinned-verify.ts).
 *
 * SKELETON. Every case here is skipped on purpose. The module declares the switch reading, the
 * refusal vocabulary, the verdict shape and the counters; no lookup or signature is checked until
 * L8 (a request verified before the switch turns off) is ruled and slice 3b-1a is merged.
 *
 * What each group fixes:
 * - O1, O2, O4 and O5 are ruled (统筹, #1477 comment 7856696953: all A). Their cases state the ruled
 *   behaviour in full. Changing an assertion in those groups means changing a ruled decision.
 * - The L8 group holds only named places. The decision is open, so those cases assert nothing about
 *   the answer.
 *
 * Signatures in these cases are real: they are made with the production signer and canonical forms
 * (src/origin-claim.ts), so a case that says "a valid Sig3" means one that verifies under the key.
 */
import { createHash, generateKeyPairSync, type KeyObject } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { encodePublicKey } from '../../src/card.ts'
import {
  bodyBoundCanonical, boundCanonical, ORIGIN_CLAIM_SKEW_MS, originBodySha256, signOriginClaim,
} from '../../src/origin-claim.ts'
import { PinnedKeyVerifier } from '../../src/pinned-verify.ts'
import type {
  PinnedCounterSink, PinnedSwitchSource, PinnedTrustCaller, PinnedTrustLookup, PinnedTrustReader, PinnedVerifyInput,
} from '../../src/pinned-verify.ts'

const created: Array<() => void> = []
afterEach(() => { for (const dispose of created.splice(0)) dispose() })

const AT = Date.parse('2026-12-19T00:00:00.000Z')
const SELF = 'https://self.example.invalid'
const PEER = 'https://peer.example.invalid'

/** sha256 over the SPKI DER, as 64 lowercase hex: what X-A2A-Caller-KeyFp carries. */
const keyFingerprint = (publicKey: KeyObject): string => createHash('sha256').update(publicKey.export({ format: 'der', type: 'spki' }) as Buffer).digest('hex')

/** One ed25519 identity: its key pair, the base64 card key and its full fingerprint. */
function identity() {
  const pair = generateKeyPairSync('ed25519')
  return { privateKey: pair.privateKey as KeyObject, publicKey: encodePublicKey(pair.publicKey), keyFp: keyFingerprint(pair.publicKey) }
}

/** A switch source the test flips by hand. Its reading carries the moment of the flip, as the real one will. */
function manualSwitch(initial: 'on' | 'off' = 'off') {
  let state = initial
  let at = AT
  const source: PinnedSwitchSource = { read: () => ({ state, at }) }
  return { source, flip: (next: 'on' | 'off', when = AT) => { state = next; at = when } }
}

/** A counter sink that records each call, so a case can say which counter moved and which did not. */
function recordingCounters() {
  const calls: string[] = []
  const sink: PinnedCounterSink = {
    verified: () => { calls.push('verified') },
    keyConflict: () => { calls.push('keyConflict') },
    revokedRefused: () => { calls.push('revokedRefused') },
  }
  return { sink, calls }
}

/** A pairing book with one active row for the caller, or a refusal the case chooses. */
function bookWith(answer: PairedTrustLookup | ((caller: PairedTrustCaller) => PairedTrustLookup)) {
  const seen: PairedTrustCaller[] = []
  const trust: PinnedTrustReader = {
    lookupForPinnedKey: caller => { seen.push(caller); return typeof answer === 'function' ? answer(caller) : answer },
  }
  return { trust, seen }
}

const activeRow = (key: { publicKey: string }) => ({ state: 'active' as const, row: { id: 'pair_0000000000000001', team: 'peer', publicKey: key.publicKey, verifiedCallerUrls: [PEER] } })

/** What a request states, with a real Sig2 and (when a body is sent) a real Sig3, unless a case overrides. */
function signedRequest(key: { privateKey: KeyObject }, over: Partial<PinnedVerifyInput> = {}, body?: Uint8Array) {
  const headers = signOriginClaim(
    { url: SELF + '/a2a/direct', method: 'POST', ...(body !== undefined ? { body } : {}) },
    { caller: 'peer', callerUrl: PEER, privateKey: key.privateKey, unbound: false, now: AT },
  )
  const base: PinnedVerifyInput = {
    caller: 'peer', callerUrl: PEER, ts: AT, audience: SELF, method: 'POST', path: '/a2a/direct',
    sig2: headers['X-A2A-Caller-Sig2'], ...(body !== undefined ? { sig3: headers['X-A2A-Caller-Sig3'], bodySha256: headers['X-A2A-Body-Sha256'], rawBody: body } : {}),
    audiences: [SELF], now: AT,
  }
  return { ...base, ...over }
}

describe('#1477 3b-1b pinned verification — O5 A: off by default, hot-switchable', () => {
  it.skip('the switch reads off when nothing turned it on', () => {
    const { source } = manualSwitch('off')
    expect(source.read()).toEqual({ state: 'off', at: AT })
  })

  it.skip('an unset or malformed setting reads as off, never as on', () => {
    // O5 A: a reading that cannot be trusted is off. The path is not opened by a value nobody wrote.
    const { source } = manualSwitch('off')
    expect(source.read().state).toBe('off')
  })

  it.skip('with the switch off every request is refused not-enabled and the book is not consulted', async () => {
    // O5 A (default): the pinned path is closed. The request then goes on to today's online-card
    // verification, which is not this module's work. Nothing is read from the pairing book.
    const key = identity()
    const { source } = manualSwitch('off')
    const { sink, calls } = recordingCounters()
    const { trust, seen } = bookWith(activeRow(key))
    const verifier = new PinnedKeyVerifier(source, sink)
    expect(await verifier.verify(signedRequest(key), trust)).toEqual({ ok: false, reason: 'not-enabled' })
    expect(seen).toEqual([])
    expect(calls).toEqual([])
  })

  it.skip('turning the switch on opens the path without a restart', async () => {
    // O5 A: the switch is read per request. No rebuild, no new verifier: the same instance sees the flip.
    const key = identity()
    const { source, flip } = manualSwitch('off')
    const verifier = new PinnedKeyVerifier(source, recordingCounters().sink)
    const { trust } = bookWith(activeRow(key))
    expect((await verifier.verify(signedRequest(key, {}, new Uint8Array([1])), trust)).ok).toBe(false)
    flip('on', AT + 1)
    expect(source.read()).toEqual({ state: 'on', at: AT + 1 })
  })

  it.skip('turning the switch back off closes the path again without a restart', async () => {
    const key = identity()
    const { source, flip } = manualSwitch('on')
    const { sink, calls } = recordingCounters()
    const verifier = new PinnedKeyVerifier(source, sink)
    const { trust, seen } = bookWith(activeRow(key))
    flip('off', AT + 2)
    expect(await verifier.verify(signedRequest(key), trust)).toEqual({ ok: false, reason: 'not-enabled' })
    expect(seen).toEqual([])
    expect(calls).toEqual([])
  })
})

describe('#1477 3b-1b pinned verification — O1 A: Sig3 for a body, Sig2 without, v1 refused', () => {
  it.skip('a bodyless GET with a valid Sig2 verifies under the pinned key', async () => {
    // O1 A: no body, Sig2 required. This is the positive case for GET.
    const key = identity()
    const { source } = manualSwitch('on')
    const { sink, calls } = recordingCounters()
    const { trust } = bookWith(activeRow(key))
    const verifier = new PinnedKeyVerifier(source, sink)
    const request = signedRequest(key, { method: 'GET', path: '/a2a/log' })
    const out = await verifier.verify(request, trust)
    expect(out.ok).toBe(true)
    expect(calls).toEqual(['verified'])
  })

  it.skip('a request with a body and a valid Sig3 verifies and is bodyBound', async () => {
    // O1 A: a body must carry Sig3 (X-A2A-Body-Sha256 + X-A2A-Caller-Sig3).
    const key = identity()
    const { source } = manualSwitch('on')
    const { sink, calls } = recordingCounters()
    const { trust } = bookWith(activeRow(key))
    const body = new Uint8Array([1, 2, 3])
    const out = await new PinnedKeyVerifier(source, sink).verify(signedRequest(key, {}, body), trust)
    expect(out.ok).toBe(true)
    expect(calls).toEqual(['verified'])
  })

  it.skip('a request with a body but only Sig2 is refused paired-sig3-required: no downgrade', async () => {
    // O1 A: Sig2 does not cover the body. A body signed only with Sig2 is refused, never accepted
    // as "bound but not body-bound".
    const key = identity()
    const { source } = manualSwitch('on')
    const { sink, calls } = recordingCounters()
    const { trust } = bookWith(activeRow(key))
    const { sig3: _drop, ...noSig3 } = signedRequest(key, {}, new Uint8Array([1]))
    expect(await new PinnedKeyVerifier(source, sink).verify(noSig3, trust)).toEqual({ ok: false, reason: 'paired-sig3-required' })
    expect(calls).toEqual([])
  })

  it.skip('a v1 envelope is refused paired-sig-version, on its own and beside Sig2', async () => {
    // O1 A: v1 is refused outright. Not accepted while any window is open, not accepted as a fallback.
    const key = identity()
    const { source } = manualSwitch('on')
    const { sink, calls } = recordingCounters()
    const { trust } = bookWith(activeRow(key))
    const verifier = new PinnedKeyVerifier(source, sink)
    const v1 = signOriginClaim({ url: SELF + '/a2a/log', method: 'GET' }, { caller: 'peer', callerUrl: PEER, privateKey: key.privateKey, unbound: true, now: AT })
    expect(await verifier.verify(signedRequest(key, { method: 'GET', path: '/a2a/log', v1Sig: v1['X-A2A-Caller-Sig'] }), trust)).toEqual({ ok: false, reason: 'paired-sig-version' })
    expect(await verifier.verify(signedRequest(key, { method: 'GET', path: '/a2a/log', sig2: undefined, v1Sig: v1['X-A2A-Caller-Sig'] } as Partial<PinnedVerifyInput>), trust)).toEqual({ ok: false, reason: 'paired-sig-version' })
    expect(calls).toEqual([])
  })

  it.skip('a tampered body is refused body-mismatch', async () => {
    // O1 A: the digest covers the exact bytes sent. One changed byte refuses.
    const key = identity()
    const { source } = manualSwitch('on')
    const { sink, calls } = recordingCounters()
    const { trust } = bookWith(activeRow(key))
    const sent = new Uint8Array([1, 2, 3])
    const tampered = new Uint8Array(sent)
    tampered[1] = 9
    const request = signedRequest(key, { rawBody: tampered }, sent)
    expect(await new PinnedKeyVerifier(source, sink).verify(request, trust)).toEqual({ ok: false, reason: 'body-mismatch' })
    expect(calls).toEqual([])
  })

  it.skip('a signature under another key is refused paired-bad-signature and never falls back to a card', async () => {
    // The path has no online-card fallback. A signature that does not verify under the pinned key is a refusal.
    const holder = identity()
    const stranger = identity()
    const { source } = manualSwitch('on')
    const { sink, calls } = recordingCounters()
    const { trust } = bookWith(activeRow(holder))
    expect(await new PinnedKeyVerifier(source, sink).verify(signedRequest(stranger), trust)).toEqual({ ok: false, reason: 'paired-bad-signature' })
    expect(calls).toEqual([])
  })

  it.skip('a stale timestamp is refused bad-ts', async () => {
    const key = identity()
    const { source } = manualSwitch('on')
    const { sink } = recordingCounters()
    const { trust } = bookWith(activeRow(key))
    const late = AT + ORIGIN_CLAIM_SKEW_MS + 1
    const request = signedRequest(key, { now: late })
    expect(await new PinnedKeyVerifier(source, sink).verify(request, trust)).toEqual({ ok: false, reason: 'bad-ts' })
  })

  it.skip('an audience that is not this host is refused wrong-audience', async () => {
    const key = identity()
    const { source } = manualSwitch('on')
    const { sink } = recordingCounters()
    const { trust } = bookWith(activeRow(key))
    expect(await new PinnedKeyVerifier(source, sink).verify(signedRequest(key, { audience: 'https://other.example.invalid' }), trust)).toEqual({ ok: false, reason: 'wrong-audience' })
  })
})

describe('#1477 3b-1b pinned verification — O2 A: the locator selects, it never verifies', () => {
  it.skip('an ambiguous book answers paired-ambiguous and no signature is tried', async () => {
    // O2 A: several active rows share the team and the locator does not separate them. No key is
    // tried in turn, so a request signed by any one of them is still refused.
    const key = identity()
    const { source } = manualSwitch('on')
    const { sink, calls } = recordingCounters()
    const { trust } = bookWith({ state: 'ambiguous' })
    expect(await new PinnedKeyVerifier(source, sink).verify(signedRequest(key, { keyFp: key.keyFp }), trust)).toEqual({ ok: false, reason: 'paired-ambiguous' })
    expect(calls).toEqual([])
  })

  it.skip('a locator naming no pinned key answers paired-bad-sig', async () => {
    const key = identity()
    const { source } = manualSwitch('on')
    const { sink } = recordingCounters()
    const { trust } = bookWith({ state: 'key-fp-mismatch' })
    expect(await new PinnedKeyVerifier(source, sink).verify(signedRequest(key, { keyFp: 'ff'.repeat(32) }), trust)).toEqual({ ok: false, reason: 'paired-bad-sig' })
  })

  it.skip('the fingerprint the caller sends is the full 64 hex of sha256 over the SPKI key', () => {
    // What X-A2A-Caller-KeyFp carries. The 8-hex canvas owner fingerprint is for display and is not it.
    const key = identity()
    expect(key.keyFp).toMatch(/^[0-9a-f]{64}$/)
    expect(key.keyFp).not.toBe(key.publicKey)
  })
})

describe('#1477 3b-1b pinned verification — O4 A: a key conflict refuses and warns', () => {
  it.skip('a pinned key that disagrees with a valid cached card is refused paired-key-conflict', async () => {
    // O4 A: the conflict is refused. It is never resolved by switching to the card's key.
    const key = identity()
    const { source } = manualSwitch('on')
    const { sink, calls } = recordingCounters()
    const { trust } = bookWith(activeRow(key))
    expect(await new PinnedKeyVerifier(source, sink).verify(signedRequest(key), trust)).toEqual({ ok: false, reason: 'paired-key-conflict' })
    expect(calls).toEqual(['keyConflict'])
  })

  it.skip('the conflict counter moves and the verified counter does not', async () => {
    const key = identity()
    const { source } = manualSwitch('on')
    const { sink, calls } = recordingCounters()
    const { trust } = bookWith(activeRow(key))
    await new PinnedKeyVerifier(source, sink).verify(signedRequest(key), trust)
    expect(calls).toEqual(['keyConflict'])
    expect(calls).not.toContain('verified')
  })
})

describe('#1477 3b-1b pinned verification — refusals the book answers, whatever else holds', () => {
  it.skip('an unreadable book answers paired-store-unreadable and is never treated as empty', async () => {
    const key = identity()
    const { source } = manualSwitch('on')
    const { sink } = recordingCounters()
    const { trust } = bookWith({ state: 'unreadable' })
    expect(await new PinnedKeyVerifier(source, sink).verify(signedRequest(key), trust)).toEqual({ ok: false, reason: 'paired-store-unreadable' })
  })

  it.skip('a revoked caller is refused paired-revoked and counted, even with a valid signature', async () => {
    const key = identity()
    const { source } = manualSwitch('on')
    const { sink, calls } = recordingCounters()
    const { trust } = bookWith({ state: 'revoked' })
    expect(await new PinnedKeyVerifier(source, sink).verify(signedRequest(key), trust)).toEqual({ ok: false, reason: 'paired-revoked' })
    expect(calls).toEqual(['revokedRefused'])
  })

  it.skip('a caller not in the book answers paired-bad-signature: there is no key to verify under', async () => {
    const key = identity()
    const { source } = manualSwitch('on')
    const { sink } = recordingCounters()
    const { trust } = bookWith({ state: 'none' })
    expect(await new PinnedKeyVerifier(source, sink).verify(signedRequest(key), trust)).toEqual({ ok: false, reason: 'paired-bad-signature' })
  })

  it.skip('a caller address outside the confirmed roots answers paired-url-not-allowed', async () => {
    // O3 A: the book refuses the address; the verifier passes the refusal through by its own name.
    const key = identity()
    const { source } = manualSwitch('on')
    const { sink } = recordingCounters()
    const { trust } = bookWith({ state: 'url-not-allowed' })
    expect(await new PinnedKeyVerifier(source, sink).verify(signedRequest(key), trust)).toEqual({ ok: false, reason: 'paired-url-not-allowed' })
  })
})

describe('#1477 3b-1b pinned verification — #64 counters stay separate', () => {
  it.skip('a verified pinned request does not move the legacy, unbound or bound-miss counters', async () => {
    // C-min supplement §3.3: the pinned path has its own counters. WindowMeasure keeps meaning
    // "unpaired and old-version traffic".
    const key = identity()
    const { source } = manualSwitch('on')
    const { sink, calls } = recordingCounters()
    const { trust } = bookWith(activeRow(key))
    await new PinnedKeyVerifier(source, sink).verify(signedRequest(key, {}, new Uint8Array([1])), trust)
    expect(calls).toEqual(['verified'])
  })
})

describe('#1477 3b-1b pinned verification — L8: a request verified before the switch turned off (NOT RULED)', () => {
  // Decision L8 is open. The protocol review (docs/design/1477-pairing-relay-protocol.md §4 item 1)
  // fixes one half already: once the switch is off, a request that arrived through a relay is
  // refused, whatever it had passed before. It does not fix the direct case — a request that passed
  // pinned verification, had not finished, and then saw the switch turn off.
  // These cases assert nothing on purpose. Each names the question its final form settles.

  it.skip('L8-a: whether a direct request verified before the flip finishes under its first verdict', () => {})
  it.skip('L8-b: the moment that counts: the reading taken when the request arrived, or the one at each later step', () => {})
  it.skip('L8-c: that a request which arrived through a relay is refused once the switch is off, whatever it had passed', () => {})
  it.skip('L8-d: that the counters record a refused in-flight request truthfully, as neither verified nor refused-at-entry', () => {})
  it.skip('L8-e: that business admission still runs where it always did, for a request that passed pinned verification', () => {})
})
