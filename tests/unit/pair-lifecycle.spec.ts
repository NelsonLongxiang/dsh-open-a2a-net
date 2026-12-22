// @vitest-environment node
/**
 * #838 S2d: pairing lifecycle network rollback (`appliedNetwork` + opt-in `rollbackNetwork: true`) and
 * opt-in double-sided `link-check` verification (`verifyLink: true` on `accept` + `action: "link-check"`).
 */
import { createPrivateKey, generateKeyPairSync } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { encodePublicKey } from '../../src/card.ts'
import { evaluateBilateralLinkCheck, registerPairFaces, type PairFaceDeps } from '../../src/faces/pair.ts'
import { hostKeyFingerprint, type PairInvite } from '../../src/pair-intake.ts'
import {
  computePairedNetworkDelta,
  PAIRED_PEERS_VERSION,
  PairedPeers,
  planPairedNetworkRollback,
  type PairedPeer,
} from '../../src/paired-peers.ts'
import { OWNER_DELEGATE_HEADER } from '../../src/superagent/host/owner-delegate.ts'
import type { NetworkSettings } from '../../src/superagent/host/staffing.ts'

function genKey() {
  const pair = generateKeyPairSync('ed25519')
  const privPem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  return {
    privateKey: createPrivateKey(privPem),
    publicKey: encodePublicKey(pair.publicKey),
  }
}

const net = (over: Partial<NetworkSettings> = {}): NetworkSettings => ({
  peers: [],
  originClaimUrl: '',
  originClaimAudiences: [],
  originClaimByPeer: {},
  announce: false,
  ...over,
})

