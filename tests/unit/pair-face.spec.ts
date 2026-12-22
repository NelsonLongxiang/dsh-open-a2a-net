// @vitest-environment node
/**
 * #838 S2a-4: unit & security contract tests for `src/faces/pair.ts`
 * (`GET`/`POST /__dsh_a2a/pair` and `POST /a2a/pair/propose`).
 */
import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { canvasOwnerFingerprint } from '../../src/canvas-id.ts'
import { encodePublicKey, signCard, verifyCard } from '../../src/card.ts'
import { pairOpsScopeRefusal, pairRefusalNext, registerPairFaces, RELAY_PROPOSALS_MAX, type PairFaceDeps } from '../../src/faces/pair.ts'
import { PAIR_TTL_MAX_MS, PAIR_VERSION, PAIR_WIRE_MAX, signPairBlueprint, verifyPairBlueprint, type PairBlueprint, type PairOpInput, type SignedPairBlueprint } from '../../src/pair-blueprint.ts'
import { hostKeyFingerprint, PAIR_RATE_PER_SOURCE, PENDING_PER_SOURCE_MAX, PENDING_TTL_MS, type PairInvite } from '../../src/pair-intake.ts'
import { pairingIn } from '../../src/faces/relay-grant.ts'
import { PairedPeers } from '../../src/paired-peers.ts'
import { PairedTrust } from '../../src/paired-trust.ts'
import { RelayGrants } from '../../src/relay-grants.ts'
import { signOriginClaim } from '../../src/origin-claim.ts'
import { signRelayHop } from '../../src/relay-hop.ts'
import { readRelayOfferHeader, relayOfferHeader, signRelayOffer } from '../../src/relay-offer.ts'
import { inviteIdOf, inviteProofOf, pairPendingHolds, signPairPending } from '../../src/relay-pair-proof.ts'
import { OWNER_DELEGATE_HEADER } from '../../src/superagent/host/owner-delegate.ts'
import { configureOwnerDelegates } from '../../src/superagent/host/owner-proof.ts'
import type { NetworkSettings } from '../../src/superagent/host/staffing.ts'
import type { A2aPeerCard } from '../../src/types.ts'

const OWNER_HDR = 'x-test-owner'
const API_HDR = 'x-test-api'
type Handler = (req: unknown, res: unknown) => void | Promise<void>

const dirs: string[] = []
afterEach(() => {
  configureOwnerDelegates(undefined)
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

interface FakeHost {
  readonly key: KeyObject
  readonly publicKey: string
  readonly fp8: string
  readonly fingerprint: string
  readonly team: string
  readonly baseUrl: string
  readonly hostId: string
  readonly dir: string
  readonly pairedPath: string
  network: NetworkSettings
  writeError?: string
  readonly card: A2aPeerCard
  readonly fetchedUrls: string[]
  readonly logs: string[]
  call: (path: string, method: string, body?: unknown, options?: { headers?: Record<string, string>; remoteAddress?: string; rawBody?: string }) => Promise<{ status: number; body: Record<string, unknown>; headers: Record<string, unknown> }>
}

function makeHost(opts: {
  team: string
  baseUrl: string
  now: () => number
  cards?: Map<string, A2aPeerCard>
  peerRouter?: (url: string, init?: RequestInit) => Promise<Response>
  withConnection?: boolean
  linkCheck?: PairFaceDeps['linkCheck']
  ownCard?: PairFaceDeps['ownCard']
}): FakeHost {
  const dir = mkdtempSync(join(tmpdir(), `pair-face-${opts.team}-`))
  dirs.push(dir)
  const { privateKey, publicKey: pubObj } = generateKeyPairSync('ed25519')
  const publicKey = encodePublicKey(pubObj)
  const fp8 = canvasOwnerFingerprint(publicKey)
  const fingerprint = hostKeyFingerprint(publicKey)!
  const hostId = `${opts.team}@${fp8}`
  const pairedPath = join(dir, 'paired-peers.json')
  const card = signCard({
    name: `Host ${opts.team}`,
    session: `sess-${opts.team}`,
    team: opts.team,
    peers: [],
  }, privateKey, { now: opts.now() })
  const routes: Record<string, Handler> = {}
  const fetchedUrls: string[] = []
  const logs: string[] = []
  let nonceSeq = 0
  let pairSeq = 0

  const host: FakeHost = {
    key: privateKey,
    publicKey,
    fp8,
    fingerprint,
    team: opts.team,
    baseUrl: opts.baseUrl,
    hostId,
    dir,
    pairedPath,
    network: { peers: [], announce: false, teamScope: true, originClaimUrl: '', originClaimAudiences: [], originClaimByPeer: {} },
    card,
    fetchedUrls,
    logs,
    call: async (path, method, body, options = {}) => {
      const raw = options.rawBody ?? (body === undefined ? '' : JSON.stringify(body))
      const stream = Readable.from(raw === '' ? [] : [Buffer.from(raw, 'utf8')]) as Readable & Record<string, unknown>
      stream.method = method
      stream.url = path
      stream.headers = options.headers ?? {}
      stream.rawHeaders = Object.entries(options.headers ?? {}).flat()
      stream.socket = { remoteAddress: options.remoteAddress ?? '127.0.0.1' }
      return await new Promise((resolve) => {
        let status = 0
        let sentHeaders: Record<string, unknown> = {}
        const res = {
          writeHead: (s: number, h: Record<string, unknown> = {}) => { status = s; sentHeaders = h },
          end: (text: string) => { resolve({ status, body: JSON.parse(text) as Record<string, unknown>, headers: sentHeaders }) },
        }
        void routes[path]!(stream, res)
      })
    },
  }

  const connection = {
    browserPeer: { id: 'owner' },
    admit: (req: { headers: Record<string, string> }) => {
      if (req.headers[OWNER_HDR] === '1') return { peer: { id: 'owner' } }
      if (req.headers[API_HDR] === '1') return { peer: { id: 'api-operator' } }
      return { rejection: 401 as const }
    },
  }

  const deps: PairFaceDeps = {
    ctx: {
      effect: (fn: () => unknown) => fn(),
      get: (name: string) => (name === 'connection' && opts.withConnection !== false ? connection : undefined),
    } as never,
    controlRoute: fn => fn,
    nodePrivateKey: privateKey,
    ownTeam: () => host.team,
    ownCardUrl: () => host.baseUrl,
    currentNetwork: () => host.network,
    writeNetwork: patch => {
      if (host.writeError !== undefined) return { ok: false, error: host.writeError }
      host.network = { ...host.network, ...patch }
      return { ok: true }
    },
    pairedPeersPath: pairedPath,
    relayGrantsPath: join(dir, 'relay-grants.json'),
    ...(opts.linkCheck !== undefined ? { linkCheck: opts.linkCheck } : {}),
    fetchCard: async url => {
      fetchedUrls.push(url)
      return opts.cards?.get(url)
    },
    peerFetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (opts.peerRouter !== undefined) return await opts.peerRouter(url, init)
      throw new Error(`unexpected peerFetch to ${url}`)
    }) as typeof globalThis.fetch,
    // What this host would sign, named so a fake peer can tell what it was signed for. As on a host, where announce sets the
    // claim's anchor and the published card together (src/index.ts), a host given a card signs nothing while it has none.
    originClaim: target => opts.ownCard !== undefined && opts.ownCard() === undefined ? {} : { 'X-Test-Claim': `${target.method} ${target.url}` },
    ownCard: opts.ownCard ?? (() => undefined),
    logger: { info: m => logs.push(`INFO:${m}`), warn: m => logs.push(`WARN:${m}`) },
    now: opts.now,
    nonce: () => `nonce-${String(++nonceSeq).padStart(4, '0')}`,
    pairId: () => `pair_${String(++pairSeq).padStart(16, '0')}`,
  }

  registerPairFaces({ register: (row: { path: string; handler: Handler }) => { routes[row.path] = row.handler; return () => {} } } as never, deps)
  return host
}

const ownerHeaders = { [OWNER_HDR]: '1' }

function signProposal(a: FakeHost, b: FakeHost, now: number, pairId = 'pair_0000000000000099', signer: 0 | 1 = 0): SignedPairBlueprint {
  const fields: PairBlueprint = {
    v: PAIR_VERSION,
    pairId,
    issuedAt: now,
    expires: now + PAIR_TTL_MAX_MS,
    hosts: [{ id: a.hostId, publicKey: a.publicKey }, { id: b.hostId, publicKey: b.publicKey }],
    ops: [
      [{ op: 'network.peer.add', params: { url: b.baseUrl } }],
      [{ op: 'network.peer.add', params: { url: a.baseUrl } }],
    ],
    signer,
  }
  const signed = signPairBlueprint(fields, signer === 0 ? a.key : b.key)
  if ('ok' in signed) throw new Error(signed.detail)
  return signed
}

describe('#838 S2a-4 pair faces — auth & browser-owner enforcement', () => {
  it('refuses unauthenticated callers, API peers, owner-delegate tokens, and missing connection service', async () => {
    const now = 1_700_000_000_000
    const host = makeHost({ team: 'alpha', baseUrl: 'http://alpha.test:1', now: () => now })
    const noConn = makeHost({ team: 'alpha', baseUrl: 'http://alpha.test:1', now: () => now, withConnection: false })

    expect((await host.call('/__dsh_a2a/pair', 'GET')).status).toBe(401)
    expect((await host.call('/__dsh_a2a/pair', 'GET', undefined, { headers: { [API_HDR]: '1' } })).status).toBe(403)
    expect((await host.call('/__dsh_a2a/pair', 'POST', { action: 'invite' }, { headers: { [OWNER_DELEGATE_HEADER]: 'dshod_x' } })).status).toBe(403)
    expect((await host.call('/__dsh_a2a/pair', 'POST', { action: 'invite' }, { headers: { ...ownerHeaders, [OWNER_DELEGATE_HEADER]: 'dshod_x' } })).status).toBe(403)
    expect((await noConn.call('/__dsh_a2a/pair', 'GET', undefined, { headers: ownerHeaders })).status).toBe(503)

    const ok = await host.call('/__dsh_a2a/pair', 'GET', undefined, { headers: ownerHeaders })
    expect(ok.status).toBe(200)
    expect(ok.body.own).toMatchObject({ hostId: host.hostId, fingerprint: host.fingerprint })
  })

  it('every refusal on /__dsh_a2a/pair carries a concrete next step', async () => {
    const now = 1_700_000_000_000
    const host = makeHost({ team: 'alpha', baseUrl: 'http://alpha.test:1', now: () => now })
    const m = await host.call('/__dsh_a2a/pair', 'DELETE', undefined, { headers: ownerHeaders })
    expect(m.status).toBe(405)
    expect(typeof m.body.next).toBe('string')
    const act = await host.call('/__dsh_a2a/pair', 'POST', { action: 'bogus' }, { headers: ownerHeaders })
    expect(act.status).toBe(400)
    expect(act.body.next).toBe(pairRefusalNext('action'))
    const big = await host.call('/__dsh_a2a/pair', 'POST', undefined, { headers: ownerHeaders, rawBody: 'x'.repeat(PAIR_WIRE_MAX + 1) })
    expect(big.status).toBe(413)
    expect(big.body.next).toBe(pairRefusalNext('too-large'))
  })
})

