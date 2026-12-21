// @vitest-environment node
/**
 * #838 Slice 2b — Unit & security contract tests for `src/pair-admission.ts`
 * and opt-in receiver auto-admission in `src/faces/pair.ts` (default OFF).
 */
import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { canvasOwnerFingerprint } from '../../src/canvas-id.ts'
import { CanvasStore } from '../../src/canvas-store.ts'
import { encodePublicKey, signCard } from '../../src/card.ts'
import { Config } from '../../src/config.ts'
import { pairRefusalNext, registerPairFaces, type PairFaceDeps } from '../../src/faces/pair.ts'
import { validatePairAutoAdmission } from '../../src/pair-admission.ts'
import { PAIR_TTL_MAX_MS, PAIR_VERSION, signPairBlueprint, type PairBlueprint, type SignedPairBlueprint } from '../../src/pair-blueprint.ts'
import { hostKeyFingerprint, PENDING_TTL_MS, type PairInvite } from '../../src/pair-intake.ts'
import { PairedPeers } from '../../src/paired-peers.ts'
import type { NetworkSettings } from '../../src/superagent/host/staffing.ts'
import type { A2aPeerCard } from '../../src/types.ts'

const OWNER_HDR = 'x-test-owner'
const ownerHeaders = { [OWNER_HDR]: '1' }
type Handler = (req: unknown, res: unknown) => void | Promise<void>

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function makeKeypair() {
  const { privateKey, publicKey: pub } = generateKeyPairSync('ed25519')
  const publicKey = encodePublicKey(pub)
  return { privateKey, publicKey, fp8: canvasOwnerFingerprint(publicKey) }
}

interface FakeHost {
  readonly key: KeyObject
  readonly publicKey: string
  readonly fp8: string
  readonly fingerprint: string
  readonly team: string
  readonly baseUrl: string
  readonly hostId: string
  readonly pairedPath: string
  readonly canvasPath: string
  readonly canvasStore: CanvasStore
  readonly superagentCanvases: Set<string>
  readonly localClis: Set<string>
  network: NetworkSettings
  autoAdmit: boolean
  writeError?: string
  readonly card: A2aPeerCard
  call: (path: string, method: string, body?: unknown, options?: { headers?: Record<string, string>; remoteAddress?: string }) => Promise<{ status: number; body: Record<string, unknown> }>
}

function makeHost(opts: {
  team: string
  baseUrl: string
  now: () => number
  cards: Map<string, A2aPeerCard>
  cliCards?: Map<string, A2aPeerCard>
  fetchCliCard?: (homeOrigin: string, handle: string) => Promise<A2aPeerCard | undefined>
  autoAdmit?: boolean
}): FakeHost {
  const dir = mkdtempSync(join(tmpdir(), `pair-admit-${opts.team}-`))
  dirs.push(dir)
  const { privateKey, publicKey, fp8 } = makeKeypair()
  const fingerprint = hostKeyFingerprint(publicKey)!
  const hostId = `${opts.team}@${fp8}`
  const pairedPath = join(dir, 'paired-peers.json')
  const canvasPath = join(dir, 'canvas.json')
  const pairedBook = new PairedPeers(pairedPath, opts.now)
  const canvasStore = new CanvasStore(canvasPath, {
    ownPublicKey: publicKey,
    isPairActive: pairId => pairedBook.isActive(pairId),
  })
  const superagentCanvases = new Set<string>()
  const localClis = new Set<string>()
  const card = signCard({ name: `Host ${opts.team}`, session: `sess-${opts.team}`, team: opts.team, peers: [] }, privateKey, { now: opts.now() })
  const routes: Record<string, Handler> = {}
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
    pairedPath,
    canvasPath,
    canvasStore,
    superagentCanvases,
    localClis,
    network: { peers: [], announce: false, teamScope: true, originClaimUrl: '', originClaimAudiences: [], originClaimByPeer: {} },
    autoAdmit: opts.autoAdmit === true,
    card,
    call: async (path, method, body, options = {}) => {
      const raw = body === undefined ? '' : JSON.stringify(body)
      const stream = Readable.from(raw === '' ? [] : [Buffer.from(raw, 'utf8')]) as Readable & Record<string, unknown>
      stream.method = method
      stream.url = path
      stream.headers = options.headers ?? {}
      stream.rawHeaders = Object.entries(options.headers ?? {}).flat()
      stream.socket = { remoteAddress: options.remoteAddress ?? '127.0.0.1' }
      return await new Promise((resolve) => {
        let status = 0
        const res = {
          writeHead: (s: number) => { status = s },
          end: (text: string) => { resolve({ status, body: JSON.parse(text) as Record<string, unknown> }) },
        }
        void routes[path]!(stream, res)
      })
    },
  }

  const connection = {
    browserPeer: { id: 'owner' },
    admit: (req: { headers: Record<string, string> }) => (req.headers[OWNER_HDR] === '1' ? { peer: { id: 'owner' } } : { rejection: 401 as const }),
  }
  const deps: PairFaceDeps = {
    ctx: { effect: (fn: () => unknown) => fn(), get: (name: string) => (name === 'connection' ? connection : undefined) } as never,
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
    fetchCard: async url => opts.cards.get(url),
    originClaim: () => ({}),
    ownCard: () => undefined,
    peerFetch: (async () => { throw new Error('unused') }) as typeof globalThis.fetch,
    ...(opts.autoAdmit !== undefined ? { autoAdmitEnabled: () => host.autoAdmit } : {}),
    canvasAdmit: {
      hasCanvas: name => canvasStore.hasTeam(name),
      hasMember: (name, member) => canvasStore.membersOf(name).includes(member),
      admitMember: (name, member, ownerKey, pairId) => canvasStore.addMember(name, member, undefined, { ownerKey, pairId }),
      isSuperagentCanvas: name => superagentCanvases.has(name),
      isLocalCliDeposited: handle => localClis.has(handle),
      fetchCliCard: opts.fetchCliCard ?? (async (homeOrigin, handle) => opts.cliCards?.get(`${homeOrigin}|${handle}`)),
      hasRequester: (name, handle) => canvasStore.requestersOf(name).includes(handle),
      admitRequester: (name, handle, homeOrigin, pairId) => canvasStore.addRequester(name, handle, homeOrigin, { pairId }),
      revokePairGrants: pairId => canvasStore.revokePairGrants(pairId),
    },
    now: opts.now,
    nonce: () => `nonce-${String(++nonceSeq).padStart(4, '0')}`,
    pairId: () => `pair_${String(++pairSeq).padStart(16, '0')}`,
  }
  registerPairFaces({ register: (row: { path: string; handler: Handler }) => { routes[row.path] = row.handler; return () => {} } } as never, deps)
  return host
}

function signProposal(a: FakeHost, b: FakeHost, now: number, pairId: string): SignedPairBlueprint {
  const fields: PairBlueprint = {
    v: PAIR_VERSION,
    pairId,
    issuedAt: now,
    expires: now + PAIR_TTL_MAX_MS,
    hosts: [{ id: a.hostId, publicKey: a.publicKey }, { id: b.hostId, publicKey: b.publicKey }],
    ops: [[{ op: 'network.peer.add', params: { url: b.baseUrl } }], [{ op: 'network.peer.add', params: { url: a.baseUrl } }]],
    signer: 0,
  }
  const signed = signPairBlueprint(fields, a.key)
  if ('ok' in signed) throw new Error(signed.detail)
  return signed
}

