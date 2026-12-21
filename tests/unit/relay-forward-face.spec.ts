// @vitest-environment node
/** #1477 3b-3b-ii-a: the relay R forwards A's request to B only under its owner's grant, and only as A signed it for B. */
import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { encodePublicKey } from '../../src/card.ts'
import { pairingIn } from '../../src/faces/relay-grant.ts'
import { LINK_CHECK_BODY_MAX } from '../../src/faces/net-doctor.ts'
import { RELAY_FORWARD_MAX_ANSWER_BYTES, RELAY_FORWARD_PATH, RELAY_FORWARD_RATE, RELAY_OFFERS_PATH, registerRelayForwardFace, sendOverHttp, type RelayForwardAnswer, type RelayForwardCounts, type RelayForwardSend, type RelayResultForwardCounts } from '../../src/faces/relay-forward.ts'
import { signOriginClaim, verifiesUnder } from '../../src/origin-claim.ts'
import { hostKeyFingerprint } from '../../src/pair-intake.ts'
import { PairedPeers } from '../../src/paired-peers.ts'
import { PairedTrust } from '../../src/paired-trust.ts'
import { PinnedKeyVerifier } from '../../src/pinned-verify.ts'
import { PAIR_WIRE_MAX } from '../../src/pair-blueprint.ts'
import { RelayGrants, type RelayGrantScope } from '../../src/relay-grants.ts'
import { readRelayHop, verifyRelayHop } from '../../src/relay-hop.ts'
import { RELAY_GRANT_OFFER_HEADER, type RelayOffer } from '../../src/relay-offer.ts'
import { RELAY_RESULT_MAX_BYTES, RELAY_RESULT_PATH, signRelayResult } from '../../src/relay-result.ts'

type Handler = (req: unknown, res: unknown) => Promise<void>
const AT = Date.parse('2026-12-21T00:00:00.000Z')
const HOUR = 3_600_000
const A_URL = 'https://host-a.example.invalid'
const B_URL = 'https://host-b.example.invalid'
const C_URL = 'https://host-c.example.invalid'
const R_URL = 'https://relay.example.invalid'
const A_PAIR = 'pair_00000000000000a1'
const B_PAIR = 'pair_00000000000000b2'
const C_PAIR = 'pair_00000000000000c3'
const BODY = JSON.stringify({ team: 'beta', message: 'hello', caller_session: 's-1', wait: false })
const opaque = JSON.stringify({ ok: false })

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

