// @vitest-environment node
/**
 * #1477 3b-5 slice 4 on real hosts (docs/design/1477-relay-first-contact.md §3 step 2): before proposing to B through the
 * relay R, A reads R's offers for B's invite and B's card through R. A's two requests go to R itself, signed for R's address
 * on R's pinned path; the invite's fingerprint, not R, vouches for B's card.
 */
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PairedPeers } from '../../src/paired-peers.ts'
import { bootNode, MockGuiConnection, mockGuiLogin } from './harness.ts'

// A pairing has one id at both ends (docs/design/1477-relay-hop.md §2 item 1).
const AR = 'pair_00000000000000a2'
const RB = 'pair_00000000000000b2'

describe('#1477 3b-5 slice 4: A reads through R what it would propose to B under', () => {
  it('R offers A the grant pair its owner approved for A and B, and hands back B\'s card, which A holds to the invite', async () => {
    const r = await bootNode({ name: 'R', session: 'first-r', team: 'relay', sessionNodes: true, originClaimPinnedKeys: true, agentId: 'session-fedcba9876543210' })
    const a = await bootNode({ name: 'A', session: 'first-a', team: 'alpha', sessionNodes: true, originClaimPinnedKeys: true })
    const b = await bootNode({ name: 'B', session: 'first-b', team: 'beta', sessionNodes: true, originClaimPinnedKeys: true })
    for (const node of [r, a, b]) node.ctx.plugin(MockGuiConnection)
    try {
      const keyOf = async (node: { baseUrl: string }) => ((await (await fetch(`${node.baseUrl}/.well-known/agent-card.json`)).json()) as { publicKey: string }).publicKey
      const review = { by: 'browser-owner' as const, at: new Date().toISOString(), basis: 'pairing-confirmation' as const }
      // A and B are paired with R only.
      const pairs = [
        [a.home, AR, 'relay', r.baseUrl, await keyOf(r)],
        [r.home, AR, 'alpha', a.baseUrl, await keyOf(a)],
        [r.home, RB, 'beta', b.baseUrl, await keyOf(b)],
        [b.home, RB, 'relay', r.baseUrl, await keyOf(r)],
      ] as const
      for (const [home, id, team, url, publicKey] of pairs) {
        expect(new PairedPeers(join(home, 'a2a', 'paired-peers.json')).add({ id, name: team, baseUrl: url, team, publicKey, audiences: [url], verifiedCallerUrls: [url], review }).ok).toBe(true)
      }
      const asOwnerOn = async (node: { baseUrl: string }, path: string, body: Record<string, unknown>) => {
        const res = await fetch(`${node.baseUrl}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...mockGuiLogin() }, body: JSON.stringify(body) })
        const text = await res.text()
        try { return JSON.parse(text) as Record<string, any> } catch { throw new Error(`${path} answered ${String(res.status)}: ${text}`) }
      }
      const period = { notBefore: new Date(Date.now() - 60_000).toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString() }
      const approved = await asOwnerOn(r, '/__dsh_a2a/relay-grants', { action: 'approve-pair', sourcePairId: AR, targetPairId: RB, scope: ['direct', 'pair'], ...period })
      expect(approved).toMatchObject({ ok: true, grant: { role: 'relay' }, reverse: { role: 'relay' } })
      const invite = (await asOwnerOn(b, '/__dsh_a2a/pair', { action: 'invite' })).invite as { fingerprint: string; addresses: string[] }
      expect(invite.addresses).toEqual([b.baseUrl])

      const shown = await asOwnerOn(a, '/__dsh_a2a/pair', { action: 'relay-offers', invite, relayPairId: AR })
      expect(shown, JSON.stringify(shown)).toMatchObject({
        ok: true, relayPairId: AR,
        offers: [{ grant: [approved.grant.id, '1', ['direct', 'pair'], approved.grant.notBefore, approved.grant.expiresAt], reverse: [approved.reverse.id, '1', ['direct', 'pair'], approved.grant.notBefore, approved.grant.expiresAt], sourceUrl: a.baseUrl, targetKeyFp: invite.fingerprint, targetUrl: b.baseUrl }],
        peer: { team: 'beta', fingerprint: invite.fingerprint },
      })
      expect(shown.offers).toHaveLength(1)

      // Once R's owner revokes the grant, R offers it no more, and A has nothing to propose under.
      expect(await asOwnerOn(r, '/__dsh_a2a/relay-grants', { action: 'revoke', id: approved.grant.id })).toMatchObject({ ok: true })
      expect(await asOwnerOn(a, '/__dsh_a2a/pair', { action: 'relay-offers', invite, relayPairId: AR })).toMatchObject({ ok: false, code: 'no-offer' })
    } finally {
      await r.dispose()
      await a.dispose()
      await b.dispose()
    }
  })
})
