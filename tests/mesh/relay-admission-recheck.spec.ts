// @vitest-environment node
/**
 * #1477 L8 A on real hosts (docs/design/1477-wire-options.md §8): a request that came through a relay passed B's check
 * while pinned keys were on, and B's owner turns them off while B's business admission still waits; here superagent
 * intake reads A's card fresh for the request. B refuses it where admission ends, as its check now would.
 */
import { generateKeyPairSync } from 'node:crypto'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { encodePublicKey, signCard } from '../../src/card.ts'
import { signOriginClaim } from '../../src/origin-claim.ts'
import { PairedPeers } from '../../src/paired-peers.ts'
import { TaskLedger } from '../../src/task-ledger.ts'
import { seedCanvasHistory } from '../fixtures/canvas-history.ts'
import { bootNode, MockGuiConnection, mockGuiLogin, postJson, steerText, tmpHome } from './harness.ts'

beforeEach(() => { vi.stubGlobal('WebSocket', function () { throw Error('fixture no sockets') }) })
afterEach(() => { vi.unstubAllGlobals() })

// A pairing has one id at both ends (docs/design/1477-relay-hop.md §2 item 1).
const AB = 'pair_00000000000000a1'
const AR = 'pair_00000000000000a2'
const RB = 'pair_00000000000000b2'
const OWNER = 'session-aaaaaaaa00001111'
const CALLER = 'alpha/dddddddd'