/** Host R: paired with A, B and C; its owner approved A → B through it; B's card says whether B checks a relay's proof. */
function relay(options: { relayHop?: boolean; relayPair?: boolean; relayCheck?: boolean; answer?: RelayForwardAnswer | 'unreachable'; notBefore?: number; at?: number; scope?: RelayGrantScope[]; pair?: boolean } = {}) {
  const clock = options.at ?? AT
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
  const terms = {
    sourcePairId: A_PAIR, targetPairId: B_PAIR, scope: options.scope ?? ['direct'],
    notBefore: new Date(options.notBefore ?? AT - HOUR).toISOString(), expiresAt: new Date(AT + HOUR).toISOString(),
  }
  const approved = options.pair === true ? grants.approvePair(terms) : grants.approve(terms)
  if (!approved.ok) throw new Error(approved.reason)
  const grantId = approved.grant.id
  const reverseId = 'reverse' in approved ? approved.reverse.id : undefined
  const rKey = generateKeyPairSync('ed25519')
  const verifier = new PinnedKeyVerifier({ read: () => 'on' }, { verified: () => {}, keyConflict: () => {}, revokedRefused: () => {} })
  const trust = new PairedTrust(pairedPeersPath)
  const sent: RelayForwardSend[] = []
  const counts: RelayForwardCounts = { forwarded: 0, refused: {} }
  const resultCounts: RelayResultForwardCounts = { forwarded: 0, refused: {} }
  const routes: Record<string, Handler> = {}
  const logged: Array<readonly [string, string]> = []
  registerRelayForwardFace({ register: (row: { path: string; handler: Handler }) => { routes[row.path] = row.handler; return () => {} } } as never, {
    ctx: { effect: (fn: () => unknown) => fn() } as never,
    relayGrantsPath, pairedPeersPath,
    verifyClaim: input => verifier.verify(input, trust),
    card: async baseUrl => (baseUrl === B_URL ? { capabilities: { relayHop: options.relayHop ?? true, relayPair: options.relayPair ?? true, relayCheck: options.relayCheck ?? true } } : undefined),
    privateKey: rKey.privateKey, audiences: () => [R_URL],
    send: async request => { sent.push(request); return options.answer ?? { status: 202, contentType: 'application/json', body: Buffer.from('{"accepted":true}') } },
    counts, resultCounts,
    now: () => clock,
    logger: { info: line => { logged.push(['info', line]) }, warn: line => { logged.push(['warn', line]) }, debug: line => { logged.push(['debug', line]) } },
  })
  /** A signs a request the way it would send it to B straight (or to another host, or with another key). */
  const signed = (options: { to?: string; path?: string; method?: string; by?: string; as?: readonly [string, string]; body?: string } = {}) => {
    const body = options.body ?? BODY
    const [caller, callerUrl] = options.as ?? ['alpha', A_URL]
    const headers = signOriginClaim({ url: `${options.to ?? B_URL}${options.path ?? '/a2a/direct'}`, method: options.method ?? 'POST', body },
      { caller, callerUrl, privateKey: keys[options.by ?? caller]!, unbound: false, now: clock })
    return { body, headers: { 'Content-Type': 'application/json', ...headers } as Record<string, string> }
  }
  /** B signs its final result for A, as B sends it (or for another host, or with another key). */
  const result = (options: { taskId?: string; text?: string; audience?: string; by?: string } = {}) => {
    const body = options.text ?? `[A2A receipt] task ${options.taskId ?? 't-1'} done\n{"outcome":"completed","disposition":"result"}\nThe report is attached.\n`
    const out = signRelayResult(Buffer.from(body, 'utf8'), options.audience ?? A_URL, keys[options.by ?? 'beta']!, clock)
    if (!out.ok) throw new Error('result not signed')
    return { body, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...out.headers } as Record<string, string> }
  }
  let answered: Record<string, unknown> = {}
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
        writeHead: (s: number, headers?: Record<string, unknown>) => { status = s; answered = headers ?? {} },
        end: (text: string | Buffer) => { resolve({ status, text: String(text) }) },
      })
    })
  }
  const resultPath = `${RELAY_FORWARD_PATH}/${grantId}/result`
  return { post, signed, result, resultPath, answered: () => answered, sent, counts, resultCounts, logged, grantId, reverseId, grants, paired, relayGrantsPath, rPublicKey: encodePublicKey(rKey.publicKey) }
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

  it('forwards a check under a grant open to `check` to B\'s /a2a/link-check, with no offer (#1477 3b-5 slice 2)', async () => {
    const r = relay({ scope: ['check'] })
    const body = JSON.stringify({ bilateral: true })
    expect(await r.post(r.signed({ path: '/a2a/link-check', body }), { path: `${RELAY_FORWARD_PATH}/${r.grantId}/check` })).toEqual({ status: 202, text: '{"accepted":true}' })
    const [out] = r.sent
    expect(out!.url).toBe(`${B_URL}/a2a/link-check`)
    expect(out!.body.toString('utf8')).toBe(body)
    const hop = readRelayHop({ method: 'POST', url: out!.url, rawHeaders: Object.entries(out!.headers).flat() })
    if (!hop.ok) throw new Error(hop.reason)
    expect(verifyRelayHop(hop.fields, hop.signature, r.rPublicKey, AT)).toBe('ok')
    expect(Object.keys(out!.headers).filter(name => !name.startsWith('x-a2a-') && name !== 'content-type')).toEqual([])
    expect(out!.headers[RELAY_GRANT_OFFER_HEADER]).toBeUndefined()
    // Under a grant closed to `check`, to a B that does not declare `relayCheck`, and over B's 4 KiB.
    const closed = relay({ scope: ['direct', 'pair'] })
    expect(await closed.post(closed.signed({ path: '/a2a/link-check', body }), { path: `${RELAY_FORWARD_PATH}/${closed.grantId}/check` })).toEqual({ status: 404, text: opaque })
    expect(closed.counts.refused).toEqual({ grant: 1 })
    const old = relay({ scope: ['check'], relayCheck: false })
    expect(await old.post(old.signed({ path: '/a2a/link-check', body }), { path: `${RELAY_FORWARD_PATH}/${old.grantId}/check` })).toEqual({ status: 409, text: JSON.stringify({ ok: false, code: 'relay-capability-missing' }) })
    const big = 'x'.repeat(LINK_CHECK_BODY_MAX + 1)
    expect(await r.post(r.signed({ path: '/a2a/link-check', body: big }), { path: `${RELAY_FORWARD_PATH}/${r.grantId}/check` })).toEqual({ status: 413, text: JSON.stringify({ ok: false, code: 'too-large' }) })
    expect(r.sent).toHaveLength(1)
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

  it('turns an address away past its rate, before it looks the grant up', async () => {
    const r = relay()
    for (let i = 0; i < RELAY_FORWARD_RATE.perSource; i++) await r.post(r.signed(), { path: `${RELAY_FORWARD_PATH}/grant_00000000000000ff/direct` })
    expect(await r.post(r.signed())).toEqual({ status: 429, text: JSON.stringify({ ok: false, code: 'rate-limited' }) })
    expect((await r.post(r.signed(), { source: '10.0.0.3' })).status).toBe(202)
  })
})

