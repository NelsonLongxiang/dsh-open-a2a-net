// @vitest-environment node
/** Two real plugin nodes. The server has a durable terminal record; the client alone holds the CLI deposit. */
import { generateKeyPairSync, randomUUID, type KeyObject } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as machine from '../../src/machine.ts'
import { mkdtempSync } from '../temp-dirs.ts'
import { encodePublicKey, signCard } from '../../src/card.ts'
import { CliDepositStore } from '../../src/cli-deposit.ts'
import { CanvasStore } from '../../src/canvas-store.ts'
import { PairedPeers } from '../../src/paired-peers.ts'
import { signOriginClaim } from '../../src/origin-claim.ts'
import { TerminalLedger } from '../../src/terminal/ledger.ts'
import { PEER_PATH } from '../../src/terminal/peer.ts'
import { addressOf } from '../../src/terminal/protocol.ts'
import { bootNode, bootWithRetry, reservePorts } from './harness.ts'

const keys = () => generateKeyPairSync('ed25519')
const team = 'alpha/canvas/handoff'
const handle = 'codex/2222222222222222'
const outsider = 'claude/3333333333333333'

function side(name: string, port: number) {
  const home = mkdtempSync(join(tmpdir(), 'terminal-peer-'))
  const file = (filename: string) => join(home, 'a2a', filename)
  const url = 'http://127.0.0.1:' + port, apiKey = randomUUID(), key = keys()
  mkdirSync(join(home, 'a2a'))
  writeFileSync(file('node-key.pem'), key.privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 })
  const book = new PairedPeers(file('paired-peers.json'))
  const config = (entry: object) => writeFileSync(file('shared-terminals.json'), JSON.stringify({ on: true, teams: { [team]: entry } }))
  const boot = (peer: string, link: string) => bootNode({
    name, team: name, home, port, apiKey, session: name + '-session', sessionNodes: true,
    originClaimUrl: url, originClaimPinnedKeys: true, linkKeys: { [peer]: link }, silent: true,
  })
  return { home, name, url, apiKey, key, book, file, config, boot }
}

async function fixture() {
  const ports = await reservePorts(2)
  const a = side('alpha', ports[0]!), b = side('beta', ports[1]!), link = randomUUID()
  const pairId = 'pair_0123456789abcdef'
  for (const [here, peer] of [[a, b], [b, a]] as const) {
    expect(here.book.add({
      id: pairId, name: peer.name, baseUrl: peer.url, team: peer.name, publicKey: encodePublicKey(peer.key.publicKey),
      audiences: [peer.url], verifiedCallerUrls: [peer.url],
      review: { by: 'browser-owner', at: new Date().toISOString(), basis: 'pairing-confirmation' },
    }).ok).toBe(true)
  }
  const deposits = new CliDepositStore(b.file('cli-deposits.json'))
  function actor(id: string) {
    const name = id.split('/')[0]!, { privateKey } = keys()
    const card = signCard({ name, team: id, session: name, capabilities: { route: true, async: true },
      expiresAt: Date.now() + 120_000 }, privateKey)
    expect(deposits.deposit(JSON.stringify(card)).ok).toBe(true)
    return { name, privateKey, key: card.publicKey, id, url: b.url + '/a2a/cli/' + encodeURIComponent(id) }
  }
  const bob = actor(handle), unknown = actor(outsider)
  const roster = new CanvasStore(a.file('canvas.json'))
  roster.create('handoff')
  // Both have an authentic, current home even after removal. Only membership of the target team differs.
  roster.create('other')
  expect(roster.addMember('other', outsider, b.url)).toBe(true)
  expect(roster.addMember('other', handle, b.url)).toBe(true)
  expect(roster.addMember('handoff', handle, b.url)).toBe(true)
  const address = addressOf(team, randomUUID()), requestId = randomUUID()
  const ledger = new TerminalLedger(a.file('terminal-ledger.sqlite'))
  ledger.finish(ledger.begin(requestId, { address, actor: handle, act: 'start', epoch: 1 }), 'started')
  ledger.end(address, { reason: 'closed' })
  ledger.close()
  const policy = { root: a.home, agent: 'holder', trusted: [handle, outsider], remoteKeys: { [handle]: bob.key, [outsider]: unknown.key } }
  a.config(policy)
  b.config({ peer: a.url })
  const host = await a.boot(b.url, link)
  const client = await b.boot(a.url, link).catch(async e => { await host.dispose(); throw e })
  const request = (extra = {}) => JSON.stringify({ act: 'ledger', address, host: a.url, requestId: randomUUID(), ...extra })
  const sign = (url: string, body: string, caller: string, callerUrl: string, privateKey: KeyObject, now = Date.now()) =>
    signOriginClaim({ url, method: 'POST', body }, { caller, callerUrl, privateKey, now, unbound: false })
  const call = async (who = bob, extra = {}) => {
    const url = b.url + '/a2a/terminal', body = request(extra)
    const response = await fetch(url, { method: 'POST', body, headers: {
      'X-API-Key': b.apiKey, ...sign(url, body, who.name, who.url, who.privateKey),
    } })
    return { status: response.status, body: await response.json() }
  }
  const proof = (signer = bob.privateKey, now = Date.now(), raw = request()) => {
    const h = sign(b.url + '/a2a/terminal', raw, bob.name, bob.url, signer, now)
    return { raw, url: bob.url, handle, ts: now, sig: h['X-A2A-Caller-Sig3'], nonce: randomUUID() }
  }
  const send = async (packet: object, extra = {}) => {
    const url = a.url + PEER_PATH, body = JSON.stringify(packet)
    const response = await fetch(url, { method: 'POST', body, headers: {
      'X-API-Key': link, ...sign(url, body, b.name, b.url, b.key.privateKey), ...extra,
    } })
    const data = await response.json()
    return { status: response.status, body: data.reply ?? data }
  }
  return { a, b, host, client, policy, requestId, bob, unknown, call, send, proof, pairId,
    close: async () => { await Promise.all([client.dispose(), host.dispose()]) } }
}

