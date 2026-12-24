// @vitest-environment node
/**
 * #1477 C-min (3b-1b-ii) on a real host, C-min §7: a paired host this host cannot call back is verified under the key
 * pinned at pairing (a Sig3 POST and a Sig2 GET) without reading its card, and counted apart from #64's window. Refusals
 * never go online and never write the book; a revoked pairing is refused while its URL stays in peers; the switch turns
 * the path off at once through the owner-settings face.
 */
import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { encodePublicKey, signCard } from '../../src/card.ts'
import { signOriginClaim } from '../../src/origin-claim.ts'
import { PairedPeers } from '../../src/paired-peers.ts'
import { bootNode, MockGuiConnection, mockGuiLogin } from './harness.ts'

/** A paired host: it answers every request with `card`, or with 503 when there is none, so its card can never be read. */
async function fakeHost(card?: string) {
  const cardReads: string[] = []
  const server = createServer((req, res) => {
    // The receiver's own background reads sign their requests; the online verifier's card read sends no envelope.
    if (req.headers['x-a2a-caller'] === undefined) cardReads.push(req.url ?? '')
    res.writeHead(card === undefined ? 503 : 200, { 'Content-Type': 'application/json' })
    res.end(card)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`
  return { url, cardReads, close: () => new Promise<void>(resolve => server.close(() => resolve())) }
}

describe('#1477 C-min: pinned-key verification on a real host', () => {
  it('verifies an unreachable paired host under its pinned key with no card read, refuses without going online, and turns off at once', async () => {
    const gamma = await fakeHost()
    const a = await bootNode({ name: 'A', session: 'pin-a', team: 'alpha', sessionNodes: true, peers: [gamma.url], originClaimPinnedKeys: true })
    a.ctx.plugin(MockGuiConnection)
    try {
      const key = generateKeyPairSync('ed25519')
      const bookPath = join(a.home, 'a2a', 'paired-peers.json')
      const book = new PairedPeers(bookPath)
      const pairId = 'pair_00000000000000c1'
      expect(book.add({
        id: pairId, name: 'gamma', baseUrl: gamma.url, team: 'gamma', publicKey: encodePublicKey(key.publicKey),
        audiences: [gamma.url], verifiedCallerUrls: [gamma.url],
        review: { by: 'browser-owner', at: new Date().toISOString(), basis: 'pairing-confirmation' },
      }).ok).toBe(true)
      const bookBytes = readFileSync(bookPath, 'utf8')
      const linkCheck = `${a.baseUrl}/a2a/link-check`
      const cardFace = `${a.baseUrl}/.well-known/agent-card.json`
      // As today's senders sign: the bound form, with the legacy v1 signature beside it while #64's window is open.
      const signed = (target: { url: string; method: string; body?: string }, privateKey: KeyObject = key.privateKey) =>
        signOriginClaim(target, { caller: 'gamma', callerUrl: gamma.url, privateKey, unbound: true, now: Date.now() })
      const post = (body: string, headers: Record<string, string>) =>
        fetch(linkCheck, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body })
      const state = async () => await (await fetch(`${a.baseUrl}/__dsh_a2a/state`)).json() as Record<string, any>
      const pinnedSwitch = async (on: boolean) => await (await fetch(`${a.baseUrl}/__dsh_a2a/owner-settings`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...mockGuiLogin() }, body: JSON.stringify({ network: { originClaimPinnedKeys: on } }),
      })).json() as Record<string, unknown>

      // Positive: a Sig3 POST and a Sig2 GET verify under the pinned key; gamma's card is never read.
      const ok = await post('{}', signed({ url: linkCheck, method: 'POST', body: '{}' }))
      expect(ok.status).toBe(200)
      expect(await ok.json()).toMatchObject({ ok: true })
      const fullCard = await fetch(cardFace, { headers: signed({ url: cardFace, method: 'GET' }) })
      expect(fullCard.status).toBe(200)
      // The reviewed pairing links gamma to this host (with the switch on), so the card face names it: the full card (canvasOrg rides only that one).
      expect(await fullCard.json()).toHaveProperty('canvasOrg')
      expect(await state()).toMatchObject({
        pairedPinVerifiedInbound: 2, pairedPinKeyConflict: 0, pairedPinRevokedRefused: 0,
        claimRejectsInbound: 0, unboundInbound: 0, boundMissInbound: 0,
      })
      expect(gamma.cardReads).toEqual([])

      // Negative (a sample; the verifier spec holds the rest): each is refused here, never online, and the book is not written.
      expect((await post('{}', signed({ url: linkCheck, method: 'POST' }))).status).toBe(404) // a body under Sig2 only
      expect((await post('{"x":1}', signed({ url: linkCheck, method: 'POST', body: '{}' }))).status).toBe(404) // the body changed
      expect((await post('{}', signed({ url: 'http://elsewhere.invalid/a2a/link-check', method: 'POST', body: '{}' }))).status).toBe(404)
      expect((await post('{}', signed({ url: linkCheck, method: 'POST', body: '{}' }, generateKeyPairSync('ed25519').privateKey))).status).toBe(404)
      const refused = await state()
      expect(refused.claimRejectsRecent.map((row: { reason: string }) => row.reason).sort())
        .toEqual(['body-mismatch', 'paired-bad-sig', 'paired-sig-version', 'wrong-audience'])
      expect(refused.pairedPinVerifiedInbound).toBe(2)
      expect(gamma.cardReads).toEqual([])
      expect(readFileSync(bookPath, 'utf8')).toBe(bookBytes)

      // Hot off (O5 A, C-min §5.2): the next request goes online, which cannot read gamma's card, so it is refused.
      expect(await pinnedSwitch(false)).toMatchObject({ ok: true, restartNeeded: false })
      expect((await post('{}', signed({ url: linkCheck, method: 'POST', body: '{}' }))).status).toBe(404)
      expect(gamma.cardReads.length).toBeGreaterThan(0)
      expect((await state()).claimRejectsRecent.map((row: { reason: string }) => row.reason)).toContain('no-card')

      // Back on, then revoked: refused although gamma stays in peers (C-min §3.2), counted, and still never online.
      expect(await pinnedSwitch(true)).toMatchObject({ ok: true })
      const readsBefore = gamma.cardReads.length
      expect(book.revoke(pairId).ok).toBe(true)
      expect((await post('{}', signed({ url: linkCheck, method: 'POST', body: '{}' }))).status).toBe(404)
      expect(await state()).toMatchObject({ pairedPinVerifiedInbound: 2, pairedPinRevokedRefused: 1 })
      expect(gamma.cardReads.length).toBe(readsBefore)
    } finally {
      await a.dispose()
      await gamma.close()
    }
  })

  it('a CLI deposited here is judged by its deposit even when a pairing shares its name (#1486 review, minor 4)', async () => {
    const a = await bootNode({ name: 'A', session: 'pin-cli', team: 'alpha', sessionNodes: true, originClaimPinnedKeys: true })
    try {
      const cliKey = generateKeyPairSync('ed25519').privateKey
      const handle = 'ops-cli/a1b2c3d4e5f60718'
      const card = JSON.stringify(signCard({ name: 'ops-cli', session: 'cli-ops', team: handle, capabilities: { harness: 'script', route: true }, expiresAt: Date.now() + 3_600_000 }, cliKey))
      const published = await fetch(`${a.baseUrl}/__dsh_a2a/cli-deposit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'publish', card }) })
      expect((await published.json() as { ok: boolean }).ok).toBe(true)
      const elsewhere = 'http://127.0.0.1:9'
      expect(new PairedPeers(join(a.home, 'a2a', 'paired-peers.json')).add({
        id: 'pair_00000000000000c2', name: 'ops-cli', baseUrl: elsewhere, team: 'ops-cli', publicKey: encodePublicKey(generateKeyPairSync('ed25519').publicKey),
        audiences: [elsewhere], verifiedCallerUrls: [elsewhere],
        review: { by: 'browser-owner', at: new Date().toISOString(), basis: 'pairing-confirmation' },
      }).ok).toBe(true)
      const url = `${a.baseUrl}/a2a/blob?sha256=${'0'.repeat(64)}&caller_session=${encodeURIComponent(handle)}`
      const headers = signOriginClaim({ url, method: 'GET' }, { caller: 'ops-cli', callerUrl: `${a.baseUrl}/a2a/cli/${encodeURIComponent(handle)}`, privateKey: cliKey, unbound: false, now: Date.now() })
      const pulled = await (await fetch(url, { headers })).json() as { error?: string }
      expect(String(pulled.error ?? '')).not.toContain('OriginClaim verification failed')
      expect(await (await fetch(`${a.baseUrl}/__dsh_a2a/state`)).json()).toMatchObject({ claimRejectsInbound: 0, pairedPinVerifiedInbound: 0 })
    } finally {
      await a.dispose()
    }
  })

  it('with the switch on a reviewed pairing links its host to this one; with it off the pairing changes nothing; an unpaired host keeps the online path', async () => {
    const key = generateKeyPairSync('ed25519')
    const gamma = await fakeHost(JSON.stringify(signCard({ name: 'gamma', session: 'gamma-s', team: 'gamma', capabilities: {}, expiresAt: Date.now() + 3_600_000 }, key.privateKey)))
    const a = await bootNode({ name: 'A', session: 'pin-link', team: 'alpha', sessionNodes: true, peers: [gamma.url] })
    a.ctx.plugin(MockGuiConnection)
    try {
      expect(new PairedPeers(join(a.home, 'a2a', 'paired-peers.json')).add({
        id: 'pair_00000000000000c3', name: 'gamma', baseUrl: gamma.url, team: 'gamma', publicKey: encodePublicKey(key.publicKey),
        audiences: [gamma.url], verifiedCallerUrls: [gamma.url],
        review: { by: 'browser-owner', at: new Date().toISOString(), basis: 'pairing-confirmation' },
      }).ok).toBe(true)
      const cardFace = `${a.baseUrl}/.well-known/agent-card.json`
      const read = async () => await (await fetch(cardFace, {
        headers: signOriginClaim({ url: cardFace, method: 'GET' }, { caller: 'gamma', callerUrl: gamma.url, privateKey: key.privateKey, unbound: true, now: Date.now() }),
      })).json() as Record<string, unknown>
      // Off (the default): the online path verifies gamma from its card, and the pairing is no link, so the card face
      // gives the minimal card (gamma's card does not list this host, so basis 3 does not hold either).
      expect(await read()).not.toHaveProperty('canvasOrg')
      expect(gamma.cardReads.length).toBeGreaterThan(0)
      // On: verified under the pinned key with no card read, and the reviewed pairing links gamma: the full card.
      const switched = await (await fetch(`${a.baseUrl}/__dsh_a2a/owner-settings`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...mockGuiLogin() }, body: JSON.stringify({ network: { originClaimPinnedKeys: true } }),
      })).json() as Record<string, unknown>
      expect(switched).toMatchObject({ ok: true })
      const reads = gamma.cardReads.length
      expect(await read()).toHaveProperty('canvasOrg')
      expect(gamma.cardReads.length).toBe(reads)
      expect(await (await fetch(`${a.baseUrl}/__dsh_a2a/state`)).json()).toMatchObject({ pairedPinVerifiedInbound: 1 })
      // Unpaired traffic keeps today's path with the switch on (docs/design/1477-decision-gates.md §3): delta has no pairing
      // here, so it is verified online from its card, is not linked, and the pinned counter does not move.
      const deltaKey = generateKeyPairSync('ed25519')
      const delta = await fakeHost(JSON.stringify(signCard({ name: 'delta', session: 'delta-s', team: 'delta', capabilities: {}, expiresAt: Date.now() + 3_600_000 }, deltaKey.privateKey)))
      try {
        const deltaRead = await (await fetch(cardFace, {
          headers: signOriginClaim({ url: cardFace, method: 'GET' }, { caller: 'delta', callerUrl: delta.url, privateKey: deltaKey.privateKey, unbound: true, now: Date.now() }),
        })).json() as Record<string, unknown>
        expect(deltaRead).not.toHaveProperty('canvasOrg')
        expect(delta.cardReads.length).toBeGreaterThan(0)
        expect(await (await fetch(`${a.baseUrl}/__dsh_a2a/state`)).json()).toMatchObject({ pairedPinVerifiedInbound: 1, claimRejectsInbound: 0 })
      } finally {
        await delta.close()
      }
    } finally {
      await a.dispose()
      await gamma.close()
    }
  })
})
