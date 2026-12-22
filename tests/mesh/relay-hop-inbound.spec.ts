// @vitest-environment node
/**
 * #1477 3b-3b-ii-b on a real host: B passes the proofs of a request A signed and the relay R forwarded with its proof for
 * the hop, when B's owner confirmed a receiver grant naming R and A; its card says `relayHop: true`. Business admission
 * then decides the request as any other (tests/mesh/relay-forward.spec.ts delivers one). Every refusal answers `relay-hop`
 * alone, is counted by its reason, and never goes online for A's card (docs/design/1477-relay-hop.md §5). 3b-5 slice 5:
 * B answers a link check that came the same way under a grant open to `check` (docs/design/1477-relay-first-contact.md §10).
 */
import { generateKeyPairSync } from 'node:crypto'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { encodePublicKey } from '../../src/card.ts'
import { signOriginClaim } from '../../src/origin-claim.ts'
import { PairedPeers } from '../../src/paired-peers.ts'
import { signRelayHop } from '../../src/relay-hop.ts'
import { bootNode, MockGuiConnection, mockGuiLogin } from './harness.ts'

/** A paired host that answers every request with 503, so its card can never be read; the reads are counted. Once it hangs, it answers nothing. */
async function unreachableHost() {
  const cardReads: string[] = []
  const signed: Array<{ readonly url: string; readonly key: string | undefined }> = []
  let hangs = false
  const server = createServer((req, res) => {
    if (req.headers['x-a2a-caller'] === undefined) cardReads.push(req.url ?? '')
    else signed.push({ url: req.url ?? '', key: req.headers['x-api-key'] as string | undefined })
    if (!hangs) res.writeHead(503).end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`
  return { url, cardReads, signed, hang: () => { hangs = true }, close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) }) }
}

const A_PAIR = 'pair_00000000000000a1'
const R_PAIR = 'pair_00000000000000b2'
const GRANT = 'grant_00000000000000c3'

describe('#1477 3b-3b-ii-b: B passes the proofs of a request that came through a relay', () => {
  it('passes its proofs under a confirmed receiver grant; refuses a broken proof, an unknown grant, another generation, a face the grant does not open and the switch off, as relay-hop alone', async () => {
    const alpha = await unreachableHost()
    const relay = await unreachableHost()
    const b = await bootNode({ name: 'B', session: 'relay-b', team: 'beta', sessionNodes: true, originClaimPinnedKeys: true })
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
      // #1477 3b-5 slices 3 and 5: B takes a pairing proposal and a link check through a relay.
      expect(card.capabilities?.relayPair).toBe(true)
      expect(card.capabilities?.relayCheck).toBe(true)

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
      // A face the grant does not open: link-check takes a relayed request only under a grant open to `check`.
      expect((await relayed('/a2a/link-check', 'relay-hop-5')).status).toBe(404)
      // The switch off: the pinned path does not decide A's claim, and a relayed request never goes online.
      expect(await (await fetch(`${b.baseUrl}/__dsh_a2a/owner-settings`, { method: 'POST', headers: asOwner, body: JSON.stringify({ network: { originClaimPinnedKeys: false } }) })).json())
        .toMatchObject({ ok: true })
      expect(JSON.parse((await relayed('/a2a/direct', 'relay-hop-6')).body)).toMatchObject({ reason: 'relay-hop' })
      const after = await state()
      expect([after.relayHopTaken, after.relayHopRefused]).toEqual([1, { 'bad-sig': 1, grant: 1, generation: 1, scope: 1, unpinned: 1 }])
      expect(alpha.cardReads).toEqual([])
      expect(relay.cardReads).toEqual([])
    } finally {
      await b.dispose()
      await alpha.close()
      await relay.close()
    }
  })

  it('answers a link check that came through a relay under a grant open to check: no key, its caller in no peer list, and recorded; the way back goes straight without a grant of B\'s own (3b-5 slices 5a, 5b)', async () => {
    const alpha = await unreachableHost()
    const relay = await unreachableHost()
    // B keeps a key and lists no peer: the grant alone admits a check through the relay.
    const b = await bootNode({ name: 'B', session: 'relay-b-check', team: 'beta', sessionNodes: true, originClaimPinnedKeys: true, apiKey: 'b-only' })
    b.ctx.plugin(MockGuiConnection)
    try {
      const aKey = generateKeyPairSync('ed25519')
      const rKey = generateKeyPairSync('ed25519')
      const book = new PairedPeers(join(b.home, 'a2a', 'paired-peers.json'))
      const review = { by: 'browser-owner' as const, at: new Date().toISOString(), basis: 'pairing-confirmation' as const }
      for (const [id, name, host, key] of [[A_PAIR, 'alpha', alpha.url, aKey], [R_PAIR, 'relay', relay.url, rKey]] as const) {
        expect(book.add({ id, name, baseUrl: host, team: name, publicKey: encodePublicKey(key.publicKey), audiences: [host], verifiedCallerUrls: [host], review }).ok).toBe(true)
      }
      const asOwner = { 'Content-Type': 'application/json', 'X-API-Key': 'b-only', ...mockGuiLogin() }
      expect(await (await fetch(`${b.baseUrl}/__dsh_a2a/relay-grants`, {
        method: 'POST', headers: asOwner,
        body: JSON.stringify({ action: 'confirm', id: GRANT, role: 'receiver', generation: 1, relayPairId: R_PAIR, sourcePairId: A_PAIR, scope: ['check'],
          notBefore: new Date(Date.now() - 60_000).toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString() }),
      })).json()).toMatchObject({ ok: true })

      // A asks both ways; R forwards it with its proof for the hop and no key.
      const url = `${b.baseUrl}/a2a/link-check`
      const body = JSON.stringify({ bilateral: true })
      const sign = () => signOriginClaim({ url, method: 'POST', body }, { caller: 'alpha', callerUrl: alpha.url, privateKey: aKey.privateKey, unbound: false, now: Date.now() })
      const relayed = async (signed: Record<string, string>) => {
        const proof = signRelayHop({ relayKeyId: R_PAIR, grantId: GRANT, generation: 1 }, { method: 'POST', url: '/a2a/link-check', rawHeaders: Object.entries(signed).flat() }, rKey.privateKey, Date.now())
        if (!proof.ok) throw new Error(`the relay could not sign: ${proof.reason}`)
        return await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...signed, ...proof.headers }, body })
      }
      const signed = sign()
      const res = await relayed(signed)
      const answer = await res.json() as Record<string, any>
      expect(res.status, JSON.stringify(answer)).toBe(200)
      expect(answer.you).toMatchObject({ caller: 'alpha', dialledHost: new URL(b.baseUrl).host })
      expect(answer.you).not.toHaveProperty('inPeers')
      // The way back goes as B sends any check (slice 5b): B holds no sender grant open to check for A, so it goes straight,
      // and A, here a host that answers 503 to everything, refuses it.
      expect(answer.reverse).toMatchObject({ status: 'refused', httpStatus: 503, via: 'direct' })
      // A is in no peer list here, so B's own key does not go with it (#1618 review).
      expect(alpha.signed).toEqual([{ url: '/a2a/link-check', key: undefined }])
      const state = await (await fetch(`${b.baseUrl}/__dsh_a2a/state`, { headers: { 'X-API-Key': 'b-only' } })).json() as Record<string, any>
      expect([state.relayHopTaken, state.relayCheckTaken, state.relayHopRefused]).toEqual([1, 1, {}])

      // The same signed check without the relay's proof is a direct one: it needs the key B keeps, and A in B's peers.
      expect((await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...signed }, body })).status).toBe(404)
      expect(alpha.cardReads).toEqual([])
      expect(relay.cardReads).toEqual([])

      // A way back that hangs is told as such within the limit it was given (here 12 s made 50 ms), not when its own request
      // gives up (5 s straight, 20 s through a relay): the relay in front waits 15 s for this answer (#1618).
      alpha.hang()
      const real = AbortSignal.timeout.bind(AbortSignal)
      const limits = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => real(ms === 12_000 ? 50 : ms))
      try {
        const started = Date.now()
        expect((await (await relayed(sign())).json() as Record<string, any>).reverse).toMatchObject({ status: 'unreachable', via: 'direct' })
        expect(Date.now() - started).toBeLessThan(4_000)
      } finally { limits.mockRestore() }
    } finally {
      await b.dispose()
      await alpha.close()
      await relay.close()
    }
  })
})
