// @vitest-environment node
/**
 * #1477 3b-3b-ii-c on real hosts: A's own route to B goes through the relay its owner's sender grant names. R forwards it
 * under the grant its owner approved, B takes it under the grant its owner confirmed, and A's task row keeps the grant and
 * B's pairing for the result that comes back (docs/design/1477-relay-send.md). 3b-3b-ii-d: B's final result comes back
 * the same way and settles A's task; a 404 after an attempt that ended unknown stays unknown (docs/design/1477-relay-back.md).
 */
import { createPrivateKey } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { canvasOwnerFingerprint } from '../../src/canvas-id.ts'
import { PairedPeers } from '../../src/paired-peers.ts'
import { hostKeyFingerprint } from '../../src/pair-intake.ts'
import { signRecoveryProposal } from '../../src/request-recovery.ts'
import { RequestRecoveryRuntime } from '../../src/request-recovery-runtime.ts'
import { signRelayResult } from '../../src/relay-result.ts'
import { TaskLedger } from '../../src/task-ledger.ts'
import { seedCanvasHistory } from '../fixtures/canvas-history.ts'
import { bootNode, MockGuiConnection, mockGuiLogin, reservePorts, runContext, steerText, tmpHome } from './harness.ts'

vi.setConfig({ testTimeout: 60_000 })