describe('#838 S2a-4 pair faces — bilateral flow, wire gates, and rollback', () => {
  it('completes invite -> propose -> pending -> accept, applying only each host half and writing paired-peers.json', async () => {
    let clock = 1_700_000_000_000
    const cards = new Map<string, A2aPeerCard>()
    let hostB!: FakeHost
    const hostA = makeHost({
      team: 'alpha', baseUrl: 'http://alpha.test:1', now: () => clock, cards,
      peerRouter: async (url, init) => {
        expect(url).toBe('http://beta.test:2/a2a/pair/propose')
        const res = await hostB.call('/a2a/pair/propose', 'POST', undefined, { rawBody: String(init?.body ?? ''), remoteAddress: '10.0.0.1' })
        return new Response(JSON.stringify(res.body), { status: res.status, headers: { 'Content-Type': 'application/json' } })
      },
    })
    hostB = makeHost({ team: 'beta', baseUrl: 'http://beta.test:2', now: () => clock, cards })
    cards.set(hostA.baseUrl, hostA.card)
    cards.set(hostB.baseUrl, hostB.card)

    // 1. Host B issues an invite (Cache-Control: no-store)
    const invRes = await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'invite' }, { headers: ownerHeaders })
    expect(invRes.status).toBe(200)
    expect(invRes.headers['Cache-Control']).toBe('no-store')
    const invite = invRes.body.invite as PairInvite
    expect(invite.fingerprint).toBe(hostB.fingerprint)

    // 2. Host A proposes using B's invite
    const propRes = await hostA.call('/__dsh_a2a/pair', 'POST', { action: 'propose', invite, targetUrl: hostB.baseUrl }, { headers: ownerHeaders })
    expect(propRes.status).toBe(200)
    expect(propRes.body).toMatchObject({ ok: true, state: 'proposed', takesEffect: 'at once' })
    const pairId = propRes.body.pairId as string
    // Host A applied ONLY A's half; Host B has written ZERO config and ZERO paired-peers.json until B's owner accepts!
    expect(hostA.network.peers).toEqual([hostB.baseUrl])
    expect(hostB.network.peers).toEqual([])
    expect(existsSync(hostB.pairedPath)).toBe(false)

    // 3. Host B inspects GET /__dsh_a2a/pair -> sees pending card with ONLY B's half ops
    const listB = await hostB.call('/__dsh_a2a/pair', 'GET', undefined, { headers: ownerHeaders })
    expect(listB.status).toBe(200)
    expect(listB.body.pending).toEqual([
      expect.objectContaining({
        pairId,
        source: '10.0.0.1',
        fromUrl: hostA.baseUrl,
        ops: [{ op: 'network.peer.add', params: { url: hostA.baseUrl } }],
      }),
    ])

    // 4. Host B accepts -> applies ONLY B's half and writes B's paired-peers.json
    const accRes = await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'accept', pairId }, { headers: ownerHeaders })
    expect(accRes.status).toBe(200)
    expect(accRes.body).toMatchObject({ ok: true, pairId, state: 'accepted', takesEffect: 'at once' })
    expect(hostB.network.peers).toEqual([hostA.baseUrl])
    expect(new PairedPeers(hostA.pairedPath, () => clock).lookup(hostB.baseUrl)).toMatchObject({ state: 'active', peer: { id: pairId, publicKey: hostB.publicKey } })
    expect(new PairedPeers(hostB.pairedPath, () => clock).lookup(hostA.baseUrl)).toMatchObject({ state: 'active', peer: { id: pairId, publicKey: hostA.publicKey } })
    // #1477 C-min (O3 A): each confirmation records the peer's confirmed root origin only.
    expect((new PairedPeers(hostA.pairedPath, () => clock).list()![0] as { verifiedCallerUrls?: string[] }).verifiedCallerUrls).toEqual([hostB.baseUrl])
    expect((new PairedPeers(hostB.pairedPath, () => clock).list()![0] as { verifiedCallerUrls?: string[] }).verifiedCallerUrls).toEqual([hostA.baseUrl])
    // #1477 L7 A: each confirmation is the owner's review of the new pairing, so no second review follows.
    for (const path of [hostA.pairedPath, hostB.pairedPath]) {
      expect(new PairedPeers(path, () => clock).list()![0]!.review).toMatchObject({ by: 'browser-owner', basis: 'pairing-confirmation' })
    }
    expect((await hostB.call('/__dsh_a2a/pair', 'GET', undefined, { headers: ownerHeaders })).body.pending).toEqual([])
  })

  it('#1477 O3 A: a confirmation keeps only canonical root origins — a mounted address adds no verifiedCallerUrls entry', async () => {
    let clock = 1_700_000_000_000
    const cards = new Map<string, A2aPeerCard>()
    let hostB!: FakeHost
    const hostA = makeHost({
      team: 'alpha', baseUrl: 'http://alpha.test:1/mount', now: () => clock, cards,
      peerRouter: async (_url, init) => {
        const res = await hostB.call('/a2a/pair/propose', 'POST', undefined, { rawBody: String(init?.body ?? ''), remoteAddress: '10.8.0.1' })
        return new Response(JSON.stringify(res.body), { status: res.status, headers: { 'Content-Type': 'application/json' } })
      },
    })
    hostB = makeHost({ team: 'beta', baseUrl: 'http://beta.test:2/mount', now: () => clock, cards })
    cards.set(hostA.baseUrl, hostA.card)
    cards.set(hostB.baseUrl, hostB.card)
    const invite = (await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'invite' }, { headers: ownerHeaders })).body.invite as PairInvite
    const propRes = await hostA.call('/__dsh_a2a/pair', 'POST', { action: 'propose', invite, targetUrl: hostB.baseUrl }, { headers: ownerHeaders })
    expect(propRes.status).toBe(200)
    const pairId = propRes.body.pairId as string
    expect((await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'accept', pairId }, { headers: ownerHeaders })).status).toBe(200)
    // baseUrl keeps the mounted address the invite carried, but the confirmed root origin list is empty: a path is not a root origin.
    for (const host of [hostA, hostB]) {
      const row = new PairedPeers(host.pairedPath, () => clock).list()![0] as { baseUrl: string; verifiedCallerUrls?: string[] }
      expect(row.baseUrl).toContain('/mount')
      expect(row.verifiedCallerUrls).toEqual([])
    }
  })

  it('wire intake: rate-limits BEFORE body/card fetch, refuses bad/replayed/expired invites with opaque 404 and zero SSRF', async () => {
    let clock = 1_700_000_000_000
    const cards = new Map<string, A2aPeerCard>()
    const hostA = makeHost({ team: 'alpha', baseUrl: 'http://alpha.test:1', now: () => clock, cards })
    const hostB = makeHost({ team: 'beta', baseUrl: 'http://beta.test:2', now: () => clock, cards })
    const hostC = makeHost({ team: 'gamma', baseUrl: 'http://gamma.test:3', now: () => clock, cards })
    cards.set(hostA.baseUrl, hostA.card)
    cards.set(hostB.baseUrl, hostB.card)
    cards.set(hostC.baseUrl, hostC.card)

    // Unknown invite -> opaque 404 AND zero outbound fetchCard calls (no SSRF!)
    const bp1 = signProposal(hostA, hostB, clock, 'pair_0000000000000001')
    const unknown = await hostB.call('/a2a/pair/propose', 'POST', { invite: { nonce: 'bogus', fingerprint: hostB.fingerprint }, fromUrl: hostA.baseUrl, blueprint: bp1 }, { remoteAddress: '10.1.0.1' })
    expect(unknown).toMatchObject({ status: 404, body: { ok: false, error: 'not found' } })
    expect(hostB.fetchedUrls).toEqual([])

    // Spoofed signer (claims B signed it instead of A) -> opaque 404, zero SSRF, invite not spent
    const invRes = await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'invite' }, { headers: ownerHeaders })
    const invite = invRes.body.invite as PairInvite
    const spoofed = signProposal(hostA, hostB, clock, 'pair_0000000000000002', 1)
    const spoofRes = await hostB.call('/a2a/pair/propose', 'POST', { invite: { nonce: invite.nonce, fingerprint: invite.fingerprint }, fromUrl: hostA.baseUrl, blueprint: spoofed }, { remoteAddress: '10.1.0.2' })
    expect(spoofRes).toMatchObject({ status: 404, body: { ok: false, error: 'not found' } })
    expect(hostB.fetchedUrls).toEqual([])

    // Valid invite spent once, then replayed -> second gets opaque 404 with zero second card fetch
    const first = await hostB.call('/a2a/pair/propose', 'POST', { invite: { nonce: invite.nonce, fingerprint: invite.fingerprint }, fromUrl: hostA.baseUrl, blueprint: bp1 }, { remoteAddress: '10.1.0.3' })
    expect(first).toMatchObject({ status: 200, body: { ok: true, pairId: bp1.pairId, state: 'pending' } })
    expect(hostB.fetchedUrls).toEqual([hostA.baseUrl])
    const replay = await hostB.call('/a2a/pair/propose', 'POST', { invite: { nonce: invite.nonce, fingerprint: invite.fingerprint }, fromUrl: hostA.baseUrl, blueprint: signProposal(hostA, hostB, clock, 'pair_0000000000000003') }, { remoteAddress: '10.1.0.4' })
    expect(replay).toMatchObject({ status: 404, body: { ok: false, error: 'not found' } })
    expect(hostB.fetchedUrls).toEqual([hostA.baseUrl])

    // Card key mismatch on first-contact (fromUrl serves hostC's card instead of hostA's) -> opaque 404, not queued
    const inv2 = (await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'invite' }, { headers: ownerHeaders })).body.invite as PairInvite
    const mismatch = await hostB.call('/a2a/pair/propose', 'POST', { invite: { nonce: inv2.nonce, fingerprint: inv2.fingerprint }, fromUrl: hostC.baseUrl, blueprint: signProposal(hostA, hostB, clock, 'pair_0000000000000004') }, { remoteAddress: '10.1.0.5' })
    expect(mismatch).toMatchObject({ status: 404, body: { ok: false, error: 'not found' } })
    expect(((await hostB.call('/__dsh_a2a/pair', 'GET', undefined, { headers: ownerHeaders })).body.pending as unknown[]).length).toBe(1)

    // Sliding-window rate limit fires on (PAIR_RATE_PER_SOURCE + 1)th hit from same observed source -> 429 BEFORE body/fetch
    const beforeFetches = hostB.fetchedUrls.length
    for (let i = 0; i < PAIR_RATE_PER_SOURCE; i += 1) {
      const r = await hostB.call('/a2a/pair/propose', 'POST', { garbage: true }, { remoteAddress: '10.9.9.9' })
      expect(r.status).toBe(404)
    }
    const limited = await hostB.call('/a2a/pair/propose', 'POST', { garbage: true }, { remoteAddress: '10.9.9.9' })
    expect(limited).toMatchObject({ status: 429, body: { ok: false, error: 'rate-limited' } })
    expect(hostB.fetchedUrls.length).toBe(beforeFetches)
  })

  it('enforces pending per-source cap (3), pending expiry (24h), reject, revoke tombstone, unpair refusal, replaceRevoked, unreadable book, and rollback', async () => {
    let clock = 1_700_000_000_000
    const cards = new Map<string, A2aPeerCard>()
    const hostA = makeHost({ team: 'alpha', baseUrl: 'http://alpha.test:1', now: () => clock, cards })
    const hostB = makeHost({ team: 'beta', baseUrl: 'http://beta.test:2', now: () => clock, cards })
    cards.set(hostA.baseUrl, hostA.card)
    cards.set(hostB.baseUrl, hostB.card)

    // Queue PENDING_PER_SOURCE_MAX (3) from same source; 4th from same source is refused with opaque 404 without evicting older entries
    for (let i = 1; i <= PENDING_PER_SOURCE_MAX; i += 1) {
      const inv = (await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'invite' }, { headers: ownerHeaders })).body.invite as PairInvite
      const pid = `pair_${String(i).padStart(16, '0')}`
      const res = await hostB.call('/a2a/pair/propose', 'POST', { invite: { nonce: inv.nonce, fingerprint: inv.fingerprint }, fromUrl: hostA.baseUrl, blueprint: signProposal(hostA, hostB, clock, pid) }, { remoteAddress: '10.2.0.1' })
      expect(res.status).toBe(200)
    }
    const inv4 = (await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'invite' }, { headers: ownerHeaders })).body.invite as PairInvite
    const fourth = await hostB.call('/a2a/pair/propose', 'POST', { invite: { nonce: inv4.nonce, fingerprint: inv4.fingerprint }, fromUrl: hostA.baseUrl, blueprint: signProposal(hostA, hostB, clock, 'pair_0000000000000004') }, { remoteAddress: '10.2.0.1' })
    expect(fourth).toMatchObject({ status: 404, body: { ok: false, error: 'not found' } })
    const list3 = (await hostB.call('/__dsh_a2a/pair', 'GET', undefined, { headers: ownerHeaders })).body.pending as Array<{ pairId: string }>
    expect(list3.map(e => e.pairId)).toEqual(['pair_0000000000000001', 'pair_0000000000000002', 'pair_0000000000000003'])

    // Reject #1 -> zero config change; accept #2 -> writes network + paired-peers.json
    expect((await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'reject', pairId: 'pair_0000000000000001' }, { headers: ownerHeaders })).status).toBe(200)
    expect(hostB.network.peers).toEqual([])
    expect((await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'accept', pairId: 'pair_0000000000000002' }, { headers: ownerHeaders })).status).toBe(200)
    expect(hostB.network.peers).toEqual([hostA.baseUrl])

    // Revoke writes tombstone; unpair refuses tombstone (409 revoked); re-accepting without replaceRevoked refuses
    const rev = await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'revoke', id: 'pair_0000000000000002' }, { headers: ownerHeaders })
    expect(rev.status).toBe(200)
    expect((rev.body.peer as { revokedAt: string | null }).revokedAt).not.toBeNull()
    const unp = await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'unpair', id: 'pair_0000000000000002' }, { headers: ownerHeaders })
    expect(unp).toMatchObject({ status: 409, body: { ok: false, code: 'revoked' } })

    // Remove peer from hostB.network so #3's op can apply cleanly, then verify replaceRevoked gate
    hostB.network = { ...hostB.network, peers: [] }
    const noReplace = await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'accept', pairId: 'pair_0000000000000003' }, { headers: ownerHeaders })
    expect(noReplace).toMatchObject({ status: 409, body: { ok: false, code: 'revoked' } })
    expect(hostB.network.peers).toEqual([])
    const replaced = await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'accept', pairId: 'pair_0000000000000003', replaceRevoked: true }, { headers: ownerHeaders })
    expect(replaced.status).toBe(200)
    expect(hostB.network.peers).toEqual([hostA.baseUrl])

    // Active unpair succeeds
    expect((await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'unpair', id: 'pair_0000000000000003' }, { headers: ownerHeaders })).status).toBe(200)

    // Corrupt paired-peers.json -> GET reports unreadable, wire intake refuses, control ops refuse without overwriting
    writeFileSync(hostB.pairedPath, '{corrupt', { mode: 0o600 })
    const badGet = await hostB.call('/__dsh_a2a/pair', 'GET', undefined, { headers: ownerHeaders })
    expect(badGet.body.paired).toEqual({ ok: false, code: 'unreadable' })
    const badRevoke = await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'revoke', id: 'pair_0000000000000003' }, { headers: ownerHeaders })
    expect(badRevoke).toMatchObject({ status: 503, body: { ok: false, code: 'unreadable' } })
    expect(readFileSync(hostB.pairedPath, 'utf8')).toBe('{corrupt')

    // Pending entry survives past the 15-minute wire TTL (owner has 24h PENDING_TTL_MS to confirm) and drops at 24h boundary.
    rmSync(hostB.pairedPath, { force: true })
    hostB.network = { ...hostB.network, peers: [] }
    clock += 120_000 // clear rate-limit window
    const invWait = (await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'invite' }, { headers: ownerHeaders })).body.invite as PairInvite
    expect((await hostB.call('/a2a/pair/propose', 'POST', { invite: { nonce: invWait.nonce, fingerprint: invWait.fingerprint }, fromUrl: hostA.baseUrl, blueprint: signProposal(hostA, hostB, clock, 'pair_0000000000000005') }, { remoteAddress: '10.3.0.1' })).status).toBe(200)
    const invDrop = (await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'invite' }, { headers: ownerHeaders })).body.invite as PairInvite
    expect((await hostB.call('/a2a/pair/propose', 'POST', { invite: { nonce: invDrop.nonce, fingerprint: invDrop.fingerprint }, fromUrl: hostA.baseUrl, blueprint: signProposal(hostA, hostB, clock, 'pair_0000000000000006') }, { remoteAddress: '10.3.0.1' })).status).toBe(200)

    // After 2 hours (well past 15m PAIR_TTL_MAX_MS, inside 24h PENDING_TTL_MS), Host B's owner can still accept #5.
    clock += 2 * 60 * 60_000
    expect((await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'accept', pairId: 'pair_0000000000000005' }, { headers: ownerHeaders })).status).toBe(200)
    // At exact 24h PENDING_TTL_MS boundary, remaining pending #6 is gone (404 unknown on accept).
    clock += PENDING_TTL_MS - 2 * 60 * 60_000
    expect((await hostB.call('/__dsh_a2a/pair', 'GET', undefined, { headers: ownerHeaders })).body.pending).toEqual([])
    expect((await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'accept', pairId: 'pair_0000000000000006' }, { headers: ownerHeaders }))).toMatchObject({ status: 404, body: { ok: false, code: 'unknown' } })

    // Wire intake still rejects an invite/blueprint once 15m PAIR_TTL_MAX_MS has elapsed.
    const invExp = (await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'invite' }, { headers: ownerHeaders })).body.invite as PairInvite
    const bpExp = signProposal(hostA, hostB, clock, 'pair_0000000000000007')
    clock += PAIR_TTL_MAX_MS
    expect((await hostB.call('/a2a/pair/propose', 'POST', { invite: { nonce: invExp.nonce, fingerprint: invExp.fingerprint }, fromUrl: hostA.baseUrl, blueprint: bpExp }, { remoteAddress: '10.3.0.2' }))).toMatchObject({ status: 404, body: { ok: false, error: 'not found' } })
  })

  it('rolls back writeNetwork if paired-peers.json persistence throws', async () => {
    const clock = 1_700_000_000_000
    const cards = new Map<string, A2aPeerCard>()
    const hostA = makeHost({ team: 'alpha', baseUrl: 'http://alpha.test:1', now: () => clock, cards })
    const hostB = makeHost({ team: 'beta', baseUrl: 'http://beta.test:2', now: () => clock, cards })
    cards.set(hostA.baseUrl, hostA.card)
    cards.set(hostB.baseUrl, hostB.card)

    const inv = (await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'invite' }, { headers: ownerHeaders })).body.invite as PairInvite
    expect((await hostB.call('/a2a/pair/propose', 'POST', { invite: { nonce: inv.nonce, fingerprint: inv.fingerprint }, fromUrl: hostA.baseUrl, blueprint: signProposal(hostA, hostB, clock, 'pair_0000000000000009') }, { remoteAddress: '10.4.0.1' })).status).toBe(200)

    // Make hostB's dir read-only so PairedPeers.save() fails on temp file creation
    chmodSync(hostB.dir, 0o500)
    try {
      const failed = await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'accept', pairId: 'pair_0000000000000009' }, { headers: ownerHeaders })
      expect(failed).toMatchObject({ status: 500, body: { ok: false, code: 'write-failed' } })
      // Network state was rolled back cleanly AND the pending proposal was kept for inspection/retry.
      expect(hostB.network.peers).toEqual([])
      expect(((await hostB.call('/__dsh_a2a/pair', 'GET', undefined, { headers: ownerHeaders })).body.pending as Array<{ pairId: string }>).map(e => e.pairId)).toEqual(['pair_0000000000000009'])
    } finally {
      chmodSync(hostB.dir, 0o700)
    }
  })

  it('refuses out-of-scope ops targeting third-party peers/audiences or audience.remove at propose and wire intake, while allowing in-scope custom ops', async () => {
    let clock = 1_700_000_000_000
    const cards = new Map<string, A2aPeerCard>()
    let hostB!: FakeHost
    const hostA = makeHost({
      team: 'alpha', baseUrl: 'http://alpha.test:1', now: () => clock, cards,
      peerRouter: async (_url, init) => {
        const res = await hostB.call('/a2a/pair/propose', 'POST', undefined, { rawBody: String(init?.body ?? ''), remoteAddress: '10.5.0.1' })
        return new Response(JSON.stringify(res.body), { status: res.status, headers: { 'Content-Type': 'application/json' } })
      },
    })
    hostB = makeHost({ team: 'beta', baseUrl: 'http://beta.test:2', now: () => clock, cards })
    // Pre-populate Host B with a third-party peer, audience, and per-peer override that pairing must never touch.
    hostB.network = {
      ...hostB.network,
      peers: ['http://third.test:9'],
      originClaimAudiences: ['http://third-aud.test:9'],
      originClaimByPeer: { 'http://third.test:9': 'http://beta-third.test:2' },
    }
    cards.set(hostA.baseUrl, hostA.card)
    cards.set(hostB.baseUrl, hostB.card)

    const badPeerOpsList: Array<{ label: string; ops: readonly PairOpInput[] }> = [
      { label: 'third-party peer.remove', ops: [{ op: 'network.peer.remove', params: { url: 'http://third.test:9' } }] },
      { label: 'third-party peer.add', ops: [{ op: 'network.peer.add', params: { url: 'http://third.test:9' } }] },
      { label: 'third-party audience.remove', ops: [{ op: 'network.audience.remove', params: { url: 'http://third-aud.test:9' } }] },
      { label: 'own audience.remove', ops: [{ op: 'network.audience.remove', params: { url: hostB.baseUrl } }] },
      { label: 'third-party audience.add', ops: [{ op: 'network.audience.add', params: { url: 'http://evil-aud.test:9' } }] },
      { label: 'third-party originClaimByPeer peer', ops: [{ op: 'network.originClaimByPeer.set', params: { peer: 'http://third.test:9', url: '' } }] },
      { label: 'third-party originClaimByPeer claim url', ops: [{ op: 'network.originClaimByPeer.set', params: { peer: hostA.baseUrl, url: 'http://evil-claim.test:9' } }] },
    ]

    const invControl = (await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'invite' }, { headers: ownerHeaders })).body.invite as PairInvite
    for (const { label, ops } of badPeerOpsList) {
      expect(pairOpsScopeRefusal(ops, { peerUrl: hostA.baseUrl, allowedLocalAudiences: invControl.addresses }), label).toBeDefined()
      // Blocked at Host A propose BEFORE fetching or spending Host B's invite.
      const res = await hostA.call('/__dsh_a2a/pair', 'POST', {
        action: 'propose', invite: invControl, targetUrl: hostB.baseUrl,
        ops: { own: [{ op: 'network.peer.add', params: { url: hostB.baseUrl } }], peer: ops },
      }, { headers: ownerHeaders })
      expect(res, label).toMatchObject({ status: 400, body: { ok: false, code: 'ops-scope', next: pairRefusalNext('ops-scope') } })
    }
    expect(hostA.fetchedUrls).toEqual([])

    // Also blocked at Host A propose when ops.own targets a third party.
    const badOwn = await hostA.call('/__dsh_a2a/pair', 'POST', {
      action: 'propose', invite: invControl, targetUrl: hostB.baseUrl,
      ops: { own: [{ op: 'network.peer.remove', params: { url: 'http://third.test:9' } }], peer: [{ op: 'network.peer.add', params: { url: hostA.baseUrl } }] },
    }, { headers: ownerHeaders })
    expect(badOwn).toMatchObject({ status: 400, body: { ok: false, code: 'ops-scope' } })

    // Even if a malicious proposer bypasses Host A's control route and POSTs a signed blueprint directly to Host B's /a2a/pair/propose,
    // Host B rejects every out-of-scope op with opaque 404 and queues NOTHING.
    let idx = 10
    for (const { label, ops } of badPeerOpsList) {
      clock += 120_000 // clear rate-limit window
      const invWire = (await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'invite' }, { headers: ownerHeaders })).body.invite as PairInvite
      const signed = signPairBlueprint({
        v: PAIR_VERSION,
        pairId: `pair_${String(++idx).padStart(16, '0')}`,
        issuedAt: clock,
        expires: clock + PAIR_TTL_MAX_MS,
        hosts: [{ id: hostA.hostId, publicKey: hostA.publicKey }, { id: hostB.hostId, publicKey: hostB.publicKey }],
        ops: [[{ op: 'network.peer.add', params: { url: hostB.baseUrl } }], ops],
        signer: 0,
      }, hostA.key)
      if ('ok' in signed) throw new Error(signed.detail)
      const wireRes = await hostB.call('/a2a/pair/propose', 'POST', {
        invite: { nonce: invWire.nonce, fingerprint: invWire.fingerprint },
        fromUrl: hostA.baseUrl,
        blueprint: signed,
      }, { remoteAddress: `10.6.0.${String(idx)}` })
      expect(wireRes, label).toMatchObject({ status: 404, body: { ok: false, error: 'not found' } })
    }
    expect((await hostB.call('/__dsh_a2a/pair', 'GET', undefined, { headers: ownerHeaders })).body.pending).toEqual([])
    expect(hostB.network.peers).toEqual(['http://third.test:9'])
    expect(hostB.network.originClaimAudiences).toEqual(['http://third-aud.test:9'])
    expect(hostB.network.originClaimByPeer).toEqual({ 'http://third.test:9': 'http://beta-third.test:2' })

    // Positive custom ops strictly scoped to this pair's peer URL and Host B's invite address succeed and preserve third-party entries.
    clock += 120_000
    const invGood = (await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'invite', addresses: [hostB.baseUrl, 'http://beta-alias.test:2'] }, { headers: ownerHeaders })).body.invite as PairInvite
    const propGood = await hostA.call('/__dsh_a2a/pair', 'POST', {
      action: 'propose',
      invite: invGood,
      targetUrl: hostB.baseUrl,
      ops: {
        own: [{ op: 'network.peer.add', params: { url: hostB.baseUrl } }],
        peer: [
          { op: 'network.peer.add', params: { url: hostA.baseUrl } },
          { op: 'network.audience.add', params: { url: 'http://beta-alias.test:2' } },
          { op: 'network.originClaimByPeer.set', params: { peer: hostA.baseUrl, url: 'http://beta-alias.test:2' } },
        ],
      },
    }, { headers: ownerHeaders })
    expect(propGood.status).toBe(200)
    const accGood = await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'accept', pairId: propGood.body.pairId }, { headers: ownerHeaders })
    expect(accGood.status).toBe(200)
    expect(hostB.network.peers).toEqual(['http://third.test:9', hostA.baseUrl])
    expect(hostB.network.originClaimAudiences).toEqual(['http://third-aud.test:9', 'http://beta-alias.test:2'])
    expect(hostB.network.originClaimByPeer).toEqual({ 'http://third.test:9': 'http://beta-third.test:2', [hostA.baseUrl]: 'http://beta-alias.test:2' })
  })

  it('refuses unconfirmed ownAddress sources and excludes global originClaimAudiences from propose allowedLocalAudiences', async () => {
    const clock = 1_700_000_000_000
    const cards = new Map<string, A2aPeerCard>()
    let hostB!: FakeHost
    const hostA = makeHost({
      team: 'alpha', baseUrl: 'http://alpha.test:1', now: () => clock, cards,
      peerRouter: async (_url, init) => {
        const res = await hostB.call('/a2a/pair/propose', 'POST', undefined, { rawBody: String(init?.body ?? ''), remoteAddress: '10.7.0.1' })
        return new Response(JSON.stringify(res.body), { status: res.status, headers: { 'Content-Type': 'application/json' } })
      },
    })
    hostB = makeHost({ team: 'beta', baseUrl: 'http://beta.test:2', now: () => clock, cards })
    // Pre-populate both hosts with global originClaimAudiences entries that are NOT confirmed local pairing addresses.
    hostA.network = { ...hostA.network, originClaimAudiences: ['http://alpha-global-aud.test:9'] }
    hostB.network = { ...hostB.network, originClaimAudiences: ['http://beta-global-aud.test:9'] }
    cards.set(hostA.baseUrl, hostA.card)
    cards.set(hostB.baseUrl, hostB.card)

    // GET /__dsh_a2a/pair and default invite MUST NOT include global originClaimAudiences.
    const stateA = await hostA.call('/__dsh_a2a/pair', 'GET', undefined, { headers: ownerHeaders })
    expect((stateA.body.own as { addresses: string[] }).addresses).toEqual([hostA.baseUrl])
    const inviteB = (await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'invite' }, { headers: ownerHeaders })).body.invite as PairInvite
    expect(inviteB.addresses).toEqual([hostB.baseUrl])

    // 1. Arbitrary http(s) ownAddress NOT confirmed as belonging to Host A -> 400 address, zero fetch, invite unspent.
    const spoofedOwn = await hostA.call('/__dsh_a2a/pair', 'POST', {
      action: 'propose',
      invite: inviteB,
      targetUrl: hostB.baseUrl,
      ownAddress: 'http://spoofed-own.test:9',
      ops: {
        own: [
          { op: 'network.peer.add', params: { url: hostB.baseUrl } },
          { op: 'network.audience.add', params: { url: 'http://spoofed-own.test:9' } },
          { op: 'network.originClaimByPeer.set', params: { peer: hostB.baseUrl, url: 'http://spoofed-own.test:9' } },
        ],
        peer: [{ op: 'network.peer.add', params: { url: 'http://spoofed-own.test:9' } }],
      },
    }, { headers: ownerHeaders })
    expect(spoofedOwn).toMatchObject({ status: 400, body: { ok: false, code: 'address', next: pairRefusalNext('address') } })

    // 2. ownAddress taken from Host A's global originClaimAudiences -> 400 address.
    const globalAudOwn = await hostA.call('/__dsh_a2a/pair', 'POST', {
      action: 'propose',
      invite: inviteB,
      targetUrl: hostB.baseUrl,
      ownAddress: 'http://alpha-global-aud.test:9',
    }, { headers: ownerHeaders })
    expect(globalAudOwn).toMatchObject({ status: 400, body: { ok: false, code: 'address', next: pairRefusalNext('address') } })

    // 3. Non-string ownAddress -> 400 address (never silently falls back).
    const nonStringOwn = await hostA.call('/__dsh_a2a/pair', 'POST', {
      action: 'propose',
      invite: inviteB,
      targetUrl: hostB.baseUrl,
      ownAddress: 12345,
    }, { headers: ownerHeaders })
    expect(nonStringOwn).toMatchObject({ status: 400, body: { ok: false, code: 'address' } })

    // 4. Valid default ownAddress, but ops.own tries to use Host A's global originClaimAudiences entry -> 400 ops-scope.
    const ownGlobalClaim = await hostA.call('/__dsh_a2a/pair', 'POST', {
      action: 'propose',
      invite: inviteB,
      targetUrl: hostB.baseUrl,
      ops: {
        own: [
          { op: 'network.peer.add', params: { url: hostB.baseUrl } },
          { op: 'network.originClaimByPeer.set', params: { peer: hostB.baseUrl, url: 'http://alpha-global-aud.test:9' } },
        ],
        peer: [{ op: 'network.peer.add', params: { url: hostA.baseUrl } }],
      },
    }, { headers: ownerHeaders })
    expect(ownGlobalClaim).toMatchObject({ status: 400, body: { ok: false, code: 'ops-scope', next: pairRefusalNext('ops-scope') } })

    const ownGlobalAdd = await hostA.call('/__dsh_a2a/pair', 'POST', {
      action: 'propose',
      invite: inviteB,
      targetUrl: hostB.baseUrl,
      ops: {
        own: [
          { op: 'network.peer.add', params: { url: hostB.baseUrl } },
          { op: 'network.audience.add', params: { url: 'http://alpha-global-aud.test:9' } },
        ],
        peer: [{ op: 'network.peer.add', params: { url: hostA.baseUrl } }],
      },
    }, { headers: ownerHeaders })
    expect(ownGlobalAdd).toMatchObject({ status: 400, body: { ok: false, code: 'ops-scope', next: pairRefusalNext('ops-scope') } })

    // 5. ops.peer trying to use Host B's global originClaimAudiences entry (not in default invite) -> 400 ops-scope.
    const peerGlobalClaim = await hostA.call('/__dsh_a2a/pair', 'POST', {
      action: 'propose',
      invite: inviteB,
      targetUrl: hostB.baseUrl,
      ops: {
        own: [{ op: 'network.peer.add', params: { url: hostB.baseUrl } }],
        peer: [
          { op: 'network.peer.add', params: { url: hostA.baseUrl } },
          { op: 'network.originClaimByPeer.set', params: { peer: hostA.baseUrl, url: 'http://beta-global-aud.test:9' } },
        ],
      },
    }, { headers: ownerHeaders })
    expect(peerGlobalClaim).toMatchObject({ status: 400, body: { ok: false, code: 'ops-scope' } })

    // None of the refused proposals fetched cards, wrote config, or spent Host B's invite!
    expect(hostA.fetchedUrls).toEqual([])
    expect(hostA.network.peers).toEqual([])
    expect(hostA.network.originClaimByPeer).toEqual({})

    // 6. Positive: confirmed local pairing address (configured originClaimUrl) IS accepted in ownAddress and ownOps.
    hostA.network = { ...hostA.network, originClaimUrl: 'http://alpha-public.test:1' }
    cards.set('http://alpha-public.test:1', hostA.card)
    const stateA2 = await hostA.call('/__dsh_a2a/pair', 'GET', undefined, { headers: ownerHeaders })
    expect((stateA2.body.own as { addresses: string[] }).addresses).toEqual([hostA.baseUrl, 'http://alpha-public.test:1'])

    const okProp = await hostA.call('/__dsh_a2a/pair', 'POST', {
      action: 'propose',
      invite: inviteB,
      targetUrl: hostB.baseUrl,
      ownAddress: 'http://alpha-public.test:1',
      ops: {
        own: [
          { op: 'network.peer.add', params: { url: hostB.baseUrl } },
          { op: 'network.originClaimByPeer.set', params: { peer: hostB.baseUrl, url: 'http://alpha-public.test:1' } },
        ],
        peer: [{ op: 'network.peer.add', params: { url: 'http://alpha-public.test:1' } }],
      },
    }, { headers: ownerHeaders })
    expect(okProp.status).toBe(200)
    expect(hostA.network.peers).toEqual([hostB.baseUrl])
    expect(hostA.network.originClaimByPeer).toEqual({ [hostB.baseUrl]: 'http://alpha-public.test:1' })
  })
})

