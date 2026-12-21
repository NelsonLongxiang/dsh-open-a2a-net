// @vitest-environment node
/**
 * #1477 3b-3b-ii-c on real hosts: A's own route to B goes through the relay its owner's sender grant names. R forwards it
 * under the grant its owner approved, B takes it under the grant its owner confirmed, and A's task row keeps the grant and
 * B's pairing for the result that comes back (docs/design/1477-relay-send.md). 3b-3b-ii-d: B's final result comes back
 * the same way and settles A's task; a 404 after an attempt that ended unknown stays unknown (docs/design/1477-relay-back.md).
 */
import { createPrivateKey } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { PairedPeers } from '../../src/paired-peers.ts'
import { signRelayResult } from '../../src/relay-result.ts'
import { TaskLedger } from '../../src/task-ledger.ts'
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
  it('A\'s own route goes through R under its sender grant, B takes it, and B\'s final result comes back through R and settles A\'s task; a task still running when B\'s pinned keys go off is listed and finishes through R; a 404 after an unknown attempt stays unknown', async () => {
    const b = await bootNode({
      name: 'B', session: 'send-b', team: 'beta', sessionNodes: true, teamScope: true, originClaimPinnedKeys: true,
      home: seedCanvasHistory(tmpHome(), [{ name: 'ops', members: [CALLER] }]),
    })
    const bootR = async (more: { home?: string; port?: number; isolated?: boolean } = {}) =>
      await bootNode({ name: 'R', session: 'send-r', team: 'relay', sessionNodes: true, originClaimPinnedKeys: true, agentId: 'session-fedcba9876543210', ...more })
    let r = await bootR()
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
      const [r1, b1] = [await state(r), await state(b)]
      expect([r1.relayForwarded, r1.relayForwardRefused, b1.relayHopTaken, b1.relayHopRefused]).toEqual([1, {}, 1, {}])
      // The routing facts are on the ledger row itself (the state face shows a summary of it).
      const rowOf = (): Record<string, unknown> | undefined => Object.values(JSON.parse(readFileSync(join(a.home, 'a2a', 'tasks.json'), 'utf8')) as Record<string, unknown>)
        .flatMap(value => Array.isArray(value) ? value as Array<Record<string, unknown>> : []).find(row => row.taskId === result.task_id)
      const bKey = await keyOf(b)
      await vi.waitFor(() => expect(rowOf(), JSON.stringify(rowOf())).toMatchObject({ relayGrantId: grantId, targetPairId: AB, peerKey: bKey }))

      // 3b-3b-ii-d: B's own final result goes back through R under the same grant, and A settles the task. B is not seeded
      // with A, so only the check before sending stops the peer lane; were the result sent on that lane, it would still
      // reach A on loopback. R's counts below, not the settlement, pin that it went through R.
      await vi.waitFor(() => expect(new TaskLedger(join(a.home, 'a2a', 'tasks.json')).archive().find(row => row.taskId === result.task_id)?.endedBy).toBe('receipt'))
      const [r2, a2] = [await state(r), await state(a)]
      expect([r2.relayForwarded, r2.relayResultsForwarded, r2.relayResultsForwardRefused, a2.relayResultSettled]).toEqual([1, 1, {}, 1])
      expect(new TaskLedger(join(b.home, 'a2a', 'tasks.json')).archive().find(row => row.taskId === result.task_id)).toMatchObject({ direction: 'inbound', relayGrantId: grantId })

      // Another result for the same task, signed with B's node key for A: R's sender goes through the host's only way out.
      const text = `[A2A receipt] task ${String(result.task_id)} done\n{"outcome":"completed","disposition":"result"}\nAnother answer.\n`
      const signedResult = signRelayResult(Buffer.from(text, 'utf8'), new URL(a.baseUrl).origin, createPrivateKey(readFileSync(join(b.home, 'a2a', 'node-key.pem'))))
      if (!signedResult.ok) throw new Error('the result was not signed')
      // A socket kept alive to R before a restart may be gone: try a fresh one (the same result again is A's to dedupe).
      const sendBack = async (): Promise<Response> => {
        for (let attempt = 1; ; attempt++) {
          try { return await fetch(`${r.baseUrl}/a2a/relay/${grantId}/result`, { method: 'POST', headers: { 'Content-Type': 'text/plain; charset=utf-8', ...signedResult.headers }, body: text }) }
          catch (error) { if (attempt >= 3) throw error }
        }
      }
      // Restarted isolated, R carries nothing; restarted as it was, it hands A's answer back: A keeps the first result.
      const rAt = { home: r.home, port: Number(new URL(r.baseUrl).port) }
      await r.dispose()
      r = await bootR({ ...rAt, isolated: true })
      const blocked = await sendBack()
      expect(`${String(blocked.status)} ${await blocked.text()}`).toBe(`502 ${JSON.stringify({ ok: false, code: 'relay-unreachable' })}`)
      await r.dispose()
      r = await bootR(rAt)
      const back = await sendBack()
      expect(`${String(back.status)} ${await back.text()}`).toBe(`409 ${JSON.stringify({ ok: false, code: 'relay-result-conflict' })}`)
      const [r3, a3] = [await state(r), await state(a)]
      expect([r3.relayResultsForwarded, r3.relayResultsForwardRefused, a3.relayResultSettled, a3.relayResultConflict]).toEqual([1, {}, 1, 1])

      // #1477 L8 A: B's owner turns pinned keys off while B still runs a relayed task. B lists it at that moment, and the
      // task finishes as it entered: its result still goes back through R and settles A's task. The switch goes on again.
      const bAgent = b.agents.agent as unknown as { steer: (payload: unknown) => void }
      const steerB = bAgent.steer
      let running: unknown
      bAgent.steer = payload => { running = payload }
      const third = await a.ctx.tools.get('a2a_route')!.execute({ team: TARGET, message: 'running at the rollback', async: true }, runContext(a.agents.agent)) as Record<string, any>
      expect(third, JSON.stringify(third)).toMatchObject({ ok: true, task_status: 'TASK_STATE_DELIVERED' })
      await vi.waitFor(() => expect(running).toBeDefined())
      expect(await asOwnerOn(b, '/__dsh_a2a/owner-settings', { network: { originClaimPinnedKeys: false } })).toMatchObject({ ok: true })
      const rollback = JSON.parse(readFileSync(join(b.home, 'a2a', 'relay-rollback.json'), 'utf8')) as { at: string; tasks: Array<Record<string, unknown>> }
      expect(rollback.tasks.map(task => task.taskId)).toEqual([third.task_id])
      expect(rollback.tasks[0]).toMatchObject({ relayGrantId: grantId, team: TARGET })
      expect((await state(b)).relayRollback).toEqual({ at: rollback.at, tasks: 1 })
      bAgent.steer = steerB
      steerB(running)
      await vi.waitFor(() => expect(new TaskLedger(join(a.home, 'a2a', 'tasks.json')).archive().find(row => row.taskId === third.task_id)?.endedBy).toBe('receipt'))
      expect((await state(r)).relayResultsForwarded).toBe(2)
      expect(await asOwnerOn(b, '/__dsh_a2a/owner-settings', { network: { originClaimPinnedKeys: true } })).toMatchObject({ ok: true })

      // A second task B holds until R is back isolated: B's result gets 502 and stays unknown. R's owner then revokes the
      // grant: B's next attempt gets 404, which after an unknown attempt stays unknown (relay-back §5).
      const agentB = b.agents.agent as unknown as { steer: (payload: unknown) => void }
      const answer = agentB.steer
      let held: unknown
      agentB.steer = payload => { held = payload }
      const second = await a.ctx.tools.get('a2a_route')!.execute({ team: TARGET, message: 'held at B', async: true }, runContext(a.agents.agent)) as Record<string, any>
      expect(second, JSON.stringify(second)).toMatchObject({ ok: true, task_status: 'TASK_STATE_DELIVERED' })
      await vi.waitFor(() => expect(held).toBeDefined())
      await r.dispose()
      r = await bootR({ ...rAt, isolated: true })
      r.ctx.plugin(MockGuiConnection)
      answer(held)
      const recordOf = () => new TaskLedger(join(b.home, 'a2a', 'tasks.json')).receipts().find(record => record.taskId === second.task_id)
      await vi.waitFor(() => expect(recordOf(), JSON.stringify(recordOf())).toMatchObject({ phase: 'sending', code: 'RECEIPT_RELAY_UNREACHABLE' }), { timeout: 10_000 })
      expect(await owner(r, { action: 'revoke', id: grantId })).toMatchObject({ ok: true })
      await vi.waitFor(() => expect(recordOf(), JSON.stringify(recordOf())).toMatchObject({ phase: 'blocked', code: 'RECEIPT_ACCEPTANCE_UNKNOWN' }), { timeout: 15_000 })
    } finally {
      await a.dispose()
      await r.dispose()
      await b.dispose()
    }
  })
})
