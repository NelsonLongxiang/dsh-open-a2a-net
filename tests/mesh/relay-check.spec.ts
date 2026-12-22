// @vitest-environment node
/**
 * #1477 3b-5 slice 5b on real hosts: a link check goes through the relay a sender grant open to `check` names, both ways
 * (docs/design/1477-relay-first-contact.md §10). A's owner asks for a double-sided check of B's pairing: A's half goes
 * through R under A's grant, B's way back through R under B's own, and each leg says so. A B the relay cannot reach
 * reads as unreachable through the relay.
 */
import { generateKeyPairSync } from 'node:crypto'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { encodePublicKey } from '../../src/card.ts'
import { PairedPeers } from '../../src/paired-peers.ts'
import { bootNode, MockGuiConnection, mockGuiLogin } from './harness.ts'

vi.setConfig({ testTimeout: 60_000 })

// A pairing has one id at both ends (docs/design/1477-relay-hop.md §2 item 1).
const AB = 'pair_00000000000000a1'
const AR = 'pair_00000000000000a2'
const RB = 'pair_00000000000000b2'

describe('#1477 3b-5 slice 5b: a link check through a relay', () => {
  it('goes through R under A\'s grant open to check and comes back through R under B\'s, each leg saying so; reads a B that R cannot reach as unreachable through the relay', async () => {
    const node = async (name: string, team: string) => await bootNode({ name, session: `check-${team}`, team, sessionNodes: true, originClaimPinnedKeys: true })
    const [a, r, b] = [await node('A', 'alpha'), await node('R', 'relay'), await node('B', 'beta')]
    for (const one of [a, r, b]) one.ctx.plugin(MockGuiConnection)
    let bGone = false
    try {
      const keyOf = async (one: { baseUrl: string }) => ((await (await fetch(`${one.baseUrl}/.well-known/agent-card.json`)).json()) as { publicKey: string }).publicKey
      const review = { by: 'browser-owner' as const, at: new Date().toISOString(), basis: 'pairing-confirmation' as const }
      for (const [home, id, team, url, publicKey] of [
        [a.home, AB, 'beta', b.baseUrl, await keyOf(b)],
        [a.home, AR, 'relay', r.baseUrl, await keyOf(r)],
        [b.home, AB, 'alpha', a.baseUrl, await keyOf(a)],
        [b.home, RB, 'relay', r.baseUrl, await keyOf(r)],
        [r.home, AR, 'alpha', a.baseUrl, await keyOf(a)],
        [r.home, RB, 'beta', b.baseUrl, await keyOf(b)],
      ] as const) {
        expect(new PairedPeers(join(home, 'a2a', 'paired-peers.json')).add({ id, name: team, baseUrl: url, team, publicKey, audiences: [url], verifiedCallerUrls: [url], review }).ok).toBe(true)
      }
      const asOwnerOn = async (one: { baseUrl: string }, path: string, body: Record<string, unknown>) => {
        const res = await fetch(`${one.baseUrl}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...mockGuiLogin() }, body: JSON.stringify(body) })
        const text = await res.text()
        try { return JSON.parse(text) as Record<string, any> } catch { throw new Error(`${path} answered ${String(res.status)}: ${text}`) }
      }
      const state = async (one: { baseUrl: string }) => (await (await fetch(`${one.baseUrl}/__dsh_a2a/state`)).json()) as Record<string, any>
      // R approves both ways, open to check alone; each end confirms its sender row and its receiver row.
      const period = { notBefore: new Date(Date.now() - 60_000).toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString() }
      const approve = async (source: string, target: string): Promise<string> => {
        const approved = await asOwnerOn(r, '/__dsh_a2a/relay-grants', { action: 'approve', sourcePairId: source, targetPairId: target, scope: ['check'], ...period })
        expect(approved, JSON.stringify(approved)).toMatchObject({ ok: true, grant: { role: 'relay', generation: 1 } })
        return approved.grant.id as string
      }
      const [there, back] = [await approve(AR, RB), await approve(RB, AR)]
      const confirm = async (one: { baseUrl: string }, body: Record<string, unknown>) =>
        expect(await asOwnerOn(one, '/__dsh_a2a/relay-grants', { action: 'confirm', generation: 1, scope: ['check'], ...period, ...body })).toMatchObject({ ok: true })
      await confirm(a, { id: there, role: 'sender', relayPairId: AR, targetPairId: AB })
      await confirm(b, { id: there, role: 'receiver', relayPairId: RB, sourcePairId: AB })
      await confirm(b, { id: back, role: 'sender', relayPairId: RB, targetPairId: AB })
      await confirm(a, { id: back, role: 'receiver', relayPairId: AR, sourcePairId: AB })

      const checked = await asOwnerOn(a, '/__dsh_a2a/pair', { action: 'link-check', id: AB })
      expect(checked, JSON.stringify(checked)).toMatchObject({
        ok: true,
        linkCheck: {
          ok: true,
          outbound: { status: 'ok', via: 'relay', relay: { relayPairId: AR, grantId: there } },
          inbound: { status: 'ok', via: 'relay', relay: { relayPairId: RB, grantId: back } },
        },
      })
      const [a1, b1, r1] = [await state(a), await state(b), await state(r)]
      expect([a1.relayCheckTaken, b1.relayCheckTaken, r1.relayForwarded, r1.relayForwardRefused]).toEqual([1, 1, 2, {}])

      // B is gone: R cannot reach it, and A's half reads as unreachable through the relay.
      await b.dispose()
      bGone = true
      const down = await asOwnerOn(a, '/__dsh_a2a/pair', { action: 'link-check', id: AB })
      expect(down.linkCheck, JSON.stringify(down)).toMatchObject({ ok: false, outbound: { status: 'unreachable', httpStatus: 502, via: 'relay', relay: { relayPairId: AR, grantId: there } } })
      expect((await state(r)).relayForwardRefused).toEqual({ unreachable: 1 })
    } finally {
      await a.dispose()
      await r.dispose()
      if (!bGone) await b.dispose()
    }
  })

  it('hands R no key, only the request signed for B\'s own link-check, and reads R\'s 409 as a peer that takes no check through a relay yet', async () => {
    const GRANT = 'grant_00000000000000c3'
    const seen: Array<{ readonly url: string; readonly headers: IncomingHttpHeaders }> = []
    const relay = createServer((req, res) => {
      seen.push({ url: req.url ?? '', headers: req.headers })
      req.resume()
      req.on('end', () => { res.writeHead(409, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: false, code: 'relay-capability-missing' })) })
    })
    await new Promise<void>(resolve => relay.listen(0, '127.0.0.1', resolve))
    const relayUrl = `http://127.0.0.1:${String((relay.address() as { port: number }).port)}`
    // A keeps a key: a check sent straight carries it, one through the relay does not.
    const a = await bootNode({ name: 'A', session: 'check-key', team: 'alpha', sessionNodes: true, originClaimPinnedKeys: true, apiKey: 'a-only' })
    a.ctx.plugin(MockGuiConnection)
    try {
      const review = { by: 'browser-owner' as const, at: new Date().toISOString(), basis: 'pairing-confirmation' as const }
      const book = new PairedPeers(join(a.home, 'a2a', 'paired-peers.json'))
      for (const [id, team, url] of [[AB, 'beta', 'http://127.0.0.1:9'], [AR, 'relay', relayUrl]] as const) {
        const publicKey = encodePublicKey(generateKeyPairSync('ed25519').publicKey)
        expect(book.add({ id, name: team, baseUrl: url, team, publicKey, audiences: [url], verifiedCallerUrls: [url], review }).ok).toBe(true)
      }
      const asOwnerOn = async (path: string, body: Record<string, unknown>) =>
        await (await fetch(`${a.baseUrl}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-API-Key': 'a-only', ...mockGuiLogin() }, body: JSON.stringify(body) })).json() as Record<string, any>
      const period = { notBefore: new Date(Date.now() - 60_000).toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString() }
      expect(await asOwnerOn('/__dsh_a2a/relay-grants', { action: 'confirm', id: GRANT, role: 'sender', generation: 1, relayPairId: AR, targetPairId: AB, scope: ['check'], ...period })).toMatchObject({ ok: true })

      const checked = await asOwnerOn('/__dsh_a2a/pair', { action: 'link-check', id: AB })
      expect(checked.linkCheck, JSON.stringify(checked)).toMatchObject({
        ok: false,
        outbound: { status: 'unsupported', httpStatus: 409, reason: 'relay-capability-missing', via: 'relay', relay: { relayPairId: AR, grantId: GRANT } },
      })
      expect(seen.map(one => one.url)).toEqual([`/a2a/relay/${GRANT}/check`])
      expect(seen[0]!.headers).not.toHaveProperty('x-api-key')
      expect(seen[0]!.headers['x-a2a-caller']).toBe('alpha')
    } finally {
      await a.dispose()
      await new Promise<void>(resolve => relay.close(() => resolve()))
    }
  })
})