describe('#1477 L7 A pair faces — review-pair', () => {
  it('the browser owner reviews a pairing written before the review, on what it checked itself; anything else is refused and writes nothing', async () => {
    const now = 1_700_000_000_000
    const host = makeHost({ team: 'alpha', baseUrl: 'http://alpha.test:1', now: () => now })
    const peer = makeHost({ team: 'beta', baseUrl: 'http://beta.test:2', now: () => now })
    const book = new PairedPeers(host.pairedPath, () => now)
    // A pairing written before the review existed: no review, no confirmed addresses.
    const pairId = 'pair_00000000000000a1'
    expect(book.add({ id: pairId, name: 'beta', baseUrl: peer.baseUrl, team: 'beta', publicKey: peer.publicKey, audiences: [peer.baseUrl] }).ok).toBe(true)
    const body = { action: 'review-pair', id: pairId, fingerprint: peer.fingerprint, addresses: [peer.baseUrl], basis: 'peer-host-ui' }

    // Only the logged-in browser owner: the surface's own gate.
    expect((await host.call('/__dsh_a2a/pair', 'POST', body)).status).toBe(401)
    expect((await host.call('/__dsh_a2a/pair', 'POST', body, { headers: { [API_HDR]: '1' } })).status).toBe(403)
    expect((await host.call('/__dsh_a2a/pair', 'POST', body, { headers: { ...ownerHeaders, [OWNER_DELEGATE_HEADER]: 'dshod_x' } })).status).toBe(403)

    const before = readFileSync(host.pairedPath, 'utf8')
    const refused = async (over: Record<string, unknown>, status: number, code: string): Promise<void> => {
      const reply = await host.call('/__dsh_a2a/pair', 'POST', { ...body, ...over }, { headers: ownerHeaders })
      expect(reply).toMatchObject({ status, body: { ok: false, code } })
      expect(reply.body.next).toBe(pairRefusalNext(code))
    }
    await refused({ basis: 'pairing-confirmation' }, 400, 'review-basis')
    await refused({ basis: 'relay' }, 400, 'review-basis')
    await refused({ fingerprint: peer.fingerprint.slice(0, 8) }, 400, 'review-fingerprint')
    await refused({ fingerprint: host.fingerprint }, 409, 'review-fingerprint')
    await refused({ addresses: [peer.baseUrl + '/mount'] }, 400, 'review-address')
    await refused({ addresses: ['http://gamma.test:3'] }, 409, 'review-address')
    await refused({ id: 'pair_00000000000000a2' }, 404, 'unknown')
    // #1477 3b-5: a note says where the basis came from; an invite code (32 hex on its own) is refused, never kept.
    for (const note of ['invite ' + 'ab'.repeat(16), '"' + '0f'.repeat(16) + '"', 'x'.repeat(201), '', 'two\nlines', 7]) await refused({ note }, 400, 'review-note')
    expect(readFileSync(host.pairedPath, 'utf8')).toBe(before)

    const note = `read ${peer.fingerprint} on beta itself`
    const ok = await host.call('/__dsh_a2a/pair', 'POST', { ...body, note }, { headers: ownerHeaders })
    expect(ok.status).toBe(200)
    const review = { by: 'browser-owner', at: new Date(now).toISOString(), basis: 'peer-host-ui', note }
    expect(ok.body.peer).toMatchObject({ id: pairId, verifiedCallerUrls: [peer.baseUrl], review })
    expect(book.list()![0]).toMatchObject({ verifiedCallerUrls: [peer.baseUrl], review, revokedAt: null })
    // The owner's log says what was reviewed and on what, never the note.
    expect(host.logs.at(-1)).toBe(`INFO:a2a pair: reviewed ${pairId} on peer-host-ui`)
  })
})