describe('#838 S2d pure paired-network delta & rollback planning', () => {
  it('computes net-only delta and plans safe inverse without removing pre-existing entries', () => {
    const before = net({
      peers: ['https://pre.example'],
      originClaimAudiences: ['https://self-pre.example'],
      originClaimByPeer: { 'https://pre.example': 'https://old-claim.example' },
    })
    const after = net({
      peers: ['https://pre.example', 'https://peer-b.example'],
      originClaimAudiences: ['https://self-pre.example', 'https://self-new.example'],
      originClaimByPeer: {
        'https://pre.example': 'https://old-claim.example',
        'https://peer-b.example': 'https://self-new.example',
      },
    })
    const delta = computePairedNetworkDelta(before, after)
    expect(delta).toEqual({
      addedPeers: ['https://peer-b.example'],
      addedAudiences: ['https://self-new.example'],
      claimByPeerChanges: [{ peerUrl: 'https://peer-b.example', from: null, to: 'https://self-new.example' }],
    })

    const plan = planPairedNetworkRollback(delta, after, [])
    expect(plan.removedPeers).toEqual(['https://peer-b.example'])
    expect(plan.removedAudiences).toEqual(['https://self-new.example'])
    expect(plan.restoredClaimByPeer).toEqual([{ peerUrl: 'https://peer-b.example', restoredTo: null }])
    expect(plan.skipped).toEqual([])
    expect(plan.patch).toEqual({
      peers: ['https://pre.example'],
      originClaimAudiences: ['https://self-pre.example'],
      originClaimByPeer: { 'https://pre.example': 'https://old-claim.example' },
    })
    expect(plan.restorePatch).toEqual({
      peers: after.peers,
      originClaimAudiences: after.originClaimAudiences,
      originClaimByPeer: after.originClaimByPeer,
    })
  })

  it('protects manual post-pairing edits, active-pair-shared entries, and claim-map-referenced peers', () => {
    const keyC = genKey()
    const otherActive: PairedPeer = {
      id: 'pair_2222222222222222',
      name: 'HostC',
      baseUrl: 'https://peer-shared.example',
      team: 'gamma',
      publicKey: keyC.publicKey,
      fingerprint: '11111111',
      audiences: ['https://peer-shared.example'],
      pairedAt: '2026-12-10T00:00:00.000Z',
      revokedAt: null,
      appliedNetwork: {
        addedPeers: ['https://peer-shared.example'],
        addedAudiences: ['https://shared-aud.example'],
      },
    }
    const delta = {
      addedPeers: ['https://peer-b.example', 'https://peer-shared.example', 'https://peer-gone.example'],
      addedAudiences: ['https://shared-aud.example', 'https://solo-aud.example'],
      claimByPeerChanges: [
        { peerUrl: 'https://peer-b.example', from: 'https://old.example', to: 'https://pair-val.example' },
      ],
    }
    // Live config: operator manually changed originClaimByPeer['https://peer-b.example'] to a custom URL!
    const live = net({
      peers: ['https://peer-b.example', 'https://peer-shared.example'],
      originClaimAudiences: ['https://shared-aud.example', 'https://solo-aud.example'],
      originClaimByPeer: { 'https://peer-b.example': 'https://manual-override.example' },
    })

    const plan = planPairedNetworkRollback(delta, live, [otherActive])
    // Manual edit NOT clobbered -> peer-b stays referenced by claim map -> peer-b NOT removed from peers!
    expect(plan.restoredClaimByPeer).toEqual([])
    expect(plan.removedPeers).toEqual([])
    expect(plan.removedAudiences).toEqual(['https://solo-aud.example'])
    expect(plan.skipped).toEqual([
      { kind: 'claimByPeer', value: 'https://peer-b.example', reason: 'changed' },
      { kind: 'audience', value: 'https://shared-aud.example', reason: 'in-use-by-active-pair' },
      { kind: 'peer', value: 'https://peer-b.example', reason: 'referenced-by-claim-map' },
      { kind: 'peer', value: 'https://peer-shared.example', reason: 'in-use-by-active-pair' },
      { kind: 'peer', value: 'https://peer-gone.example', reason: 'absent' },
    ])
    expect(plan.patch).toEqual({ originClaimAudiences: ['https://shared-aud.example'] })
  })

  it('restores previous non-null originClaimByPeer value when live value still matches paired write', () => {
    const delta = {
      claimByPeerChanges: [{ peerUrl: 'https://peer-b.example', from: 'https://previous.example', to: 'https://paired.example' }],
    }
    const live = net({
      peers: ['https://peer-b.example'],
      originClaimByPeer: { 'https://peer-b.example': 'https://paired.example' },
    })
    const plan = planPairedNetworkRollback(delta, live, [])
    expect(plan.restoredClaimByPeer).toEqual([{ peerUrl: 'https://peer-b.example', restoredTo: 'https://previous.example' }])
    expect(plan.patch).toEqual({ originClaimByPeer: { 'https://peer-b.example': 'https://previous.example' } })
  })
})

