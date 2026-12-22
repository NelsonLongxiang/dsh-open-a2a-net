// @vitest-environment node
/**
 * #1477 3b-5 slice 4 on real hosts (docs/design/1477-relay-first-contact.md §3): before proposing to B through the relay R,
 * A reads R's offers for B's invite and B's card through R. A's two requests go to R itself, signed for R's address on R's
 * pinned path; the invite's fingerprint, not R, vouches for B's card. Then A proposes through R, B's owner accepts, and each
 * end holds the pairing under R with the grant pair R's owner approved.
 */
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { pairingIn } from '../../src/faces/relay-grant.ts'
import { hostKeyFingerprint } from '../../src/pair-intake.ts'
import { PairedPeers } from '../../src/paired-peers.ts'
import { RelayGrants } from '../../src/relay-grants.ts'
import { bootNode, MockGuiConnection, mockGuiLogin } from './harness.ts'

// A pairing has one id at both ends (docs/design/1477-relay-hop.md §2 item 1).
const AR = 'pair_00000000000000a2'
const RB = 'pair_00000000000000b2'

type Node = Awaited<ReturnType<typeof bootNode>>

/** R, A and B on real hosts, A and B paired with R only; R's owner approves the grant pair for A and B, and B issues an invite. */
async function threeHosts() {
  const r = await bootNode({ name: 'R', session: 'first-r', team: 'relay', sessionNodes: true, originClaimPinnedKeys: true, agentId: 'session-fedcba9876543210' })
  const a = await bootNode({ name: 'A', session: 'first-a', team: 'alpha', sessionNodes: true, originClaimPinnedKeys: true })
  const b = await bootNode({ name: 'B', session: 'first-b', team: 'beta', sessionNodes: true, originClaimPinnedKeys: true })
  const dispose = async () => { await r.dispose(); await a.dispose(); await b.dispose() }
  try {
    for (const node of [r, a, b]) node.ctx.plugin(MockGuiConnection)
    const keyOf = async (node: Node) => ((await (await fetch(`${node.baseUrl}/.well-known/agent-card.json`)).json()) as { publicKey: string }).publicKey
    const review = { by: 'browser-owner' as const, at: new Date().toISOString(), basis: 'pairing-confirmation' as const }
    const pairs = [
      [a.home, AR, 'relay', r.baseUrl, await keyOf(r)],
      [r.home, AR, 'alpha', a.baseUrl, await keyOf(a)],
      [r.home, RB, 'beta', b.baseUrl, await keyOf(b)],
      [b.home, RB, 'relay', r.baseUrl, await keyOf(r)],
    ] as const
    for (const [home, id, team, url, publicKey] of pairs) {
      expect(new PairedPeers(join(home, 'a2a', 'paired-peers.json')).add({ id, name: team, baseUrl: url, team, publicKey, audiences: [url], verifiedCallerUrls: [url], review }).ok).toBe(true)
    }
    const asOwnerOn = async (node: Node, path: string, body: Record<string, unknown>) => {
      const res = await fetch(`${node.baseUrl}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...mockGuiLogin() }, body: JSON.stringify(body) })
      const text = await res.text()
      try { return JSON.parse(text) as Record<string, any> } catch { throw new Error(`${path} answered ${String(res.status)}: ${text}`) }
    }
    const period = { notBefore: new Date(Date.now() - 60_000).toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString() }
    const approved = await asOwnerOn(r, '/__dsh_a2a/relay-grants', { action: 'approve-pair', sourcePairId: AR, targetPairId: RB, scope: ['direct', 'pair', 'check'], ...period })
    expect(approved).toMatchObject({ ok: true, grant: { role: 'relay' }, reverse: { role: 'relay' } })
    const invite = (await asOwnerOn(b, '/__dsh_a2a/pair', { action: 'invite' })).invite as { fingerprint: string; addresses: string[] }
    expect(invite.addresses).toEqual([b.baseUrl])
    return { r, a, b, keyOf, asOwnerOn, approved, invite, dispose }
  } catch (error) {
    await dispose()
    throw error
  }
}

describe('#1477 3b-5 slice 4: A reads through R what it would propose to B under, and proposes through R', () => {
  it('R offers A the grant pair its owner approved for A and B, and hands back B\'s card, which A holds to the invite', async () => {
    const { r, a, b, asOwnerOn, approved, invite, dispose } = await threeHosts()
    try {
      const shown = await asOwnerOn(a, '/__dsh_a2a/pair', { action: 'relay-offers', invite, relayPairId: AR })
      expect(shown, JSON.stringify(shown)).toMatchObject({
        ok: true, relayPairId: AR,
        offers: [{ grant: [approved.grant.id, '1', ['direct', 'pair', 'check'], approved.grant.notBefore, approved.grant.expiresAt], reverse: [approved.reverse.id, '1', ['direct', 'pair', 'check'], approved.grant.notBefore, approved.grant.expiresAt], sourceUrl: a.baseUrl, targetKeyFp: invite.fingerprint, targetUrl: b.baseUrl }],
        peer: { team: 'beta', fingerprint: invite.fingerprint },
      })
      expect(shown.offers).toHaveLength(1)

      // Once R's owner revokes the grant, R offers it no more, and A has nothing to propose under.
      expect(await asOwnerOn(r, '/__dsh_a2a/relay-grants', { action: 'revoke', id: approved.grant.id })).toMatchObject({ ok: true })
      expect(await asOwnerOn(a, '/__dsh_a2a/pair', { action: 'relay-offers', invite, relayPairId: AR })).toMatchObject({ ok: false, code: 'no-offer' })
    } finally {
      await dispose()
    }
  })

  it('A proposes to B through R on the invite, B\'s owner accepts, and each end holds the pairing under R with the grant pair R\'s owner approved; the check on accept goes through R both ways (slice 5c)', async () => {
    const { a, b, keyOf, asOwnerOn, approved, invite, dispose } = await threeHosts()
    try {
      const proposed = await asOwnerOn(a, '/__dsh_a2a/pair', { action: 'propose', invite, relayPairId: AR, grantId: approved.grant.id, generation: 1, reverseId: approved.reverse.id, reverseGeneration: 1, basis: 'peer-host-ui' })
      expect(proposed, JSON.stringify(proposed)).toMatchObject({ ok: true, state: 'proposed', peerState: 'pending' })
      const pairId = proposed.pairId as string
      const pending = ((await (await fetch(`${b.baseUrl}/__dsh_a2a/pair`, { headers: mockGuiLogin() })).json()) as { pending: Array<Record<string, unknown>> }).pending
      expect(pending.map(entry => entry.pairId)).toEqual([pairId])
      const accepted = await asOwnerOn(b, '/__dsh_a2a/pair', { action: 'accept', pairId, basis: 'offline', fingerprint: hostKeyFingerprint(await keyOf(a)), addresses: [a.baseUrl], verifyLink: true })
      expect(accepted, JSON.stringify(accepted)).toMatchObject({ ok: true, pairId })
      // B checks A under its sender grant (the reverse) through R, and A checks back under its own (the grant), through R too.
      expect(accepted.linkCheck, JSON.stringify(accepted.linkCheck)).toMatchObject({
        ok: true, bilateral: true,
        outbound: { status: 'ok', via: 'relay', relay: { relayPairId: RB, grantId: approved.reverse.id } },
        inbound: { status: 'ok', via: 'relay', relay: { relayPairId: AR, grantId: approved.grant.id } },
      })

      const bookOf = (node: Node) => new PairedPeers(join(node.home, 'a2a', 'paired-peers.json'))
      const grantOf = (node: Node, id: string) => new RelayGrants(join(node.home, 'a2a', 'relay-grants.json'), pairingIn(bookOf(node))).lookup(id)
      expect(bookOf(a).list()!.find(row => row.id === pairId)).toMatchObject({ baseUrl: b.baseUrl, team: 'beta', review: { by: 'browser-owner', basis: 'peer-host-ui', relay: AR } })
      expect(bookOf(b).list()!.find(row => row.id === pairId)).toMatchObject({ baseUrl: a.baseUrl, team: 'alpha', review: { by: 'browser-owner', basis: 'offline', relay: RB } })
      // A sends to B under the grant and B back under the reverse; each grant pinned to the new pairing and to R at that end.
      expect(grantOf(a, approved.grant.id)).toMatchObject({ state: 'active', grant: { role: 'sender', targetPairId: pairId, relayPairId: AR } })
      expect(grantOf(a, approved.reverse.id)).toMatchObject({ state: 'active', grant: { role: 'receiver', sourcePairId: pairId, relayPairId: AR } })
      expect(grantOf(b, approved.grant.id)).toMatchObject({ state: 'active', grant: { role: 'receiver', sourcePairId: pairId, relayPairId: RB } })
      expect(grantOf(b, approved.reverse.id)).toMatchObject({ state: 'active', grant: { role: 'sender', targetPairId: pairId, relayPairId: RB } })
    } finally {
      await dispose()
    }
  })
})
