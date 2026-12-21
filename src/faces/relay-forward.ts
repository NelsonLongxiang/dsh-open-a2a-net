/**
 * #1477 3b-3b-ii-a: the relay R's `POST /a2a/relay/<grantId>/direct` (docs/design/1477-relay-forward.md). A host A that
 * cannot reach B hands R the request it would send B straight. R takes it only under a grant its owner approved for this
 * A and this B, and only when A signed exactly the request B will receive: the same method, path and body, for B's
 * audience, under the key R pinned for A. R then adds its proof for the one hop, sends the request to B's `/a2a/direct`
 * and hands B's answer back. R vouches for nothing to B: B checks A's signature under its own pinned key (C-min §4.3
 * item 1). Every refusal about R's records or A's identity is the same opaque 404, after the rate per address, so a
 * caller cannot learn which grants or pairings R holds (item 3).
 * @module @nelsonlongxiang/dsh-open-a2a-net/faces/relay-forward
 */
import type { KeyObject } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type WebServer from '@deepseek-ai/dsh-host-webserver'
import { originOf, pathOf } from '../origin-claim.ts'
import { PairRateLimit } from '../pair-intake.ts'
import { PairedPeers, type PairedPeer } from '../paired-peers.ts'
import type { PinnedVerdict, PinnedVerifyInput } from '../pinned-verify.ts'
import { RelayGrants } from '../relay-grants.ts'
import { signRelayHop } from '../relay-hop.ts'
import { RELAY_RESULT_AUD_HEADER, RELAY_RESULT_MAX_BYTES, RELAY_RESULT_PATH, RELAY_RESULT_SIG_HEADER, RELAY_RESULT_TS_HEADER, readRelayResult, verifyRelayResult } from '../relay-result.ts'
import { MAX_ROUTE_BODY_BYTES } from '../transport-caps.ts'
import { pairingIn } from './relay-grant.ts'
import { readBounded } from './relay-result.ts'
import { registerFace } from './route-policy.ts'

/** The mount: `/a2a/relay/<grantId>/<face>`. */
export const RELAY_FORWARD_PATH = '/a2a/relay'
/** Requests taken in per sliding minute: from one address, and in all (as `/a2a/relay-result`). */
export const RELAY_FORWARD_RATE = { perSource: 60, total: 240 } as const
/** The time B has to answer: the budget a direct send has (`src/a2a-client.ts`). */
export const RELAY_FORWARD_TIMEOUT_MS = 15_000
/** The largest answer from B handed back to A: the cap a direct request has. */
export const RELAY_FORWARD_MAX_ANSWER_BYTES = MAX_ROUTE_BODY_BYTES

/** The faces a grant's scope opens on B, by the last segment of the entry. */
const FACE_OF: Readonly<Record<string, string>> = { direct: '/a2a/direct' }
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
  /** B's card, from the cache or fetched; undefined when it cannot be had. */
  readonly card: (baseUrl: string) => Promise<unknown>
  /** This host's node key: R signs the hop with it. */
  readonly privateKey: KeyObject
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

/** B's card declares that B checks a relay's proof (L4 A). */
export const declaresRelayHop = (card: unknown): boolean =>
  typeof card === 'object' && card !== null && (card as { capabilities?: { relayHop?: unknown } }).capabilities?.relayHop === true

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

/**
 * Register `POST /a2a/relay/<grantId>/<face>`, and `POST /a2a/relay/<grantId>/result` for B's result for A (3b-3b-ii-d).
 * @param webServer the host's web server
 * @param d the context, the two books' paths, the host's pinned verifier, B's card, the node key, the sender and the counts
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
    if (!(Date.parse(grant.notBefore) <= at && at <= Date.parse(grant.expiresAt))) { refuse('grant'); return }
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
        const line = `[a2a] relayed request on ${grantId} from ${source} refused (${why})`
        if (why === 'path') d.logger?.debug?.(line)
        else d.logger?.warn(line)
      }
      // §3 items 2, 4, 5 and 6 answer alike: nothing tells a caller which grants and pairings this host holds.
      const refuse = (why: RelayForwardRefusal): void => { count(why); reply(404, { ok: false }) }
      // §3 item 1, before anything else: the rate per address.
      if (rateLimit.admit(source) !== undefined) { reply(429, { ok: false, code: 'rate-limited' }); return }
      // 3b-3b-ii-d: B's result for A goes its own way.
      if (req.method === 'POST' && entry !== null && entry[2] === 'result') { await forwardResult(req, res, grantId, source, reply); return }
      const face = entry === null ? undefined : FACE_OF[entry[2] ?? '']
      if (req.method !== 'POST' || entry === null || face === undefined) { refuse('path'); return }
      // §3 item 3: the declared and the streamed size, as `/a2a/direct` caps them.
      if (Number(req.headers['content-length'] ?? 0) > MAX_ROUTE_BODY_BYTES) { reply(413, { ok: false, code: 'too-large' }); return }
      const body = await readBounded(req, MAX_ROUTE_BODY_BYTES)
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
      if (!(Date.parse(grant.notBefore) <= at && at <= Date.parse(grant.expiresAt))) { refuse('grant'); return }
      const target = paired.list()?.find(peer => peer.id === grant.targetPairId && peer.revokedAt === null)
      if (grant.targetPairId === undefined || target === undefined) { refuse('grant'); return }
      // §3 item 6: A signed, under the key this host pinned for A, exactly the request B will receive.
      const query = (req.url ?? '').includes('?') ? (req.url ?? '').slice((req.url ?? '').indexOf('?')) : ''
      const url = addressOf(target, face, query)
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
      // §3 item 7, L4 A: B declares that it checks a relay's proof. A has proven itself by now, so it may hear why.
      if (!declaresRelayHop(await d.card(target.baseUrl))) { count('capability'); reply(409, { ok: false, code: 'relay-capability-missing' }); return }
      // §3 item 8: the proof for this hop, over the request B will receive.
      const signed = signRelayHop({ relayKeyId: grant.targetPairId, grantId: grant.id, generation: grant.generation }, { method: 'POST', url, rawHeaders: req.rawHeaders }, d.privateKey, at)
      if (!signed.ok) { refuse('claim'); return }
      // §4: B's answer goes back as it came.
      const answer = await send({ url, headers: { ...carried, ...signed.headers }, body })
      if (answer === 'unreachable') { count('unreachable'); reply(502, { ok: false, code: 'relay-unreachable' }); return }
      d.counts.forwarded += 1
      d.logger?.info(`[a2a] relayed request on ${grant.id} from ${source} forwarded (${String(answer.status)})`)
      res.writeHead(answer.status, { ...(answer.contentType !== undefined ? { 'Content-Type': answer.contentType } : {}), 'Content-Length': answer.body.byteLength, 'Cache-Control': 'no-store' })
      res.end(answer.body)
    },
  }), 'a2a relay forward face')
}
