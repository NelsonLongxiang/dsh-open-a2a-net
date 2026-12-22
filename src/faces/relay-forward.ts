/**
 * #1477 3b-3b-ii-a: the relay R's `POST /a2a/relay/<grantId>/direct` (docs/design/1477-relay-forward.md). A host A that
 * cannot reach B hands R the request it would send B straight. R takes it only under a grant its owner approved for this
 * A and this B, and only when A signed exactly the request B will receive: the same method, path and body, for B's
 * audience, under the key R pinned for A. R then adds its proof for the one hop, sends the request to B's `/a2a/direct`
 * and hands B's answer back. R vouches for nothing to B: B checks A's signature under its own pinned key (C-min §4.3
 * item 1). Every refusal about R's records or A's identity is the same opaque 404, after the rate per address, so a
 * caller cannot learn which grants or pairings R holds (item 3).
 * #1477 3b-5 (docs/design/1477-relay-first-contact.md §4.1, §4.3, §8): two requests to R itself. `GET /a2a/relay/offers`
 * lists to a host R is paired with the grant pairs R relays with that host at one end, each signed as an offer
 * (src/relay-offer.ts); `GET /a2a/relay/<grantId>/card` hands the grant's source the target's card as R reads it.
 * `POST /a2a/relay/<grantId>/pair` (§4.2) forwards the source's proposal to the target's `/a2a/pair/propose` as `direct`
 * forwards, only under a grant pair, with R's offer for the grant in `x-a2a-grant-offer` for B to check.
 * `POST /a2a/relay/<grantId>/check` (§10) forwards a double-sided check to the target's `/a2a/link-check` the same way.
 * @module @nelsonlongxiang/dsh-open-a2a-net/faces/relay-forward
 */
import { createPublicKey, type KeyObject } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type WebServer from '@deepseek-ai/dsh-host-webserver'
import { encodePublicKey } from '../card.ts'
import { originOf, pathOf } from '../origin-claim.ts'
import { hostKeyFingerprint, PairRateLimit } from '../pair-intake.ts'
import { PAIR_WIRE_MAX } from '../pair-blueprint.ts'
import { PairedPeers, type PairedPeer } from '../paired-peers.ts'
import type { PinnedVerdict, PinnedVerifyInput } from '../pinned-verify.ts'
import { RelayGrants, type RelayGrant } from '../relay-grants.ts'
import { RELAY_GRANT_OFFER_HEADER, relayOfferGrant, relayOfferHeader, signRelayOffer, type RelayOffer } from '../relay-offer.ts'
import { signRelayHop } from '../relay-hop.ts'
import { RELAY_RESULT_AUD_HEADER, RELAY_RESULT_MAX_BYTES, RELAY_RESULT_PATH, RELAY_RESULT_SIG_HEADER, RELAY_RESULT_TS_HEADER, readRelayResult, verifyRelayResult } from '../relay-result.ts'
import { MAX_ROUTE_BODY_BYTES } from '../transport-caps.ts'
import { LINK_CHECK_BODY_MAX } from './net-doctor.ts'
import { pairingIn } from './relay-grant.ts'
import { readBounded } from './relay-result.ts'
import { registerFace } from './route-policy.ts'

/** The mount: `/a2a/relay/<grantId>/<face>`. */
export const RELAY_FORWARD_PATH = '/a2a/relay'
/** R's offers to a host it is paired with (#1477 3b-5). */
export const RELAY_OFFERS_PATH = '/a2a/relay/offers'
/** Requests taken in per sliding minute: from one address, and in all (as `/a2a/relay-result`). */
export const RELAY_FORWARD_RATE = { perSource: 60, total: 240 } as const
/** The time B has to answer: the budget a direct send has (`src/a2a-client.ts`). */
export const RELAY_FORWARD_TIMEOUT_MS = 15_000
/** The largest answer from B handed back to A: the cap a direct request has. */
export const RELAY_FORWARD_MAX_ANSWER_BYTES = MAX_ROUTE_BODY_BYTES