describe('#1590 review: the grant period and the real sender', () => {
  it('refuses under a grant past its expiresAt, counted as the grant', async () => {
    const late = relay({ at: AT + 2 * HOUR })
    expect(await late.post(late.signed())).toEqual({ status: 404, text: opaque })
    expect(late.sent).toEqual([])
    expect(late.counts).toEqual({ forwarded: 0, refused: { grant: 1 } })
  })

  it('follows no redirect and hands no Location on; an answer over the cap, or no way out, is unreachable', async () => {
    let elsewhere = 0
    const other = createServer((_req, res) => { elsewhere += 1; res.end('moved here') })
    await new Promise<void>(resolve => other.listen(0, '127.0.0.1', resolve))
    const otherUrl = `http://127.0.0.1:${String((other.address() as { port: number }).port)}`
    const b = createServer((req, res) => {
      if (req.url === '/moved') { res.writeHead(302, { Location: `${otherUrl}/x`, 'Content-Type': 'text/plain' }); res.end('see there'); return }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      res.end(Buffer.alloc(RELAY_FORWARD_MAX_ANSWER_BYTES + 1))
    })
    await new Promise<void>(resolve => b.listen(0, '127.0.0.1', resolve))
    const bUrl = `http://127.0.0.1:${String((b.address() as { port: number }).port)}`
    try {
      const moved = await sendOverHttp({ url: `${bUrl}/moved`, headers: {}, body: Buffer.from('x') })
      expect(moved).toEqual({ status: 302, contentType: 'text/plain', body: Buffer.from('see there') })
      expect(elsewhere).toBe(0)
      expect(await sendOverHttp({ url: `${bUrl}/big`, headers: {}, body: Buffer.from('x') })).toBe('unreachable')
      let reached = 0
      const isolated: typeof globalThis.fetch = async () => { reached += 1; throw new Error('isolated') }
      expect(await sendOverHttp({ url: `${bUrl}/moved`, headers: {}, body: Buffer.from('x') }, isolated)).toBe('unreachable')
      expect(reached).toBe(1)
    } finally {
      await new Promise<void>(resolve => b.close(() => resolve()))
      await new Promise<void>(resolve => other.close(() => resolve()))
    }
    // The face writes B's status, type and length only: a Location never reaches A.
    const r = relay({ answer: { status: 302, contentType: 'text/plain', body: Buffer.from('see there') } })
    expect(await r.post(r.signed())).toEqual({ status: 302, text: 'see there' })
    expect(Object.keys(r.answered()).sort()).toEqual(['Cache-Control', 'Content-Length', 'Content-Type'])
  })
})