// A pairing has one id at both ends (docs/design/1477-relay-hop.md §2 item 1).
const AB = 'pair_00000000000000a1'
const AR = 'pair_00000000000000a2'
const RB = 'pair_00000000000000b2'
const A_SESSION = 'session-0a1b2c3d4e5f6789'
const CALLER = 'alpha/0a1b2c3d'
const B_SESSION = 'session-0123456789abcdef'
const TARGET = 'beta/01234567'
/** What a session heard that begins one of its messages with this text, or its header with it. */
const heard = (node: { steered: unknown[] }, text: string): string[] => node.steered
  .map(payload => (payload as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? steerText(payload)).filter(said => said.replace(/^\[A2A direct\][^\n]*\n\n/, '').startsWith(text))
/** The answer to a task as the session that asked hears it: one receipt, under the header a receipt sent straight has. */
const itsAnswer = (taskId: unknown, from: { baseUrl: string }, to: string): unknown[] =>
  [expect.stringMatching(new RegExp(`^\\[A2A direct\\] \\(task r-[\\w-]{12}\\) 已验证来源 ${new URL(from.baseUrl).origin} \\S.* \\(routed to ${to}\\) sent:\\n\\n\\[A2A receipt\\] task ${String(taskId)} `))]

type Host = Awaited<ReturnType<typeof bootNode>>
const keyOf = async (node: Host) => ((await (await fetch(`${node.baseUrl}/.well-known/agent-card.json`)).json()) as { publicKey: string }).publicKey
/** One of a host's owner's own acts, from the page. */
const owner = async (node: Host, body: Record<string, unknown>, path = '/__dsh_a2a/relay-grants') => {
  const res = await fetch(`${node.baseUrl}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...mockGuiLogin() }, body: JSON.stringify(body) })
  return await res.json() as Record<string, any>
}
/** A and B each paired with R and with each other, and a grant each way through R that both ends confirmed. */
const pairThroughR = async (a: Host, b: Host, r: Host, unreviewed?: { home: string; id: string }): Promise<{ grantId: string; reverseId: string }> => {
  const review = { by: 'browser-owner' as const, at: new Date().toISOString(), basis: 'pairing-confirmation' as const }
  for (const [home, id, team, url, publicKey] of [
    [a.home, AB, 'beta', b.baseUrl, await keyOf(b)],
    [a.home, AR, 'relay', r.baseUrl, await keyOf(r)],
    [b.home, AB, 'alpha', a.baseUrl, await keyOf(a)],
    [b.home, RB, 'relay', r.baseUrl, await keyOf(r)],
    [r.home, AR, 'alpha', a.baseUrl, await keyOf(a)],
    [r.home, RB, 'beta', b.baseUrl, await keyOf(b)],
  ] as const) {
    const reviewed = home !== unreviewed?.home || id !== unreviewed.id
    expect(new PairedPeers(join(home, 'a2a', 'paired-peers.json')).add({ id, name: team, baseUrl: url, team, publicKey, audiences: [url], verifiedCallerUrls: [url], ...(reviewed ? { review } : {}) }).ok).toBe(true)
  }
  const period = { notBefore: new Date(Date.now() - 60_000).toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString() }
  const approved = await owner(r, { action: 'approve-pair', sourcePairId: AR, targetPairId: RB, scope: ['direct'], ...period })
  expect(approved, JSON.stringify(approved)).toMatchObject({ ok: true, grant: { role: 'relay' }, reverse: { role: 'relay' } })
  const [grantId, reverseId] = [approved.grant.id as string, approved.reverse.id as string]
  for (const [node, body] of [
    [a, { id: grantId, role: 'sender', relayPairId: AR, targetPairId: AB }],
    [a, { id: reverseId, role: 'receiver', relayPairId: AR, sourcePairId: AB }],
    [b, { id: grantId, role: 'receiver', relayPairId: RB, sourcePairId: AB }],
    [b, { id: reverseId, role: 'sender', relayPairId: RB, targetPairId: AB }],
  ] as const) {
    expect(await owner(node, { action: 'confirm', generation: 1, scope: ['direct'], ...period, ...body })).toMatchObject({ ok: true })
  }
  return { grantId, reverseId }
}
/** Every request the hosts send, and those the two hosts send each other without a relay hop: there must be none (#1622 review). */
const watchRequests = (ends: () => readonly [Host, Host]) => {
  const sent: string[] = [], straight: string[] = []
  const raw = globalThis.fetch
  const origin = (url: string) => { try { return new URL(url).origin } catch { return '' } }
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const line = `${init?.method ?? 'GET'} ${String(input)}`
    sent.push(line)
    const headers = new Headers(init?.headers as HeadersInit | undefined)
    const [to, by] = [origin(String(input)), origin(headers.get('x-a2a-caller-url') ?? '')]
    const [a, b] = ends()
    if (!headers.has('x-a2a-relay-id') && [[a, b], [b, a]].some(([x, y]) => to === origin(x!.baseUrl) && by === origin(y!.baseUrl))) straight.push(line)
    // A socket kept alive to a host before its restart may be gone: a fresh one then.
    return raw(input, init).catch(() => raw(input, init)).catch(() => raw(input, init))
  })
  // A changed canvas alone is told to the other host straight; it reads the card again on its own time when that fails.
  return { sent, straight: () => straight.filter(line => !line.endsWith('/a2a/canvas-changed')), restore: () => { spy.mockRestore() } }
}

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
      // The session that asked hears the answer; the one that gave it is told nothing of its way back.
      await vi.waitFor(() => expect(heard(a, `[A2A receipt] task ${String(result.task_id)} `)).toEqual(itsAnswer(result.task_id, b, CALLER)))
      expect(heard(b, '[A2A receipt delivery blocked]')).toEqual([])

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
      expect(heard(a, `[A2A receipt] task ${String(result.task_id)} `)).toHaveLength(1)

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

describe('#1477 3b-5 slice 6: hosts paired only through R reach each other by team name', () => {
  it('A finds B\'s team among the pairings it reaches through R, reads B\'s card through R, and B\'s result comes back through R; B to A the same; neither is seeded with the other; with the team rule on, once each owner has the other\'s session in a team', async () => {
    const boot = async (name: string, team: string, more: Partial<Parameters<typeof bootNode>[0]> = {}) =>
      await bootNode({ name, session: `alone-${team}`, team, sessionNodes: true, teamScope: false, originClaimPinnedKeys: true, ...more })
    const R_SEAT = { agentId: 'session-fedcba9876543210' }, A_SEAT = { agentId: A_SESSION }
    let r = await boot('R', 'relay', R_SEAT)
    let a = await boot('A', 'alpha', A_SEAT)
    let b = await boot('B', 'beta')
    // A card read through R is a GET on R's card route under the reader's own grant.
    const { sent, straight, restore } = watchRequests(() => [a, b])
    try {
      for (const node of [a, b, r]) node.ctx.plugin(MockGuiConnection)
      // A's pairing with B waits for its owner's review below.
      const { grantId, reverseId } = await pairThroughR(a, b, r, { home: a.home, id: AB })
      // Each sends as a joined session, which expects its result back.
      for (const [node, id] of [[a, A_SESSION], [b, B_SESSION]] as const) {
        expect((await fetch(`${node.baseUrl}/__dsh_a2a/join`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...mockGuiLogin() }, body: JSON.stringify({ id }) })).status).toBe(200)
      }
      // A pairing its owner has not reviewed names no team, a route through R or not, and neither does one with no route
      // through a relay (A's pairing with R itself); once reviewed, B's does.
      for (const [team, message] of [['beta', 'before the review'], ['relay', 'to the relay itself']] as const) {
        const early = await a.ctx.tools.get('a2a_route')!.execute({ team, message, async: true }, runContext(a.agents.agent)) as Record<string, any>
        expect(early, JSON.stringify(early)).toMatchObject({ ok: false, error: expect.stringContaining(`team "${team}" is not published by any configured peer`) })
      }
      expect(await owner(a, { action: 'review-pair', id: AB, fingerprint: hostKeyFingerprint(await keyOf(b)), addresses: [b.baseUrl], basis: 'offline' }, '/__dsh_a2a/pair')).toMatchObject({ ok: true })

      for (const [from, to, team, grant] of [[a, b, 'beta', grantId], [b, a, 'alpha', reverseId]] as const) {
        const message = `to ${team}, through R alone`
        const routed = await from.ctx.tools.get('a2a_route')!.execute({ team, message, async: true }, runContext(from.agents.agent)) as Record<string, any>
        expect(routed, JSON.stringify(routed)).toMatchObject({ ok: true, task_status: 'TASK_STATE_DELIVERED' })
        expect(to.steered.map(payload => steerText(payload)).some(text => text.includes(message))).toBe(true)
        expect(sent).toContain(`GET ${r.baseUrl}/a2a/relay/${grant}/card`)
        const tasks = join(from.home, 'a2a', 'tasks.json')
        await vi.waitFor(() => expect(new TaskLedger(tasks).archive().find(row => row.taskId === routed.task_id)?.endedBy, `${team}: ${readFileSync(tasks, 'utf8')}`).toBe('receipt'))
      }
      // a2a_probe reads B's card through R, as discovery does.
      const throughR = () => sent.filter(line => line === `GET ${r.baseUrl}/a2a/relay/${grantId}/card`).length
      const before = throughR()
      const probed = await a.ctx.tools.get('a2a_probe')!.execute({ url: b.baseUrl }, runContext(a.agents.agent)) as Record<string, any>
      expect(probed, JSON.stringify(probed)).toMatchObject({ results: [expect.objectContaining({ reachable: true, team: 'beta' })] })
      expect(throughR()).toBeGreaterThan(before)
      const state = async (node: { baseUrl: string }) => (await (await fetch(`${node.baseUrl}/__dsh_a2a/state`)).json()) as Record<string, any>
      const relayed = await state(r)
      expect([relayed.relayForwarded, relayed.relayResultsForwarded]).toEqual([2, 2])

      // Restarted with the team rule on, and with the peers a pairing writes: A and B list R, and R lists both. Two sessions
      // write to each other once each owner has the other's session in a team of its own. Each had given up the other's
      // address before the pairing, as nothing answers straight, and another one R lists.
      const GONE = 'http://127.0.0.1:9'
      const evictions = [a.baseUrl, b.baseUrl, GONE].map(url => ({ url, evictedAt: Date.now() }))
      const again = async (node: typeof a, name: string, team: string, more: Partial<Parameters<typeof bootNode>[0]>) => {
        await node.dispose()
        writeFileSync(join(node.home, 'a2a', 'peers.json'), JSON.stringify({ peers: [], evictions }))
        const up = await boot(name, team, { home: node.home, port: Number(new URL(node.baseUrl).port), teamScope: true, ...more })
        up.ctx.plugin(MockGuiConnection)
        return up
      }
      r = await again(r, 'R', 'relay', { ...R_SEAT, peers: [a.baseUrl, b.baseUrl, GONE] })
      a = await again(a, 'A', 'alpha', { ...A_SEAT, peers: [r.baseUrl] })
      b = await again(b, 'B', 'beta', { peers: [r.baseUrl] })
      const route = async (from: typeof a, team: string, message: string) =>
        await from.ctx.tools.get('a2a_route')!.execute({ team, message, async: true }, runContext(from.agents.agent)) as Record<string, any>
      const ways = [[a, b, A_SESSION, CALLER, TARGET], [b, a, B_SESSION, TARGET, CALLER]] as const
      for (const [node, other, own, , theirs] of ways) {
        expect(await route(node, theirs, 'before the teams')).toMatchObject({ ok: false })
        const canvas = async (body: Record<string, unknown>) => await owner(node, body, '/__dsh_a2a/canvas')
        for (const body of [{ action: 'create', name: 'both' }, { action: 'add-member', name: 'both', id: own }]) expect(await canvas(body)).toMatchObject({ ok: true })
        // The page has the paired host all the same, as linked, and offers its session as a member; the other stays away.
        const row = await vi.waitFor(async () => {
          const { remote, peers } = await state(node)
          expect(peers, JSON.stringify({ remote, peers })).toContainEqual(expect.objectContaining({ url: other.baseUrl, link: 'linked' }))
          expect(peers).not.toContainEqual(expect.objectContaining({ url: GONE }))
          const found = (remote as Array<Record<string, unknown>>).find(entry => entry.team === theirs)
          expect(found, JSON.stringify(remote)).toMatchObject({ memberRef: expect.stringContaining(theirs) })
          return found!
        }, { timeout: 10_000 })
        const added = await canvas({ action: 'add-member', name: 'both', id: row.memberRef })
        expect(added, JSON.stringify(added)).toMatchObject({ ok: true })
      }
      for (const [from, to, , own, theirs] of ways) {
        const sentTo = await route(from, theirs, `to ${theirs}, a member of the team`)
        expect(sentTo, JSON.stringify(sentTo)).toMatchObject({ ok: true, task_status: 'TASK_STATE_DELIVERED' })
        expect(heard(to, `to ${theirs}, a member of the team`)).toHaveLength(1)
        await vi.waitFor(() => expect(heard(from, `[A2A receipt] task ${String(sentTo.task_id)} `)).toEqual(itsAnswer(sentTo.task_id, to, own)))
      }
      expect([a, b].flatMap(node => heard(node, '[A2A receipt delivery blocked]'))).toEqual([])
      expect(straight()).toEqual([])
    } finally {
      restore()
      for (const node of [a, b, r]) await node.dispose()
    }
  })

  it('a session on A asks a superagent team of B by the pairing alone, and hears that the team took it and how it ended; A\'s owner cannot lend that team a member, whose work no relay carries', async () => {
    const boot = async (name: string, team: string, more: Partial<Parameters<typeof bootNode>[0]> = {}) => {
      const up = await bootNode({ name, session: `asks-${team}`, team, sessionNodes: true, teamScope: true, originClaimPinnedKeys: true, superagent: true, ...more } as never)
      up.ctx.plugin(MockGuiConnection)
      return up
    }
    const r = await boot('R', 'relay', { agentId: 'session-fedcba9876543210' })
    // B lists nobody, and A learns nobody from another's card: they know each other by the pairing alone.
    const a = await boot('A', 'alpha', { agentId: A_SESSION, peers: [r.baseUrl], referralLearning: false, silent: true })
    const b = await boot('B', 'beta')
    const { straight, restore } = watchRequests(() => [a, b])
    try {
      await pairThroughR(a, b, r)
      const get = async (node: Host, path: string) => await (await fetch(`${node.baseUrl}/__dsh_a2a/${path}`)).json() as Record<string, any>
      const tool = async (node: Host, name: string, args: Record<string, unknown>) => await node.ctx.tools.get(name)!.execute(args, runContext(node.agents.agent)) as Record<string, any>
      for (const [node, id, name] of [[a, A_SESSION, 'mine'], [b, B_SESSION, 'ops']] as const) {
        await owner(node, { id }, '/__dsh_a2a/join')
        expect(await owner(node, { action: 'add-member', name, id }, '/__dsh_a2a/canvas')).toMatchObject({ ok: true })
      }
      const rules = [{ name: 'deps', text: 'Bump a pinned dependency when an agent reports it.' }]
      expect(await owner(b, { action: 'settings', settings: { canvas: 'ops', router: B_SESSION, sources: { a2a: true }, acceptMode: 'auto', bots: { a2a: [CALLER] }, rules } }, '/__dsh_a2a/superagent')).toMatchObject({ ok: true })
      await vi.waitFor(async () => { expect((await get(b, 'superagent')).a2a).toMatchObject({ address: expect.any(String), health: { 'a2a-deposit': { state: 'ready' } } }) }, { timeout: 20_000 })
      // A's page offers the team to ask.
      const { address } = await vi.waitFor(async () => {
        await get(a, 'state')
        const found = ((await get(a, 'superagent/teams')).teams as Array<Record<string, any>>).find(team => team.remote === true)
        expect(found).toMatchObject({ canvas: 'ops', open: true, address: expect.stringMatching(/^beta\/canvas\/ops@[0-9a-f]{8}$/) })
        return found!
      }, { timeout: 20_000 })

      const asked = await tool(a, 'a2a_route', { team: address, message: 'lib-7 has a new version', async: true })
      expect(asked, JSON.stringify(asked)).toMatchObject({ ok: true })
      const candidate = await vi.waitFor(() => { const [text] = heard(b, '[superagent candidate]'); expect(text).toContain(CALLER); return text! }, { timeout: 20_000 })
      const taken = await tool(b, 'superagent_route', { items: [{ trigger_id: /trigger (\S+) · /.exec(candidate)![1]!, kind: 'accept', title: 'bump lib-7', scope: 'one dep', reason: 'matches deps', rules: ['deps'] }] })
      expect(taken, JSON.stringify(taken)).toMatchObject({ results: [{ ok: true }] })
      const answers = () => heard(a, `[A2A receipt] task ${String(asked.task_id)} `)
      await vi.waitFor(() => { expect(answers()).toEqual([expect.stringContaining('"disposition":"acknowledged"')]) }, { timeout: 20_000 })
      expect(await owner(b, { action: 'stop', teamId: '', ticket_id: taken.results[0].ticket_id, reason: 'enough' }, '/__dsh_a2a/superagent')).toMatchObject({ ok: true })
      await vi.waitFor(() => { expect(answers()).toEqual([expect.anything(), expect.stringContaining('"disposition":"result"')]) }, { timeout: 20_000 })
      expect((await get(a, 'state')).archived).toContainEqual(expect.objectContaining({ taskId: asked.task_id, outcome: 'abandoned', settledBy: expect.objectContaining({ chain_role: 'host-face' }) }))

      expect(await owner(a, { action: 'serve', team: address, members: [A_SESSION] }, '/__dsh_a2a/superagent')).toMatchObject({ ok: false, code: 'team', error: expect.stringContaining('a relay carries no work for a team\'s members') })
      expect(straight()).toEqual([])
    } finally {
      restore()
      for (const node of [a, b, r]) await node.dispose()
    }
  })

  it('what goes straight afterwards refuses a host reached through R alone: a member of a team, work lent to another\'s team, a child team, an old request taken up again; and takes it once this host lists it (#1651 review)', async () => {
    const urls = (await reservePorts(3)).map(port => `http://127.0.0.1:${String(port)}`) as [string, string, string]
    const boot = async (name: string, team: string, own: string, peers: readonly string[], agentId?: string) => {
      const up = await bootNode({ name, session: `works-${team}`, team, port: Number(new URL(own).port), peers: [...peers], sessionNodes: true, teamScope: true, originClaimPinnedKeys: true, superagent: true, ...(agentId === undefined ? {} : { agentId }) } as never)
      up.ctx.plugin(MockGuiConnection)
      return up
    }
    // The peers a pairing writes: A and B list R, and R lists both.
    const r = await boot('R', 'relay', urls[2], [urls[0], urls[1]], 'session-fedcba9876543210')
    const a = await boot('A', 'alpha', urls[0], [urls[2]], A_SESSION)
    const b = await boot('B', 'beta', urls[1], [urls[2]])
    const grants = vi.spyOn(RequestRecoveryRuntime.prototype, 'grant')
    try {
      const canvas = async (node: Host, body: Record<string, unknown>) => await owner(node, body, '/__dsh_a2a/canvas')
      const team = async (node: Host, body: Record<string, unknown>) => await owner(node, body, '/__dsh_a2a/superagent')
      const [fromA, fromB] = [canvasOwnerFingerprint(await keyOf(a)), canvasOwnerFingerprint(await keyOf(b))]
      const [guest, host, address] = [`${CALLER}@${fromA}`, `${TARGET}@${fromB}`, `beta/canvas/ops@${fromB}`]
      for (const [node, id, name] of [[a, A_SESSION, 'mine'], [b, B_SESSION, 'ops']] as const) {
        await owner(node, { id }, '/__dsh_a2a/join')
        expect(await canvas(node, { action: 'add-member', name, id })).toMatchObject({ ok: true })
      }
      await pairThroughR(a, b, r)

      // B's owner gives no permit to take up an old request of A's: B would read A's CLI card and answer it straight. The page
      // is not told why; the runtime's own refusal says it.
      const proposal = signRecoveryProposal({
        version: 1, requestId: 'rr-through-a-relay', ticketId: 'ticket', originalCards: ['card'], originalTasks: ['direct-first'], approvalDigest: 'a'.repeat(64), approvalAt: new Date().toISOString(), senderReconciliation: 'checked',
        caller: 'superagent-team/00000000000000c1', cliKey: await keyOf(r), senderHome: urls[0], senderKey: await keyOf(a), receiverHome: urls[1], receiverKey: await keyOf(b), receiverSession: B_SESSION, target: TARGET, message: 'the old request', taskId: 'direct-again', contextId: 'ctx',
      }, createPrivateKey(readFileSync(join(a.home, 'a2a', 'node-key.pem'), 'utf8')))
      expect(await owner(b, { action: 'grant', proposal, reconciliation: 'checked: neither attempt was admitted', checked_not_admitted: true }, '/__dsh_a2a/request-recovery')).toMatchObject({ ok: false })
      await expect(grants.mock.results[0]!.value).rejects.toThrow('is reached through a relay only')

      // A canvas takes A's session as before; it cannot be bound as a team while it holds one, and a team's takes none.
      const refused = { ok: false, error: expect.stringContaining(`${guest} is on a host reached through a relay only`) }
      const bind = { action: 'settings', settings: { canvas: 'ops', router: B_SESSION, sources: { a2a: true } } }
      expect(await canvas(b, { action: 'add-member', name: 'ops', id: guest })).toMatchObject({ ok: true })
      expect(await team(b, bind)).toMatchObject(refused)
      expect(await canvas(b, { action: 'remove-member', name: 'ops', id: guest })).toMatchObject({ ok: true })
      expect(await team(b, bind)).toMatchObject({ ok: true })
      expect(await canvas(b, { action: 'add-member', name: 'ops', id: guest })).toMatchObject(refused)
      // Nor does A lend that team a member or take it as a child, also with B's session in a canvas of its own.
      const serve = { action: 'serve', team: address, members: [A_SESSION] }, child = { action: 'add-team', name: 'mine', team: address }
      expect(await canvas(a, { action: 'add-member', name: 'mine', id: host })).toMatchObject({ ok: true })
      expect(await canvas(a, { action: 'set-root', name: 'mine', root: true })).toMatchObject({ ok: true })
      expect(await team(a, serve)).toMatchObject({ ok: false, code: 'team', error: expect.stringContaining('a relay carries no work for a team\'s members') })
      expect(await canvas(a, child)).toMatchObject({ ok: false, error: expect.stringContaining('is not a linked peer') })

      // An owner who lists the other's host is taken to reach it straight; the pairing alone has the other's card list this one back.
      const settings = async (node: Host, peers: Record<string, string>) => expect(await owner(node, { network: { peers } }, '/__dsh_a2a/owner-settings')).toMatchObject({ ok: true })
      await settings(a, { add: urls[1] })
      await vi.waitFor(async () => { expect(await canvas(a, child)).toMatchObject({ ok: true }) }, { timeout: 20_000 })
      expect(await team(a, serve)).toMatchObject({ ok: true })
      expect(await canvas(b, { action: 'add-member', name: 'ops', id: guest })).toMatchObject(refused)
      // B's lists A by an address the pairing does not have: work goes there straight.
      const straight = urls[0].replace('127.0.0.1', 'localhost')
      await settings(b, { add: straight })
      await vi.waitFor(async () => { expect(await canvas(b, { action: 'add-member', name: 'ops', id: guest })).toMatchObject({ ok: true }) }, { timeout: 20_000 })
      const read = async (path: string) => await (await fetch(`${b.baseUrl}/__dsh_a2a/${path}`)).json() as Record<string, any>
      // Its work goes to the listed address, whichever of the host's two cards was read last.
      for (let i = 0; i < 10; i++) {
        for (const peers of [{ remove: straight }, { add: straight }]) await settings(b, peers)
        await vi.waitFor(async () => { expect((await read('state')).peers).toContainEqual(expect.objectContaining({ url: straight, link: 'linked' })) }, { timeout: 20_000, interval: 10 })
        expect((await read('superagent')).executor.remoteMembers).toMatchObject([{ ref: guest, url: straight }])
      }
    } finally {
      grants.mockRestore()
      for (const node of [a, b, r]) await node.dispose()
    }
  })

  it('a host this one lists is reached straight, though that host lists this one by another address', async () => {
    const urls = (await reservePorts(3)).map(port => `http://127.0.0.1:${String(port)}`) as [string, string, string]
    const boot = async (name: string, team: string, own: string, peers: readonly string[], agentId?: string) => {
      const up = await bootNode({ name, session: `lists-${team}`, team, port: Number(new URL(own).port), peers: [...peers], sessionNodes: true, originClaimPinnedKeys: true, superagent: true, ...(agentId === undefined ? {} : { agentId }) } as never)
      up.ctx.plugin(MockGuiConnection)
      return up
    }
    const r = await boot('R', 'relay', urls[2], [urls[0], urls[1]], 'session-fedcba9876543210')
    const a = await boot('A', 'alpha', urls[0], [urls[2], urls[1]], A_SESSION)
    const b = await boot('B', 'beta', urls[1], [urls[2], urls[0].replace('127.0.0.1', 'localhost')], B_SESSION)
    try {
      const canvas = async (node: Host, body: Record<string, unknown>) => await owner(node, body, '/__dsh_a2a/canvas')
      for (const [node, id, name] of [[a, A_SESSION, 'mine'], [b, B_SESSION, 'ops']] as const) {
        await owner(node, { id }, '/__dsh_a2a/join')
        expect(await canvas(node, { action: 'add-member', name, id })).toMatchObject({ ok: true })
      }
      await pairThroughR(a, b, r)
      expect(await owner(b, { action: 'settings', settings: { canvas: 'ops', router: B_SESSION, sources: { a2a: true } } }, '/__dsh_a2a/superagent')).toMatchObject({ ok: true })
      expect(await canvas(a, { action: 'set-root', name: 'mine', root: true })).toMatchObject({ ok: true })
      const child = { action: 'add-team', name: 'mine', team: `beta/canvas/ops@${canvasOwnerFingerprint(await keyOf(b))}` }
      await vi.waitFor(async () => { expect(await canvas(a, child)).toMatchObject({ ok: true }) }, { timeout: 20_000 })
    } finally { for (const node of [a, b, r]) await node.dispose() }
  })
})
