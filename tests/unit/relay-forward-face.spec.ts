// @vitest-environment node
/** #1477 3b-3b-ii-a: the relay R forwards A's request to B only under its owner's grant, and only as A signed it for B. */
import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { encodePublicKey } from '../../src/card.ts'
import { pairingIn } from '../../src/faces/relay-grant.ts'
import { RELAY_FORWARD_PATH, RELAY_FORWARD_RATE, registerRelayForwardFace, type RelayForwardAnswer, type RelayForwardCounts, type RelayForwardSend } from '../../src/faces/relay-forward.ts'
import { signOriginClaim } from '../../src/origin-claim.ts'
import { PairedPeers } from '../../src/paired-peers.ts'
import { PairedTrust } from '../../src/paired-trust.ts'
import { PinnedKeyVerifier } from '../../src/pinned-verify.ts'
import { RelayGrants } from '../../src/relay-grants.ts'
import { readRelayHop, verifyRelayHop } from '../../src/relay-hop.ts'

type Handler = (req: unknown, res: unknown) => Promise<void>
const AT = Date.parse('2026-12-21T00:00:00.000Z')
const HOUR = 3_600_000
const A_URL = 'https://host-a.example.invalid'
const B_URL = 'https://host-b.example.invalid'
const C_URL = 'https://host-c.example.invalid'
const A_PAIR = 'pair_00000000000000a1'
const B_PAIR = 'pair_00000000000000b2'
const C_PAIR = 'pair_00000000000000c3'
const BODY = JSON.stringify({ team: 'beta', message: 'hello', caller_session: 's-1', wait: false })
const opaque = JSON.stringify({ ok: false })

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