describe('#1477 3b-3b-ii-d: R carries B\'s result to A on /a2a/relay/<grant>/result', () => {
  const settled = { status: 200, contentType: 'application/json', body: Buffer.from('{"ok":true,"taskId":"t-1","outcome":"completed"}') }

  it("carries B's signed result to A's result entry as it came, and hands A's answer back", async () => {
    const r = relay({ answer: settled })
    const signed = r.result()
    expect(await r.post({ ...signed, headers: { ...signed.headers, Cookie: 'sid=1', 'X-API-Key': 'k' } }, { path: r.resultPath })).toEqual({ status: 200, text: settled.body.toString('utf8') })
    const [out] = r.sent
    expect(out!.url).toBe(`${A_URL}${RELAY_RESULT_PATH}`)
    expect(out!.body.toString('utf8')).toBe(signed.body)
    expect(out!.headers).toEqual(Object.fromEntries(Object.entries(signed.headers).map(([name, value]) => [name.toLowerCase(), value])))
    expect([r.resultCounts, r.counts]).toEqual([{ forwarded: 1, refused: {} }, { forwarded: 0, refused: {} }])
  })

  it('answers A\'s refusal as it came: the same task answered twice is A\'s to judge', async () => {
    const conflict = { status: 409, contentType: 'application/json', body: Buffer.from('{"ok":false,"code":"relay-result-conflict"}') }
    const r = relay({ answer: conflict })
    expect(await r.post(r.result(), { path: r.resultPath })).toEqual({ status: 409, text: conflict.body.toString('utf8') })
    expect(r.resultCounts).toEqual({ forwarded: 1, refused: {} })
  })

  it('answers every refusal about its records or about B with the same opaque 404, and counts why', async () => {
    const r = relay({ answer: settled })
    const cases: Array<[string, () => Promise<{ status: number; text: string }>]> = [
      ['an unknown grant', () => r.post(r.result(), { path: `${RELAY_FORWARD_PATH}/grant_00000000000000ff/result` })],
      ['a result a relay already carried', async () => { const s = r.result(); return await r.post({ ...s, headers: { ...s.headers, 'X-A2A-Relay-Ts': String(AT) } }, { path: r.resultPath }) }],
      ['not a result', async () => { const s = r.result(); return await r.post({ ...s, body: 'hello' }, { path: r.resultPath }) }],
      ['signed with another key', () => r.post(r.result({ by: 'gamma' }), { path: r.resultPath })],
      ['signed by A for itself', () => r.post(r.result({ by: 'alpha' }), { path: r.resultPath })],
      ['a body other than the one signed', async () => { const s = r.result(); return await r.post({ ...s, body: s.body.replace('attached', 'detached') }, { path: r.resultPath }) }],
      ['for another host', () => r.post(r.result({ audience: C_URL }), { path: r.resultPath })],
    ]
    for (const [name, run] of cases) expect(await run(), name).toEqual({ status: 404, text: opaque })
    expect(r.sent).toEqual([])
    expect(r.resultCounts).toEqual({ forwarded: 0, refused: { grant: 1, relayed: 1, input: 1, signature: 3, audience: 1 } })
    expect(r.counts).toEqual({ forwarded: 0, refused: {} })
  })

  it('takes no result under a grant that does not name `direct` (#1477 3b-5 slice 1)', async () => {
    const r = relay({ answer: settled, scope: ['pair', 'check'] })
    expect(await r.post(r.result(), { path: r.resultPath })).toEqual({ status: 404, text: opaque })
    expect(r.sent).toEqual([])
    expect(r.resultCounts).toEqual({ forwarded: 0, refused: { grant: 1 } })
  })

  it('refuses under a grant revoked, outside its period, or whose pairing with A or B is revoked', async () => {
    const revoked = relay({ answer: settled })
    expect(revoked.grants.revoke(revoked.grantId).ok).toBe(true)
    const late = relay({ answer: settled, at: AT + 2 * HOUR })
    const early = relay({ answer: settled, notBefore: AT + HOUR / 2 })
    const noA = relay({ answer: settled })
    expect(noA.paired.revoke(A_PAIR).ok).toBe(true)
    const noB = relay({ answer: settled })
    expect(noB.paired.revoke(B_PAIR).ok).toBe(true)
    for (const r of [revoked, late, early, noA, noB]) {
      expect(await r.post(r.result(), { path: r.resultPath })).toEqual({ status: 404, text: opaque })
      expect(r.sent).toEqual([])
      expect(r.resultCounts).toEqual({ forwarded: 0, refused: { grant: 1 } })
    }
  })

  it('takes no result over its cap, and tells B when A cannot be reached', async () => {
    const r = relay({ answer: 'unreachable' })
    expect(await r.post({ ...r.result(), body: 'x'.repeat(RELAY_RESULT_MAX_BYTES + 1) }, { path: r.resultPath })).toEqual({ status: 413, text: JSON.stringify({ ok: false, code: 'too-large' }) })
    expect(r.sent).toEqual([])
    expect(await r.post(r.result(), { path: r.resultPath })).toEqual({ status: 502, text: JSON.stringify({ ok: false, code: 'relay-unreachable' }) })
    expect(r.sent).toHaveLength(1)
    expect(r.resultCounts).toEqual({ forwarded: 0, refused: { unreachable: 1 } })
  })

  it('takes a result only by POST: anything else on the entry is a path refusal', async () => {
    const r = relay({ answer: settled })
    expect(await r.post(r.result(), { path: r.resultPath, method: 'GET' })).toEqual({ status: 404, text: opaque })
    // A scan of the entry is counted, and its line goes to debug, not warn.
    expect(r.logged).toEqual([['debug', `[a2a] relayed request on ${r.grantId} from 10.0.0.2 refused (path)`]])
    expect([r.counts, r.resultCounts]).toEqual([{ forwarded: 0, refused: { path: 1 } }, { forwarded: 0, refused: {} }])
  })
})

