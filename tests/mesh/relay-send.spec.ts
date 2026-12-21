// @vitest-environment node
/**
 * #1477 3b-3b-ii-c on real hosts: A's own route to B goes through the relay its owner's sender grant names. R forwards it
 * under the grant its owner approved, B takes it under the grant its owner confirmed, and A's task row keeps the grant and
 * B's pairing for the result that comes back (docs/design/1477-relay-send.md).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { PairedPeers } from '../../src/paired-peers.ts'
import { seedCanvasHistory } from '../fixtures/canvas-history.ts'
import { bootNode, MockGuiConnection, mockGuiLogin, runContext, steerText, tmpHome } from './harness.ts'

vi.setConfig({ testTimeout: 60_000 })

// A pairing has one id at both ends (docs/design/1477-relay-hop.md §2 item 1).
const AB = 'pair_00000000000000a1'
const AR = 'pair_00000000000000a2'
const RB = 'pair_00000000000000b2'
const A_SESSION = 'session-0a1b2c3d4e5f6789'
const CALLER = 'alpha/0a1b2c3d'
const TARGET = 'beta/01234567'

describe('#1477 3b-3b-ii-c: A routes to B through R', () => {
  it('A\'s own route goes through R under its sender grant, B takes it, and A\'s task row keeps the grant and B\'s pairing', async () => {
    const b = await bootNode({
      name: 'B', session: 'send-b', team: 'beta', sessionNodes: true, teamScope: true, originClaimPinnedKeys: true,
      home: seedCanvasHistory(tmpHome(), [{ name: 'ops', members: [CALLER] }]),
    })
    const r = await bootNode({ name: 'R', session: 'send-r', team: 'relay', sessionNodes: true, originClaimPinnedKeys: true, agentId: 'session-fedcba9876543210' })
    const a = await bootNode({ name: 'A', session: 'send-a', team: 'alpha', sessionNodes: true, teamScope: false, peers: [b.baseUrl], agentId: A_SESSION })
    for (const node of [a, b, r]) node.ctx.plugin(MockGuiConnection)
    try {
      const keyOf = async (node: { baseUrl: string }) => ((await (await fetch(`${node.baseUrl}/.well-known/agent-card.json`)).json()) as { publicKey: string }).publicKey
      const review = { by: 'browser-owner' as const, at: new Date().toISOString(), basis: 'pairing-confirmation' as const }
      const pairs = [
        [a.home, AB, 'beta', b.baseUrl, await keyOf(b)],
        [a.home, AR, 'relay', r.baseUrl, await keyOf(r)],
        [b.home, AB, 'alpha', a.baseUrl, await keyOf(a)],
        [b.home, RB, 'relay', r.baseUrl, await keyOf(r)],
        [r.home, AR, 'alpha', a.baseUrl, await keyOf(a)],
        [r.home, RB, 'beta', b.baseUrl, await keyOf(b)],
      ] as const
      for (const [home, id, team, url, publicKey] of pairs) {
        expect(new PairedPeers(join(home, 'a2a', 'paired-peers.json')).add({ id, name: team, baseUrl: url, team, publicKey, audiences: [url], verifiedCallerUrls: [url], review }).ok).toBe(true)
      }
      const asOwner = { 'Content-Type': 'application/json', ...mockGuiLogin() }
      const asOwnerOn = async (node: { baseUrl: string }, path: string, body: Record<string, unknown>) => {
        const res = await fetch(`${node.baseUrl}${path}`, { method: 'POST', headers: asOwner, body: JSON.stringify(body) })
        const text = await res.text()
        try { return JSON.parse(text) as Record<string, any> } catch { throw new Error(`${path} answered ${String(res.status)}: ${text}`) }
      }
      // A's and B's sessions joined; B's owner admits A's session on a canvas team (N3/N4).
      expect((await fetch(`${a.baseUrl}/__dsh_a2a/join`, { method: 'POST', headers: asOwner, body: JSON.stringify({ id: A_SESSION }) })).status).toBe(200)
      expect((await fetch(`${b.baseUrl}/__dsh_a2a/join`, { method: 'POST', headers: asOwner, body: JSON.stringify({ id: 'session-0123456789abcdef' }) })).status).toBe(200)
      expect(await asOwnerOn(b, '/__dsh_a2a/canvas', { action: 'create', name: 'ops' })).toMatchObject({ ok: true })
      expect(await asOwnerOn(b, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: CALLER })).toMatchObject({ ok: true })
      // Three owners: R approves, B confirms as the receiver, A confirms as the sender.
      const owner = async (node: { baseUrl: string }, body: Record<string, unknown>) => await asOwnerOn(node, '/__dsh_a2a/relay-grants', body)
      const period = { notBefore: new Date(Date.now() - 60_000).toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString() }
      const approved = await owner(r, { action: 'approve', sourcePairId: AR, targetPairId: RB, scope: ['direct'], ...period })
      expect(approved).toMatchObject({ ok: true, grant: { role: 'relay', generation: 1 } })
      const grantId = approved.grant.id as string
      expect(await owner(b, { action: 'confirm', id: grantId, role: 'receiver', generation: 1, relayPairId: RB, sourcePairId: AB, scope: ['direct'], ...period })).toMatchObject({ ok: true })
      expect(await owner(a, { action: 'confirm', id: grantId, role: 'sender', generation: 1, relayPairId: AR, targetPairId: AB, scope: ['direct'], ...period })).toMatchObject({ ok: true })

      const state = async (node: { baseUrl: string }) => (await (await fetch(`${node.baseUrl}/__dsh_a2a/state`)).json()) as Record<string, any>
      const result = await a.ctx.tools.get('a2a_route')!.execute({ team: TARGET, message: 'through the relay', async: true }, runContext(a.agents.agent)) as Record<string, any>
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, task_status: 'TASK_STATE_DELIVERED' })
      expect(b.steered.map(payload => steerText(payload)).some(text => text.includes('through the relay'))).toBe(true)
      expect(await state(r)).toMatchObject({ relayForwarded: 1, relayForwardRefused: {} })
      expect(await state(b)).toMatchObject({ relayHopTaken: 1, relayHopRefused: {} })
      // The routing facts are on the ledger row itself (the state face shows a summary of it).
      const rowOf = (): Record<string, unknown> | undefined => Object.values(JSON.parse(readFileSync(join(a.home, 'a2a', 'tasks.json'), 'utf8')) as Record<string, unknown>)
        .flatMap(value => Array.isArray(value) ? value as Array<Record<string, unknown>> : []).find(row => row.taskId === result.task_id)
      const bKey = await keyOf(b)
      await vi.waitFor(() => expect(rowOf(), JSON.stringify(rowOf())).toMatchObject({ relayGrantId: grantId, targetPairId: AB, peerKey: bKey }))
    } finally {
      await a.dispose()
      await r.dispose()
      await b.dispose()
    }
  })
})