describe('#1477 3b-5 §5 pair faces — a proposal through a relay', () => {
  const NOW = 1_766_275_200_000
  const DAY = 86_400_000
  const iso = (t: number) => new Date(t).toISOString()
  const R_URL = 'http://relay.test:9', A_URL = 'http://alpha.test:1', B_URL = 'http://beta.test:2'
  const RELAY_PAIR = 'pair_00000000000000b2'
  const GRANT = 'grant_00000000000000c3'
  const keyPair = () => { const { privateKey, publicKey } = generateKeyPairSync('ed25519'); return { privateKey, publicKey: encodePublicKey(publicKey) } }
  type Keys = ReturnType<typeof keyPair>
  const EMPTY: readonly [readonly PairOpInput[], readonly PairOpInput[]] = [[], []]

  /** B, with R paired and reviewed, and an invite B's owner issued. */
  async function setUp() {
    const clock = { at: NOW }
    const linkChecks: string[] = []
    const linkAnswer: { value: Record<string, unknown> } = { value: {} }
    const hostB = makeHost({ team: 'beta', baseUrl: B_URL, now: () => clock.at, linkCheck: async url => { linkChecks.push(url); return linkAnswer.value } })
    const audit: Array<Record<string, unknown>> = []
    const auditing = { ok: true }
    configureOwnerDelegates({
      check: () => undefined as never,
      audit: (who, _request, extra) => { if (!auditing.ok) return false; audit.push({ who: who.name, ...extra }); return true },
    })
    const relay = keyPair(), a = keyPair()
    const review = { by: 'browser-owner' as const, at: iso(NOW), basis: 'pairing-confirmation' as const }
    expect(new PairedPeers(hostB.pairedPath, () => clock.at).add({ id: RELAY_PAIR, name: 'relay', baseUrl: R_URL, team: 'zone-r', publicKey: relay.publicKey, audiences: [R_URL], verifiedCallerUrls: [R_URL], review }).ok).toBe(true)
    const invite = (await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'invite' }, { headers: ownerHeaders })).body.invite as PairInvite
    return { clock, hostB, relay, a, invite, linkChecks, linkAnswer, audit, auditing }
  }
  type SetUp = Awaited<ReturnType<typeof setUp>>

  /** A's proposal as R forwards it to B: A's card, blueprint, invite proof and claim, R's hop and offer, all at the clock. */
  function relayed(s: SetUp, over: {
    readonly key?: Keys; readonly pairId?: string; readonly ops?: readonly [readonly PairOpInput[], readonly PairOpInput[]]; readonly proofFor?: string; readonly hopKey?: Keys
    /** The key and team the blueprint names for A, and signs with. */
    readonly blueprintKey?: Keys; readonly blueprintTeam?: string; readonly invite?: PairInvite
    /** The key the blueprint names for B's side, B's own by default. */
    readonly target?: Keys
    /** A's address in the body, A's root origin by default. */
    readonly fromUrl?: string
  } = {}) {
    const a = over.key ?? s.a
    const signer = over.blueprintKey ?? a
    const invited = over.invite ?? s.invite
    const pairId = over.pairId ?? 'pair_00000000000000e1'
    const ops = over.ops ?? EMPTY
    const card = signCard({ name: 'Host A', session: 'sess-a', team: 'alpha', capabilities: { route: true }, expiresAt: NOW + DAY }, a.privateKey)
    const blueprint = signPairBlueprint({
      v: PAIR_VERSION, pairId, issuedAt: s.clock.at, expires: s.clock.at + PAIR_TTL_MAX_MS,
      hosts: [
        { id: `${over.blueprintTeam ?? 'alpha'}@${canvasOwnerFingerprint(signer.publicKey)}`, publicKey: signer.publicKey },
        over.target === undefined ? { id: s.hostB.hostId, publicKey: s.hostB.publicKey } : { id: `beta@${canvasOwnerFingerprint(over.target.publicKey)}`, publicKey: over.target.publicKey },
      ],
      ops: ops as [PairOpInput[], PairOpInput[]], signer: 0,
    }, signer.privateKey, { emptyHalves: ops === EMPTY })
    if ('ok' in blueprint) throw new Error(blueprint.detail)
    const sourceKeyFp = hostKeyFingerprint(a.publicKey)!
    const proof = inviteProofOf(invited.nonce, { pairId: over.proofFor ?? pairId, sourceKeyFp, targetKeyFp: invited.fingerprint })
    const invite = { id: inviteIdOf(invited.nonce), fingerprint: invited.fingerprint, proof }
    const text = JSON.stringify({ invite, fromUrl: over.fromUrl ?? A_URL, blueprint, card })
    const claim = signOriginClaim({ url: `${B_URL}/a2a/pair/propose`, method: 'POST', body: text }, { caller: 'alpha', callerUrl: A_URL, privateKey: a.privateKey, unbound: false, now: s.clock.at })
    const hop = signRelayHop({ relayKeyId: RELAY_PAIR, grantId: GRANT, generation: 1 }, { method: 'POST', url: '/a2a/pair/propose', rawHeaders: Object.entries(claim).flat() }, (over.hopKey ?? s.relay).privateKey, s.clock.at)
    if (!hop.ok) throw new Error(hop.reason)
    const period = [iso(NOW - DAY), iso(NOW + 30 * DAY)] as const
    const offer = signRelayOffer({
      relayKeyFp: hostKeyFingerprint(s.relay.publicKey)!, ts: String(s.clock.at),
      grant: [GRANT, '1', ['direct', 'pair'], ...period], reverse: ['grant_00000000000000d4', '1', ['direct', 'pair'], ...period],
      sourceKeyFp, sourceUrl: A_URL, targetKeyFp: s.hostB.fingerprint, targetUrl: B_URL,
    }, s.relay.privateKey)
    return { pairId, sourceKeyFp, inviteId: invite.id, text, headers: { ...claim, ...hop.headers, 'X-A2A-Grant-Offer': relayOfferHeader(offer) } }
  }
  const send = (s: SetUp, sent: { readonly text: string; readonly headers: Record<string, string> }) =>
    s.hostB.call('/a2a/pair/propose', 'POST', undefined, { rawBody: sent.text, headers: sent.headers, remoteAddress: '10.0.0.9' })
  const listed = async (s: SetUp) => (await s.hostB.call('/__dsh_a2a/pair', 'GET', undefined, { headers: ownerHeaders })).body.pending as Array<Record<string, unknown>>
  const pending = async (s: SetUp) => (await listed(s)).map(entry => entry.pairId)

  it('takes it in with a receipt B signed; a retry gets a fresh receipt and changes nothing', async () => {
    const s = await setUp()
    const sent = relayed(s)
    const first = await send(s, sent)
    expect(first).toEqual({ status: 200, body: { ok: true, pairId: sent.pairId, state: 'pending', ts: String(NOW), ack: expect.any(String) }, headers: expect.anything() })
    const receipt = { pairId: sent.pairId, inviteId: sent.inviteId, sourceKeyFp: sent.sourceKeyFp, targetKeyFp: s.hostB.fingerprint, state: 'pending' as const, ts: String(NOW) }
    expect(pairPendingHolds(receipt, first.body.ack, s.hostB.publicKey)).toBe(true)
    expect(await listed(s)).toEqual([expect.objectContaining({
      pairId: sent.pairId, source: `${RELAY_PAIR} ${sent.sourceKeyFp}`, fromUrl: A_URL, ops: [],
      peer: expect.objectContaining({ team: 'alpha', fingerprint: sent.sourceKeyFp }),
      relay: { pairId: RELAY_PAIR, offer: readRelayOfferHeader(sent.headers['X-A2A-Grant-Offer']) },
    })])
    // B never fetches A's card through a relay: A's own signed card came in the body.
    expect(s.hostB.fetchedUrls).toEqual([])

    s.clock.at += 60_000
    const again = await send(s, relayed(s))
    expect(again.body).toMatchObject({ ok: true, pairId: sent.pairId, state: 'pending', ts: String(NOW + 60_000) })
    expect(pairPendingHolds({ ...receipt, ts: String(NOW + 60_000) }, again.body.ack, s.hostB.publicKey)).toBe(true)
    expect(await pending(s)).toEqual([sent.pairId])

    // The same id under another key of A is another pairing: refused.
    expect((await send(s, relayed(s, { key: keyPair() }))).status).toBe(404)
    expect(s.hostB.logs).toContain('WARN:a2a pair intake: relayed proposal refused (another pairing by this id) from 10.0.0.9')
  })

  it('a retry after B\'s owner accepted reads paired', async () => {
    const s = await setUp()
    const sent = relayed(s)
    expect(new PairedPeers(s.hostB.pairedPath, () => NOW).add({ id: sent.pairId, name: 'Host A', baseUrl: A_URL, team: 'alpha', publicKey: s.a.publicKey, audiences: [A_URL] }).ok).toBe(true)
    const again = await send(s, sent)
    expect(again.body).toMatchObject({ ok: true, pairId: sent.pairId, state: 'paired', ts: String(NOW) })
    const receipt = { pairId: sent.pairId, inviteId: sent.inviteId, sourceKeyFp: sent.sourceKeyFp, targetKeyFp: s.hostB.fingerprint, state: 'paired' as const, ts: String(NOW) }
    expect(pairPendingHolds(receipt, again.body.ack, s.hostB.publicKey)).toBe(true)
    expect(await pending(s)).toEqual([])
  })

  it('refuses with the opaque 404 on the relayed branch alone, spending nothing and fetching nothing', async () => {
    const s = await setUp()
    const refusedFor = async (sent: { readonly text: string; readonly headers: Record<string, string> }, why: string): Promise<void> => {
      // Fifteen seconds apart: proposals through R count against R's address, five a minute.
      s.clock.at += 15_000
      expect(await send(s, sent)).toMatchObject({ status: 404, body: { ok: false, error: 'not found' } })
      expect(s.hostB.logs.at(-1)).toBe(`WARN:a2a pair intake: relayed proposal refused (${why}) from 10.0.0.9`)
    }
    await refusedFor(relayed(s, { hopKey: keyPair() }), 'bad-sig')
    await refusedFor(relayed(s, { ops: [[{ op: 'network.peer.add', params: { url: B_URL } }], [{ op: 'network.peer.add', params: { url: A_URL } }]] }), 'blueprint ops')
    await refusedFor(relayed(s, { proofFor: 'pair_00000000000000e2' }), 'invite proof')
    // The blueprint names and is signed by another key than the card's and the claim's, or names A under another team.
    await refusedFor(relayed(s, { blueprintKey: keyPair() }), 'signer')
    await refusedFor(relayed(s, { blueprintTeam: 'gamma' }), 'signer')
    // R as A: R's key is paired here, so it never passes as a new peer's.
    await refusedFor(relayed(s, { key: s.relay }), 'exists')
    // A body the direct branch would take, with a relay header: decided on the relayed branch, never the direct one.
    const direct = relayed(s)
    await refusedFor({ ...direct, text: JSON.stringify({ ...JSON.parse(direct.text), invite: { nonce: s.invite.nonce, fingerprint: s.invite.fingerprint } }) }, 'input')
    expect(s.hostB.fetchedUrls).toEqual([])
    expect(await pending(s)).toEqual([])
    // The invite was never spent.
    s.clock.at += 15_000
    expect((await send(s, relayed(s))).body).toMatchObject({ ok: true, state: 'pending' })
  })

  it('refuses a tombstone under the same id and A\'s address on another pairing in force, and a blueprint for another host (§5.1 items 6, 8, 9)', async () => {
    const s = await setUp()
    const book = new PairedPeers(s.hostB.pairedPath, () => s.clock.at)
    const refusedFor = async (sent: { readonly text: string; readonly headers: Record<string, string> }, why: string): Promise<void> => {
      s.clock.at += 15_000
      expect(await send(s, sent)).toMatchObject({ status: 404, body: { ok: false, error: 'not found' } })
      expect(s.hostB.logs.at(-1)).toBe(`WARN:a2a pair intake: relayed proposal refused (${why}) from 10.0.0.9`)
    }
    // Item 6: a pairing B's owner revoked, under this id and A's key, is no retry: no receipt reading paired.
    const gone = 'pair_00000000000000e3'
    expect(book.add({ id: gone, name: 'Host A', baseUrl: 'http://alpha-old.test:1', team: 'alpha', publicKey: s.a.publicKey, audiences: [] }).ok).toBe(true)
    expect(book.revoke(gone).ok).toBe(true)
    await refusedFor(relayed(s, { pairId: gone }), 'another pairing by this id')
    // Item 9: a blueprint naming another host where B should be.
    await refusedFor(relayed(s, { target: keyPair() }), 'blueprint own-host')
    // Item 8: A's address already on a pairing in force, under another key.
    expect(book.add({ id: 'pair_00000000000000e4', name: 'other', baseUrl: A_URL, team: 'gamma', publicKey: keyPair().publicKey, audiences: [A_URL] }).ok).toBe(true)
    await refusedFor(relayed(s), 'exists')
    expect(await pending(s)).toEqual([])
    // The invite was never spent: with that pairing undone, the same proposal is taken.
    expect(book.unpair('pair_00000000000000e4').ok).toBe(true)
    s.clock.at += 15_000
    expect((await send(s, relayed(s))).body).toMatchObject({ ok: true, state: 'pending' })
  })

  it('the cap per source counts R\'s pairing and A\'s key, not R\'s address', async () => {
    const s = await setUp()
    const invites = [s.invite]
    for (let i = 0; i < 3; i += 1) invites.push((await s.hostB.call('/__dsh_a2a/pair', 'POST', { action: 'invite' }, { headers: ownerHeaders })).body.invite as PairInvite)
    for (const [i, invite] of invites.entries()) {
      expect((await send(s, relayed(s, { key: keyPair(), invite, pairId: `pair_00000000000000f${String(i)}` }))).body, String(i)).toMatchObject({ ok: true, state: 'pending' })
    }
    expect((await pending(s)).length).toBe(PENDING_PER_SOURCE_MAX + 1)
  })

  it('a direct proposal with both halves empty is refused before the invite is spent', async () => {
    const s = await setUp()
    const sent = relayed(s)
    const blueprint = (JSON.parse(sent.text) as { blueprint: SignedPairBlueprint }).blueprint
    const direct = await s.hostB.call('/a2a/pair/propose', 'POST', { invite: { nonce: s.invite.nonce, fingerprint: s.invite.fingerprint }, fromUrl: A_URL, blueprint }, { remoteAddress: '10.0.0.8' })
    expect(direct).toMatchObject({ status: 404 })
    expect(s.hostB.logs.at(-1)).toMatch(/^WARN:a2a pair intake: blueprint refused \(ops\)/)
    expect((await send(s, sent)).body).toMatchObject({ ok: true, state: 'pending' })
  })

  /** B's owner accepts on A's full fingerprint and address, read on A's own interface or offline (§7.1). */
  const accept = (s: SetUp, sent: { readonly pairId: string; readonly sourceKeyFp: string }, over: Record<string, unknown> = {}) =>
    s.hostB.call('/__dsh_a2a/pair', 'POST', { action: 'accept', pairId: sent.pairId, basis: 'offline', fingerprint: sent.sourceKeyFp, addresses: [A_URL], ...over }, { headers: ownerHeaders })
  const rows = (s: SetUp) => new PairedPeers(s.hostB.pairedPath, () => s.clock.at).list()!
  const grantsOf = (s: SetUp) => new RelayGrants(join(s.hostB.dir, 'relay-grants.json'), pairingIn(new PairedPeers(s.hostB.pairedPath, () => s.clock.at)), () => s.clock.at)
  const BACK = 'grant_00000000000000d4'

  it('B\'s owner accepts on the fingerprint and address read independently: the pairing, then its two grants, audited', async () => {
    const s = await setUp()
    const sent = relayed(s)
    expect((await send(s, sent)).status).toBe(200)
    s.clock.at += 60_000
    // What B's own check of A answers when both legs went through R (slice 5b).
    s.linkAnswer.value = { status: 'ok', peer: A_URL, via: 'relay', relay: { relayPairId: RELAY_PAIR, grantId: BACK },
      answer: { reverse: { status: 'ok', peer: B_URL, via: 'relay', relay: { relayPairId: 'pair_00000000000000a9', grantId: GRANT } } } }
    const res = await accept(s, sent, { note: 'read on host A itself, 12-21', verifyLink: true })
    expect(res).toMatchObject({ status: 200, body: {
      ok: true, pairId: sent.pairId, state: 'accepted', applied: [],
      peer: {
        id: sent.pairId, baseUrl: A_URL, audiences: [A_URL], publicKey: s.a.publicKey, verifiedCallerUrls: [A_URL],
        review: { by: 'browser-owner', at: iso(NOW + 60_000), basis: 'offline', note: 'read on host A itself, 12-21', relay: RELAY_PAIR },
      },
      grants: [
        { id: GRANT, role: 'receiver', relayPairId: RELAY_PAIR, sourcePairId: sent.pairId, generation: 1, scope: ['direct', 'pair'] },
        { id: BACK, role: 'sender', relayPairId: RELAY_PAIR, targetPairId: sent.pairId, generation: 1, scope: ['direct', 'pair'] },
      ],
      // §10: checked the way any check goes, here through R both ways (slice 5c).
      linkCheck: {
        ok: true, bilateral: true,
        outbound: { status: 'ok', via: 'relay', relay: { relayPairId: RELAY_PAIR, grantId: BACK } },
        inbound: { status: 'ok', via: 'relay', relay: { relayPairId: 'pair_00000000000000a9', grantId: GRANT } },
      },
    } })
    expect(s.linkChecks).toEqual([A_URL])
    expect([grantsOf(s).lookup(GRANT).state, grantsOf(s).lookup(BACK).state]).toEqual(['active', 'active'])
    expect(s.audit.map(line => [line.who, line.action, line.target, line.generation, line.pairings])).toEqual([
      ['browser-owner', 'relay-grant.confirm', `${GRANT} ${BACK}`, '1 1', [RELAY_PAIR, sent.pairId]],
    ])
    expect(s.hostB.logs).toContain(`INFO:a2a pair: accepted ${sent.pairId} from ${A_URL} through ${RELAY_PAIR} with grants ${GRANT} and ${BACK} and applied local half`)
    expect(await pending(s)).toEqual([])
    // A's retry now reads paired.
    const again = await send(s, relayed(s))
    expect(again.body).toMatchObject({ ok: true, pairId: sent.pairId, state: 'paired' })
  })

  it('writes the origins the owner confirmed, so A at a mounted address is taken on the pinned path at once; and the basis the owner gave (#1612 review)', async () => {
    const s = await setUp()
    const sent = relayed(s, { fromUrl: `${A_URL}/dsh` })
    expect((await send(s, sent)).body).toMatchObject({ ok: true, state: 'pending' })
    const res = await accept(s, sent, { basis: 'peer-host-ui' })
    expect(res).toMatchObject({ status: 200, body: { ok: true, peer: { baseUrl: `${A_URL}/dsh`, verifiedCallerUrls: [A_URL], review: { basis: 'peer-host-ui', relay: RELAY_PAIR } } } })
    // A claims with its root origin, as the pinned path takes only root origins (O3 A).
    expect(new PairedTrust(s.hostB.pairedPath).lookupForPinnedKey({ team: 'alpha', callerUrl: A_URL, keyFp: sent.sourceKeyFp })).toMatchObject({ state: 'active' })
  })

  it('refuses to accept without the owner\'s own check of A, or with admit; nothing is written and the proposal stays', async () => {
    const s = await setUp()
    const sent = relayed(s)
    await send(s, sent)
    for (const [over, status, code] of [
      [{ basis: undefined }, 400, 'review-basis'],
      [{ basis: 'pairing-confirmation' }, 400, 'review-basis'],
      [{ fingerprint: undefined }, 400, 'review-fingerprint'],
      [{ fingerprint: hostKeyFingerprint(s.relay.publicKey) }, 409, 'review-fingerprint'],
      [{ addresses: [R_URL] }, 409, 'review-address'],
      [{ note: '0123456789abcdef0123456789abcdef' }, 400, 'review-note'],
      [{ admit: { canvas: 'beta', member: 'alpha' } }, 409, 'admit-relay'],
    ] as const) {
      const res = await accept(s, sent, over)
      expect([res.status, res.body.code], JSON.stringify(over)).toEqual([status, code])
    }
    expect(await pending(s)).toEqual([sent.pairId])
    expect(rows(s).map(row => row.id)).toEqual([RELAY_PAIR])
    expect(existsSync(join(s.hostB.dir, 'relay-grants.json'))).toBe(false)
    expect(s.audit).toEqual([])
    // R's pairing undone since: its offer no longer reads here.
    expect(new PairedPeers(s.hostB.pairedPath, () => s.clock.at).revoke(RELAY_PAIR).ok).toBe(true)
    expect(await accept(s, sent)).toMatchObject({ status: 409, body: { code: 'relay-offer' } })
    expect(await pending(s)).toEqual([sent.pairId])
  })

  it('when its grants cannot be confirmed, the pairing is withdrawn and the proposal stays pending', async () => {
    const s = await setUp()
    const sent = relayed(s)
    await send(s, sent)
    const grantsPath = join(s.hostB.dir, 'relay-grants.json')
    writeFileSync(grantsPath, '{corrupt')
    expect(await accept(s, sent)).toMatchObject({ status: 503, body: { code: 'relay-grants', error: 'relay grants refused: unreadable' } })
    expect(rows(s).map(row => row.id)).toEqual([RELAY_PAIR])
    rmSync(grantsPath)
    s.auditing.ok = false
    expect(await accept(s, sent)).toMatchObject({ status: 503, body: { code: 'relay-grants', error: 'relay grants refused: audit' } })
    expect(rows(s).map(row => row.id)).toEqual([RELAY_PAIR])
    expect(existsSync(grantsPath)).toBe(false)
    s.auditing.ok = true
    // The grant back already held here at the generation offered.
    const other = keyPair()
    expect(new PairedPeers(s.hostB.pairedPath, () => s.clock.at).add({ id: 'pair_00000000000000f9', name: 'other', baseUrl: 'http://other.test:3', team: 'zone-o', publicKey: other.publicKey, audiences: [] }).ok).toBe(true)
    expect(grantsOf(s).confirm({ id: BACK, role: 'sender', generation: 1, relayPairId: RELAY_PAIR, targetPairId: 'pair_00000000000000f9', scope: ['direct'], notBefore: iso(NOW), expiresAt: iso(NOW + DAY) }).ok).toBe(true)
    expect(await accept(s, sent)).toMatchObject({ status: 409, body: { code: 'relay-grants', error: 'relay grants refused: stale-generation' } })
    expect(rows(s).map(row => row.id)).toEqual([RELAY_PAIR, 'pair_00000000000000f9'])
    expect(grantsOf(s).lookup(GRANT)).toEqual({ state: 'none' })
    expect(await pending(s)).toEqual([sent.pairId])
    expect(s.hostB.logs.filter(line => line.includes('stays paired'))).toEqual([])
  })

  it('when the pairing cannot be withdrawn either, says so: the row stays, and the owner unpairs it before accepting again (#1612 review)', async () => {
    const s = await setUp()
    const sent = relayed(s)
    await send(s, sent)
    // The audit refuses once the pairing is written, and the books' directory turns read-only, so the withdrawal fails too.
    configureOwnerDelegates({ check: () => undefined as never, audit: () => { chmodSync(s.hostB.dir, 0o500); return false } })
    let res: Awaited<ReturnType<typeof accept>>
    try { res = await accept(s, sent) } finally { chmodSync(s.hostB.dir, 0o700) }
    expect(res).toMatchObject({ status: 500, body: {
      code: 'relay-grants-unwithdrawn', error: `relay grants refused: audit; the pairing ${sent.pairId} was written and could not be withdrawn`, next: pairRefusalNext('relay-grants-unwithdrawn'),
    } })
    expect(res.body.next).toContain('unpair')
    expect(s.hostB.logs).toContain(`WARN:a2a pair: ${sent.pairId} stays paired without its relay grants; unpair it`)
    expect(rows(s).map(row => row.id)).toEqual([RELAY_PAIR, sent.pairId])
    expect(await pending(s)).toEqual([sent.pairId])
    // As the next step says.
    configureOwnerDelegates({ check: () => undefined as never, audit: () => true })
    expect((await s.hostB.call('/__dsh_a2a/pair', 'POST', { action: 'unpair', id: sent.pairId }, { headers: ownerHeaders })).status).toBe(200)
    expect(await accept(s, sent)).toMatchObject({ status: 200, body: { ok: true, pairId: sent.pairId } })
  })
})