describe('#1477 3b-5: R offers the grant pairs it relays to the hosts at their ends (GET /a2a/relay/offers)', () => {
  type Rig = ReturnType<typeof relay>
  const offersOf = async (r: Rig, as: readonly [string, string], options: { to?: string; method?: string } = {}) => {
    const got = await r.post(r.signed({ to: options.to ?? R_URL, path: RELAY_OFFERS_PATH, method: 'GET', body: '', as }), { method: options.method ?? 'GET', path: RELAY_OFFERS_PATH })
    return { status: got.status, text: got.text, offers: got.status === 200 ? (JSON.parse(got.text) as { offers: RelayOffer[] }).offers : undefined }
  }
  const fpOf = (r: Rig, pairId: string) => hostKeyFingerprint(r.paired.list()!.find(peer => peer.id === pairId)!.publicKey)

  it('lists to each end of a pair both offers, each grant first once, R\'s signature over the very text; a third host gets none', async () => {
    const r = relay({ pair: true, scope: ['direct', 'pair'] })
    const period = [new Date(AT - HOUR).toISOString(), new Date(AT + HOUR).toISOString()]
    const there = [r.grantId, '1', ['direct', 'pair'], ...period]
    const back = [r.reverseId!, '1', ['direct', 'pair'], ...period]
    const relayFp = hostKeyFingerprint(r.rPublicKey)
    const expected = [
      ['a2a-relay-offer/1', relayFp, String(AT), there, back, fpOf(r, A_PAIR), A_URL, fpOf(r, B_PAIR), B_URL],
      ['a2a-relay-offer/1', relayFp, String(AT), back, there, fpOf(r, B_PAIR), B_URL, fpOf(r, A_PAIR), A_URL],
    ]
    for (const as of [['alpha', A_URL], ['beta', B_URL]] as const) {
      const got = await offersOf(r, as)
      expect(got.status).toBe(200)
      expect(got.offers!.map(offer => JSON.parse(offer.text) as unknown)).toEqual(expected)
      for (const offer of got.offers!) expect(verifiesUnder(r.rPublicKey, offer.text, offer.signature)).toBe(true)
    }
    expect(await offersOf(r, ['gamma', C_URL])).toEqual({ status: 200, text: JSON.stringify({ ok: true, offers: [] }), offers: [] })
    expect(r.logged.filter(([level]) => level === 'info').map(([, line]) => line)).toEqual([
      `[a2a] relay offers to ${A_PAIR}: 2`, `[a2a] relay offers to ${B_PAIR}: 2`, `[a2a] relay offers to ${C_PAIR}: 0`,
    ])
  })

  it('offers no single grant, no pair with a row revoked, none outside the period, and none from a book it cannot read', async () => {
    expect((await offersOf(relay({ scope: ['direct', 'pair'] }), ['alpha', A_URL])).offers).toEqual([])
    const r = relay({ pair: true })
    expect(r.grants.revoke(r.reverseId!).ok).toBe(true)
    expect((await offersOf(r, ['alpha', A_URL])).offers).toEqual([])
    expect((await offersOf(relay({ pair: true, at: AT + 2 * HOUR }), ['alpha', A_URL])).offers).toEqual([])
    expect((await offersOf(relay({ pair: true, notBefore: AT + HOUR / 2 }), ['alpha', A_URL])).offers).toEqual([])
    const unreadable = relay({ pair: true })
    writeFileSync(unreadable.relayGrantsPath, '{')
    expect((await offersOf(unreadable, ['alpha', A_URL])).offers).toEqual([])
    expect(unreadable.logged.filter(([level]) => level === 'warn')).toEqual([['warn', '[a2a] relay offers: the grants book cannot be read; none offered']])
  })

  it('offers only two rows that name each other between the same two hosts', async () => {
    const r = relay({ pair: true })
    const stored = () => (JSON.parse(readFileSync(r.relayGrantsPath, 'utf8')) as { grants: Array<Record<string, unknown>> }).grants
    const write = (rows: readonly Record<string, unknown>[]) => { writeFileSync(r.relayGrantsPath, JSON.stringify({ version: 1, grants: rows })) }
    const [there, back] = stored()
    write([there!, { ...back!, reverseId: undefined }])
    expect((await offersOf(r, ['alpha', A_URL])).offers).toEqual([])
    write([there!, back!])
    const other = r.grants.approvePair({ sourcePairId: A_PAIR, targetPairId: C_PAIR, scope: ['direct'], notBefore: new Date(AT - HOUR).toISOString(), expiresAt: new Date(AT + HOUR).toISOString() })
    if (!other.ok) throw new Error(other.reason)
    expect((await offersOf(r, ['alpha', A_URL])).offers).toHaveLength(4)
    // The grant to B and the row back from C name each other, but they are not between the same two hosts; the two rows
    // they left no longer name theirs.
    write(stored().map(row => (row.id === r.grantId ? { ...row, reverseId: other.reverse.id } : row.id === other.reverse.id ? { ...row, reverseId: r.grantId } : row)))
    expect((await offersOf(r, ['alpha', A_URL])).offers).toEqual([])
  })

  it('answers a caller it cannot place with the same opaque 404, and only GET', async () => {
    const r = relay({ pair: true })
    const unsigned = await r.post({ body: '', headers: {} }, { method: 'GET', path: RELAY_OFFERS_PATH })
    expect(unsigned).toEqual({ status: 404, text: opaque })
    expect(await offersOf(r, ['alpha', A_URL], { to: B_URL })).toMatchObject({ status: 404, text: opaque })
    expect(await offersOf(r, ['alpha', A_URL], { method: 'POST' })).toMatchObject({ status: 404, text: opaque })
    expect(r.counts).toEqual({ forwarded: 0, refused: { claim: 2, path: 1 } })
    const refused = (why: string) => `[a2a] relay offers request from 10.0.0.2 refused (${why})`
    expect(r.logged).toEqual([['warn', refused('claim')], ['warn', refused('claim')], ['debug', refused('path')]])
    expect(r.sent).toEqual([])
  })
})