/**
 * The faces a grant's scope opens on B, by the last segment of the entry: the path on B, the capability B's card declares
 * for it (3b-5 §2), the body cap B's face keeps, and whether R hands B its offer for the grant with the request (§4.2).
 */
const FACES: ReadonlyMap<string, { readonly path: string; readonly capability: string; readonly cap: number; readonly offer: boolean }> = new Map([
  ['direct', { path: '/a2a/direct', capability: 'relayHop', cap: MAX_ROUTE_BODY_BYTES, offer: false }],
  ['pair', { path: '/a2a/pair/propose', capability: 'relayPair', cap: PAIR_WIRE_MAX, offer: true }],
  ['check', { path: '/a2a/link-check', capability: 'relayCheck', cap: LINK_CHECK_BODY_MAX, offer: false }],
])
const ENTRY = /^\/a2a\/relay\/(grant_[0-9a-f]{16})\/([a-z]+)$/

/** Why R turned a request away. The caller is told only `relay-capability-missing` and `relay-unreachable` by name. */
export type RelayForwardRefusal = 'path' | 'relayed' | 'grant' | 'claim' | 'capability' | 'unreachable'

/** How requests fared here since the host started (state). */
export interface RelayForwardCounts {
  forwarded: number
  refused: Partial<Record<RelayForwardRefusal, number>>
}

/** Why R turned B's result for A away (3b-3b-ii-d). Only `relay-unreachable` is told by name. */
export type RelayResultForwardRefusal = 'relayed' | 'grant' | 'input' | 'signature' | 'audience' | 'unreachable'

/** How B's results for A fared here since the host started (state), apart from requests. */
export interface RelayResultForwardCounts {
  forwarded: number
  refused: Partial<Record<RelayResultForwardRefusal, number>>
}

/** What R sends B, and what comes back. */
export interface RelayForwardSend {
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: Buffer
}
export interface RelayForwardAnswer {
  readonly status: number
  readonly contentType?: string
  readonly body: Buffer
}

export interface RelayForwardFaceDeps {
  readonly ctx: Context
  readonly relayGrantsPath: string
  readonly pairedPeersPath: string
  /** A's claim on this host's pinned path, for the request as B will receive it (the host's verifier and book). */
  readonly verifyClaim: (input: PinnedVerifyInput) => PinnedVerdict
  /** B's card, from the cache or fetched; undefined when it cannot be had. R hands it to A as its card cache holds it (3b-5 §4.1). */
  readonly card: (baseUrl: string) => Promise<unknown>
  /** This host's node key: R signs the hop and its offers with it. */
  readonly privateKey: KeyObject
  /** This host's own addresses: a request to R itself (its offers) is signed for one of them. */
  readonly audiences: () => readonly string[]
  /** Send the request to B within the budget; `unreachable` when no whole answer comes back in time. */
  readonly send?: (request: RelayForwardSend) => Promise<RelayForwardAnswer | 'unreachable'>
  /** The host's only way out to peers (`peerFetch`: nothing leaves an isolated host); the sender goes through it. */
  readonly fetch?: typeof globalThis.fetch
  readonly counts: RelayForwardCounts
  /** B's results for A (3b-3b-ii-d), counted apart from requests. */
  readonly resultCounts?: RelayResultForwardCounts
  readonly logger?: { readonly info: (msg: string) => void; readonly warn: (msg: string) => void; readonly debug?: (msg: string) => void }
  readonly now?: () => number
}

/**
 * The headers R carries to B: A's `x-a2a-caller…` headers, `X-A2A-Body-Sha256` and `Content-Type`, each as received.
 * Nothing else crosses: no cookie, no key, no forwarding header (design §4).
 * @param rawHeaders the request's headers, name and value in turn
 * @returns the headers by lower-case name; undefined when one of them comes twice
 */
export function carriedHeaders(rawHeaders: readonly string[]): Record<string, string> | undefined {
  const carried: Record<string, string> = {}
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const name = (rawHeaders[i] ?? '').toLowerCase()
    if (!name.startsWith('x-a2a-caller') && name !== 'x-a2a-body-sha256' && name !== 'content-type') continue
    if (Object.hasOwn(carried, name)) return undefined
    carried[name] = rawHeaders[i + 1] ?? ''
  }
  return carried
}