describe('#1477 3b-5 slice 4 pair faces — what A reads before proposing through a relay', () => {
  const NOW = 1_766_275_200_000
  const DAY = 86_400_000
  const iso = (t: number) => new Date(t).toISOString()
  const R_URL = 'http://relay.test:9', A_URL = 'http://alpha.test:1', B_URL = 'http://beta.test:2'
  const RELAY_PAIR = 'pair_00000000000000a2'
  const GRANT = 'grant_00000000000000c3', BACK = 'grant_00000000000000d4'
  const PERIOD = [iso(NOW - DAY), iso(NOW + 30 * DAY)] as const
  const OFFERS = `${R_URL}/a2a/relay/offers`, CARD = `${R_URL}/a2a/relay/${GRANT}/card`, PAIR = `${R_URL}/a2a/relay/${GRANT}/pair`
  /** A host's card as R reads it from the host: signed, within its period. */
  const cardOf = (host: FakeHost) => signCard({ name: `Host ${host.team}`, session: `sess-${host.team}`, team: host.team, expiresAt: NOW + DAY }, host.key)

  /** A, paired with R and the pairing reviewed; B, which issued an invite; R, a fake answering A's two reads. */
  async function setUp() {
    const relay = generateKeyPairSync('ed25519')
    const routes: Record<string, (init?: RequestInit) => Response> = {}
    const seen: string[] = []
    const own: { card?: A2aPeerCard } = {}
    const audit: Array<Record<string, unknown>> = []
    const clock = { t: NOW }
    configureOwnerDelegates({ check: () => undefined as never, audit: (who, _request, extra) => { audit.push({ who: who.name, ...extra }); return true } })
    const hostA = makeHost({
      team: 'alpha', baseUrl: A_URL, now: () => clock.t, ownCard: () => own.card,
      peerRouter: async (url, init) => {
        seen.push(`${init?.method ?? ''} ${url} [${(init?.headers as Record<string, string>)['X-Test-Claim'] ?? ''}]`)
        const route = routes[url]
        if (route === undefined) throw new Error(`no route to ${url}`)
        return route(init)
      },
    })
    own.card = cardOf(hostA)
    const hostB = makeHost({ team: 'beta', baseUrl: B_URL, now: () => NOW })
    const review = { by: 'browser-owner' as const, at: iso(NOW), basis: 'pairing-confirmation' as const }
    const book = new PairedPeers(hostA.pairedPath, () => NOW)
    expect(book.add({ id: RELAY_PAIR, name: 'relay', baseUrl: R_URL, team: 'zone-r', publicKey: encodePublicKey(relay.publicKey), audiences: [R_URL], verifiedCallerUrls: [R_URL], review }).ok).toBe(true)
    const invite = (await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'invite' }, { headers: ownerHeaders })).body.invite as PairInvite
    const fields = {
      relayKeyFp: hostKeyFingerprint(encodePublicKey(relay.publicKey))!, ts: String(NOW),
      grant: [GRANT, '1', ['direct', 'pair'], ...PERIOD] as [string, string, string[], string, string],
      reverse: [BACK, '1', ['direct', 'pair'], ...PERIOD] as [string, string, string[], string, string],
      sourceKeyFp: hostA.fingerprint, sourceUrl: A_URL, targetKeyFp: hostB.fingerprint, targetUrl: B_URL,
    }
    const json = (status: number, value: unknown) => () => new Response(JSON.stringify(value), { status })
    routes[OFFERS] = json(200, { ok: true, offers: [signRelayOffer(fields, relay.privateKey)] })
    routes[CARD] = json(200, cardOf(hostB))
    const ask = async (over: Record<string, unknown> = {}) =>
      await hostA.call('/__dsh_a2a/pair', 'POST', { action: 'relay-offers', invite, relayPairId: RELAY_PAIR, ...over }, { headers: ownerHeaders })
    const propose = async (over: Record<string, unknown> = {}) =>
      await hostA.call('/__dsh_a2a/pair', 'POST', { action: 'propose', invite, relayPairId: RELAY_PAIR, basis: 'peer-host-ui', grantId: GRANT, generation: 1, reverseId: BACK, reverseGeneration: 1, ...over }, { headers: ownerHeaders })
    /** R handing A's proposal to B, and B's signed receipt for what it read; `sent` keeps each body. */
    const sent: string[] = []
    const receipt = (over: {
      readonly signed?: { readonly pairId?: string; readonly state?: 'pending' | 'paired'; readonly ts?: string }
      readonly says?: Record<string, unknown>
      readonly key?: KeyObject
    } = {}) => (init?: RequestInit) => {
      const text = String(init?.body)
      sent.push(text)
      const proposal = JSON.parse(text) as { invite: { id: string }; blueprint: { pairId: string } }
      const said = { pairId: proposal.blueprint.pairId, inviteId: proposal.invite.id, sourceKeyFp: hostA.fingerprint, targetKeyFp: hostB.fingerprint, state: 'pending' as 'pending' | 'paired', ts: String(NOW), ...over.signed }
      return new Response(JSON.stringify({ ok: true, ...said, ack: signPairPending(said, over.key ?? hostB.key), ...over.says }), { status: 200 })
    }
    return { relay, routes, seen, own, audit, clock, hostA, hostB, book, invite, fields, json, ask, propose, sent, receipt }
  }

  it('shows the offers of a relay A is paired with that fit the invite, and B\'s card read through it under the invite\'s key', async () => {
    const s = await setUp()
    const shown = await s.ask()
    // The fingerprint of the card's own key, which the page checks against the invite once more.
    expect(shown).toMatchObject({ status: 200, body: { ok: true, relayPairId: RELAY_PAIR, offers: [s.fields], peer: { team: 'beta', name: 'Host beta', fingerprint: s.hostB.fingerprint } } })
    // Both reads go to R itself, each signed for the URL it asks.
    expect(s.seen).toEqual([`GET ${OFFERS} [GET ${OFFERS}]`, `GET ${CARD} [GET ${CARD}]`])
    // A reads; it writes nothing and leaves B's invite unspent.
    expect(existsSync(join(s.hostA.dir, 'relay-grants.json'))).toBe(false)
    expect(s.book.list()!.map(row => row.id)).toEqual([RELAY_PAIR])
    expect(s.hostA.fetchedUrls).toEqual([])
  })

  it('refuses with a next step each: the relay pairing, the invite, R\'s answers, no offer that fits, a card under another key, a grant held already', async () => {
    const s = await setUp()
    const refused = async (over: Record<string, unknown>, status: number, code: string) => {
      const answer = await s.ask(over)
      expect(answer, code).toMatchObject({ status, body: { ok: false, code, next: pairRefusalNext(code) } })
      expect(pairRefusalNext(code), code).not.toBe(pairRefusalNext('-'))
    }
    await refused({ relayPairId: 'relay' }, 400, 'id')
    await refused({ relayPairId: 'pair_00000000000000ff' }, 404, 'unknown')
    await refused({ invite: { ...s.invite, expires: NOW - 1 } }, 400, 'invite')
    const own = (await s.hostA.call('/__dsh_a2a/pair', 'POST', { action: 'invite' }, { headers: ownerHeaders })).body.invite as PairInvite
    await refused({ invite: own }, 400, 'self-pair')
    // A signs what it asks R under the card it publishes: with none, it asks R nothing and says what is its own to set.
    const card = s.own.card
    delete s.own.card
    await refused({}, 503, 'own-card')
    s.own.card = card
    expect(s.seen).toEqual([])

    s.routes[OFFERS] = s.json(404, { ok: false })
    await refused({}, 502, 'relay-refused')
    s.routes[OFFERS] = () => { throw new Error('connect ECONNREFUSED') }
    await refused({}, 502, 'relay-unreachable')
    s.routes[OFFERS] = s.json(200, { ok: true })
    await refused({}, 502, 'relay-answer')
    s.routes[OFFERS] = s.json(429, { ok: false })
    await refused({}, 429, 'rate-limited')
    // An offer for another target, or signed under another key than the one A pinned for R, does not fit.
    s.routes[OFFERS] = s.json(200, { ok: true, offers: [signRelayOffer({ ...s.fields, targetKeyFp: s.hostA.fingerprint }, s.relay.privateKey), signRelayOffer(s.fields, s.hostB.key)] })
    await refused({}, 409, 'no-offer')

    s.routes[OFFERS] = s.json(200, { ok: true, offers: [signRelayOffer(s.fields, s.relay.privateKey)] })
    s.routes[CARD] = s.json(200, cardOf(s.hostA))
    await refused({}, 409, 'key-mismatch')
    s.routes[CARD] = s.json(502, { ok: false, code: 'relay-unreachable' })
    await refused({}, 502, 'relay-unreachable')
    s.routes[CARD] = s.json(429, { ok: false })
    await refused({}, 429, 'rate-limited')
    s.routes[CARD] = s.json(200, cardOf(s.hostB))
    expect((await s.ask()).status).toBe(200)

    // A grant id A holds already, pinned on another pairing, is not offered again (design §12).
    const other = generateKeyPairSync('ed25519')
    const review = { by: 'browser-owner' as const, at: iso(NOW), basis: 'pairing-confirmation' as const }
    expect(s.book.add({ id: 'pair_00000000000000f1', name: 'gamma', baseUrl: 'http://gamma.test:3', team: 'gamma', publicKey: encodePublicKey(other.publicKey), audiences: ['http://gamma.test:3'], verifiedCallerUrls: ['http://gamma.test:3'], review }).ok).toBe(true)
    const grants = new RelayGrants(join(s.hostA.dir, 'relay-grants.json'), pairingIn(s.book), () => NOW)
    expect(grants.confirm({ relayPairId: RELAY_PAIR, targetPairId: 'pair_00000000000000f1', scope: ['direct'], notBefore: PERIOD[0], expiresAt: PERIOD[1], id: BACK, role: 'sender', generation: 1 }).ok).toBe(true)
    await refused({}, 409, 'no-offer')
    writeFileSync(join(s.hostA.dir, 'relay-grants.json'), '{')
    await refused({}, 503, 'relay-grants-unreadable')

    // A relay pairing the owner has not reviewed, or one revoked, is asked nothing.
    const before = s.seen.length
    s.book.unpair(RELAY_PAIR)
    expect(s.book.add({ id: RELAY_PAIR, name: 'relay', baseUrl: R_URL, team: 'zone-r', publicKey: encodePublicKey(s.relay.publicKey), audiences: [R_URL] }).ok).toBe(true)
    rmSync(join(s.hostA.dir, 'relay-grants.json'))
    await refused({}, 409, 'relay-pairing')
    expect(s.book.revoke(RELAY_PAIR).ok).toBe(true)
    await refused({}, 404, 'unknown')
    expect(s.seen.length).toBe(before)
  })

  it('proposes through the relay with the invite\'s proof and its own signed card, and on the peer\'s receipt writes its half and both grants', async () => {
    const s = await setUp()
    s.routes[PAIR] = s.receipt()
    // What the host serves on top of its signed card, which the proposal leaves out.
    const signed = s.own.card!
    s.own.card = { ...signed, peers: ['http://gamma.test:3'], version: '0.0.0-test' }
    const proposed = await s.propose({ basis: 'offline', note: 'invite read with beta\'s owner' })
    expect(proposed).toMatchObject({ status: 200, body: { ok: true, state: 'proposed', peerState: 'pending', takesEffect: 'at once' } })
    const pairId = proposed.body.pairId as string
    // Offers, card, then the proposal, sent through the grant and signed for B's own address.
    expect(s.seen).toEqual([`GET ${OFFERS} [GET ${OFFERS}]`, `GET ${CARD} [GET ${CARD}]`, `POST ${PAIR} [POST ${B_URL}/a2a/pair/propose]`])
    expect(s.sent).toHaveLength(1)
    expect(s.sent[0]).not.toContain(s.invite.nonce)
    const body = JSON.parse(s.sent[0]) as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(['blueprint', 'card', 'fromUrl', 'invite'])
    expect(body.invite).toEqual({
      id: inviteIdOf(s.invite.nonce), fingerprint: s.hostB.fingerprint,
      proof: inviteProofOf(s.invite.nonce, { pairId, sourceKeyFp: s.hostA.fingerprint, targetKeyFp: s.hostB.fingerprint }),
    })
    expect(body.fromUrl).toBe(A_URL)
    const blueprint = verifyPairBlueprint(body.blueprint, NOW, { emptyHalves: true })
    expect(blueprint.ok && blueprint.blueprint).toMatchObject({ pairId, signer: 0, ops: [[], []], hosts: [{ id: s.hostA.hostId, publicKey: s.hostA.publicKey }, { id: s.hostB.hostId, publicKey: s.hostB.publicKey }] })
    // Its own card as signed, and nothing the signature does not cover.
    expect(verifyCard(body.card, NOW).ok).toBe(true)
    expect(body.card).toEqual(signed)

    const row = s.book.list()!.find(peer => peer.id === pairId)
    expect(row).toMatchObject({
      baseUrl: B_URL, team: 'beta', name: 'Host beta', publicKey: s.hostB.publicKey, audiences: [B_URL], verifiedCallerUrls: [B_URL],
      review: { by: 'browser-owner', basis: 'offline', note: 'invite read with beta\'s owner', relay: RELAY_PAIR },
    })
    // A sends under the offer's grant and receives under the one back, both pinned to the new pairing and to R.
    const grants = new RelayGrants(join(s.hostA.dir, 'relay-grants.json'), pairingIn(s.book), () => NOW)
    expect(grants.lookup(GRANT)).toMatchObject({ state: 'active', grant: { role: 'sender', targetPairId: pairId, relayPairId: RELAY_PAIR, scope: ['direct', 'pair'], generation: 1 } })
    expect(grants.lookup(BACK)).toMatchObject({ state: 'active', grant: { role: 'receiver', sourcePairId: pairId, relayPairId: RELAY_PAIR, scope: ['direct', 'pair'], generation: 1 } })
    expect(s.audit).toEqual([expect.objectContaining({ action: 'relay-grant.confirm', target: `${GRANT} ${BACK}`, generation: '1 1' })])
    expect(s.hostA.logs.some(line => line.startsWith(`INFO:a2a pair: proposed ${pairId} to ${B_URL} through ${RELAY_PAIR}`))).toBe(true)
  })

  it('refuses with a next step each and writes nothing; proposing again sends the same proposal through the same grant until a receipt holds', async () => {
    const s = await setUp()
    s.routes[PAIR] = s.receipt()
    const refused = async (over: Record<string, unknown>, status: number, code: string) => {
      const answer = await s.propose(over)
      expect(answer, code).toMatchObject({ status, body: { ok: false, code, next: pairRefusalNext(code) } })
      expect(pairRefusalNext(code), code).not.toBe(pairRefusalNext('-'))
    }
    await refused({ basis: 'pairing-confirmation' }, 400, 'review-basis')
    await refused({ basis: undefined }, 400, 'review-basis')
    await refused({ note: 'x'.repeat(10_000) }, 400, 'review-note')
    for (const over of [{ grantId: undefined }, { grantId: 'grant' }, { reverseId: undefined }, { reverseId: 'grant' }, { generation: undefined }, { generation: 0 }, { generation: '1' }, { reverseGeneration: 1.5 }]) {
      await refused(over, 400, 'grant')
    }
    await refused({ relayPairId: 'pair_00000000000000ff' }, 404, 'unknown')
    const card = s.own.card
    delete s.own.card
    await refused({}, 503, 'own-card')
    expect(s.seen).toEqual([])
    // announce takes effect on a restart.
    expect(pairRefusalNext('own-card')).toContain('restart the host')
    s.own.card = signCard({ name: 'x'.repeat(PAIR_WIRE_MAX), session: 'sess-alpha', team: 'alpha', expiresAt: NOW + 86_400_000 }, s.hostA.key)
    await refused({}, 413, 'card-too-large')
    s.own.card = card
    s.routes[OFFERS] = s.json(200, { ok: true, offers: [signRelayOffer({ ...s.fields, sourceUrl: 'http://elsewhere.test:5' }, s.relay.privateKey)] })
    await refused({}, 409, 'address')
    expect(pairRefusalNext('address')).toContain('through a relay, the address the relay holds for this host')
    s.routes[OFFERS] = s.json(200, { ok: true, offers: [signRelayOffer(s.fields, s.relay.privateKey)] })
    // Only under the two grants of the offer the owner agreed to, at the generations it saw.
    for (const over of [{ grantId: 'grant_00000000000000ee' }, { generation: 2 }, { reverseId: 'grant_00000000000000ee' }, { reverseGeneration: 2 }]) {
      await refused(over, 409, 'no-offer')
    }
    // R's owner changed the grant since the owner looked: same id, the next generation, another face and a year.
    s.routes[OFFERS] = s.json(200, { ok: true, offers: [signRelayOffer({ ...s.fields, grant: [GRANT, '2', ['direct', 'pair', 'check'], PERIOD[0], iso(NOW + 365 * DAY)] }, s.relay.privateKey)] })
    await refused({}, 409, 'no-offer')
    expect(pairRefusalNext('no-offer')).toContain('keeps its id under another generation')
    s.routes[OFFERS] = s.json(200, { ok: true, offers: [signRelayOffer(s.fields, s.relay.privateKey)] })
    expect(s.sent).toEqual([])

    // R's answers, and receipts that are not B's for this proposal.
    s.routes[PAIR] = () => { throw new Error('connect ECONNREFUSED') }
    await refused({}, 502, 'relay-unreachable')
    for (const [status, code, as] of [[404, 'peer-refused', 502], [409, 'peer-unsupported', 409], [429, 'rate-limited', 429], [502, 'relay-unreachable', 502], [500, 'relay-answer', 502]] as const) {
      s.routes[PAIR] = s.json(status, { ok: false })
      await refused({}, as, code)
    }
    // Steps the proposing host's owner can take: R answers 429 on its reads too, and only R's owner reads R's log.
    expect(pairRefusalNext('rate-limited')).toContain('reading a relay\'s offers again')
    expect(pairRefusalNext('peer-refused')).toContain('ask the relay\'s owner')
    // Only the peer's owner issues an invite on the peer.
    expect(pairRefusalNext('peer-refused')).toContain('ask the peer\'s owner for a fresh invite')
    s.routes[PAIR] = s.json(200, { ok: true })
    await refused({}, 502, 'receipt')
    // Signed under another key; for another pairing; saying what B did not sign; out of the window; signed at a time that is no number; not ok.
    for (const over of [
      { key: s.hostA.key }, { signed: { pairId: 'pair_00000000000000ee' } }, { says: { state: 'paired' } }, { signed: { ts: String(NOW - 6 * 60_000) } },
      { signed: { ts: String(NOW + 6 * 60_000) } }, { signed: { ts: 'soon' } }, { says: { ok: false } }, { says: { state: 'held' } },
    ]) {
      s.routes[PAIR] = s.receipt(over)
      // Time moves on between the tries: what goes again is the proposal kept, not one built anew.
      s.clock.t += 1_000
      await refused({}, 502, 'receipt')
    }
    expect(s.book.list()!.map(row => row.id)).toEqual([RELAY_PAIR])
    expect(existsSync(join(s.hostA.dir, 'relay-grants.json'))).toBe(false)
    expect(s.audit).toEqual([])

    // Every try sent the one proposal kept for this invite; the next receipt that holds is taken.
    expect(new Set(s.sent).size).toBe(1)
    const kept = JSON.parse(s.sent[0]) as { blueprint: { pairId: string } }
    // A retry goes through the grant the proposal went out under, and only while R offers it.
    const another = signRelayOffer({ ...s.fields, grant: ['grant_00000000000000e5', ...s.fields.grant.slice(1)] as typeof s.fields.grant, reverse: ['grant_00000000000000f6', ...s.fields.reverse.slice(1)] as typeof s.fields.reverse }, s.relay.privateKey)
    s.routes[OFFERS] = s.json(200, { ok: true, offers: [another] })
    s.routes[`${R_URL}/a2a/relay/grant_00000000000000e5/card`] = s.json(200, cardOf(s.hostB))
    await refused({}, 409, 'no-offer')
    expect(pairRefusalNext('no-offer')).toContain('propose with a fresh invite from the peer\'s owner')
    s.routes[OFFERS] = s.json(200, { ok: true, offers: [another, signRelayOffer(s.fields, s.relay.privateKey)] })
    s.routes[PAIR] = s.receipt({ signed: { ts: String(NOW + 4 * 60_000) } })
    // The proposal kept went out under GRANT: another offer the relay holds, both its grants named, is no way for it.
    await refused({ grantId: 'grant_00000000000000e5', reverseId: 'grant_00000000000000f6' }, 409, 'kept-grant')
    // Both refusals hold, another grant and a generation the relay does not offer: kept-grant, which reading again cannot fix (#1619 review).
    await refused({ grantId: 'grant_00000000000000e5', reverseId: 'grant_00000000000000f6', generation: 9 }, 409, 'kept-grant')
    expect(pairRefusalNext('kept-grant')).toContain('fresh invite from the peer\'s owner')
    // The relay's owner changed GRANT and BACK meanwhile (same ids, generation 2): the kept proposal goes again only under
    // the offer the owner saw, so the old generation of either grant sends nothing, and generation 2 of both sends the
    // same proposal and confirms that.
    const changed = { ...s.fields, grant: [GRANT, '2', ...s.fields.grant.slice(2)] as typeof s.fields.grant, reverse: [BACK, '2', ...s.fields.reverse.slice(2)] as typeof s.fields.reverse }
    s.routes[OFFERS] = s.json(200, { ok: true, offers: [another, signRelayOffer(changed, s.relay.privateKey)] })
    const sentBeforeChange = s.sent.length
    await refused({ reverseGeneration: 2 }, 409, 'no-offer')
    await refused({ generation: 2 }, 409, 'no-offer')
    expect(s.sent.length).toBe(sentBeforeChange)
    expect(await s.propose({ generation: 2, reverseGeneration: 2 })).toMatchObject({ status: 200, body: { ok: true, pairId: kept.blueprint.pairId, peerState: 'pending' } })
    expect(new Set(s.sent).size).toBe(1)
    const grantsNow = new RelayGrants(join(s.hostA.dir, 'relay-grants.json'), pairingIn(s.book), () => NOW)
    expect(grantsNow.lookup(GRANT)).toMatchObject({ state: 'active', grant: { role: 'sender', generation: 2 } })
    expect(grantsNow.lookup(BACK)).toMatchObject({ state: 'active', grant: { role: 'receiver', generation: 2 } })
    // Its grants are held now, so the relay offers nothing more for this invite.
    s.routes[OFFERS] = s.json(200, { ok: true, offers: [signRelayOffer(s.fields, s.relay.privateKey)] })
    const sentBefore = s.sent.length
    await refused({}, 409, 'no-offer')
    expect(s.sent.length).toBe(sentBefore)
  })

  it('withdraws the pairing when its grants cannot be written and keeps the proposal; says so when it cannot be withdrawn either; takes a receipt signed as paired', async () => {
    const s = await setUp()
    s.routes[PAIR] = s.receipt()
    configureOwnerDelegates({ check: () => undefined as never, audit: () => false })
    expect(await s.propose()).toMatchObject({ status: 503, body: { ok: false, code: 'relay-grants', error: 'relay grants refused: audit', next: pairRefusalNext('relay-grants') } })
    expect(s.book.list()!.map(row => row.id)).toEqual([RELAY_PAIR])
    expect(existsSync(join(s.hostA.dir, 'relay-grants.json'))).toBe(false)
    for (const code of ['relay-grants', 'relay-grants-unwithdrawn']) expect(pairRefusalNext(code), code).toContain('propose again with the same invite on the host that proposed')
    const pairId = (JSON.parse(s.sent[0]) as { blueprint: { pairId: string } }).blueprint.pairId

    // The audit refuses once the pairing is written, and the books' directory turns read-only, so the withdrawal fails too.
    configureOwnerDelegates({ check: () => undefined as never, audit: () => { chmodSync(s.hostA.dir, 0o500); return false } })
    let res: Awaited<ReturnType<typeof s.propose>>
    try { res = await s.propose() } finally { chmodSync(s.hostA.dir, 0o700) }
    expect(res).toMatchObject({ status: 500, body: {
      code: 'relay-grants-unwithdrawn', error: `relay grants refused: audit; the pairing ${pairId} was written and could not be withdrawn`, next: pairRefusalNext('relay-grants-unwithdrawn'),
    } })
    expect(res.body.next).toContain('unpair')
    expect(s.hostA.logs).toContain(`WARN:a2a pair: ${pairId} stays paired without its relay grants; unpair it`)
    expect(s.book.list()!.map(row => row.id)).toEqual([RELAY_PAIR, pairId])
    // A pairing with B's key is held now: nothing more is sent until the owner unpairs it, as the next step says.
    expect(await s.propose()).toMatchObject({ status: 409, body: { ok: false, code: 'exists' } })
    expect(s.sent.length).toBe(2)
    configureOwnerDelegates({ check: () => undefined as never, audit: () => true })
    expect((await s.hostA.call('/__dsh_a2a/pair', 'POST', { action: 'unpair', id: pairId }, { headers: ownerHeaders })).status).toBe(200)

    // B, which took the proposal meanwhile, signs its receipt as paired; the same proposal went each time.
    s.routes[PAIR] = s.receipt({ signed: { state: 'paired' } })
    expect(await s.propose()).toMatchObject({ status: 200, body: { ok: true, pairId, state: 'proposed', peerState: 'paired' } })
    expect(new Set(s.sent).size).toBe(1)
    expect(s.book.list()!.map(row => row.id)).toEqual([RELAY_PAIR, pairId])
  })

  it('keeps a proposal until its invite ends, and at most RELAY_PROPOSALS_MAX of them, dropping the oldest first', async () => {
    const s = await setUp()
    s.routes[PAIR] = (init?: RequestInit) => { s.sent.push(String(init?.body)); return new Response(JSON.stringify({ ok: false }), { status: 502 }) }
    let n = 0
    const inviteUntil = (expires: number): PairInvite => ({ ...s.invite, nonce: `nonce-${String(++n).padStart(6, '0')}`, expires })
    const sentWith = async (invite: PairInvite): Promise<string> => {
      expect(await s.propose({ invite })).toMatchObject({ status: 502, body: { ok: false, code: 'relay-unreachable' } })
      return s.sent[s.sent.length - 1]!
    }
    const long = inviteUntil(NOW + 15 * 60_000)
    const first = await sentWith(long)
    // The other proposals kept go with invites that end within a minute.
    for (let i = 1; i < RELAY_PROPOSALS_MAX; i++) await sentWith(inviteUntil(NOW + 60_000))
    expect(await sentWith(long)).toBe(first)
    // Once those invites end, their proposals leave first: the next one does not push out the oldest kept.
    s.clock.t = NOW + 2 * 60_000
    await sentWith(inviteUntil(NOW + 15 * 60_000))
    expect(await sentWith(long)).toBe(first)
    // With the most kept, a new proposal pushes out the oldest; proposing with its invite again builds it anew.
    for (let i = 2; i < RELAY_PROPOSALS_MAX; i++) await sentWith(inviteUntil(NOW + 15 * 60_000))
    expect(await sentWith(long)).toBe(first)
    await sentWith(inviteUntil(NOW + 15 * 60_000))
    const anew = await sentWith(long)
    expect(anew).not.toBe(first)
    expect((JSON.parse(anew) as { blueprint: { pairId: string } }).blueprint.pairId).not.toBe((JSON.parse(first) as { blueprint: { pairId: string } }).blueprint.pairId)
  })
})
