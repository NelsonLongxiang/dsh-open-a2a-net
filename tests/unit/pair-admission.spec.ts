// @vitest-environment node
/**
 * #838 Slice 2b — Unit & security contract tests for `src/pair-admission.ts`
 * and opt-in receiver auto-admission in `src/faces/pair.ts` (default OFF).
 */
import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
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
import { hostKeyFingerprint, type PairInvite } from '../../src/pair-intake.ts'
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
  readonly canvasStore: CanvasStore
  network: NetworkSettings
  writeError?: string
  readonly card: A2aPeerCard
  call: (path: string, method: string, body?: unknown, options?: { headers?: Record<string, string>; remoteAddress?: string }) => Promise<{ status: number; body: Record<string, unknown> }>
}

function makeHost(opts: {
  team: string
  baseUrl: string
  now: () => number
  cards: Map<string, A2aPeerCard>
  autoAdmit?: boolean
}): FakeHost {
  const dir = mkdtempSync(join(tmpdir(), `pair-admit-${opts.team}-`))
  dirs.push(dir)
  const { privateKey, publicKey, fp8 } = makeKeypair()
  const fingerprint = hostKeyFingerprint(publicKey)!
  const hostId = `${opts.team}@${fp8}`
  const pairedPath = join(dir, 'paired-peers.json')
  const canvasStore = new CanvasStore(join(dir, 'canvas.json'))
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
    canvasStore,
    network: { peers: [], announce: false, teamScope: true, originClaimUrl: '', originClaimAudiences: [], originClaimByPeer: {} },
    card,
    call: async (path, method, body, options = {}) => {
      const raw = body === undefined ? '' : JSON.stringify(body)
      const stream = Readable.from(raw === '' ? [] : [Buffer.from(raw, 'utf8')]) as Readable & Record<string, unknown>
      stream.method = method
      stream.url = path
      stream.headers = options.headers ?? {}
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
    peerFetch: (async () => { throw new Error('unused') }) as typeof globalThis.fetch,
    ...(opts.autoAdmit !== undefined ? { autoAdmitEnabled: () => opts.autoAdmit === true } : {}),
    canvasAdmit: {
      hasCanvas: name => canvasStore.hasTeam(name),
      hasMember: (name, member) => canvasStore.membersOf(name).includes(member),
      admitMember: (name, member, ownerKey) => canvasStore.addMember(name, member, undefined, { ownerKey }),
      removeMember: (name, member) => canvasStore.removeMember(name, member),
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
        canvas: 'shared',
        member: `alpha/a0000001@${hostA.fp8}`,
        ownerKey: hostA.publicKey,
        ownerFingerprint: hostA.fp8,
        observedHome: 'http://alpha.test:3080',
      },
    })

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
        },
      },
    })
    expect(hostB.canvasStore.membersOf('shared')).toEqual([memberRef])
    expect(hostB.canvasStore.ownerKeyOf(memberRef)).toBe(hostA.publicKey)
  })
})
