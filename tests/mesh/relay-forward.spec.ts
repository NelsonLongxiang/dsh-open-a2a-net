// @vitest-environment node
/**
 * #1477 3b-3b-ii-a on real hosts: A hands the relay R the request it would send B, R forwards it under the grant its owner
 * approved, and B takes it under the grant its owner confirmed. B has an apiKey and R forwards no key: the relayed claim
 * decides the request on B alone (docs/design/1477-relay-forward.md §5).
 */
import { generateKeyPairSync } from 'node:crypto'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { encodePublicKey } from '../../src/card.ts'
import { signOriginClaim } from '../../src/origin-claim.ts'
import { PairedPeers } from '../../src/paired-peers.ts'
import { TaskLedger } from '../../src/task-ledger.ts'
import { seedCanvasHistory } from '../fixtures/canvas-history.ts'
import { bootNode, MockGuiConnection, mockGuiLogin, steerText, tmpHome } from './harness.ts'

/**
 * A paired host that answers every request with 503, so its card can never be read; the unsigned reads are counted. B's
 * final result coming back through R (3b-3b-ii-d) is a POST, not a read.
 */
async function unreachableHost() {
  const cardReads: string[] = []
  const server = createServer((req, res) => {
    // B's discovery reads A's card signed, as for any peer; a claim checked online would read it unsigned.
    if (req.method === 'GET' && req.headers['x-a2a-caller'] === undefined) cardReads.push(`${req.method} ${req.url ?? ''}`)
    res.writeHead(503).end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`
  return { url, cardReads, close: () => new Promise<void>(resolve => server.close(() => resolve())) }
}

// A pairing has one id at both ends (docs/design/1477-relay-hop.md §2 item 1).
const AB = 'pair_00000000000000a1'
const AR = 'pair_00000000000000a2'
const RB = 'pair_00000000000000b2'
const API_KEY = 'relay-fixture-key'
const CALLER = 'alpha/0a1b2c3d'
const TARGET = 'beta/01234567'
/** A session A's claim (signed as alpha) does not cover. */
const STRAY = 'delta/0a1b2c3d'

describe('#1477 3b-3b-ii-a: R forwards A\'s request to B', () => {
  it('B takes it under its confirmed grant without a key; R refuses an unknown grant and hands back what B answers', async () => {
    const alpha = await unreachableHost()
    const b = await bootNode({
      name: 'B', session: 'relay-b', team: 'beta', sessionNodes: true, teamScope: true, peers: [alpha.url], originClaimPinnedKeys: true, apiKey: API_KEY,
      home: seedCanvasHistory(tmpHome(), [{ name: 'ops', members: [CALLER, STRAY] }]),
    })
    const r = await bootNode({ name: 'R', session: 'relay-r', team: 'relay', sessionNodes: true, originClaimPinnedKeys: true, agentId: 'session-fedcba9876543210' })
    b.ctx.plugin(MockGuiConnection)
    r.ctx.plugin(MockGuiConnection)
    try {
      const aKey = generateKeyPairSync('ed25519')
      const keyOf = async (node: { baseUrl: string }) => ((await (await fetch(`${node.baseUrl}/.well-known/agent-card.json`)).json()) as { publicKey: string }).publicKey
      const review = { by: 'browser-owner' as const, at: new Date().toISOString(), basis: 'pairing-confirmation' as const }
      const pairs = [
        [b.home, AB, 'alpha', alpha.url, encodePublicKey(aKey.publicKey)],
        [b.home, RB, 'relay', r.baseUrl, await keyOf(r)],
        [r.home, AR, 'alpha', alpha.url, encodePublicKey(aKey.publicKey)],
        [r.home, RB, 'beta', b.baseUrl, await keyOf(b)],
      ] as const
      for (const [home, id, team, url, publicKey] of pairs) {
        expect(new PairedPeers(join(home, 'a2a', 'paired-peers.json')).add({ id, name: team, baseUrl: url, team, publicKey, audiences: [url], verifiedCallerUrls: [url], review }).ok).toBe(true)
      }
      const asOwner = { 'Content-Type': 'application/json', ...mockGuiLogin() }
      // B's owner admits A's session: a canvas team with A's session as a remote member, and B's session joined (N3/N4).
      const asOwnerOn = async (node: { baseUrl: string }, path: string, body: Record<string, unknown>) => {
        const res = await fetch(`${node.baseUrl}${path}`, { method: 'POST', headers: asOwner, body: JSON.stringify(body) })
        const text = await res.text()
        try { return JSON.parse(text) as Record<string, any> } catch { throw new Error(`${path} answered ${String(res.status)}: ${text}`) }
      }
      expect((await fetch(`${b.baseUrl}/__dsh_a2a/join`, { method: 'POST', headers: asOwner, body: JSON.stringify({ id: 'session-0123456789abcdef' }) })).status).toBe(200)
      expect(await asOwnerOn(b, '/__dsh_a2a/canvas', { action: 'create', name: 'ops' })).toMatchObject({ ok: true })
      expect(await asOwnerOn(b, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: CALLER })).toMatchObject({ ok: true })
      const owner = async (node: { baseUrl: string }, body: Record<string, unknown>) => await asOwnerOn(node, '/__dsh_a2a/relay-grants', body)
      const period = { notBefore: new Date(Date.now() - 60_000).toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString() }
      const approved = await owner(r, { action: 'approve', sourcePairId: AR, targetPairId: RB, scope: ['direct'], ...period })
      expect(approved).toMatchObject({ ok: true, grant: { role: 'relay', generation: 1 } })
      const grantId = approved.grant.id as string
      expect(await owner(b, { action: 'confirm', id: grantId, role: 'receiver', generation: 1, relayPairId: RB, sourcePairId: AB, scope: ['direct'], ...period })).toMatchObject({ ok: true })

      const state = async (node: { baseUrl: string }) => {
        // B's control face takes its apiKey.
        const res = await fetch(`${node.baseUrl}/__dsh_a2a/state`, { headers: node === b ? { 'X-API-Key': API_KEY } : {} })
        const text = await res.text()
        try { return JSON.parse(text) as Record<string, any> } catch { throw new Error(`state of ${node === b ? "B" : "R"} answered ${String(res.status)}: ${text.slice(0, 300)}`) }
      }
      const message = (task: string, caller = CALLER) => JSON.stringify({ team: TARGET, message: 'through the relay', caller_session: caller, task_id: task, context_id: 'relay-context', wait: false })
      /** A's request as A would send it to B, handed to R. */
      const viaRelay = async (task: string, grant = grantId, caller = CALLER) => {
        const body = message(task, caller)
        const signed = signOriginClaim({ url: `${b.baseUrl}/a2a/direct`, method: 'POST', body }, { caller: 'alpha', callerUrl: alpha.url, privateKey: aKey.privateKey, unbound: true, now: Date.now() })
        const res = await fetch(`${r.baseUrl}/a2a/relay/${grant}/direct`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...signed }, body })
        return { status: res.status, body: await res.text() }
      }
      /** An answer's JSON, or why it is not JSON. */
      const parsed = (answer: { status: number; body: string }): Record<string, any> => {
        try { return JSON.parse(answer.body) as Record<string, any> } catch { throw new Error(`answered ${String(answer.status)}: ${JSON.stringify(answer.body)}`) }
      }
      /** Straight to B, with no key. */
      const straight = async (task: string, headers: Record<string, string> = {}) => {
        const res = await fetch(`${b.baseUrl}/a2a/direct`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: message(task) })
        return { status: res.status, body: await res.text() }
      }

      // Taken: R checked A's claim and the grant its owner approved, B checked both proofs and the grant its owner confirmed.
      const taken = await viaRelay('relay-forward-1')
      expect(taken.status).toBe(200)
      expect(parsed(taken), taken.body).toMatchObject({ delivered: true })
      expect(b.steered.map(payload => steerText(payload)).some(text => text.includes('(task relay-forward-1)'))).toBe(true)
      const [b1, r1] = [await state(b), await state(r)]
      expect([b1.relayHopTaken, b1.relayHopRefused, r1.relayForwarded, r1.relayForwardRefused]).toEqual([1, {}, 1, {}])

      // A session B's owner admitted, outside the zone A's claim covers: B takes it unproven (claim-mismatch), so the task
      // has no lane back. Its result does not go through R (relay-back §3): the receipt waits for a lane, untried, as
      // before the relay, and B's outbox still restores (each read here restores it).
      expect(await asOwnerOn(b, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: STRAY })).toMatchObject({ ok: true })
      const stray = await viaRelay('relay-forward-stray', grantId, STRAY)
      expect(parsed(stray), stray.body).toMatchObject({ delivered: true })
      const strayRecord = () => new TaskLedger(join(b.home, 'a2a', 'tasks.json')).receipts().find(record => record.taskId === 'relay-forward-stray')
      await vi.waitFor(() => expect(strayRecord(), JSON.stringify(strayRecord())).toMatchObject({ phase: 'ready', attempts: 0, code: 'RECEIPT_ROUTE_UNAVAILABLE', lane: { kind: 'unresolved' } }), { timeout: 10_000 })

      // R: a grant its owner never approved is the same opaque 404 as any other refusal about its records.
      expect(await viaRelay('relay-forward-2', 'grant_00000000000000ff')).toEqual({ status: 404, body: JSON.stringify({ ok: false }) })
      // B: without the key, a request that says it came through a relay is the relay check's to refuse; any other meets the key gate.
      expect(parsed(await straight('relay-forward-3', { 'X-A2A-Relay-Ts': String(Date.now()) }))).toMatchObject({ reason: 'relay-hop', delivered: false })
      expect((await straight('relay-forward-4')).status).toBe(401)
      // B's owner revokes the receiver grant: R still forwards, and hands back B's refusal as B sent it.
      expect(await owner(b, { action: 'revoke', id: grantId })).toMatchObject({ ok: true })
      const refused = await viaRelay('relay-forward-5')
      expect(refused.status).toBe(200)
      expect(parsed(refused)).toMatchObject({ reason: 'relay-hop', delivered: false })

      const [r2, b2] = [await state(r), await state(b)]
      expect([r2.relayForwarded, r2.relayForwardRefused, b2.relayHopTaken, b2.relayHopRefused]).toEqual([3, { grant: 1 }, 2, { input: 1, grant: 1 }])
      // Neither R nor B went online for A's card: both checked A's claim under the key they pinned.
      expect(alpha.cardReads, alpha.cardReads.join('; ')).toEqual([])
    } finally {
      await r.dispose()
      await b.dispose()
      await alpha.close()
    }
  })
})