/** B's card declares that B takes a face through a relay, by the face's capability (L4 A, 3b-5 §2). */
export const declares = (card: unknown, capability: string): boolean =>
  typeof card === 'object' && card !== null && (card as { capabilities?: Record<string, unknown> | null }).capabilities?.[capability] === true

/**
 * Send over HTTP within the budget and read at most the answer cap; anything short of a whole answer is `unreachable`.
 * No redirect is followed: a 3xx comes back as an answer, and its `Location` is not handed on.
 * @param request where to, the headers and the body
 * @param fetchImpl the host's way out to peers
 */
export async function sendOverHttp(request: RelayForwardSend, fetchImpl: typeof globalThis.fetch = globalThis.fetch): Promise<RelayForwardAnswer | 'unreachable'> {
  try {
    const response = await fetchImpl(request.url, {
      method: 'POST', headers: request.headers, body: request.body, redirect: 'manual', signal: AbortSignal.timeout(RELAY_FORWARD_TIMEOUT_MS),
    })
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of response.body ?? []) {
      size += (chunk as Uint8Array).byteLength
      if (size > RELAY_FORWARD_MAX_ANSWER_BYTES) return 'unreachable'
      chunks.push(Buffer.from(chunk as Uint8Array))
    }
    const contentType = response.headers.get('content-type')
    return { status: response.status, ...(contentType !== null ? { contentType } : {}), body: Buffer.concat(chunks) }
  } catch {
    return 'unreachable'
  }
}

/** B's face at the address R holds for B: the pairing's base URL without trailing slashes, the face, and A's query. */
const addressOf = (peer: PairedPeer, face: string, query: string): string => `${peer.baseUrl.replace(/\/+$/, '')}${face}${query}`
/** Whether `at` falls within the grant's period, both ends included. */
const inPeriod = (grant: RelayGrant, at: number): boolean => Date.parse(grant.notBefore) <= at && at <= Date.parse(grant.expiresAt)

/**
 * Register `POST /a2a/relay/<grantId>/<face>`, `POST /a2a/relay/<grantId>/result` for B's result for A (3b-3b-ii-d), and
 * `GET /a2a/relay/offers` and `GET /a2a/relay/<grantId>/card` (3b-5).
 * @param webServer the host's web server
 * @param d the context, the two books' paths, the host's pinned verifier, B's card, the node key, this host's addresses,
 *   the sender and the counts
 */
