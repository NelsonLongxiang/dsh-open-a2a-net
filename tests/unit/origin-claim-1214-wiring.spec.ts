/**
 * #1214 wiring: before signing into a guaranteed refusal, the signer consults the verdict of its own
 * self-read, and that verdict compares PUBLIC KEYS (what the receiver actually checks), not team
 * names, which the live finding showed to be equal on both nodes.
 * A source-level pin, because no unit test can stand up two hosts on one address.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const source = readFileSync(new URL('../../src/index.ts', import.meta.url), 'utf8')

describe('#1214 wiring: the self-read compares keys and the signer refuses on it', () => {
  it('the self-read compares the served card public key with our signing key', () => {
    expect(source).toContain('encodePublicKey(createPublicKey(nodePrivateKey))')
    expect(source).toContain('served.card.publicKey === ours')
  })

  it('the signer refuses when the self-read found a foreign card at our own callerUrl', () => {
    expect(source).toContain('const foreign = foreignCardAtOwnUrl()')
    // A stale verdict counts as unknown (review round 3): the refusal must not outlive the fix.
    expect(source).toContain('if (foreign !== undefined && stale !== true && callerUrl === ownCardUrl) throw new Error(foreign)')
    expect(source).toContain('const stale = ownCardReadAt !== 0 && Date.now() - ownCardReadAt >=')
  })

  it('the self-read is on demand, not a timer: no un-awaited read fires per re-sign', () => {
    // #1214 review round 2: an un-awaited global fetch per card refresh leaked into
    // tests/wire/apply.spec.ts (it counts every fetch a directory sweep makes) and outlived
    // disposal. The read is now awaited by the door that needs the verdict.
    expect(source).not.toMatch(/void readOwnPublishedCard\(\)/)
    // The doctor door reads fresh every time (review round 3); the signer's staleness rule is separate.
    expect(source).toContain('await readOwnCardNow()')
    expect(source).toContain('async function readOwnCardNow(')
    // ...and its re-read cadence is bounded by the card TTL, not by a background timer.
    expect(source).toContain('config.cardTtlMs / 4')
  })

  it('the team-name comparison is gone (it was blind: both nodes carried the same team)', () => {
    expect(source).not.toContain('originClaimIdentityMismatch')
    expect(source).not.toContain('servedCardTeamValue')
  })
})