describe('#838 S2d PairedPeers appliedNetwork persistence & validation', () => {
  it('loads legacy paired-peers.json without appliedNetwork and fails closed on corrupt appliedNetwork', () => {
    const dir = mkdtempSync(join(tmpdir(), 'paired-delta-'))
    const file = join(dir, 'paired-peers.json')
    const key = genKey()
    const book = new PairedPeers(file, () => Date.parse('2026-12-10T00:00:00.000Z'))

    // Legacy row without appliedNetwork loads cleanly.
    const added = book.add({
      id: 'pair_aaaaaaaaaaaaaaaa',
      name: 'PeerA',
      baseUrl: 'https://a.example',
      team: 'alpha',
      publicKey: key.publicKey,
      audiences: ['https://a.example'],
    })
    expect(added.ok).toBe(true)
    expect(book.list()?.[0]?.appliedNetwork).toBeUndefined()

    // Corrupt appliedNetwork with unexpected key or non-http URL fails closed -> unreadable.
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { version: number; peers: Array<Record<string, unknown>> }
    writeFileSync(file, JSON.stringify({
      version: PAIRED_PEERS_VERSION,
      peers: [{ ...raw.peers[0], appliedNetwork: { addedPeers: ['https://a.example'], extraKey: true } }],
    }))
    expect(book.list()).toBeUndefined()

    writeFileSync(file, JSON.stringify({
      version: PAIRED_PEERS_VERSION,
      peers: [{ ...raw.peers[0], appliedNetwork: { addedPeers: ['javascript:alert(1)'] } }],
    }))
    expect(book.list()).toBeUndefined()

    writeFileSync(file, JSON.stringify({
      version: PAIRED_PEERS_VERSION,
      peers: [{ ...raw.peers[0], appliedNetwork: { claimByPeerChanges: [{ peerUrl: 'https://a.example', from: null, to: 'https://b.example', extra: 1 }] } }],
    }))
    expect(book.list()).toBeUndefined()
  })

  it('revoke({ clearAppliedNetwork: true }) preserves original revokedAt and clears appliedNetwork idempotently', () => {
    const dir = mkdtempSync(join(tmpdir(), 'paired-revoke-delta-'))
    const file = join(dir, 'paired-peers.json')
    let now = Date.parse('2026-12-10T00:00:00.000Z')
    const book = new PairedPeers(file, () => now)
    const key = genKey()

    const added = book.add({
      id: 'pair_bbbbbbbbbbbbbbbb',
      name: 'PeerB',
      baseUrl: 'https://b.example',
      team: 'beta',
      publicKey: key.publicKey,
      audiences: ['https://b.example'],
      appliedNetwork: { addedPeers: ['https://b.example'] },
    })
    expect(added.ok).toBe(true)

    // 1st revoke WITHOUT clearAppliedNetwork keeps appliedNetwork on the tombstone.
    now += 60_000
    const r1 = book.revoke('pair_bbbbbbbbbbbbbbbb')
    expect(r1.ok).toBe(true)
    if (!r1.ok) throw new Error('expected ok')
    expect(r1.peer.revokedAt).toBe('2026-12-10T00:01:00.000Z')
    expect(r1.peer.appliedNetwork).toEqual({ addedPeers: ['https://b.example'] })

    // 2nd revoke WITH clearAppliedNetwork keeps the original revokedAt and strips appliedNetwork.
    now += 60_000
    const r2 = book.revoke('pair_bbbbbbbbbbbbbbbb', { clearAppliedNetwork: true })
    expect(r2.ok).toBe(true)
    if (!r2.ok) throw new Error('expected ok')
    expect(r2.peer.revokedAt).toBe('2026-12-10T00:01:00.000Z')
    expect(r2.peer.appliedNetwork).toBeUndefined()
  })
})

