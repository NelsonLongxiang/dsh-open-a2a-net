/**
 * #1214 reproduction, pinned from the live finding (2026-12-07): two DSH nodes on one IP, both with
 * the default team "dsh", different node keys. The receiver fetches the card at the callerUrl and
 * verifies the envelope with THAT card's public key; the team assertion cannot tell the nodes apart.
 * So a push is refused as bad-sig (reported alongside not-derivable under one error code) whenever
 * the receiver's callerUrl resolves to the other node's card. This is the defect; a sender-side
 * caller/card-team comparison cannot see it, because both teams are equal.
 */
import { describe, expect, it } from 'vitest'
import { generateKeyPairSync } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { signCard } from '../../src/card.ts'
import { signOriginClaim, verifyOriginClaim } from '../../src/origin-claim.ts'
import type { CardCacheEntry } from '../../src/runtime.ts'

// The two real nodes on 192.168.3.156, reduced to keys: same team, different identities.
const SENDER = generateKeyPairSync('ed25519')          // :13080, session 62d10210 — the one that signs
const OTHER = generateKeyPairSync('ed25519')           // :12080, session 229da03c — the card the receiver may fetch
const CALLER_URL = 'http://192.168.3.156:13080'
const TEAM = 'dsh'

const cardOf = (key: ReturnType<typeof generateKeyPairSync>, session: string) =>
  signCard({ name: 'DeepSeek Harness A2A node', session, team: TEAM, capabilities: { route: true, async: true }, expiresAt: Date.now() + 3_600_000 }, key.privateKey)

const req = (headers: Record<string, string>): IncomingMessage => ({
  headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
  method: 'POST',
  url: '/a2a/direct',
  socket: { localAddress: '127.0.0.1', localPort: 4000 },
}) as unknown as IncomingMessage

/** The receiver at the market, fetching whichever card sits at `served`. */
const OWN = 'http://127.0.0.1:4000'   // the receiver's own address: the audience the bound envelope names
function receive(served: ReturnType<typeof cardOf>) {
  const headers = signOriginClaim({ url: OWN + '/a2a/direct', method: 'POST' }, { caller: TEAM, callerUrl: CALLER_URL, privateKey: SENDER.privateKey, unbound: false, now: Date.now() })
  return verifyOriginClaim(req(headers), {
    cardCache: new Map<string, CardCacheEntry>(),
    freshCard: true,
    fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(served) } as unknown as Response),
    audiences: [OWN],
    unboundOpen: false,
    now: Date.now(),
  })
}

describe('#1214: two nodes, one team — the refusal is a key mismatch the team rule cannot see', () => {
  it('the accepted case: the receiver fetches the card of the node that signed', async () => {
    const v = await receive(cardOf(SENDER, 'dsh-host-62d10210'))
    expect(v.ok).toBe(true)
  })

  it('REPRODUCED: the receiver fetches the other node\'s card -> refused, and NOT because of the team', async () => {
    const v = await receive(cardOf(OTHER, 'dsh-host-229da03c'))
    expect(v.ok).toBe(false)
    if (v.ok) return
    // The live symptom reads not-derivable, but the cause is the key: the two cards carry the same team.
    expect(v.reason).toBe('bad-sig')
  })

  it('the team rule is blind here by construction: both cards carry the same team', () => {
    expect(cardOf(SENDER, 'a').team).toBe(TEAM)
    expect(cardOf(OTHER, 'b').team).toBe(TEAM)
    expect(cardOf(SENDER, 'a').team).toBe(cardOf(OTHER, 'b').team)
  })

  it('a distinct team would have made it not-derivable instead — i.e. visible at the team rule', async () => {
    // Counterfactual, to show which rule fires when the teams DO differ. Signed by the SENDER, so the
    // key check passes and the refusal can only come from the team rule.
    const foreign = signCard({ name: 'x', session: 's', team: 'other-team', capabilities: { route: true, async: true }, expiresAt: Date.now() + 3_600_000 }, SENDER.privateKey)
    const v = await receive(foreign)
    expect(v.ok).toBe(false)
    if (!v.ok) expect(v.reason).toBe('not-derivable')
  })
})