describe('#838 S2b — Config switch default & pure validatePairAutoAdmission contract', () => {
  it('pairReceiverAutoAdmit defaults to false and accepts explicit true', () => {
    expect(Config({} as never).pairReceiverAutoAdmit).toBe(false)
    expect(Config({ pairReceiverAutoAdmit: true } as never).pairReceiverAutoAdmit).toBe(true)
  })

  it('admits ONLY a qualified member matching the signed blueprint other host, and refuses all out-of-scope or spoofed inputs', () => {
    const hostA = makeKeypair()
    const hostB = makeKeypair()
    const hostC = makeKeypair()
    const party = {
      other: { id: `alpha@${hostA.fp8}`, publicKey: hostA.publicKey },
      observedFromUrl: 'http://alpha.test:3080/sub',
      ownPublicKey: hostB.publicKey,
    }

    // Positive: exact qualified member of paired host A
    const ok = validatePairAutoAdmission({ canvas: 'shared', member: `alpha/a0000001@${hostA.fp8}` }, party)
    expect(ok).toEqual({
      ok: true,
      admission: {
        kind: 'member',
        canvas: 'shared',
        member: `alpha/a0000001@${hostA.fp8}`,
        ownerKey: hostA.publicKey,
        ownerFingerprint: hostA.fp8,
        observedHome: 'http://alpha.test:3080',
      },
    })

    // Positive (S2c): remote CLI requester anchored to a canonical root-origin observedFromUrl
    const rootParty = { ...party, observedFromUrl: 'http://alpha.test:3080' }
    const okReq = validatePairAutoAdmission({ canvas: 'team-sa', requester: 'cli-bot/0123456789abcdef' }, rootParty)
    expect(okReq).toEqual({
      ok: true,
      admission: {
        kind: 'requester',
        canvas: 'team-sa',
        requester: 'cli-bot/0123456789abcdef',
        ownerKey: hostA.publicKey,
        ownerFingerprint: hostA.fp8,
        observedHome: 'http://alpha.test:3080',
      },
    })

    // Refused (S2c): non-root observedFromUrl, mixed member+requester, non-CLI requester, extra home field
    expect(validatePairAutoAdmission({ canvas: 'team-sa', requester: 'cli-bot/0123456789abcdef' }, party)).toMatchObject({ ok: false, code: 'admit-scope' })
    expect(validatePairAutoAdmission({ canvas: 'team-sa', member: `alpha/a0000001@${hostA.fp8}`, requester: 'cli-bot/0123456789abcdef' }, rootParty)).toMatchObject({ ok: false, code: 'admit' })
    expect(validatePairAutoAdmission({ canvas: 'team-sa' }, rootParty)).toMatchObject({ ok: false, code: 'admit' })
    expect(validatePairAutoAdmission({ canvas: 'team-sa', requester: `alpha/a0000001@${hostA.fp8}` }, rootParty)).toMatchObject({ ok: false, code: 'admit-scope' })
    expect(validatePairAutoAdmission({ canvas: 'team-sa', requester: 'cli-bot/0123456789abcdef', home: 'http://evil.test:9' }, rootParty)).toMatchObject({ ok: false, code: 'admit' })
    expect(validatePairAutoAdmission({ canvas: 'team-sa', requester: 'cli-bot/0123456789abcdef' }, { ...rootParty, ownPublicKey: hostA.publicKey })).toMatchObject({ ok: false, code: 'admit-scope' })

    // Refused: extra caller-supplied fields (home, ownerKey, publicKey, handle)
    expect(validatePairAutoAdmission({ canvas: 'shared', member: `alpha/a0000001@${hostA.fp8}`, home: 'http://evil.test:9' }, party)).toMatchObject({ ok: false, code: 'admit' })
    expect(validatePairAutoAdmission({ canvas: 'shared', member: `alpha/a0000001@${hostA.fp8}`, ownerKey: hostC.publicKey }, party)).toMatchObject({ ok: false, code: 'admit' })
    expect(validatePairAutoAdmission({ canvas: '', member: `alpha/a0000001@${hostA.fp8}` }, party)).toMatchObject({ ok: false, code: 'admit' })
    expect(validatePairAutoAdmission('not-an-object', party)).toMatchObject({ ok: false, code: 'admit' })

    // Refused: bare handle, local session id, CLI handle
    expect(validatePairAutoAdmission({ canvas: 'shared', member: 'alpha/a0000001' }, party)).toMatchObject({ ok: false, code: 'admit-scope' })
    expect(validatePairAutoAdmission({ canvas: 'shared', member: 'session-local-1' }, party)).toMatchObject({ ok: false, code: 'admit-scope' })
    expect(validatePairAutoAdmission({ canvas: 'shared', member: 'bot-cli/0123456789abcdef' }, party)).toMatchObject({ ok: false, code: 'admit-scope' })

    // Refused: third-party host fingerprint or third-party team prefix
    expect(validatePairAutoAdmission({ canvas: 'shared', member: `alpha/a0000001@${hostC.fp8}` }, party)).toMatchObject({ ok: false, code: 'admit-scope' })
    expect(validatePairAutoAdmission({ canvas: 'shared', member: `gamma/a0000001@${hostA.fp8}` }, party)).toMatchObject({ ok: false, code: 'admit-scope' })

    // Refused: self-admission (same key as own host)
    expect(validatePairAutoAdmission({ canvas: 'shared', member: `alpha/a0000001@${hostA.fp8}` }, { ...party, ownPublicKey: hostA.publicKey })).toMatchObject({ ok: false, code: 'admit-scope' })
  })
})