export function registerRelayForwardFace(webServer: WebServer, d: RelayForwardFaceDeps): void {
  const now = d.now ?? (() => Date.now())
  const send = d.send ?? ((request: RelayForwardSend) => sendOverHttp(request, d.fetch))
  const paired = new PairedPeers(d.pairedPeersPath, now)
  const grants = new RelayGrants(d.relayGrantsPath, pairingIn(paired), now)
  const rateLimit = new PairRateLimit(now, RELAY_FORWARD_RATE)
  const resultCounts = d.resultCounts ?? { forwarded: 0, refused: {} }
  /**
   * 3b-3b-ii-d (docs/design/1477-relay-back.md §4): B's final result for A, under a grant this host relays. B signed it
   * under the key this host pinned for B, for A as the audience; it goes to A's result entry as it came, and A's answer
   * comes back as it came. No proof for this hop (L5 A): A checks B's signature itself.
   */
  const forwardResult = async (req: IncomingMessage, res: ServerResponse, grantId: string, source: string, reply: (status: number, value: Record<string, unknown>) => void): Promise<void> => {
    const refuse = (why: RelayResultForwardRefusal): void => {
      resultCounts.refused[why] = (resultCounts.refused[why] ?? 0) + 1
      d.logger?.warn(`[a2a] relayed result on ${grantId} from ${source} refused (${why})`)
      if (why === 'unreachable') reply(502, { ok: false, code: 'relay-unreachable' })
      else reply(404, { ok: false })
    }
    // relay-back §4 item 3: a result's own cap.
    if (Number(req.headers['content-length'] ?? 0) > RELAY_RESULT_MAX_BYTES) { reply(413, { ok: false, code: 'too-large' }); return }
    const body = await readBounded(req, RELAY_RESULT_MAX_BYTES)
    if (body === 'too-large') { reply(413, { ok: false, code: 'too-large' }); return }
    if (body === 'body') { reply(400, { ok: false, code: 'input' }); return }
    // relay-back §4 item 4: one hop.
    if (req.rawHeaders.some((name, i) => i % 2 === 0 && name.toLowerCase().startsWith('x-a2a-relay'))) { refuse('relayed'); return }
    // relay-back §4 item 5, for the face the task went through: in force, this host as the relay, open to `direct`, now; A's and B's
    // pairings stand.
    const held = grants.lookup(grantId)
    if (held.state !== 'active' || held.grant.role !== 'relay' || !(held.grant.scope as readonly string[]).includes('direct')) { refuse('grant'); return }
    const grant = held.grant
    const at = now()
    if (!inPeriod(grant, at)) { refuse('grant'); return }
    const peers = paired.list() ?? []
    const target = peers.find(peer => peer.id === grant.targetPairId && peer.revokedAt === null)
    const origin = peers.find(peer => peer.id === grant.sourcePairId && peer.revokedAt === null)
    if (target === undefined || origin === undefined) { refuse('grant'); return }
    // relay-back §4 items 6 and 7: B signed this result under the key this host pinned for B, for A: the audience is A's address here.
    const header = (name: string): string | undefined => { const value = req.headers[name]; return typeof value === 'string' ? value : undefined }
    const read = readRelayResult(body, header)
    if (!read.ok) { refuse('input'); return }
    if (!verifyRelayResult(read.fields, read.signature, target.publicKey)) { refuse('signature'); return }
    if (![origin.baseUrl, ...origin.audiences].some(url => originOf(url) === read.fields.audience)) { refuse('audience'); return }
    // relay-back §4 item 8: to A's result entry, with the body and the four headers only.
    const answer = await send({
      url: addressOf(origin, RELAY_RESULT_PATH, ''),
      headers: { 'content-type': header('content-type') ?? 'text/plain; charset=utf-8', [RELAY_RESULT_TS_HEADER]: String(read.fields.ts), [RELAY_RESULT_AUD_HEADER]: read.fields.audience, [RELAY_RESULT_SIG_HEADER]: read.signature },
      body,
    })
    if (answer === 'unreachable') { refuse('unreachable'); return }
    resultCounts.forwarded += 1
    d.logger?.info(`[a2a] relayed result on ${grant.id} from ${source} forwarded (${String(answer.status)})`)
    res.writeHead(answer.status, { ...(answer.contentType !== undefined ? { 'Content-Type': answer.contentType } : {}), 'Content-Length': answer.body.byteLength, 'Cache-Control': 'no-store' })
    res.end(answer.body)
  }
  const relayKeyFp = hostKeyFingerprint(encodePublicKey(createPublicKey(d.privateKey))) ?? ''
  /**
   * The caller of a request to this host itself (3b-5 §4.1, §4.3): proven on its pinned path, as for `/a2a/direct`, for
   * this host as the audience, over a GET with no body.
   */
  const callerOf = (req: IncomingMessage, path: string, at: number): PinnedVerdict | undefined => {
    const carried = carriedHeaders(req.rawHeaders)
    if (carried === undefined) return undefined
    const keyFp = carried['x-a2a-caller-keyfp'], sig2 = carried['x-a2a-caller-sig2'], sig3 = carried['x-a2a-caller-sig3'], bodySha256 = carried['x-a2a-body-sha256']
    return d.verifyClaim({
      caller: carried['x-a2a-caller'] ?? '', callerUrl: carried['x-a2a-caller-url'] ?? '', ts: Number(carried['x-a2a-caller-ts'] ?? ''),
      audience: carried['x-a2a-caller-aud'] ?? '', method: 'GET', path,
      ...(keyFp !== undefined ? { keyFp } : {}), ...(sig2 !== undefined ? { sig2 } : {}), ...(sig3 !== undefined ? { sig3 } : {}),
      ...(bodySha256 !== undefined ? { bodySha256 } : {}), rawBody: Buffer.alloc(0),
      audiences: d.audiences(), now: at,
    })
  }
  /**
   * 3b-5 §4.3, §8: the grant pairs this host relays with the caller at one end, each signed as an offer: the grant first,
   * the one back second. The caller proves itself on its own pinned path, as for `/a2a/direct`, for this host as the
   * audience. A pair is offered while both rows are in force here as the relay, within their periods, and name each other.
   * With none, the list is empty: the caller is paired with this host already.
   */
  /**
   * R's offer for `row` (§8): while `row` and the row it names back are both in force here as the relay, within their
   * periods, and name each other between the same two hosts, whose addresses and keys R holds.
   */
  const offerOf = (row: RelayGrant, rows: readonly RelayGrant[], peers: readonly PairedPeer[], at: number): RelayOffer | undefined => {
    const live = (one: RelayGrant | undefined): one is RelayGrant => one !== undefined && one.role === 'relay' && grants.stateOf(one) === 'active' && inPeriod(one, at)
    const back = rows.find(other => other.id === row.reverseId)
    if (!live(row) || !live(back) || back.reverseId !== row.id || back.sourcePairId !== row.targetPairId || back.targetPairId !== row.sourcePairId) return undefined
    const addressOfPair = (pairId: string | undefined): string | undefined => peers.find(peer => peer.id === pairId && peer.revokedAt === null)?.baseUrl
    const sourceUrl = addressOfPair(row.sourcePairId), targetUrl = addressOfPair(row.targetPairId)
    const sourceKeyFp = row.pinned[row.sourcePairId ?? '']?.keyFp, targetKeyFp = row.pinned[row.targetPairId ?? '']?.keyFp
    if (sourceUrl === undefined || targetUrl === undefined || sourceKeyFp === undefined || targetKeyFp === undefined) return undefined
    return signRelayOffer({ relayKeyFp, ts: String(at), grant: relayOfferGrant(row), reverse: relayOfferGrant(back), sourceKeyFp, sourceUrl, targetKeyFp, targetUrl }, d.privateKey)
  }
  const offers = (req: IncomingMessage, refuse: (why: RelayForwardRefusal) => void, reply: (status: number, value: Record<string, unknown>) => void): void => {
    const at = now()
    const verdict = callerOf(req, RELAY_OFFERS_PATH, at)
    if (verdict?.ok !== true) { refuse('claim'); return }
    const read = grants.list()
    // A book this host cannot read offers nothing, as an empty one does; the host's log tells the two apart (#1609 review).
    if (read === undefined) d.logger?.warn('[a2a] relay offers: the grants book cannot be read; none offered')
    const rows = read ?? []
    const peers = paired.list() ?? []
    const list: RelayOffer[] = []
    for (const row of rows) {
      if (row.sourcePairId !== verdict.pairId && row.targetPairId !== verdict.pairId) continue
      const offer = offerOf(row, rows, peers, at)
      if (offer !== undefined) list.push(offer)
    }
    d.logger?.info(`[a2a] relay offers to ${verdict.pairId}: ${String(list.length)}`)
    reply(200, { ok: true, offers: list })
  }
  /**
   * 3b-5 §4.1: the grant's target's card, which this host reads from the target pairing's address and hands back as it is.
   * Any face opens it: a card is public. The grant must be in force here as the relay, within its period, and the caller
   * its source. This host vouches for nothing: the caller checks the card's key against the invite or its own pin.
   */
  const card = async (req: IncomingMessage, grantId: string, refuse: (why: RelayForwardRefusal) => void, count: (why: RelayForwardRefusal) => void, reply: (status: number, value: Record<string, unknown>) => void): Promise<void> => {
    if (req.rawHeaders.some((name, i) => i % 2 === 0 && name.toLowerCase().startsWith('x-a2a-relay'))) { refuse('relayed'); return }
    const held = grants.lookup(grantId)
    if (held.state !== 'active' || held.grant.role !== 'relay') { refuse('grant'); return }
    const grant = held.grant
    const at = now()
    if (!inPeriod(grant, at)) { refuse('grant'); return }
    const target = paired.list()?.find(peer => peer.id === grant.targetPairId && peer.revokedAt === null)
    if (target === undefined) { refuse('grant'); return }
    const verdict = callerOf(req, `${RELAY_FORWARD_PATH}/${grant.id}/card`, at)
    if (verdict?.ok !== true || verdict.pairId !== grant.sourcePairId) { refuse('claim'); return }
    const read = await d.card(target.baseUrl)
    if (read === null || typeof read !== 'object') { count('unreachable'); reply(502, { ok: false, code: 'relay-unreachable' }); return }
    d.logger?.info(`[a2a] relayed card on ${grant.id} for ${verdict.pairId}`)
    reply(200, read as Record<string, unknown>)
  }
  d.ctx.effect(() => registerFace(webServer, {
    kind: 'prefix',
    path: RELAY_FORWARD_PATH,
    handler: async (req: IncomingMessage, res: ServerResponse) => {
      const reply = (status: number, value: Record<string, unknown>): void => {
        const payload = JSON.stringify(value)
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), 'Cache-Control': 'no-store' })
        res.end(payload)
      }
      const source = req.socket.remoteAddress ?? 'unknown'
      const entry = ENTRY.exec(pathOf(req.url ?? ''))
      const grantId = entry?.[1] ?? '-'
      const count = (why: RelayForwardRefusal): void => {
        d.counts.refused[why] = (d.counts.refused[why] ?? 0) + 1
        // A scan of `/a2a/relay…` is counted; its lines go to debug.
        // A request for offers names no grant: its line says what it was (#1609 review).
        const subject = pathOf(req.url ?? '') === RELAY_OFFERS_PATH ? 'relay offers request' : `relayed request on ${grantId}`
        const line = `[a2a] ${subject} from ${source} refused (${why})`
        if (why === 'path') d.logger?.debug?.(line)
        else d.logger?.warn(line)
      }
      // §3 items 2, 4, 5 and 6 answer alike: nothing tells a caller which grants and pairings this host holds.
      const refuse = (why: RelayForwardRefusal): void => { count(why); reply(404, { ok: false }) }
      // §3 item 1, before anything else: the rate per address.
      if (rateLimit.admit(source) !== undefined) { reply(429, { ok: false, code: 'rate-limited' }); return }
      // 3b-3b-ii-d: B's result for A goes its own way.
      if (req.method === 'POST' && entry !== null && entry[2] === 'result') { await forwardResult(req, res, grantId, source, reply); return }
      // 3b-5 §4.3: a host paired with this one asks for its offers.
      if (req.method === 'GET' && pathOf(req.url ?? '') === RELAY_OFFERS_PATH) { offers(req, refuse, reply); return }
      // 3b-5 §4.1: the grant's source reads the target's card through this host.
      if (req.method === 'GET' && entry !== null && entry[2] === 'card') { await card(req, grantId, refuse, count, reply); return }
      const face = entry === null ? undefined : FACES.get(entry[2] ?? '')
      if (req.method !== 'POST' || entry === null || face === undefined) { refuse('path'); return }
      // §3 item 3: the declared and the streamed size, as B's face caps them.
      if (Number(req.headers['content-length'] ?? 0) > face.cap) { reply(413, { ok: false, code: 'too-large' }); return }
      const body = await readBounded(req, face.cap)
      if (body === 'too-large') { reply(413, { ok: false, code: 'too-large' }); return }
      if (body === 'body') { reply(400, { ok: false, code: 'input' }); return }
      // §3 item 4: one hop (C-min §4.3 item 4, L3 A rule 1).
      if (req.rawHeaders.some((name, i) => i % 2 === 0 && name.toLowerCase().startsWith('x-a2a-relay'))) { refuse('relayed'); return }
      // §3 item 5: a grant this host's owner approved, in force, with this host as the relay, open to this face, now.
      // The grant pins both pairings, so `active` also says that A's and B's still stand as they were approved.
      const held = grants.lookup(grantId)
      if (held.state !== 'active' || held.grant.role !== 'relay' || !(held.grant.scope as readonly string[]).includes(entry[2] ?? '')) { refuse('grant'); return }
      const grant = held.grant
      const at = now()
      if (!inPeriod(grant, at)) { refuse('grant'); return }
      const target = paired.list()?.find(peer => peer.id === grant.targetPairId && peer.revokedAt === null)
      if (grant.targetPairId === undefined || target === undefined) { refuse('grant'); return }
      // 3b-5 §4.2: a proposal goes only under a grant pair, with R's offer for this grant for B to check.
      const offer = face.offer ? offerOf(grant, grants.list() ?? [], paired.list() ?? [], at) : undefined
      if (face.offer && offer === undefined) { refuse('grant'); return }
      // §3 item 6: A signed, under the key this host pinned for A, exactly the request B will receive.
      const query = (req.url ?? '').includes('?') ? (req.url ?? '').slice((req.url ?? '').indexOf('?')) : ''
      const url = addressOf(target, face.path, query)
      const carried = carriedHeaders(req.rawHeaders)
      if (carried === undefined) { refuse('claim'); return }
      const keyFp = carried['x-a2a-caller-keyfp'], sig2 = carried['x-a2a-caller-sig2'], sig3 = carried['x-a2a-caller-sig3'], bodySha256 = carried['x-a2a-body-sha256']
      const verdict = d.verifyClaim({
        caller: carried['x-a2a-caller'] ?? '', callerUrl: carried['x-a2a-caller-url'] ?? '', ts: Number(carried['x-a2a-caller-ts'] ?? ''),
        audience: carried['x-a2a-caller-aud'] ?? '', method: 'POST', path: pathOf(url),
        ...(keyFp !== undefined ? { keyFp } : {}), ...(sig2 !== undefined ? { sig2 } : {}), ...(sig3 !== undefined ? { sig3 } : {}),
        ...(bodySha256 !== undefined ? { bodySha256 } : {}), rawBody: body,
        audiences: [target.baseUrl, ...target.audiences], now: at,
      })
      if (!verdict.ok || verdict.pairId !== grant.sourcePairId) { refuse('claim'); return }
      // §3 item 7, L4 A, 3b-5 §2: B declares that it takes this face through a relay. A has proven itself by now, so it may hear why.
      if (!declares(await d.card(target.baseUrl), face.capability)) { count('capability'); reply(409, { ok: false, code: 'relay-capability-missing' }); return }
      // §3 item 8: the proof for this hop, over the request B will receive.
      const signed = signRelayHop({ relayKeyId: grant.targetPairId, grantId: grant.id, generation: grant.generation }, { method: 'POST', url, rawHeaders: req.rawHeaders }, d.privateKey, at)
      if (!signed.ok) { refuse('claim'); return }
      // §4: B's answer goes back as it came.
      const answer = await send({ url, headers: { ...carried, ...signed.headers, ...(offer !== undefined ? { [RELAY_GRANT_OFFER_HEADER]: relayOfferHeader(offer) } : {}) }, body })
      if (answer === 'unreachable') { count('unreachable'); reply(502, { ok: false, code: 'relay-unreachable' }); return }
      d.counts.forwarded += 1
      d.logger?.info(`[a2a] relayed request on ${grant.id} from ${source} forwarded (${String(answer.status)})`)
      res.writeHead(answer.status, { ...(answer.contentType !== undefined ? { 'Content-Type': answer.contentType } : {}), 'Content-Length': answer.body.byteLength, 'Cache-Control': 'no-store' })
      res.end(answer.body)
    },
  }), 'a2a relay forward face')
}