const missing = { status: 404, body: { code: 'not-found', ok: false } }

describe('paired terminal forwarding', () => {
  // Avoid a real per-node hardware query while exercising the actual pairing and terminal paths.
  beforeEach(() => {
    let host = 0
    vi.spyOn(machine, 'thisMachine').mockImplementation(async () => {
      host++
      return { id: String(host).padStart(12, '0'), name: 'test-peer-' + host }
    })
  })
  afterEach(() => { vi.restoreAllMocks() })

  it('uses the PTY host roster and signer pin for every read, receipt and ledger operation', async () => {
    const f = await bootWithRetry(fixture)
    try {
      expect(await f.call()).toMatchObject({ status: 200, body: { running: false, entries: [{ actor: handle, outcome: 'started' }] } })
      expect(await f.call(f.bob, { act: 'read', check: f.requestId })).toMatchObject({ body: { receipt: { outcome: 'started' } } })
      expect(await f.call(f.unknown)).toMatchObject(missing)
      expect(await f.call(f.bob, { host: f.b.url })).toMatchObject(missing)
      f.a.config({ ...f.policy, remoteKeys: { [handle]: f.unknown.key } })
      expect(await f.call()).toMatchObject(missing)
      f.a.config({ ...f.policy, remoteKeys: {} })
      expect(await f.call()).toMatchObject(missing)
      f.a.config({ ...f.policy, owner: handle })
      expect(await f.call()).toMatchObject(missing)
      f.a.config(f.policy)
      const removed = await fetch(f.a.url + '/__dsh_a2a/canvas', { method: 'POST', headers: { 'X-API-Key': f.a.apiKey },
        body: JSON.stringify({ action: 'remove-member', name: 'handoff', id: handle }) })
      expect(await removed.json()).toMatchObject({ ok: true })
      expect(await f.call()).toMatchObject(missing)
      expect(await f.call(f.bob, { act: 'read' })).toMatchObject(missing)
      expect(existsSync(f.b.file('terminal-ledger.sqlite'))).toBe(false)
      expect(f.host.steered).toHaveLength(0)
      expect(f.client.steered).toHaveLength(0)
    } finally { await f.close() }
  })
  it('accepts only an existing terminal on the named host, even when the carrier signs a start', async () => {
    const f = await bootWithRetry(fixture)
    try {
      const start = { act: 'start', team, folder: '.', host: f.a.url, requestId: randomUUID() }
      expect(await f.call(f.bob, { ...start, address: undefined })).toMatchObject(missing)
      expect(await f.send(f.proof(f.bob.privateKey, Date.now(), JSON.stringify(start)))).toMatchObject(missing)
    } finally { await f.close() }
  })
  it('requires a fresh body-bound receipt for this exact send and never retries or discloses home credentials', async () => {
    const f = await bootWithRetry(fixture)
    const original = globalThis.fetch
    const trace: { headers: Headers; body: string; redirect: string | undefined; reply: Headers }[] = []
    let saved: Response
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (String(url) !== f.a.url + PEER_PATH) return original(url, init)
      const response = await original(url, init)
      const body = await response.text()
      trace.push({ headers: new Headers(init?.headers), body: String(init?.body), redirect: init?.redirect, reply: response.headers })
      if (trace.length === 1) saved = new Response(body, { headers: response.headers })
      if (trace.length === 2) return saved
      if (trace.length === 3) return new Response(body + ' ', { headers: response.headers })
      if (trace.length === 4) return new Response(body)
      if (trace.length === 5) f.b.config({ peer: f.b.url })
      return new Response(body, { headers: response.headers })
    })
    try {
      const same = { requestId: randomUUID() }
      expect(await f.call(f.bob, same)).toMatchObject({ status: 200 })
      for (let i = 0; i < 3; i++) expect(await f.call(f.bob, same)).toMatchObject({ body: { code: 'no-receipt' } })
      expect(await f.call(f.bob, same)).toMatchObject(missing)
      expect(trace).toHaveLength(5)
      const nonces = new Set(trace.map(t => JSON.parse(t.body).nonce))
      expect(nonces.size).toBe(5)
      for (const t of trace) {
        expect(t.redirect).toBe('manual')
        for (const h of [t.headers, t.reply]) {
          expect(h.has('x-a2a-caller-sig3')).toBe(true)
          expect(h.has('x-a2a-caller-sig2') || h.has('x-a2a-caller-sig')).toBe(false)
        }
        expect(t.reply.has('x-api-key')).toBe(false)
        expect(t.headers.get('x-api-key')).not.toBe(f.b.apiKey)
        expect(t.body).not.toContain(f.b.apiKey)
        expect(t.body).not.toContain('PRIVATE KEY')
      }
    } finally { fetch.mockRestore(); await f.close() }
  })
  it('denies a paired carrier acting alone, a forged or modified CLI action, a relay and a revoked pair', async () => {
    const f = await bootWithRetry(fixture)
    try {
      expect(await f.send(f.proof())).toMatchObject({ status: 200 })
      expect(await f.send({ raw: f.proof().raw })).toMatchObject(missing)
      expect(await f.send(f.proof(f.b.key.privateKey))).toMatchObject(missing)
      f.a.config({ ...f.policy, remoteKeys: { [handle]: encodePublicKey(f.b.key.publicKey) } })
      expect(await f.send(f.proof(f.b.key.privateKey))).toMatchObject(missing)
      f.a.config(f.policy)
      expect(await f.send(f.proof(f.unknown.privateKey))).toMatchObject(missing)
      expect(await f.send(f.proof(f.bob.privateKey, Date.now() - 600_000))).toMatchObject(missing)
      const original = f.proof()
      expect(await f.send({ ...original, raw: original.raw + ' ' })).toMatchObject(missing)
      expect(await f.send(original, { 'X-A2A-Relay-Id': 'relay' })).toMatchObject(missing)
      expect(await f.send(original, { 'X-DSH-Owner-Delegate': 'owner' })).toMatchObject(missing)
      expect(await f.send(original, { 'X-API-Key': f.a.apiKey })).toMatchObject(missing)
      expect(await f.send(original, { 'X-A2A-Caller-Sig3': 'broken' })).toMatchObject(missing)
      expect(f.a.book.revoke(f.pairId).ok).toBe(true)
      expect(await f.send(original)).toMatchObject(missing)
    } finally { await f.close() }
  })
})
