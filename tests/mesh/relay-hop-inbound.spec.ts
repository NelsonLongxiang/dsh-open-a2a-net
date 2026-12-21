// @vitest-environment node
/**
 * #1477 3b-3b-ii-b on a real host: B passes the proofs of a request A signed and the relay R forwarded with its proof for
 * the hop, when B's owner confirmed a receiver grant naming R and A; its card says `relayHop: true`. Business admission
 * then decides the request as any other (tests/mesh/relay-forward.spec.ts delivers one). Every refusal answers `relay-hop`
 * alone, is counted by its reason, and never goes online for A's card (docs/design/1477-relay-hop.md §5).
 */
import { generateKeyPairSync } from 'node:crypto'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { encodePublicKey } from '../../src/card.ts'
import { signOriginClaim } from '../../src/origin-claim.ts'
import { PairedPeers } from '../../src/paired-peers.ts'
import { signRelayHop } from '../../src/relay-hop.ts'
import { bootNode, MockGuiConnection, mockGuiLogin } from './harness.ts'

/** A paired host that answers every request with 503, so its card can never be read; the reads are counted. */
async function unreachableHost() {
  const cardReads: string[] = []
  const server = createServer((req, res) => {
    if (req.headers['x-a2a-caller'] === undefined) cardReads.push(req.url ?? '')
    res.writeHead(503).end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`
  return { url, cardReads, close: () => new Promise<void>(resolve => server.close(() => resolve())) }
}

const A_PAIR = 'pair_00000000000000a1'
const R_PAIR = 'pair_00000000000000b2'
const GRANT = 'grant_00000000000000c3'

describe('#1477 3b-3b-ii-b: B takes a request that came through a relay', () => {
  it('passes its proofs under a confirmed receiver grant; refuses a broken proof, an unknown grant, another generation, another face and the switch off, as relay-hop alone', async () => {
    const alpha = await unreachableHost()
    const relay = await unreachableHost()
    // A is in B's peers, as link-check asks before it reads a claim; R need not be.
    const b = await bootNode({ name: 'B', session: 'relay-b', team: 'beta', sessionNodes: true, peers: [alpha.url], originClaimPinnedKeys: true })
    b.ctx.plugin(MockGuiConnection)
    try {
      const aKey = generateKeyPairSync('ed25519')
      const rKey = generateKeyPairSync('ed25519')
      const book = new PairedPeers(join(b.home, 'a2a', 'paired-peers.json'))
      const review = { by: 'browser-owner' as const, at: new Date().toISOString(), basis: 'pairing-confirmation' as const }
      for (const [id, name, host, key] of [[A_PAIR, 'alpha', alpha.url, aKey], [R_PAIR, 'relay', relay.url, rKey]] as const) {
        expect(book.add({ id, name, baseUrl: host, team: name, publicKey: encodePublicKey(key.publicKey), audiences: [host], verifiedCallerUrls: [host], review }).ok).toBe(true)
      }
      const asOwner = { 'Content-Type': 'application/json', ...mockGuiLogin() }
      const confirmed = await (await fetch(`${b.baseUrl}/__dsh_a2a/relay-grants`, {
        method: 'POST', headers: asOwner,
        body: JSON.stringify({ action: 'confirm', id: GRANT, role: 'receiver', generation: 1, relayPairId: R_PAIR, sourcePairId: A_PAIR, scope: ['direct'],
          notBefore: new Date(Date.now() - 60_000).toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString() }),
      })).json() as Record<string, unknown>
      expect(confirmed).toMatchObject({ ok: true })
      const card = await (await fetch(`${b.baseUrl}/.well-known/agent-card.json`)).json() as { capabilities?: Record<string, unknown> }
      expect(card.capabilities?.relayHop).toBe(true)
      // #1477 3b-5 slice 3: B takes a pairing proposal through a relay; the link check through it comes with slice 5.
      expect(card.capabilities?.relayPair).toBe(true)
      expect(card.capabilities).not.toHaveProperty('relayCheck')

      const state = async () => await (await fetch(`${b.baseUrl}/__dsh_a2a/state`)).json() as Record<string, any>
      /** A's request as A signs it, and as R forwards it with its proof for the hop. */
      const relayed = async (path: string, task: string, hop: { grantId?: string; generation?: number } = {}, tamper?: (headers: Record<string, string>) => void) => {
        const url = `${b.baseUrl}${path}`
        const body = JSON.stringify({ team: 'beta', message: 'through the relay', caller_session: 'alpha/0a1b2c3d', task_id: task, context_id: 'relay-context', wait: false })
        const signed = signOriginClaim({ url, method: 'POST', body }, { caller: 'alpha', callerUrl: alpha.url, privateKey: aKey.privateKey, unbound: true, now: Date.now() })
        const proof = signRelayHop({ relayKeyId: R_PAIR, grantId: hop.grantId ?? GRANT, generation: hop.generation ?? 1 },
          { method: 'POST', url: path, rawHeaders: Object.entries(signed).flat() }, rKey.privateKey, Date.now())
        if (!proof.ok) throw new Error(`the relay could not sign: ${proof.reason}`)
        const headers: Record<string, string> = { ...signed, ...proof.headers }
        tamper?.(headers)
        const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body })
        return { status: res.status, body: await res.text() }
      }

      // The proofs pass: A's claim verifies under A's pinned key, R's proof under R's, within the grant B's owner confirmed
      // (`relayHopTaken`). Business admission then decides as for any caller: no operator put A's session in a canvas team
      // with beta here, so B refuses it as it would a direct request (#1589 review).
      const taken = await relayed('/a2a/direct', 'relay-hop-1')
      expect(JSON.parse(taken.body), taken.body).toMatchObject({ task_status: 'TASK_STATE_FAILED', error: expect.stringContaining('no operator-established link') })
      const passed = await state()
      expect([passed.relayHopTaken, passed.relayHopRefused]).toEqual([1, {}])

      // Refused, each as relay-hop alone (the grants held here stay unsaid), each counted by its reason here.
      const refusals = [
        await relayed('/a2a/direct', 'relay-hop-2', {}, headers => { headers['x-a2a-relay-gen'] = '2' }),
        await relayed('/a2a/direct', 'relay-hop-3', { grantId: 'grant_00000000000000ff' }),
        await relayed('/a2a/direct', 'relay-hop-4', { generation: 2 }),
      ]
      for (const refused of refusals) expect(JSON.parse(refused.body)).toMatchObject({ reason: 'relay-hop', delivered: false })
      // Another face: only /a2a/direct takes a relayed request.
      expect((await relayed('/a2a/link-check', 'relay-hop-5')).status).toBe(404)
      // The switch off: the pinned path does not decide A's claim, and a relayed request never goes online.
      expect(await (await fetch(`${b.baseUrl}/__dsh_a2a/owner-settings`, { method: 'POST', headers: asOwner, body: JSON.stringify({ network: { originClaimPinnedKeys: false } }) })).json())
        .toMatchObject({ ok: true })
      expect(JSON.parse((await relayed('/a2a/direct', 'relay-hop-6')).body)).toMatchObject({ reason: 'relay-hop' })
      const after = await state()
      expect([after.relayHopTaken, after.relayHopRefused]).toEqual([1, { 'bad-sig': 1, grant: 1, generation: 1, 'not-open': 1, unpinned: 1 }])
      expect(alpha.cardReads).toEqual([])
      expect(relay.cardReads).toEqual([])
    } finally {
      await b.dispose()
      await alpha.close()
      await relay.close()
    }
  })
})