/** A paired host serving its signed card; while held, its card reads wait until released. */
async function heldCardHost(card: () => unknown) {
  let gate: Promise<void> | undefined
  let open = (): void => {}
  let held = 0
  const server = createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/.well-known/agent-card.json') { res.writeHead(404).end(); return }
    const serve = () => { const body = JSON.stringify(card()); res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }).end(body) }
    if (gate === undefined) { serve(); return }
    held += 1
    void gate.then(serve)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`
  return {
    url,
    hold: () => { held = 0; gate = new Promise<void>(resolve => { open = () => { gate = undefined; resolve() } }) },
    release: () => open(),
    held: () => held,
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) }),
  }
}

describe('#1477 L8 A: pinned keys turned off while a relayed request waits in admission', () => {
  it('B refuses it where admission ends; with the switch on, the same path takes it', async () => {
    const aKey = generateKeyPairSync('ed25519')
    const card: Record<string, unknown> = { ...signCard({ name: 'A', session: 'fixture-a', team: 'alpha', capabilities: { route: true, async: true }, expiresAt: Date.now() + 3_600_000 }, aKey.privateKey), peers: [], sessionTeams: [{ team: CALLER, name: 'remote session', description: '' }] }
    const alpha = await heldCardHost(() => card)
    const b = await bootNode({
      name: 'B', session: 'B', team: 'beta', agentId: OWNER, home: tmpHome(), peers: [alpha.url], sessionNodes: true, superagent: true,
      cardCacheTtlMs: 3_600_000, remoteRowsTtlMs: 3_600_000, originClaimPinnedKeys: true,
      resolveConfig: (port: number) => { card.peers = [`http://127.0.0.1:${String(port)}`] },
    } as never)
    const r = await bootNode({ name: 'R', session: 'relay-r', team: 'relay', sessionNodes: true, originClaimPinnedKeys: true, agentId: 'session-fedcba9876543210' })
    b.ctx.plugin(MockGuiConnection)
    r.ctx.plugin(MockGuiConnection)
    try {
      const asOwner = { 'Content-Type': 'application/json', ...mockGuiLogin() }
      const post = async (node: { baseUrl: string }, path: string, body: unknown) => await (await fetch(`${node.baseUrl}${path}`, { method: 'POST', headers: asOwner, body: JSON.stringify(body) })).json() as Record<string, any>
      const get = async (node: { baseUrl: string }, path: string) => await (await fetch(`${node.baseUrl}${path}`)).json() as Record<string, any>
      const keyOf = async (node: { baseUrl: string }) => ((await get(node, '/.well-known/agent-card.json')) as { publicKey: string }).publicKey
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
      const period = { notBefore: new Date(Date.now() - 60_000).toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString() }
      const approved = await post(r, '/__dsh_a2a/relay-grants', { action: 'approve', sourcePairId: AR, targetPairId: RB, scope: ['direct'], ...period })
      expect(approved).toMatchObject({ ok: true, grant: { role: 'relay' } })
      const grantId = approved.grant.id as string
      expect(await post(b, '/__dsh_a2a/relay-grants', { action: 'confirm', id: grantId, role: 'receiver', generation: 1, relayPairId: RB, sourcePairId: AB, scope: ['direct'], ...period })).toMatchObject({ ok: true })
      // B's superagent team, whose intake takes a session the linked host A lists on its card (read fresh per request).
      expect((await postJson(b.baseUrl, '/__dsh_a2a/join', { id: OWNER })).status).toBe(200)
      expect(await post(b, '/__dsh_a2a/canvas', { action: 'add-member', name: 'finance', id: OWNER })).toMatchObject({ ok: true })
      expect(await post(b, '/__dsh_a2a/superagent', { action: 'settings', settings: { canvas: 'finance', router: OWNER, sources: { a2a: true }, acceptMode: 'auto', bots: { a2a: [] } } })).toMatchObject({ ok: true })
      await vi.waitFor(async () => { const health = (await get(b, '/__dsh_a2a/superagent')).a2a?.health; expect(health?.['a2a-deposit']?.state, JSON.stringify(health)).toBe('ready') }, { timeout: 20_000 })
      await vi.waitFor(async () => { expect((await get(b, '/__dsh_a2a/state')).peers.find((p: any) => p.url === alpha.url)).toMatchObject({ verified: true, link: 'linked' }) }, { timeout: 10_000 })

      /** A's request to B's superagent team, handed to R. */
      const viaRelay = async (task: string, wait = false) => {
        const body = JSON.stringify({ team: 'beta/canvas/finance', caller_session: CALLER, callback: CALLER, task_id: task, message: 'through the relay', wait })
        const signed = signOriginClaim({ url: `${b.baseUrl}/a2a/direct`, method: 'POST', body }, { caller: 'alpha', callerUrl: alpha.url, privateKey: aKey.privateKey, unbound: false, now: Date.now() })
        const res = await fetch(`${r.baseUrl}/a2a/relay/${grantId}/direct`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...signed }, body })
        const text = await res.text()
        try { return JSON.parse(text) as Record<string, any> } catch { throw new Error(`answered ${String(res.status)}: ${text}`) }
      }

      // The switch on: intake takes the relayed request.
      expect(await viaRelay('relay-intake-on')).toMatchObject({ routed: true })
      // One that would wait for its answer is refused where admission ends, the switch still on (#1599 review).
      expect(await viaRelay('relay-intake-waits', true)).toMatchObject({ reason: 'relay-hop', delivered: false })
      // Held in intake's card read, the switch goes off: B refuses the request where admission ends.
      alpha.hold()
      const pending = viaRelay('relay-intake-off')
      await vi.waitFor(() => expect(alpha.held()).toBeGreaterThan(0), { timeout: 10_000 })
      expect(await post(b, '/__dsh_a2a/owner-settings', { network: { originClaimPinnedKeys: false } })).toMatchObject({ ok: true })
      alpha.release()
      expect(await pending).toMatchObject({ reason: 'relay-hop', delivered: false })
      const state = await get(b, '/__dsh_a2a/state')
      expect([state.relayHopTaken, state.relayHopRefused]).toEqual([3, { waits: 1, unpinned: 1 }])
    } finally {
      await r.dispose()
      await b.dispose()
      await alpha.close()
    }
  }, 120_000)

  it('a request waiting for a cold session\'s wake is refused where it is taken in, and the same task is taken once the switch is back on', async () => {
    const aKey = generateKeyPairSync('ed25519')
    const card: Record<string, unknown> = { ...signCard({ name: 'A', session: 'fixture-a', team: 'alpha', capabilities: { route: true, async: true }, expiresAt: Date.now() + 3_600_000 }, aKey.privateKey), peers: [], sessionTeams: [{ team: CALLER, name: 'remote session', description: '' }] }
    const alpha = await heldCardHost(() => card)
    const b = await bootNode({
      name: 'B', session: 'B', team: 'beta', agentId: OWNER, home: seedCanvasHistory(tmpHome(), [{ name: 'ops', members: [CALLER] }]), peers: [alpha.url], sessionNodes: true,
      originClaimPinnedKeys: true, resolveConfig: (port: number) => { card.peers = [`http://127.0.0.1:${String(port)}`] },
    } as never)
    const r = await bootNode({ name: 'R', session: 'relay-r', team: 'relay', sessionNodes: true, originClaimPinnedKeys: true, agentId: 'session-fedcba9876543210' })
    b.ctx.plugin(MockGuiConnection)
    r.ctx.plugin(MockGuiConnection)
    let releaseWake: ((value: unknown) => void) | undefined
    try {
      const asOwner = { 'Content-Type': 'application/json', ...mockGuiLogin() }
      const post = async (node: { baseUrl: string }, path: string, body: unknown) => await (await fetch(`${node.baseUrl}${path}`, { method: 'POST', headers: asOwner, body: JSON.stringify(body) })).json() as Record<string, any>
      const get = async (node: { baseUrl: string }, path: string) => await (await fetch(`${node.baseUrl}${path}`)).json() as Record<string, any>
      const keyOf = async (node: { baseUrl: string }) => ((await get(node, '/.well-known/agent-card.json')) as { publicKey: string }).publicKey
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
      const period = { notBefore: new Date(Date.now() - 60_000).toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString() }
      const approved = await post(r, '/__dsh_a2a/relay-grants', { action: 'approve', sourcePairId: AR, targetPairId: RB, scope: ['direct'], ...period })
      const grantId = approved.grant.id as string
      expect(await post(b, '/__dsh_a2a/relay-grants', { action: 'confirm', id: grantId, role: 'receiver', generation: 1, relayPairId: RB, sourcePairId: AB, scope: ['direct'], ...period })).toMatchObject({ ok: true })
      expect((await postJson(b.baseUrl, '/__dsh_a2a/join', { id: OWNER })).status).toBe(200)
      expect(await post(b, '/__dsh_a2a/canvas', { action: 'create', name: 'ops' })).toMatchObject({ ok: true })
      expect(await post(b, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: CALLER })).toMatchObject({ ok: true })
      /** A's request to B's session, handed to R. */
      const viaRelay = async (task: string) => {
        const body = JSON.stringify({ team: 'beta/aaaaaaaa', caller_session: CALLER, callback: CALLER, task_id: task, message: 'woken after the switch', wait: false })
        const signed = signOriginClaim({ url: `${b.baseUrl}/a2a/direct`, method: 'POST', body }, { caller: 'alpha', callerUrl: alpha.url, privateKey: aKey.privateKey, unbound: false, now: Date.now() })
        const res = await fetch(`${r.baseUrl}/a2a/relay/${grantId}/direct`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...signed }, body })
        const text = await res.text()
        try { return JSON.parse(text) as Record<string, any> } catch { throw new Error(`answered ${String(res.status)}: ${text}`) }
      }
      const steered = () => b.steered.map(payload => steerText(payload)).some(text => text.includes('woken after the switch'))

      // B's session goes cold and its wake is held; the request passes admission and waits for the wake.
      const bAgent = b.agents.agent!
      b.ctx.emit('agent/disposed', { agent: bAgent }); b.agents.agent = undefined
      const wake = vi.fn(() => new Promise(resolve => { releaseWake = resolve }))
      b.ctx.provide('sessionController', { resolveAgent: wake } as never)
      const pending = viaRelay('relay-wake-off')
      await vi.waitFor(() => expect(wake).toHaveBeenCalledTimes(1), { timeout: 10_000 })
      // The switch goes off during the wake; then the wake ends. B refuses the request where it is taken in.
      expect(await post(b, '/__dsh_a2a/owner-settings', { network: { originClaimPinnedKeys: false } })).toMatchObject({ ok: true })
      b.agents.agent = bAgent; b.ctx.emit('agent/created', { agent: bAgent }); releaseWake!({ agent: bAgent }); releaseWake = undefined
      expect(await pending).toMatchObject({ reason: 'relay-hop', delivered: false })
      expect(steered()).toBe(false)
      expect(new TaskLedger(join(b.home, 'a2a', 'tasks.json')).list().some(row => row.taskId === 'relay-wake-off')).toBe(false)
      const state = await get(b, '/__dsh_a2a/state')
      expect([state.relayHopTaken, state.relayHopRefused]).toEqual([1, { unpinned: 1 }])
      // The switch back on: the same task, sent again, is taken in.
      expect(await post(b, '/__dsh_a2a/owner-settings', { network: { originClaimPinnedKeys: true } })).toMatchObject({ ok: true })
      expect(await viaRelay('relay-wake-off')).toMatchObject({ routed: true, delivered: true })
      expect(steered()).toBe(true)
    } finally {
      releaseWake?.({ error: { message: 'fixture disposed' } })
      await r.dispose()
      await b.dispose()
      await alpha.close()
    }
  }, 120_000)
})