describe('#1477 3b-5: R hands the grant\'s source the target\'s card (GET /a2a/relay/<grant>/card)', () => {
  type Rig = ReturnType<typeof relay>
  const cardOf = async (r: Rig, as: readonly [string, string], options: { grantId?: string; to?: string; signedFor?: string; method?: string; extra?: Record<string, string> } = {}) => {
    const path = `${RELAY_FORWARD_PATH}/${options.grantId ?? r.grantId}/card`
    const request = r.signed({ to: options.to ?? R_URL, path: options.signedFor ?? path, method: 'GET', body: '', as })
    return await r.post({ body: '', headers: { ...request.headers, ...options.extra } }, { method: options.method ?? 'GET', path })
  }

  it('reads the card at the target pairing\'s address and hands it back as it is, under a grant open to any face; it forwards nothing', async () => {
    const r = relay({ scope: ['check'], relayHop: false })
    expect(await cardOf(r, ['alpha', A_URL])).toEqual({ status: 200, text: JSON.stringify({ capabilities: { relayHop: false, relayPair: true, relayCheck: true } }) })
    expect(r.sent).toEqual([])
    expect(r.counts).toEqual({ forwarded: 0, refused: {} })
    expect(r.logged.filter(([level]) => level === 'info')).toEqual([['info', `[a2a] relayed card on ${r.grantId} for ${A_PAIR}`]])
  })

  it('answers every refusal about its records or about the caller with the same opaque 404, and counts why', async () => {
    const r = relay()
    // A grant this host holds as a sender through another relay is not one it relays under.
    const asSender = r.grants.confirm({ id: 'grant_00000000000000e5', role: 'sender', relayPairId: C_PAIR, targetPairId: B_PAIR, scope: ['direct'], notBefore: new Date(AT - HOUR).toISOString(), expiresAt: new Date(AT + HOUR).toISOString(), generation: 1 })
    expect(asSender.ok).toBe(true)
    const refused = [
      await cardOf(r, ['alpha', A_URL], { grantId: 'grant_00000000000000e5' }),
      // Only the grant's source: not its target, not a host the grant does not name.
      await cardOf(r, ['beta', B_URL]), await cardOf(r, ['gamma', C_URL]),
      // Signed for another audience, for another path, or not at all.
      await cardOf(r, ['alpha', A_URL], { to: B_URL }), await cardOf(r, ['alpha', A_URL], { signedFor: RELAY_OFFERS_PATH }),
      await r.post({ body: '', headers: {} }, { method: 'GET', path: `${RELAY_FORWARD_PATH}/${r.grantId}/card` }),
      // Carried by a relay already, under a grant this host does not hold, or not a GET.
      await cardOf(r, ['alpha', A_URL], { extra: { 'X-A2A-Relay-Ts': String(AT) } }),
      await cardOf(r, ['alpha', A_URL], { grantId: 'grant_00000000000000ff' }), await cardOf(r, ['alpha', A_URL], { method: 'POST' }),
    ]
    for (const got of refused) expect(got).toEqual({ status: 404, text: opaque })
    expect(r.counts).toEqual({ forwarded: 0, refused: { claim: 5, relayed: 1, grant: 2, path: 1 } })
    expect(r.sent).toEqual([])
  })

  it('refuses under a grant not yet in force, past its end or revoked; tells the source, once proven, that the target cannot be read', async () => {
    for (const r of [relay({ notBefore: AT + HOUR / 2 }), relay({ at: AT + 2 * HOUR })]) {
      expect(await cardOf(r, ['alpha', A_URL])).toEqual({ status: 404, text: opaque })
      expect(r.counts.refused).toEqual({ grant: 1 })
    }
    const r = relay()
    const toC = r.grants.approve({ sourcePairId: A_PAIR, targetPairId: C_PAIR, scope: ['direct'], notBefore: new Date(AT - HOUR).toISOString(), expiresAt: new Date(AT + HOUR).toISOString() })
    if (!toC.ok) throw new Error(toC.reason)
    expect(await cardOf(r, ['alpha', A_URL], { grantId: toC.grant.id })).toEqual({ status: 502, text: JSON.stringify({ ok: false, code: 'relay-unreachable' }) })
    expect(await cardOf(r, ['gamma', C_URL], { grantId: toC.grant.id })).toEqual({ status: 404, text: opaque })
    expect(r.grants.revoke(r.grantId).ok).toBe(true)
    expect(await cardOf(r, ['alpha', A_URL])).toEqual({ status: 404, text: opaque })
    expect(r.counts.refused).toEqual({ unreachable: 1, claim: 1, grant: 1 })
  })
})