describe('#838 S2b — Face wiring, default-off enforcement, named-party scoping, and atomic rollback', () => {
  it('default OFF refuses accept with admit (403 auto-admit-disabled) and writes zero config/canvas state', async () => {
    const clock = 1_700_000_000_000
    const cards = new Map<string, A2aPeerCard>()
    const hostA = makeHost({ team: 'alpha', baseUrl: 'http://alpha.test:1', now: () => clock, cards })
    const hostB = makeHost({ team: 'beta', baseUrl: 'http://beta.test:2', now: () => clock, cards }) // autoAdmit omitted -> default false
    hostB.canvasStore.create('shared')
    cards.set(hostA.baseUrl, hostA.card)
    cards.set(hostB.baseUrl, hostB.card)

    const getB = await hostB.call('/__dsh_a2a/pair', 'GET', undefined, { headers: ownerHeaders })
    expect(getB.body.autoAdmit).toBe(false)

    const inv = (await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'invite' }, { headers: ownerHeaders })).body.invite as PairInvite
    const pid = 'pair_0000000000000011'
    expect((await hostB.call('/a2a/pair/propose', 'POST', { invite: { nonce: inv.nonce, fingerprint: inv.fingerprint }, fromUrl: hostA.baseUrl, blueprint: signProposal(hostA, hostB, clock, pid) })).status).toBe(200)

    const res = await hostB.call('/__dsh_a2a/pair', 'POST', {
      action: 'accept',
      pairId: pid,
      admit: { canvas: 'shared', member: `alpha/a0000001@${hostA.fp8}` },
    }, { headers: ownerHeaders })
    expect(res).toMatchObject({ status: 403, body: { ok: false, code: 'auto-admit-disabled', next: pairRefusalNext('auto-admit-disabled') } })
    expect(hostB.network.peers).toEqual([])
    expect(existsSync(hostB.pairedPath)).toBe(false)
    expect(hostB.canvasStore.membersOf('shared')).toEqual([])
  })

  it('opt-in ON admits ONLY the paired blueprint named host member on accept (never at intake), pins exact ownerKey, and rolls back on network commit failure', async () => {
    const clock = 1_700_000_000_000
    const cards = new Map<string, A2aPeerCard>()
    const hostA = makeHost({ team: 'alpha', baseUrl: 'http://alpha.test:1', now: () => clock, cards })
    const hostB = makeHost({ team: 'beta', baseUrl: 'http://beta.test:2', now: () => clock, cards, autoAdmit: true })
    const hostC = makeKeypair()
    hostB.canvasStore.create('shared')
    cards.set(hostA.baseUrl, hostA.card)
    cards.set(hostB.baseUrl, hostB.card)

    expect((await hostB.call('/__dsh_a2a/pair', 'GET', undefined, { headers: ownerHeaders })).body.autoAdmit).toBe(true)

    const inv = (await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'invite' }, { headers: ownerHeaders })).body.invite as PairInvite
    const pid = 'pair_0000000000000022'
    expect((await hostB.call('/a2a/pair/propose', 'POST', { invite: { nonce: inv.nonce, fingerprint: inv.fingerprint }, fromUrl: hostA.baseUrl, blueprint: signProposal(hostA, hostB, clock, pid) })).status).toBe(200)
    // Intake NEVER writes canvas state before owner accepts.
    expect(hostB.canvasStore.membersOf('shared')).toEqual([])

    // Out-of-scope third party, wrong team, extra field, and unknown canvas are all refused cleanly before any commit.
    expect(await hostB.call('/__dsh_a2a/pair', 'POST', {
      action: 'accept', pairId: pid, admit: { canvas: 'shared', member: `alpha/a0000001@${hostC.fp8}` },
    }, { headers: ownerHeaders })).toMatchObject({ status: 400, body: { ok: false, code: 'admit-scope', next: pairRefusalNext('admit-scope') } })
    expect(await hostB.call('/__dsh_a2a/pair', 'POST', {
      action: 'accept', pairId: pid, admit: { canvas: 'shared', member: `gamma/a0000001@${hostA.fp8}` },
    }, { headers: ownerHeaders })).toMatchObject({ status: 400, body: { ok: false, code: 'admit-scope' } })
    expect(await hostB.call('/__dsh_a2a/pair', 'POST', {
      action: 'accept', pairId: pid, admit: { canvas: 'shared', member: `alpha/a0000001@${hostA.fp8}`, home: 'http://spoof.test:9' },
    }, { headers: ownerHeaders })).toMatchObject({ status: 400, body: { ok: false, code: 'admit', next: pairRefusalNext('admit') } })
    expect(await hostB.call('/__dsh_a2a/pair', 'POST', {
      action: 'accept', pairId: pid, admit: { canvas: 'no-such-canvas', member: `alpha/a0000001@${hostA.fp8}` },
    }, { headers: ownerHeaders })).toMatchObject({ status: 404, body: { ok: false, code: 'admit-canvas', next: pairRefusalNext('admit-canvas') } })
    expect(hostB.canvasStore.membersOf('shared')).toEqual([])
    expect(hostB.network.peers).toEqual([])

    // Atomic rollback: if writeNetwork fails after admitMember succeeded, the canvas member is rolled back cleanly!
    hostB.writeError = 'disk full'
    const failed = await hostB.call('/__dsh_a2a/pair', 'POST', {
      action: 'accept', pairId: pid, admit: { canvas: 'shared', member: `alpha/a0000001@${hostA.fp8}` },
    }, { headers: ownerHeaders })
    expect(failed).toMatchObject({ status: 500, body: { ok: false, code: 'write-failed' } })
    expect(hostB.canvasStore.membersOf('shared')).toEqual([])
    expect(hostB.network.peers).toEqual([])
    hostB.writeError = undefined

    // Valid accept succeeds, pins exact hostA.publicKey, and returns admitted metadata with observedHome.
    const memberRef = `alpha/a0000001@${hostA.fp8}`
    const ok = await hostB.call('/__dsh_a2a/pair', 'POST', {
      action: 'accept', pairId: pid, admit: { canvas: 'shared', member: memberRef },
    }, { headers: ownerHeaders })
    expect(ok).toMatchObject({
      status: 200,
      body: {
        ok: true,
        pairId: pid,
        state: 'accepted',
        admitted: {
          canvas: 'shared',
          member: memberRef,
          ownerFingerprint: hostA.fp8,
          observedHome: hostA.baseUrl,
          grantedByPair: true,
        },
      },
    })
    expect(hostB.canvasStore.membersOf('shared')).toEqual([memberRef])
    expect(hostB.canvasStore.ownerKeyOf(memberRef)).toBe(hostA.publicKey)
    expect(hostB.canvasStore.pairGrantOf('shared', memberRef)).toBe(pid)
  })

  it('revoke and unpair immediately invalidate pair-granted canvas admission while preserving independent authorizations', async () => {
    let clock = 1_700_000_000_000
    const cards = new Map<string, A2aPeerCard>()
    const hostA = makeHost({ team: 'alpha', baseUrl: 'http://alpha.test:1', now: () => clock, cards })
    const hostB = makeHost({ team: 'beta', baseUrl: 'http://beta.test:2', now: () => clock, cards, autoAdmit: true })
    cards.set(hostA.baseUrl, hostA.card)
    cards.set(hostB.baseUrl, hostB.card)

    const memberRef = `alpha/a0000001@${hostA.fp8}`
    hostB.canvasStore.create('shared')
    hostB.canvasStore.create('manual')
    hostB.canvasStore.create('preexisting')
    hostB.canvasStore.create('promoted')

    // Independent authorizations for the SAME member:
    // 1) on another canvas (`manual`);
    // 2) pre-existing on `preexisting` before pairing.
    expect(hostB.canvasStore.addMember('manual', memberRef, undefined, { ownerKey: hostA.publicKey })).toBe(true)
    expect(hostB.canvasStore.addMember('preexisting', memberRef, undefined, { ownerKey: hostA.publicKey })).toBe(true)

    const queueAndAccept = async (pid: string, canvas: string, replaceRevoked = false) => {
      clock += 120_000
      const inv = (await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'invite' }, { headers: ownerHeaders })).body.invite as PairInvite
      expect((await hostB.call('/a2a/pair/propose', 'POST', {
        invite: { nonce: inv.nonce, fingerprint: inv.fingerprint },
        fromUrl: hostA.baseUrl,
        blueprint: signProposal(hostA, hostB, clock, pid),
      })).status).toBe(200)
      return await hostB.call('/__dsh_a2a/pair', 'POST', {
        action: 'accept',
        pairId: pid,
        ...(replaceRevoked ? { replaceRevoked: true } : {}),
        admit: { canvas, member: memberRef },
      }, { headers: ownerHeaders })
    }

    // 1. Pair-grant onto `shared`, then REVOKE -> `shared` immediately revoked, `manual` & `preexisting` preserved!
    const pid1 = 'pair_0000000000000031'
    const acc1 = await queueAndAccept(pid1, 'shared')
    expect(acc1).toMatchObject({ status: 200, body: { ok: true, admitted: { canvas: 'shared', member: memberRef, grantedByPair: true } } })
    expect(hostB.canvasStore.membersOf('shared')).toEqual([memberRef])
    expect(hostB.canvasStore.pairGrantOf('shared', memberRef)).toBe(pid1)
    expect(hostB.canvasStore.pairGrantOf('manual', memberRef)).toBeUndefined()

    const rev1 = await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'revoke', id: pid1 }, { headers: ownerHeaders })
    expect(rev1).toMatchObject({ status: 200, body: { ok: true, revokedAdmissions: [{ canvas: 'shared', member: memberRef }] } })
    expect(hostB.canvasStore.membersOf('shared')).toEqual([])
    expect(hostB.canvasStore.pairGrantOf('shared', memberRef)).toBeUndefined()
    // Independent authorizations on other canvases survive untouched (including pinned ownerKey).
    expect(hostB.canvasStore.membersOf('manual')).toEqual([memberRef])
    expect(hostB.canvasStore.membersOf('preexisting')).toEqual([memberRef])
    expect(hostB.canvasStore.ownerKeyOf(memberRef)).toBe(hostA.publicKey)

    // 2. Re-pair onto `shared`, then UNPAIR -> `shared` immediately revoked; if no other canvas holds member, memberOwners is cleaned too!
    hostB.network = { ...hostB.network, peers: [] }
    const pid2 = 'pair_0000000000000032'
    expect((await queueAndAccept(pid2, 'shared', true)).status).toBe(200)
    expect(hostB.canvasStore.membersOf('shared')).toEqual([memberRef])
    const unp2 = await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'unpair', id: pid2 }, { headers: ownerHeaders })
    expect(unp2).toMatchObject({ status: 200, body: { ok: true, revokedAdmissions: [{ canvas: 'shared', member: memberRef }] } })
    expect(hostB.canvasStore.membersOf('shared')).toEqual([])
    expect(hostB.canvasStore.membersOf('manual')).toEqual([memberRef])

    // 3. Accept targeting a canvas where the member ALREADY has independent authorization (`preexisting`):
    //    must NOT downgrade to pair-granted (`grantedByPair: false`); revoking the pairing preserves it!
    hostB.network = { ...hostB.network, peers: [] }
    const pid3 = 'pair_0000000000000033'
    const acc3 = await queueAndAccept(pid3, 'preexisting')
    expect(acc3).toMatchObject({ status: 200, body: { ok: true, admitted: { canvas: 'preexisting', member: memberRef, grantedByPair: false } } })
    expect(hostB.canvasStore.pairGrantOf('preexisting', memberRef)).toBeUndefined()
    const rev3 = await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'revoke', id: pid3 }, { headers: ownerHeaders })
    expect(rev3.status).toBe(200)
    expect(rev3.body.revokedAdmissions).toBeUndefined()
    expect(hostB.canvasStore.membersOf('preexisting')).toEqual([memberRef])

    // 4. Pair-grant onto `promoted`, then owner independently re-adds (promotes) the member on `promoted`:
    //    revoking the pairing preserves the promoted independent authorization!
    hostB.network = { ...hostB.network, peers: [] }
    const pid4 = 'pair_0000000000000034'
    expect((await queueAndAccept(pid4, 'promoted', true)).status).toBe(200)
    expect(hostB.canvasStore.pairGrantOf('promoted', memberRef)).toBe(pid4)
    expect(hostB.canvasStore.addMember('promoted', memberRef, undefined, { ownerKey: hostA.publicKey })).toBe(true)
    expect(hostB.canvasStore.pairGrantOf('promoted', memberRef)).toBeUndefined()
    const rev4 = await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'revoke', id: pid4 }, { headers: ownerHeaders })
    expect(rev4.status).toBe(200)
    expect(rev4.body.revokedAdmissions).toBeUndefined()
    expect(hostB.canvasStore.membersOf('promoted')).toEqual([memberRef])

    // 5. Defense-in-depth fail-closed read check: even if paired-peers.json is revoked externally or corrupted
    //    without calling revokePairGrants, CanvasStore.membersOf() immediately hides pair-granted slots while keeping independent slots.
    hostB.network = { ...hostB.network, peers: [] }
    const pid5 = 'pair_0000000000000035'
    expect((await queueAndAccept(pid5, 'shared', true)).status).toBe(200)
    expect(hostB.canvasStore.membersOf('shared')).toEqual([memberRef])
    // Externally revoke paired-peers.json directly (simulating crash before canvas cleanup or external edit).
    expect(new PairedPeers(hostB.pairedPath, () => clock).revoke(pid5).ok).toBe(true)
    expect(hostB.canvasStore.membersOf('shared')).toEqual([])
    expect(hostB.canvasStore.membersOf('manual')).toEqual([memberRef])
    // Survives reload from disk too.
    const reloaded = new CanvasStore(hostB.canvasPath, {
      ownPublicKey: hostB.publicKey,
      isPairActive: id => new PairedPeers(hostB.pairedPath, () => clock).isActive(id),
    })
    expect(reloaded.membersOf('shared')).toEqual([])
    expect(reloaded.membersOf('manual')).toEqual([memberRef])

    // Corrupt paired-peers.json also fails closed for pair-granted slots, never blocking independent slots.
    writeFileSync(hostB.pairedPath, '{corrupt', { mode: 0o600 })
    expect(reloaded.membersOf('shared')).toEqual([])
    expect(reloaded.membersOf('manual')).toEqual([memberRef])
    expect(readFileSync(hostB.pairedPath, 'utf8')).toBe('{corrupt')
  })

  it('cleans up memberOwners when revoking the sole pair-granted membership and fails closed on corrupt v2 pairGrants', async () => {
    const clock = 1_700_000_000_000
    const cards = new Map<string, A2aPeerCard>()
    const hostA = makeHost({ team: 'alpha', baseUrl: 'http://alpha.test:1', now: () => clock, cards })
    const hostB = makeHost({ team: 'beta', baseUrl: 'http://beta.test:2', now: () => clock, cards, autoAdmit: true })
    cards.set(hostA.baseUrl, hostA.card)
    cards.set(hostB.baseUrl, hostB.card)
    hostB.canvasStore.create('sole')

    const memberRef = `alpha/a0000001@${hostA.fp8}`
    const pid = 'pair_0000000000000041'
    const inv = (await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'invite' }, { headers: ownerHeaders })).body.invite as PairInvite
    expect((await hostB.call('/a2a/pair/propose', 'POST', {
      invite: { nonce: inv.nonce, fingerprint: inv.fingerprint },
      fromUrl: hostA.baseUrl,
      blueprint: signProposal(hostA, hostB, clock, pid),
    })).status).toBe(200)
    expect((await hostB.call('/__dsh_a2a/pair', 'POST', {
      action: 'accept', pairId: pid, admit: { canvas: 'sole', member: memberRef },
    }, { headers: ownerHeaders })).status).toBe(200)
    expect(hostB.canvasStore.ownerKeyOf(memberRef)).toBe(hostA.publicKey)

    expect((await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'revoke', id: pid }, { headers: ownerHeaders })).status).toBe(200)
    expect(hostB.canvasStore.membersOf('sole')).toEqual([])
    expect(hostB.canvasStore.ownerKeyOf(memberRef)).toBeUndefined()

    // Malformed v2 pairGrants on disk fails closed to read-only.
    const badPath = join(hostB.canvasPath + '.bad.json')
    writeFileSync(badPath, JSON.stringify({
      formatVersion: 2,
      revision: 1,
      suspendedMembers: [],
      teams: [{ name: 'sole', members: [memberRef] }],
      memberOwners: { [memberRef]: hostA.publicKey },
      pairGrants: { sole: { [memberRef]: 'not-a-pair-id' } },
    }))
    const badStore = new CanvasStore(badPath, { ownPublicKey: hostB.publicKey })
    expect(badStore.membersOf('sole')).toEqual([])
    expect(badStore.state().error).toBe('invalid canvas v2 snapshot')
  })

  it('#838 S2c: opt-in requester auto-admission gates on default-off, superagent canvas, paired host live CLI card, atomic rollback, and immediate revoke/unpair preserving independent authorizations', async () => {
    let clock = 1_700_000_000_000
    const cards = new Map<string, A2aPeerCard>()
    const cliCards = new Map<string, A2aPeerCard>()
    const hostA = makeHost({ team: 'alpha', baseUrl: 'http://alpha.test:1', now: () => clock, cards, cliCards })
    const hostBOff = makeHost({ team: 'beta', baseUrl: 'http://beta-off.test:2', now: () => clock, cards, cliCards })
    const hostB = makeHost({ team: 'beta', baseUrl: 'http://beta.test:2', now: () => clock, cards, cliCards, autoAdmit: true })
    cards.set(hostA.baseUrl, hostA.card)
    cards.set(hostBOff.baseUrl, hostBOff.card)
    cards.set(hostB.baseUrl, hostB.card)

    const cliHandle = 'cli-bot/0123456789abcdef'
    const otherCli = 'third-cli/fedcba9876543210'
    const cliKey = makeKeypair()
    const cliCard = signCard({ name: 'cli-bot', session: 'cli-bot', team: cliHandle, capabilities: {}, expiresAt: clock + 3_600_000 }, cliKey.privateKey)
    cliCards.set(`${hostA.baseUrl}|${cliHandle}`, cliCard)

    hostBOff.canvasStore.create('sa-team')
    hostBOff.superagentCanvases.add('sa-team')
    hostB.canvasStore.create('plain')
    for (const name of ['sa-team', 'sa-manual', 'sa-pre', 'sa-promoted']) {
      hostB.canvasStore.create(name)
      hostB.superagentCanvases.add(name)
    }

    // 1. Default OFF refuses accept with admit.requester (403 auto-admit-disabled) and writes zero state.
    const invOff = (await hostBOff.call('/__dsh_a2a/pair', 'POST', { action: 'invite' }, { headers: ownerHeaders })).body.invite as PairInvite
    const pidOff = 'pair_0000000000000050'
    expect((await hostBOff.call('/a2a/pair/propose', 'POST', { invite: { nonce: invOff.nonce, fingerprint: invOff.fingerprint }, fromUrl: hostA.baseUrl, blueprint: signProposal(hostA, hostBOff, clock, pidOff) })).status).toBe(200)
    expect(await hostBOff.call('/__dsh_a2a/pair', 'POST', { action: 'accept', pairId: pidOff, admit: { canvas: 'sa-team', requester: cliHandle } }, { headers: ownerHeaders }))
      .toMatchObject({ status: 403, body: { ok: false, code: 'auto-admit-disabled' } })
    expect(hostBOff.canvasStore.requestersOf('sa-team')).toEqual([])

    const queueProposal = async (pid: string) => {
      clock += 120_000
      const inv = (await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'invite' }, { headers: ownerHeaders })).body.invite as PairInvite
      expect((await hostB.call('/a2a/pair/propose', 'POST', {
        invite: { nonce: inv.nonce, fingerprint: inv.fingerprint },
        fromUrl: hostA.baseUrl,
        blueprint: signProposal(hostA, hostB, clock, pid),
      })).status).toBe(200)
    }

    // 2. Opt-in ON: refuses plain non-superagent canvas (409 admit-target), locally deposited CLI (400 admit-scope),
    //    and third-party/non-deposited CLI not served by paired host A (400 admit-scope), writing zero state.
    const pid1 = 'pair_0000000000000051'
    await queueProposal(pid1)
    expect(await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'accept', pairId: pid1, admit: { canvas: 'plain', requester: cliHandle } }, { headers: ownerHeaders }))
      .toMatchObject({ status: 409, body: { ok: false, code: 'admit-target', next: pairRefusalNext('admit-target') } })
    expect(await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'accept', pairId: pid1, admit: { canvas: 'sa-team', requester: otherCli } }, { headers: ownerHeaders }))
      .toMatchObject({ status: 400, body: { ok: false, code: 'admit-scope' } })
    hostB.localClis.add(cliHandle)
    expect(await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'accept', pairId: pid1, admit: { canvas: 'sa-team', requester: cliHandle } }, { headers: ownerHeaders }))
      .toMatchObject({ status: 400, body: { ok: false, code: 'admit-scope' } })
    hostB.localClis.delete(cliHandle)
    expect(hostB.canvasStore.requestersOf('sa-team')).toEqual([])
    expect(hostB.canvasStore.cliHomeOf(cliHandle)).toBeUndefined()

    // 3. Atomic rollback on writeNetwork failure rolls back requester AND cliHome cleanly.
    hostB.writeError = 'disk full'
    expect(await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'accept', pairId: pid1, admit: { canvas: 'sa-team', requester: cliHandle } }, { headers: ownerHeaders }))
      .toMatchObject({ status: 500, body: { ok: false, code: 'write-failed' } })
    expect(hostB.canvasStore.requestersOf('sa-team')).toEqual([])
    expect(hostB.canvasStore.cliHomeOf(cliHandle)).toBeUndefined()
    hostB.writeError = undefined

    // 4. Valid accept admits requester onto superagent canvas, pins observedHome, and tracks requesterPairGrant.
    const acc1 = await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'accept', pairId: pid1, admit: { canvas: 'sa-team', requester: cliHandle } }, { headers: ownerHeaders })
    expect(acc1).toMatchObject({
      status: 200,
      body: { ok: true, pairId: pid1, state: 'accepted', admitted: { canvas: 'sa-team', requester: cliHandle, ownerFingerprint: hostA.fp8, observedHome: hostA.baseUrl, grantedByPair: true } },
    })
    expect(hostB.canvasStore.requestersOf('sa-team')).toEqual([cliHandle])
    expect(hostB.canvasStore.cliHomeOf(cliHandle)).toBe(hostA.baseUrl)
    expect(hostB.canvasStore.requesterPairGrantOf('sa-team', cliHandle)).toBe(pid1)

    // 5. REVOKE immediately removes pair-granted requester AND cleans cliHome when no other canvas holds it.
    const rev1 = await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'revoke', id: pid1 }, { headers: ownerHeaders })
    expect(rev1).toMatchObject({ status: 200, body: { ok: true, revokedAdmissions: [{ canvas: 'sa-team', requester: cliHandle }] } })
    expect(hostB.canvasStore.requestersOf('sa-team')).toEqual([])
    expect(hostB.canvasStore.cliHomeOf(cliHandle)).toBeUndefined()
    expect(hostB.canvasStore.requesterPairGrantOf('sa-team', cliHandle)).toBeUndefined()

    // 6. Independent authorizations for the SAME CLI requester are preserved across revoke/unpair:
    //    (a) separate canvas `sa-manual`; (b) pre-existing `sa-pre`; (c) promoted `sa-promoted`.
    expect(hostB.canvasStore.addRequester('sa-manual', cliHandle, hostA.baseUrl)).toBe(true)
    expect(hostB.canvasStore.addRequester('sa-pre', cliHandle, hostA.baseUrl)).toBe(true)
    hostB.network = { ...hostB.network, peers: [] }
    const pid2 = 'pair_0000000000000052'
    await queueProposal(pid2)
    expect((await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'accept', pairId: pid2, replaceRevoked: true, admit: { canvas: 'sa-team', requester: cliHandle } }, { headers: ownerHeaders })).status).toBe(200)
    expect((await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'unpair', id: pid2 }, { headers: ownerHeaders }))).toMatchObject({ status: 200, body: { ok: true, revokedAdmissions: [{ canvas: 'sa-team', requester: cliHandle }] } })
    expect(hostB.canvasStore.requestersOf('sa-team')).toEqual([])
    expect(hostB.canvasStore.requestersOf('sa-manual')).toEqual([cliHandle])
    expect(hostB.canvasStore.cliHomeOf(cliHandle)).toBe(hostA.baseUrl)

    // Pre-existing independent requester on `sa-pre` is NOT downgraded (`grantedByPair: false`).
    hostB.network = { ...hostB.network, peers: [] }
    const pid3 = 'pair_0000000000000053'
    await queueProposal(pid3)
    expect(await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'accept', pairId: pid3, admit: { canvas: 'sa-pre', requester: cliHandle } }, { headers: ownerHeaders }))
      .toMatchObject({ status: 200, body: { ok: true, admitted: { canvas: 'sa-pre', requester: cliHandle, grantedByPair: false } } })
    expect((await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'revoke', id: pid3 }, { headers: ownerHeaders })).body.revokedAdmissions).toBeUndefined()
    expect(hostB.canvasStore.requestersOf('sa-pre')).toEqual([cliHandle])

    // Post-accept independent promotion on `sa-promoted` survives revoke.
    hostB.network = { ...hostB.network, peers: [] }
    const pid4 = 'pair_0000000000000054'
    await queueProposal(pid4)
    expect((await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'accept', pairId: pid4, replaceRevoked: true, admit: { canvas: 'sa-promoted', requester: cliHandle } }, { headers: ownerHeaders })).status).toBe(200)
    expect(hostB.canvasStore.addRequester('sa-promoted', cliHandle, hostA.baseUrl)).toBe(true)
    expect(hostB.canvasStore.requesterPairGrantOf('sa-promoted', cliHandle)).toBeUndefined()
    expect((await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'revoke', id: pid4 }, { headers: ownerHeaders })).body.revokedAdmissions).toBeUndefined()
    expect(hostB.canvasStore.requestersOf('sa-promoted')).toEqual([cliHandle])

    // 7. Defense-in-depth fail-closed read check on external revoke / corrupt paired-peers.json + corrupt v2 requesterPairGrants.
    hostB.network = { ...hostB.network, peers: [] }
    const pid5 = 'pair_0000000000000055'
    await queueProposal(pid5)
    expect((await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'accept', pairId: pid5, replaceRevoked: true, admit: { canvas: 'sa-team', requester: cliHandle } }, { headers: ownerHeaders })).status).toBe(200)
    expect(new PairedPeers(hostB.pairedPath, () => clock).revoke(pid5).ok).toBe(true)
    expect(hostB.canvasStore.requestersOf('sa-team')).toEqual([])
    expect(hostB.canvasStore.requestersOf('sa-manual')).toEqual([cliHandle])
    const reloaded = new CanvasStore(hostB.canvasPath, { ownPublicKey: hostB.publicKey, isPairActive: id => new PairedPeers(hostB.pairedPath, () => clock).isActive(id) })
    expect(reloaded.requestersOf('sa-team')).toEqual([])
    expect(reloaded.requestersOf('sa-manual')).toEqual([cliHandle])
    writeFileSync(hostB.pairedPath, '{corrupt', { mode: 0o600 })
    expect(reloaded.requestersOf('sa-team')).toEqual([])
    expect(reloaded.requestersOf('sa-manual')).toEqual([cliHandle])

    const badReqPath = join(hostB.canvasPath + '.bad-req.json')
    writeFileSync(badReqPath, JSON.stringify({
      formatVersion: 2,
      revision: 1,
      suspendedMembers: [],
      teams: [{ name: 'sa-team', members: [] }],
      requesters: { 'sa-team': [cliHandle] },
      cliHome: { [cliHandle]: hostA.baseUrl },
      requesterPairGrants: { 'sa-team': { [cliHandle]: 'not-a-pair-id' } },
    }))
    const badReqStore = new CanvasStore(badReqPath, { ownPublicKey: hostB.publicKey })
    expect(badReqStore.requestersOf('sa-team')).toEqual([])
    expect(badReqStore.state().error).toBe('invalid canvas v2 snapshot')
  })

  it('#838 S2c TOCTOU: concurrent reject, expiry, or racing accept during remote CLI verification aborts with zero writes', async () => {
    let clock = 1_700_000_000_000
    const cards = new Map<string, A2aPeerCard>()
    const cliHandle = 'cli-race/0123456789abcdef'
    const cliKey = makeKeypair()
    const cliCard = signCard({ name: 'cli-race', session: 'cli-race', team: cliHandle, capabilities: {}, expiresAt: clock + 3_600_000 }, cliKey.privateKey)

    let releaseFetch!: () => void
    let fetchStarted!: () => void
    let fetchGate = new Promise<void>(resolve => { releaseFetch = resolve })
    let waitForFetchStart = new Promise<void>(resolve => { fetchStarted = resolve })
    const resetGate = () => {
      fetchGate = new Promise<void>(resolve => { releaseFetch = resolve })
      waitForFetchStart = new Promise<void>(resolve => { fetchStarted = resolve })
    }

    const hostA = makeHost({ team: 'alpha', baseUrl: 'http://alpha.test:1', now: () => clock, cards })
    const hostB = makeHost({
      team: 'beta',
      baseUrl: 'http://beta.test:2',
      now: () => clock,
      cards,
      autoAdmit: true,
      fetchCliCard: async () => {
        fetchStarted()
        await fetchGate
        return cliCard
      },
    })
    cards.set(hostA.baseUrl, hostA.card)
    cards.set(hostB.baseUrl, hostB.card)
    hostB.canvasStore.create('sa-team')
    hostB.superagentCanvases.add('sa-team')

    const queue = async (pid: string) => {
      clock += 120_000
      const inv = (await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'invite' }, { headers: ownerHeaders })).body.invite as PairInvite
      expect((await hostB.call('/a2a/pair/propose', 'POST', {
        invite: { nonce: inv.nonce, fingerprint: inv.fingerprint },
        fromUrl: hostA.baseUrl,
        blueprint: signProposal(hostA, hostB, clock, pid),
      })).status).toBe(200)
    }

    // 1. Concurrent REJECT wins while accept is awaiting remote CLI verification -> accept aborts 404 unknown with ZERO writes!
    const pidReject = 'pair_0000000000000061'
    await queue(pidReject)
    const acceptWhileReject = hostB.call('/__dsh_a2a/pair', 'POST', {
      action: 'accept', pairId: pidReject, admit: { canvas: 'sa-team', requester: cliHandle },
    }, { headers: ownerHeaders })
    await waitForFetchStart
    const rejected = await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'reject', pairId: pidReject }, { headers: ownerHeaders })
    expect(rejected).toMatchObject({ status: 200, body: { ok: true, pairId: pidReject, state: 'rejected' } })
    releaseFetch()
    const acceptOutcome = await acceptWhileReject
    expect(acceptOutcome).toMatchObject({ status: 404, body: { ok: false, code: 'unknown' } })
    expect(hostB.network.peers).toEqual([])
    expect(existsSync(hostB.pairedPath)).toBe(false)
    expect(hostB.canvasStore.requestersOf('sa-team')).toEqual([])
    expect(hostB.canvasStore.cliHomeOf(cliHandle)).toBeUndefined()

    // 2. Proposal expires past PENDING_TTL_MS while accept awaits remote CLI verification -> aborts 404 unknown with ZERO writes!
    resetGate()
    const pidExpire = 'pair_0000000000000062'
    await queue(pidExpire)
    const acceptWhileExpire = hostB.call('/__dsh_a2a/pair', 'POST', {
      action: 'accept', pairId: pidExpire, admit: { canvas: 'sa-team', requester: cliHandle },
    }, { headers: ownerHeaders })
    await waitForFetchStart
    clock += PENDING_TTL_MS
    releaseFetch()
    expect(await acceptWhileExpire).toMatchObject({ status: 404, body: { ok: false, code: 'unknown' } })
    expect(hostB.network.peers).toEqual([])
    expect(existsSync(hostB.pairedPath)).toBe(false)
    expect(hostB.canvasStore.requestersOf('sa-team')).toEqual([])
    expect(hostB.canvasStore.cliHomeOf(cliHandle)).toBeUndefined()

    // 3. Two concurrent ACCEPT calls for the same pending proposal -> exactly ONE commits (200) and the second aborts (404 unknown)!
    resetGate()
    const pidRace = 'pair_0000000000000063'
    await queue(pidRace)
    const firstAccept = hostB.call('/__dsh_a2a/pair', 'POST', {
      action: 'accept', pairId: pidRace, admit: { canvas: 'sa-team', requester: cliHandle },
    }, { headers: ownerHeaders })
    const secondAccept = hostB.call('/__dsh_a2a/pair', 'POST', {
      action: 'accept', pairId: pidRace, admit: { canvas: 'sa-team', requester: cliHandle },
    }, { headers: ownerHeaders })
    await waitForFetchStart
    releaseFetch()
    const outcomes = await Promise.all([firstAccept, secondAccept])
    expect(outcomes.map(o => o.status).sort()).toEqual([200, 404])
    expect(outcomes.find(o => o.status === 404)?.body).toMatchObject({ ok: false, code: 'unknown' })
    expect(hostB.canvasStore.requestersOf('sa-team')).toEqual([cliHandle])
    expect(hostB.canvasStore.requesterPairGrantOf('sa-team', cliHandle)).toBe(pidRace)
  })

  it('#838 S2c live dual-card verification at accept: refuses rotated host key (F5), mismatched host team (F6), unreachable host card (F7), and mismatched CLI card team (F8) with 400 admit-scope and zero disk writes', async () => {
    const clock = 1_700_000_000_000
    const cards = new Map<string, A2aPeerCard>()
    const cliCards = new Map<string, A2aPeerCard>()
    const hostA = makeHost({ team: 'alpha', baseUrl: 'http://alpha.test:1', now: () => clock, cards, cliCards })
    const hostB = makeHost({ team: 'beta', baseUrl: 'http://beta.test:2', now: () => clock, cards, cliCards, autoAdmit: true })
    cards.set(hostA.baseUrl, hostA.card)
    cards.set(hostB.baseUrl, hostB.card)
    hostB.canvasStore.create('sa-team')
    hostB.superagentCanvases.add('sa-team')

    const cliHandle = 'cli-dual/0123456789abcdef'
    const cliKey = makeKeypair()
    const validCliCard = signCard({ name: 'cli-dual', session: 'cli-dual', team: cliHandle, capabilities: {}, expiresAt: clock + 3_600_000 }, cliKey.privateKey)
    cliCards.set(`${hostA.baseUrl}|${cliHandle}`, validCliCard)

    const inv = (await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'invite' }, { headers: ownerHeaders })).body.invite as PairInvite
    const pid = 'pair_0000000000000071'
    expect((await hostB.call('/a2a/pair/propose', 'POST', {
      invite: { nonce: inv.nonce, fingerprint: inv.fingerprint },
      fromUrl: hostA.baseUrl,
      blueprint: signProposal(hostA, hostB, clock, pid),
    })).status).toBe(200)

    const assertZeroWrites = () => {
      expect(hostB.network.peers).toEqual([])
      expect(existsSync(hostB.pairedPath)).toBe(false)
      expect(hostB.canvasStore.requestersOf('sa-team')).toEqual([])
      expect(hostB.canvasStore.cliHomeOf(cliHandle)).toBeUndefined()
    }

    // F5: paired host rotated/replaced its public key at accept time (same team, different key) -> 400 admit-scope, zero writes.
    const rogueKey = makeKeypair()
    cards.set(hostA.baseUrl, signCard({ name: 'Host alpha', session: 'sess-alpha', team: 'alpha', peers: [] }, rogueKey.privateKey, { now: clock }))
    expect(await hostB.call('/__dsh_a2a/pair', 'POST', {
      action: 'accept', pairId: pid, admit: { canvas: 'sa-team', requester: cliHandle },
    }, { headers: ownerHeaders })).toMatchObject({ status: 400, body: { ok: false, code: 'admit-scope' } })
    assertZeroWrites()

    // F6: paired host live card carries a different team name (same publicKey, wrong team) -> 400 admit-scope, zero writes.
    cards.set(hostA.baseUrl, signCard({ name: 'Host gamma', session: 'sess-gamma', team: 'gamma', peers: [] }, hostA.key, { now: clock }))
    expect(await hostB.call('/__dsh_a2a/pair', 'POST', {
      action: 'accept', pairId: pid, admit: { canvas: 'sa-team', requester: cliHandle },
    }, { headers: ownerHeaders })).toMatchObject({ status: 400, body: { ok: false, code: 'admit-scope' } })
    assertZeroWrites()

    // F7: paired host card is unreachable (undefined) at accept time -> 400 admit-scope, zero writes.
    cards.delete(hostA.baseUrl)
    expect(await hostB.call('/__dsh_a2a/pair', 'POST', {
      action: 'accept', pairId: pid, admit: { canvas: 'sa-team', requester: cliHandle },
    }, { headers: ownerHeaders })).toMatchObject({ status: 400, body: { ok: false, code: 'admit-scope' } })
    assertZeroWrites()

    // F8: paired host card matches, but /a2a/cli/<handle> returns a valid signed CLI card whose `team` is a DIFFERENT handle -> 400 admit-scope, zero writes.
    cards.set(hostA.baseUrl, hostA.card)
    const wrongTeamCliCard = signCard({ name: 'other-cli', session: 'other-cli', team: 'other-bot/fedcba9876543210', capabilities: {}, expiresAt: clock + 3_600_000 }, cliKey.privateKey)
    cliCards.set(`${hostA.baseUrl}|${cliHandle}`, wrongTeamCliCard)
    expect(await hostB.call('/__dsh_a2a/pair', 'POST', {
      action: 'accept', pairId: pid, admit: { canvas: 'sa-team', requester: cliHandle },
    }, { headers: ownerHeaders })).toMatchObject({ status: 400, body: { ok: false, code: 'admit-scope' } })
    assertZeroWrites()

    // Control: restoring matching host + CLI cards succeeds and admits the verified requester.
    cliCards.set(`${hostA.baseUrl}|${cliHandle}`, validCliCard)
    expect(await hostB.call('/__dsh_a2a/pair', 'POST', {
      action: 'accept', pairId: pid, admit: { canvas: 'sa-team', requester: cliHandle },
    }, { headers: ownerHeaders })).toMatchObject({ status: 200, body: { ok: true, state: 'accepted', admitted: { canvas: 'sa-team', requester: cliHandle, grantedByPair: true } } })
    expect(hostB.canvasStore.requestersOf('sa-team')).toEqual([cliHandle])
  })

  it('#838 S2c TOCTOU post-await preconditions: toggling autoAdmit off or revoking peer eligibility during async verification aborts with zero writes', async () => {
    let clock = 1_700_000_000_000
    const cards = new Map<string, A2aPeerCard>()
    const cliHandle = 'cli-toctou/0123456789abcdef'
    const cliKey = makeKeypair()
    const cliCard = signCard({ name: 'cli-toctou', session: 'cli-toctou', team: cliHandle, capabilities: {}, expiresAt: clock + 3_600_000 }, cliKey.privateKey)

    let releaseFetch!: () => void
    let fetchStarted!: () => void
    let fetchGate = new Promise<void>(resolve => { releaseFetch = resolve })
    let waitForFetchStart = new Promise<void>(resolve => { fetchStarted = resolve })
    const resetGate = () => {
      fetchGate = new Promise<void>(resolve => { releaseFetch = resolve })
      waitForFetchStart = new Promise<void>(resolve => { fetchStarted = resolve })
    }

    const hostA = makeHost({ team: 'alpha', baseUrl: 'http://alpha.test:1', now: () => clock, cards })
    const hostB = makeHost({
      team: 'beta',
      baseUrl: 'http://beta.test:2',
      now: () => clock,
      cards,
      autoAdmit: true,
      fetchCliCard: async () => {
        fetchStarted()
        await fetchGate
        return cliCard
      },
    })
    cards.set(hostA.baseUrl, hostA.card)
    cards.set(hostB.baseUrl, hostB.card)
    hostB.canvasStore.create('sa-team')
    hostB.superagentCanvases.add('sa-team')

    const queue = async (pid: string) => {
      clock += 120_000
      const inv = (await hostB.call('/__dsh_a2a/pair', 'POST', { action: 'invite' }, { headers: ownerHeaders })).body.invite as PairInvite
      expect((await hostB.call('/a2a/pair/propose', 'POST', {
        invite: { nonce: inv.nonce, fingerprint: inv.fingerprint },
        fromUrl: hostA.baseUrl,
        blueprint: signProposal(hostA, hostB, clock, pid),
      })).status).toBe(200)
    }

    // 1. autoAdmitEnabled flips false while accept awaits remote card fetch -> 403 auto-admit-disabled, zero writes.
    const pidToggle = 'pair_0000000000000081'
    await queue(pidToggle)
    const acceptWhileToggle = hostB.call('/__dsh_a2a/pair', 'POST', {
      action: 'accept', pairId: pidToggle, admit: { canvas: 'sa-team', requester: cliHandle },
    }, { headers: ownerHeaders })
    await waitForFetchStart
    hostB.autoAdmit = false
    releaseFetch()
    expect(await acceptWhileToggle).toMatchObject({ status: 403, body: { ok: false, code: 'auto-admit-disabled' } })
    expect(hostB.network.peers).toEqual([])
    expect(existsSync(hostB.pairedPath)).toBe(false)
    expect(hostB.canvasStore.requestersOf('sa-team')).toEqual([])

    // 2. Peer becomes revoked in paired-peers.json while accept awaits remote card fetch -> 409 revoked, zero network/canvas writes.
    hostB.autoAdmit = true
    resetGate()
    const pidRevoked = 'pair_0000000000000082'
    await queue(pidRevoked)
    const revBeforeRevoked = hostB.canvasStore.state().revision
    const acceptWhileRevoked = hostB.call('/__dsh_a2a/pair', 'POST', {
      action: 'accept', pairId: pidRevoked, admit: { canvas: 'sa-team', requester: cliHandle },
    }, { headers: ownerHeaders })
    await waitForFetchStart
    const book = new PairedPeers(hostB.pairedPath, () => clock)
    const added = book.add({ id: 'pair_0000000000000080', name: 'Host alpha', baseUrl: hostA.baseUrl, team: 'alpha', publicKey: hostA.publicKey, audiences: [hostA.baseUrl] })
    expect(added.ok).toBe(true)
    expect(book.revoke('pair_0000000000000080').ok).toBe(true)
    releaseFetch()
    expect(await acceptWhileRevoked).toMatchObject({ status: 409, body: { ok: false, code: 'revoked' } })
    expect(hostB.network.peers).toEqual([])
    expect(hostB.canvasStore.requestersOf('sa-team')).toEqual([])
    expect(hostB.canvasStore.cliHomeOf(cliHandle)).toBeUndefined()
    expect(hostB.canvasStore.state().revision).toBe(revBeforeRevoked)
  })

  it('#838 S2c CanvasStore requesterPairGrants invariants: re-bind inactive grant (C4), removeRequester cleanup (C6), bad pairId rejection (C9), team remove cleanup (C10), and persist-failure rollback (C12)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canvas-req-grants-'))
    dirs.push(dir)
    const canvasPath = join(dir, 'canvas.json')
    const activePairs = new Set<string>(['pair_0000000000000091', 'pair_0000000000000092', 'pair_0000000000000093', 'pair_0000000000000094'])
    const store = new CanvasStore(canvasPath, { isPairActive: id => activePairs.has(id) })
    store.create('sa')
    const cliHandle = 'cli-store/0123456789abcdef'
    const home = 'http://alpha.test:3080'

    // C9: malformed pairId is rejected.
    expect(store.addRequester('sa', cliHandle, home, { pairId: 'bad-pair-id' })).toBe(false)
    expect(store.requestersOf('sa')).toEqual([])

    // C4: stale inactive pair grant is re-bound on re-pair under a new active pairId.
    expect(store.addRequester('sa', cliHandle, home, { pairId: 'pair_0000000000000091' })).toBe(true)
    expect(store.requestersOf('sa')).toEqual([cliHandle])
    activePairs.delete('pair_0000000000000091')
    expect(store.requestersOf('sa')).toEqual([])
    expect(store.addRequester('sa', cliHandle, home, { pairId: 'pair_0000000000000092' })).toBe(true)
    expect(store.requesterPairGrantOf('sa', cliHandle)).toBe('pair_0000000000000092')
    expect(store.requestersOf('sa')).toEqual([cliHandle])

    // C6: removeRequester clears requesterPairGrants so a later independent addRequester survives old revokePairGrants.
    expect(store.removeRequester('sa', cliHandle)).toBe(true)
    expect(store.requesterPairGrantOf('sa', cliHandle)).toBeUndefined()
    expect(store.addRequester('sa', cliHandle, home)).toBe(true)
    expect(store.revokePairGrants('pair_0000000000000092')).toEqual([])
    expect(store.requestersOf('sa')).toEqual([cliHandle])
    expect(store.removeRequester('sa', cliHandle)).toBe(true)

    // C10: removing the team clears requesterPairGrants so recreating and independently re-adding survives old revokePairGrants.
    expect(store.addRequester('sa', cliHandle, home, { pairId: 'pair_0000000000000093' })).toBe(true)
    expect(store.remove('sa')).toBe(true)
    expect(store.requesterPairGrantOf('sa', cliHandle)).toBeUndefined()
    store.create('sa')
    expect(store.addRequester('sa', cliHandle, home)).toBe(true)
    expect(store.revokePairGrants('pair_0000000000000093')).toEqual([])
    expect(store.requestersOf('sa')).toEqual([cliHandle])
    expect(store.removeRequester('sa', cliHandle)).toBe(true)

    // C12: disk persist failure rolls back requesterPairGrants in memory (non-empty dir at target path fails rename even as root).
    rmSync(canvasPath, { force: true })
    mkdirSync(canvasPath)
    writeFileSync(join(canvasPath, 'blocker'), 'x')
    expect(() => store.addRequester('sa', cliHandle, home, { pairId: 'pair_0000000000000094' })).toThrow()
    expect(store.requestersOf('sa')).toEqual([])
    expect(store.requesterPairGrantOf('sa', cliHandle)).toBeUndefined()
  })
})