async function mountPairFace(options: {
  readonly linkCheck?: (peerUrl: string, opts?: { readonly bilateral?: boolean }) => Promise<Record<string, unknown>>
  readonly failWriteNetwork?: () => string | undefined
  readonly onWriteNetwork?: (patch: Record<string, unknown>) => void
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pair-face-s2d-'))
  const ownKey = genKey()
  const peerKey = genKey()
  let network: NetworkSettings = net({ peers: ['https://existing.example'], originClaimAudiences: ['https://existing-aud.example'] })
  const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()

  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    const handler = routes.get(pathname)
    if (handler === undefined) { res.writeHead(404); res.end(); return }
    handler(req, res)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  const baseUrl = `http://127.0.0.1:${String(port)}`
  const pairedPeersPath = join(dir, 'paired-peers.json')

  const deps: PairFaceDeps = {
    ctx: {
      effect: (fn: () => void) => { fn() },
      get: (name: string) => name === 'connection' ? { browserPeer: { id: 'owner' }, admit: () => ({ peer: { id: 'owner' } }) } : undefined,
    } as never,
    controlRoute: h => h,
    nodePrivateKey: ownKey.privateKey,
    ownTeam: () => 'alpha',
    ownCardUrl: () => baseUrl,
    currentNetwork: () => network,
    writeNetwork: patch => {
      const fail = options.failWriteNetwork?.()
      if (fail !== undefined) return { ok: false, error: fail }
      network = { ...network, ...patch }
      options.onWriteNetwork?.(patch)
      return { ok: true }
    },
    pairedPeersPath,
    fetchCard: async url => ({
      name: 'PeerHost',
      team: 'beta',
      publicKey: peerKey.publicKey,
      url,
      session: 'peer-s',
      capabilities: {},
    } as never),
    originClaim: () => ({}),
    ownCard: () => undefined,
    peerFetch: (async (_url: string, init?: RequestInit) => {
      const sent = JSON.parse(String(init?.body ?? '{}')) as { blueprint?: { pairId?: string } }
      return new Response(JSON.stringify({ ok: true, pairId: sent.blueprint?.pairId, state: 'pending' }), { status: 200 })
    }) as typeof globalThis.fetch,
    ...(options.linkCheck !== undefined ? { linkCheck: options.linkCheck } : {}),
  }

  registerPairFaces({
    register: (r: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) => {
      routes.set(r.path, r.handler)
      return () => { routes.delete(r.path) }
    },
  } as never, deps)

  const post = async (body: Record<string, unknown>, extraHeaders: Record<string, string> = {}) => {
    const res = await fetch(`${baseUrl}/__dsh_a2a/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'sec-fetch-site': 'same-origin', ...extraHeaders },
      body: JSON.stringify(body),
    })
    return { status: res.status, body: await res.json() as Record<string, unknown> }
  }
  const get = async () => {
    const res = await fetch(`${baseUrl}/__dsh_a2a/pair`, { headers: { 'sec-fetch-site': 'same-origin' } })
    return { status: res.status, body: await res.json() as Record<string, unknown> }
  }

  const fakeInvite = (targetUrl = 'https://peer-b.example'): PairInvite => ({
    v: 1,
    nonce: '0123456789abcdef0123456789abcdef',
    fingerprint: hostKeyFingerprint(peerKey.publicKey)!,
    addresses: [targetUrl],
    expires: Date.now() + 600_000,
  })

  return {
    dir,
    baseUrl,
    pairedPeersPath,
    getNetwork: () => network,
    post,
    get,
    fakeInvite,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  }
}

describe('#838 S2d control face rollbackNetwork & link-check gates', () => {
  it('defaults OFF (unpair without rollbackNetwork leaves network untouched) and validates boolean types', async () => {
    const m = await mountPairFace()
    try {
      expect((await m.get()).body.canLinkCheck).toBe(false)
      const prop = await m.post({ action: 'propose', invite: m.fakeInvite(), targetUrl: 'https://peer-b.example' })
      expect(prop.status).toBe(200)
      const pairId = prop.body.pairId as string
      expect(m.getNetwork().peers).toEqual(['https://existing.example', 'https://peer-b.example'])

      // Non-boolean rollbackNetwork rejected 400 with zero mutation.
      expect((await m.post({ action: 'unpair', id: pairId, rollbackNetwork: 'yes' })).status).toBe(400)

      // Default unpair (rollbackNetwork omitted) removes paired-peers row but leaves network untouched.
      const unp = await m.post({ action: 'unpair', id: pairId })
      expect(unp.status).toBe(200)
      expect(unp.body.networkRolledBack).toBeUndefined()
      expect(m.getNetwork().peers).toEqual(['https://existing.example', 'https://peer-b.example'])
    } finally {
      await m.close()
    }
  })

  it('unpair with rollbackNetwork: true rolls back added peer while preserving pre-existing peers, and fails closed on writeNetwork error', async () => {
    let failWrite: string | undefined
    const m = await mountPairFace({ failWriteNetwork: () => failWrite })
    try {
      const prop = await m.post({ action: 'propose', invite: m.fakeInvite(), targetUrl: 'https://peer-b.example' })
      expect(prop.status).toBe(200)
      const pairId = prop.body.pairId as string
      expect(m.getNetwork().peers).toEqual(['https://existing.example', 'https://peer-b.example'])

      // writeNetwork failure fails closed BEFORE touching paired-peers.json.
      failWrite = 'disk full'
      const failed = await m.post({ action: 'unpair', id: pairId, rollbackNetwork: true })
      expect(failed).toMatchObject({ status: 500, body: { ok: false, code: 'write-failed' } })
      expect(((await m.get()).body.paired as { peers: unknown[] }).peers).toHaveLength(1)

      // Once disk recovers, unpair with rollbackNetwork: true removes peer-b and preserves existing.example.
      failWrite = undefined
      const ok = await m.post({ action: 'unpair', id: pairId, rollbackNetwork: true })
      expect(ok).toMatchObject({
        status: 200,
        body: {
          ok: true,
          takesEffect: 'at once',
          networkRolledBack: {
            removedPeers: ['https://peer-b.example'],
            removedAudiences: [],
            restoredClaimByPeer: [],
            skipped: [],
          },
        },
      })
      expect(m.getNetwork().peers).toEqual(['https://existing.example'])
      expect(m.getNetwork().originClaimAudiences).toEqual(['https://existing-aud.example'])
      expect(((await m.get()).body.paired as { peers: unknown[] }).peers).toHaveLength(0)
    } finally {
      await m.close()
    }
  })

  it('restores network config when paired-peers.json persist throws (catch) or returns !ok during rollbackNetwork, and allows clean retry', async () => {
    let corruptOnNextWrite = false
    const m = await mountPairFace({
      onWriteNetwork: () => {
        if (corruptOnNextWrite) {
          corruptOnNextWrite = false
          writeFileSync(m.pairedPeersPath, '{corrupt-midflight')
        }
      },
    })
    try {
      const prop = await m.post({ action: 'propose', invite: m.fakeInvite(), targetUrl: 'https://peer-b.example' })
      expect(prop.status).toBe(200)
      const pairId = prop.body.pairId as string
      expect(m.getNetwork().peers).toEqual(['https://existing.example', 'https://peer-b.example'])
      const saved = readFileSync(m.pairedPeersPath, 'utf8')

      // Path A: pairedPeers.unpair throws mid-flight (EACCES) -> 500 write-failed, network restored, row & appliedNetwork preserved, retry succeeds!
      const spy = vi.spyOn(PairedPeers.prototype, 'unpair').mockImplementationOnce(() => { throw new Error('EACCES: permission denied') })
      const threw = await m.post({ action: 'unpair', id: pairId, rollbackNetwork: true })
      spy.mockRestore()
      expect(threw).toMatchObject({ status: 500, body: { ok: false, code: 'write-failed' } })
      expect(m.getNetwork().peers).toEqual(['https://existing.example', 'https://peer-b.example'])
      expect(((await m.get()).body.paired as { peers: Array<{ appliedNetwork?: unknown }> }).peers[0]?.appliedNetwork).toBeDefined()

      // Path B: pairedPeers.unpair returns !ok (unreadable after writeNetwork) -> 503, network restored!
      corruptOnNextWrite = true
      const notOk = await m.post({ action: 'unpair', id: pairId, rollbackNetwork: true })
      expect(notOk).toMatchObject({ status: 503, body: { ok: false, code: 'unreadable' } })
      expect(m.getNetwork().peers).toEqual(['https://existing.example', 'https://peer-b.example'])

      // Restore valid file and retry -> succeeds 200, removes peer-b, preserves pre-existing peer & audience.
      writeFileSync(m.pairedPeersPath, saved)
      const retried = await m.post({ action: 'unpair', id: pairId, rollbackNetwork: true })
      expect(retried).toMatchObject({ status: 200, body: { ok: true, networkRolledBack: { removedPeers: ['https://peer-b.example'] } } })
      expect(m.getNetwork().peers).toEqual(['https://existing.example'])
      expect(m.getNetwork().originClaimAudiences).toEqual(['https://existing-aud.example'])
    } finally {
      await m.close()
    }
  })

  it('refuses unreadable file (503) and unpair on tombstone (409) without touching network, while follow-up revoke(rollbackNetwork) is idempotent', async () => {
    const m = await mountPairFace()
    try {
      const prop = await m.post({ action: 'propose', invite: m.fakeInvite(), targetUrl: 'https://peer-b.example' })
      expect(prop.status).toBe(200)
      const pairId = prop.body.pairId as string
      expect(m.getNetwork().peers).toEqual(['https://existing.example', 'https://peer-b.example'])

      // Replace paired-peers.json with a corrupt file -> unreadable fails closed BEFORE touching network.
      const saved = readFileSync(m.pairedPeersPath, 'utf8')
      writeFileSync(m.pairedPeersPath, '{corrupt')
      expect((await m.post({ action: 'unpair', id: pairId, rollbackNetwork: true })).status).toBe(503)
      expect(m.getNetwork().peers).toEqual(['https://existing.example', 'https://peer-b.example'])

      // Restore valid file, revoke without rollbackNetwork -> unpair on tombstone refuses 409 WITHOUT touching network -> follow-up revoke with rollbackNetwork rolls back once!
      writeFileSync(m.pairedPeersPath, saved)
      expect((await m.post({ action: 'revoke', id: pairId })).status).toBe(200)
      expect(m.getNetwork().peers).toEqual(['https://existing.example', 'https://peer-b.example'])

      // unpair on revoked tombstone refuses 409 BEFORE touching network config!
      expect((await m.post({ action: 'unpair', id: pairId, rollbackNetwork: true })).status).toBe(409)
      expect(m.getNetwork().peers).toEqual(['https://existing.example', 'https://peer-b.example'])

      // Follow-up revoke with rollbackNetwork: true rolls back network once and clears appliedNetwork on tombstone.
      const r2 = await m.post({ action: 'revoke', id: pairId, rollbackNetwork: true })
      expect(r2).toMatchObject({ status: 200, body: { ok: true, networkRolledBack: { removedPeers: ['https://peer-b.example'] } } })
      expect(m.getNetwork().peers).toEqual(['https://existing.example'])

      // 3rd revoke with rollbackNetwork: true is a clean no-op (appliedNetwork already cleared).
      const r3 = await m.post({ action: 'revoke', id: pairId, rollbackNetwork: true })
      expect(r3).toMatchObject({ status: 200, body: { ok: true, networkRolledBack: { removedPeers: [], skipped: [] } } })
    } finally {
      await m.close()
    }
  })

  it('action: "link-check" enforces browser-owner-only, active-peer-only, requests bilateral check, and degrades on non-empty audienceMisses or failed reverse', async () => {
    const calls: Array<{ peerUrl: string; bilateral?: boolean }> = []
    let nextReply: Record<string, unknown> = {
      status: 'ok',
      peer: 'https://peer-b.example',
      answer: {
        ok: true,
        you: { caller: 'alpha', inPeers: true, audienceMisses: [] },
        reverse: { status: 'ok', peer: 'http://127.0.0.1:1', answer: { ok: true, you: { caller: 'beta', inPeers: true, audienceMisses: [] } } },
      },
    }
    const m = await mountPairFace({
      linkCheck: async (peerUrl, opts) => { calls.push({ peerUrl, bilateral: opts?.bilateral }); return nextReply },
    })
    try {
      expect((await m.get()).body.canLinkCheck).toBe(true)
      const prop = await m.post({ action: 'propose', invite: m.fakeInvite(), targetUrl: 'https://peer-b.example' })
      const pairId = prop.body.pairId as string

      // Owner delegate refused 403.
      expect((await m.post({ action: 'link-check', id: pairId }, { [OWNER_DELEGATE_HEADER]: 'del_1:tok' })).status).toBe(403)
      // Unknown pair refused 404.
      expect((await m.post({ action: 'link-check', id: 'pair_0000000000000000' })).status).toBe(404)
      expect(calls).toEqual([])

      // Both directions clean -> ok: true, status: 'ok', bilateral: true.
      const ok = await m.post({ action: 'link-check', id: pairId })
      expect(ok).toMatchObject({
        status: 200,
        body: {
          ok: true,
          id: pairId,
          peer: 'https://peer-b.example',
          linkCheck: { ok: true, status: 'ok', bilateral: true, outbound: { ok: true, status: 'ok' }, inbound: { ok: true, status: 'ok' }, reasons: [] },
        },
      })
      expect(calls).toEqual([{ peerUrl: 'https://peer-b.example', bilateral: true }])

      // HTTP 200 with non-empty outbound audienceMisses MUST NOT be judged ok!
      const miss = [{ audience: 'https://peer-b.example', count: 3, lastAt: '2026-12-10T00:00:00.000Z' }]
      nextReply = {
        status: 'ok',
        peer: 'https://peer-b.example',
        answer: {
          ok: true,
          you: { caller: 'alpha', inPeers: true, audienceMisses: miss },
          reverse: { status: 'ok', peer: 'http://127.0.0.1:1', answer: { ok: true, you: { caller: 'beta', inPeers: true, audienceMisses: [] } } },
        },
      }
      const degradedOut = await m.post({ action: 'link-check', id: pairId })
      expect(degradedOut).toMatchObject({
        status: 200,
        body: {
          ok: true,
          linkCheck: {
            ok: false,
            status: 'degraded',
            outbound: { ok: false, status: 'degraded', reason: 'audience-miss', audienceMisses: miss },
            inbound: { ok: true, status: 'ok' },
            reasons: ['outbound:audience-miss'],
          },
        },
      })

      // Outbound clean, inbound has non-empty audienceMisses -> degraded with inbound:audience-miss.
      nextReply = {
        status: 'ok',
        peer: 'https://peer-b.example',
        answer: {
          ok: true,
          you: { caller: 'alpha', inPeers: true, audienceMisses: [] },
          reverse: { status: 'ok', peer: 'http://127.0.0.1:1', answer: { ok: true, you: { caller: 'beta', inPeers: true, audienceMisses: miss } } },
        },
      }
      const degradedIn = await m.post({ action: 'link-check', id: pairId })
      expect(degradedIn).toMatchObject({
        status: 200,
        body: {
          ok: true,
          linkCheck: {
            ok: false,
            status: 'degraded',
            outbound: { ok: true, status: 'ok' },
            inbound: { ok: false, status: 'degraded', reason: 'audience-miss', audienceMisses: miss },
            reasons: ['inbound:audience-miss'],
          },
        },
      })

      // Outbound clean, peer omitted reverse (legacy host) -> NOT ok; inbound unsupported.
      expect(evaluateBilateralLinkCheck('https://peer-b.example', {
        status: 'ok',
        peer: 'https://peer-b.example',
        answer: { ok: true, you: { caller: 'alpha', inPeers: true, audienceMisses: [] } },
      })).toMatchObject({
        ok: false,
        status: 'degraded',
        outbound: { ok: true, status: 'ok' },
        inbound: { ok: false, status: 'unsupported', reason: 'peer-did-not-return-reverse' },
        reasons: ['inbound:peer-did-not-return-reverse'],
      })

      // Outbound clean, inbound refused -> NOT ok; reasons include inbound:refused.
      expect(evaluateBilateralLinkCheck('https://peer-b.example', {
        status: 'ok',
        peer: 'https://peer-b.example',
        answer: {
          ok: true,
          you: { caller: 'alpha', inPeers: true, audienceMisses: [] },
          reverse: { status: 'refused', peer: 'http://127.0.0.1:1', httpStatus: 404 },
        },
      })).toMatchObject({
        ok: false,
        status: 'degraded',
        outbound: { ok: true, status: 'ok' },
        inbound: { ok: false, status: 'refused', httpStatus: 404 },
        reasons: ['inbound:refused'],
      })

      // Revoked peer refused 409 without making any network call.
      const beforeRevokeCalls = calls.length
      expect((await m.post({ action: 'revoke', id: pairId })).status).toBe(200)
      expect((await m.post({ action: 'link-check', id: pairId })).status).toBe(409)
      expect(calls).toHaveLength(beforeRevokeCalls)

      // Corrupt paired-peers.json refused 503.
      rmSync(m.pairedPeersPath)
      mkdirSync(m.pairedPeersPath)
      expect((await m.post({ action: 'link-check', id: pairId })).status).toBe(503)
      expect(calls).toHaveLength(beforeRevokeCalls)
    } finally {
      await m.close()
    }
  })

  it('says which way each leg of a check went, as the host that sent it says, and drops a relay it cannot read (#1477 3b-5 slice 5b)', () => {
    const answer = (reverse: Record<string, unknown>) => ({ ok: true, you: { caller: 'alpha', audienceMisses: [] }, reverse })
    expect(evaluateBilateralLinkCheck('https://peer-b.example', {
      status: 'ok', peer: 'https://peer-b.example', via: 'relay', relay: { relayPairId: 'pair_00000000000000a2', grantId: 'grant_00000000000000c3' },
      answer: answer({ status: 'ok', peer: 'https://alpha.example', via: 'relay', relay: { relayPairId: 'pair_00000000000000b2', grantId: 'grant_00000000000000d4' } }),
    })).toMatchObject({
      ok: true,
      outbound: { ok: true, via: 'relay', relay: { relayPairId: 'pair_00000000000000a2', grantId: 'grant_00000000000000c3' } },
      inbound: { ok: true, via: 'relay', relay: { relayPairId: 'pair_00000000000000b2', grantId: 'grant_00000000000000d4' } },
    })
    const odd = evaluateBilateralLinkCheck('https://peer-b.example', {
      status: 'ok', peer: 'https://peer-b.example', via: 'relay', relay: { relayPairId: 'pair_x', grantId: 'grant_00000000000000c3' },
      answer: answer({ status: 'refused', peer: 'https://alpha.example', httpStatus: 404, via: 'direct', relay: { relayPairId: 'pair_00000000000000b2', grantId: 'grant_00000000000000d4' } }),
    })
    expect(odd.outbound).not.toHaveProperty('via')
    expect(odd.outbound).not.toHaveProperty('relay')
    expect(odd.inbound).toMatchObject({ status: 'refused', via: 'direct' })
    expect(odd.inbound).not.toHaveProperty('relay')
    expect(evaluateBilateralLinkCheck('https://peer-b.example', { status: 'ok', peer: 'https://peer-b.example', via: 'around', answer: answer({ status: 'ok', peer: 'x' }) }).outbound).not.toHaveProperty('via')
    // B's report of its way back with a grant id this host would not write: neither the relay nor the way is taken (#1618, #1621 review).
    const malformed = evaluateBilateralLinkCheck('https://peer-b.example', { status: 'ok', peer: 'https://peer-b.example', answer: answer({ status: 'ok', peer: 'https://alpha.example', via: 'relay', relay: { relayPairId: 'pair_00000000000000b2', grantId: 'grant_x' } }) })
    expect(malformed.inbound).toMatchObject({ ok: true })
    expect(malformed.inbound).not.toHaveProperty('via')
    expect(malformed.inbound).not.toHaveProperty('relay')
  })

  it('action: "link-check" returns 501 when linkCheck dep is unwired and accept validates verifyLink boolean', async () => {
    const m = await mountPairFace()
    try {
      const prop = await m.post({ action: 'propose', invite: m.fakeInvite(), targetUrl: 'https://peer-b.example' })
      const pairId = prop.body.pairId as string
      expect(await m.post({ action: 'link-check', id: pairId })).toMatchObject({
        status: 501,
        body: { ok: false, code: 'link-check-unavailable' },
      })
      expect(await m.post({ action: 'accept', pairId, verifyLink: 'yes' })).toMatchObject({
        status: 400,
        body: { ok: false, code: 'body' },
      })
    } finally {
      await m.close()
    }
  })
})