/** Host R: paired with A, B and C; its owner approved A → B through it; B's card says whether B checks a relay's proof. */
function relay(options: { relayHop?: boolean; answer?: RelayForwardAnswer | 'unreachable'; notBefore?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-forward-face-'))
  dirs.push(dir)
  const pairedPeersPath = join(dir, 'a2a', 'paired-peers.json')
  const relayGrantsPath = join(dir, 'a2a', 'relay-grants.json')
  const paired = new PairedPeers(pairedPeersPath, () => AT)
  const review = { by: 'browser-owner' as const, at: new Date(AT - HOUR).toISOString(), basis: 'pairing-confirmation' as const }
  const keys: Record<string, KeyObject> = {}
  for (const [id, team, url] of [[A_PAIR, 'alpha', A_URL], [B_PAIR, 'beta', B_URL], [C_PAIR, 'gamma', C_URL]] as const) {
    const pair = generateKeyPairSync('ed25519')
    keys[team] = pair.privateKey
    expect(paired.add({ id, name: team, baseUrl: url, team, publicKey: encodePublicKey(pair.publicKey), audiences: [url], verifiedCallerUrls: [url], review }).ok).toBe(true)
  }
  const grants = new RelayGrants(relayGrantsPath, pairingIn(paired), () => AT)
  const approved = grants.approve({
    sourcePairId: A_PAIR, targetPairId: B_PAIR, scope: ['direct'],
    notBefore: new Date(options.notBefore ?? AT - HOUR).toISOString(), expiresAt: new Date(AT + HOUR).toISOString(),
  })
  if (!approved.ok) throw new Error(approved.reason)
  const grantId = approved.grant.id
  const rKey = generateKeyPairSync('ed25519')
  const verifier = new PinnedKeyVerifier({ read: () => 'on' }, { verified: () => {}, keyConflict: () => {}, revokedRefused: () => {} })
  const trust = new PairedTrust(pairedPeersPath)
  const sent: RelayForwardSend[] = []
  const counts: RelayForwardCounts = { forwarded: 0, refused: {} }
  const routes: Record<string, Handler> = {}
  registerRelayForwardFace({ register: (row: { path: string; handler: Handler }) => { routes[row.path] = row.handler; return () => {} } } as never, {
    ctx: { effect: (fn: () => unknown) => fn() } as never,
    relayGrantsPath, pairedPeersPath,
    verifyClaim: input => verifier.verify(input, trust),
    card: async baseUrl => (baseUrl === B_URL ? { capabilities: { relayHop: options.relayHop ?? true } } : undefined),
    privateKey: rKey.privateKey,
    send: async request => { sent.push(request); return options.answer ?? { status: 202, contentType: 'application/json', body: Buffer.from('{"accepted":true}') } },
    counts,
    now: () => AT,
  })
  /** A signs a request the way it would send it to B straight (or to another host, or with another key). */
  const signed = (options: { to?: string; path?: string; by?: string; as?: readonly [string, string]; body?: string } = {}) => {
    const body = options.body ?? BODY
    const [caller, callerUrl] = options.as ?? ['alpha', A_URL]
    const headers = signOriginClaim({ url: `${options.to ?? B_URL}${options.path ?? '/a2a/direct'}`, method: 'POST', body },
      { caller, callerUrl, privateKey: keys[options.by ?? caller]!, unbound: false, now: AT })
    return { body, headers: { 'Content-Type': 'application/json', ...headers } as Record<string, string> }
  }
  const post = async (request: { body: string; headers: Record<string, string> }, options: { path?: string; method?: string; source?: string } = {}) => {
    const stream = Readable.from(request.body === '' ? [] : [Buffer.from(request.body, 'utf8')]) as Readable & Record<string, unknown>
    stream.method = options.method ?? 'POST'
    stream.url = options.path ?? `${RELAY_FORWARD_PATH}/${grantId}/direct`
    stream.headers = Object.fromEntries(Object.entries(request.headers).map(([name, value]) => [name.toLowerCase(), value]))
    stream.rawHeaders = Object.entries(request.headers).flat()
    stream.socket = { remoteAddress: options.source ?? '10.0.0.2' }
    return await new Promise<{ status: number; text: string }>(resolve => {
      let status = 0
      void routes[RELAY_FORWARD_PATH]!(stream as unknown as IncomingMessage, {
        writeHead: (s: number) => { status = s },
        end: (text: string | Buffer) => { resolve({ status, text: String(text) }) },
      })
    })
  }
  return { post, signed, sent, counts, grantId, grants, paired, rPublicKey: encodePublicKey(rKey.publicKey) }
}

describe('#1477 3b-3b-ii-a: R forwards on /a2a/relay/<grant>/direct', () => {
  it("forwards A's request to B with its proof for the hop, carries nothing else, and hands B's answer back", async () => {
    const r = relay()
    const request = r.signed()
    const extra = { Cookie: 'sid=1', 'X-API-Key': 'k', 'X-Forwarded-For': '10.9.9.9' }
    expect(await r.post({ ...request, headers: { ...request.headers, ...extra } })).toEqual({ status: 202, text: '{"accepted":true}' })
    expect(r.counts).toEqual({ forwarded: 1, refused: {} })
    const [out] = r.sent
    expect(out!.url).toBe(`${B_URL}/a2a/direct`)
    expect(out!.body.toString('utf8')).toBe(BODY)
    // A's envelope, the body digest and the content type cross as they came, with the five hop headers; nothing else.
    const hopNames = ['x-a2a-relay-gen', 'x-a2a-relay-grant', 'x-a2a-relay-id', 'x-a2a-relay-sig', 'x-a2a-relay-ts']
    expect(Object.keys(out!.headers).sort()).toEqual([...Object.keys(request.headers).map(name => name.toLowerCase()), ...hopNames].sort())
    for (const [name, value] of Object.entries(request.headers)) expect(out!.headers[name.toLowerCase()]).toBe(value)
    const hop = readRelayHop({ method: 'POST', url: out!.url, rawHeaders: Object.entries(out!.headers).flat() })
    if (!hop.ok) throw new Error(hop.reason)
    expect(hop.fields).toMatchObject({ relayKeyId: B_PAIR, grantId: r.grantId, generation: '1', ts: String(AT), audience: B_URL })
    expect(verifyRelayHop(hop.fields, hop.signature, r.rPublicKey, AT)).toBe('ok')
  })

  it('answers every refusal about its records or about A with the same opaque 404, and counts why', async () => {
    const r = relay()
    const cases: Array<[string, () => Promise<{ status: number; text: string }>]> = [
      ['an unknown grant', () => r.post(r.signed(), { path: `${RELAY_FORWARD_PATH}/grant_00000000000000ff/direct` })],
      ['a face no grant opens', () => r.post(r.signed(), { path: `${RELAY_FORWARD_PATH}/${r.grantId}/query` })],
      ['not a POST', () => r.post(r.signed(), { method: 'GET' })],
      ['a request a relay already carried', async () => { const s = r.signed(); return await r.post({ ...s, headers: { ...s.headers, 'X-A2A-Relay-Ts': String(AT) } }) }],
      ['signed for another host', () => r.post(r.signed({ to: C_URL }))],
      ['signed for another face of B', () => r.post(r.signed({ path: '/a2a/query' }))],
      ['signed with another key', () => r.post(r.signed({ by: 'gamma' }))],
      ['signed by another host paired here', () => r.post(r.signed({ as: ['gamma', C_URL] }))],
      ['a body other than the one signed', async () => { const s = r.signed(); return await r.post({ ...s, body: s.body.replace('hello', 'hullo') }) }],
    ]
    for (const [name, run] of cases) expect(await run(), name).toEqual({ status: 404, text: opaque })
    expect(r.sent).toEqual([])
    expect(r.counts).toEqual({ forwarded: 0, refused: { grant: 1, path: 2, relayed: 1, claim: 5 } })
  })

  it('refuses under a grant not yet in force, revoked, or whose pairing with A or B is revoked', async () => {
    const early = relay({ notBefore: AT + HOUR / 2 })
    expect(await early.post(early.signed())).toEqual({ status: 404, text: opaque })
    const revoked = relay()
    expect(revoked.grants.revoke(revoked.grantId).ok).toBe(true)
    const noA = relay()
    expect(noA.paired.revoke(A_PAIR).ok).toBe(true)
    const noB = relay()
    expect(noB.paired.revoke(B_PAIR).ok).toBe(true)
    for (const r of [early, revoked, noA, noB]) {
      if (r !== early) expect(await r.post(r.signed())).toEqual({ status: 404, text: opaque })
      expect(r.counts).toEqual({ forwarded: 0, refused: { grant: 1 } })
    }
  })

  it("tells A, once A has proven itself, that B does not check a relay's proof or cannot be reached", async () => {
    const old = relay({ relayHop: false })
    expect(await old.post(old.signed())).toEqual({ status: 409, text: JSON.stringify({ ok: false, code: 'relay-capability-missing' }) })
    expect(old.sent).toEqual([])
    const gone = relay({ answer: 'unreachable' })
    expect(await gone.post(gone.signed())).toEqual({ status: 502, text: JSON.stringify({ ok: false, code: 'relay-unreachable' }) })
    expect([old.counts, gone.counts]).toEqual([{ forwarded: 0, refused: { capability: 1 } }, { forwarded: 0, refused: { unreachable: 1 } }])
  })

  it('turns an address away past its rate, before reading anything else', async () => {
    const r = relay()
    for (let i = 0; i < RELAY_FORWARD_RATE.perSource; i++) await r.post(r.signed(), { path: `${RELAY_FORWARD_PATH}/grant_00000000000000ff/direct` })
    expect(await r.post(r.signed())).toEqual({ status: 429, text: JSON.stringify({ ok: false, code: 'rate-limited' }) })
    expect((await r.post(r.signed(), { source: '10.0.0.3' })).status).toBe(202)
  })
})