describe('#1477 3b-5: R forwards the source\'s proposal to the target (POST /a2a/relay/<grant>/pair)', () => {
  type Rig = ReturnType<typeof relay>
  const PROPOSAL = JSON.stringify({ invite: { id: 'invite-1', fingerprint: 'f', proof: 'p' }, fromUrl: A_URL, blueprint: {}, card: {} })
  const propose = async (r: Rig, options: { body?: string; signedFor?: string } = {}) =>
    await r.post(r.signed({ path: options.signedFor ?? '/a2a/pair/propose', body: options.body ?? PROPOSAL }), { path: `${RELAY_FORWARD_PATH}/${r.grantId}/pair` })
  const period = [new Date(AT - HOUR).toISOString(), new Date(AT + HOUR).toISOString()]

  it('forwards it under a grant pair open to `pair` to B\'s /a2a/pair/propose, with the hop\'s proof and R\'s offer for this grant; B\'s answer comes back', async () => {
    const r = relay({ pair: true, scope: ['direct', 'pair'], answer: { status: 200, contentType: 'application/json', body: Buffer.from('{"ok":true}') } })
    expect(await propose(r)).toEqual({ status: 200, text: '{"ok":true}' })
    expect(r.counts).toEqual({ forwarded: 1, refused: {} })
    const [out] = r.sent
    expect(out!.url).toBe(`${B_URL}/a2a/pair/propose`)
    expect(out!.body.toString('utf8')).toBe(PROPOSAL)
    const hop = readRelayHop({ method: 'POST', url: out!.url, rawHeaders: Object.entries(out!.headers).flat() })
    if (!hop.ok) throw new Error(hop.reason)
    expect(verifyRelayHop(hop.fields, hop.signature, r.rPublicKey, AT)).toBe('ok')
    // The offer: the object the offers list holds, as standard base64 of its JSON text, for this grant first.
    const offer = JSON.parse(Buffer.from(out!.headers[RELAY_GRANT_OFFER_HEADER]!, 'base64').toString('utf8')) as RelayOffer
    expect(Object.keys(offer)).toEqual(['text', 'signature'])
    expect(verifiesUnder(r.rPublicKey, offer.text, offer.signature)).toBe(true)
    expect((JSON.parse(offer.text) as unknown[]).slice(3, 5)).toEqual([[r.grantId, '1', ['direct', 'pair'], ...period], [r.reverseId, '1', ['direct', 'pair'], ...period]])
  })

  it('goes only under a grant pair open to `pair`: a single grant, a pair closed to it, or one whose row back is revoked is the grant', async () => {
    const halved = relay({ pair: true, scope: ['direct', 'pair'] })
    expect(halved.grants.revoke(halved.reverseId!).ok).toBe(true)
    for (const r of [relay({ scope: ['direct', 'pair'] }), relay({ pair: true, scope: ['direct'] }), halved]) {
      expect(await propose(r)).toEqual({ status: 404, text: opaque })
      expect(r.counts).toEqual({ forwarded: 0, refused: { grant: 1 } })
      expect(r.sent).toEqual([])
    }
  })

  it('takes A\'s claim for B\'s /a2a/pair/propose only, caps the body at B\'s 32 KiB, and tells A, once proven, when B does not declare `relayPair`', async () => {
    const r = relay({ pair: true, scope: ['direct', 'pair'] })
    expect(await propose(r, { signedFor: '/a2a/direct' })).toEqual({ status: 404, text: opaque })
    expect(await propose(r, { body: 'x'.repeat(PAIR_WIRE_MAX + 1) })).toEqual({ status: 413, text: JSON.stringify({ ok: false, code: 'too-large' }) })
    expect(r.counts).toEqual({ forwarded: 0, refused: { claim: 1 } })
    const old = relay({ pair: true, scope: ['direct', 'pair'], relayPair: false })
    expect(await propose(old)).toEqual({ status: 409, text: JSON.stringify({ ok: false, code: 'relay-capability-missing' }) })
    expect(old.sent).toEqual([])
    // A direct request under the same pair still goes: its capability is `relayHop`, its cap B's direct cap.
    expect((await old.post(old.signed({ body: JSON.stringify({ team: 'beta', message: 'x'.repeat(PAIR_WIRE_MAX) }) }))).status).toBe(202)
  })
})
