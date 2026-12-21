/**
 * #1477 3b-3b (L1 A, L3 A): the relay's proof for one hop, and the receiving host's reading of it. A relay R forwards a
 * request from a host A to a host B as it received it, A's end-to-end headers and body unchanged, and adds five headers:
 * `X-A2A-Relay-Id` (the R–B pairing, which both hosts hold under the same id), `X-A2A-Relay-Grant` and `X-A2A-Relay-Gen`
 * (the relay grant and its generation), `X-A2A-Relay-Ts` and `X-A2A-Relay-Sig`. The signature is Ed25519 over a tagged
 * array, built the way OriginClaim builds its own (src/origin-claim.ts):
 * `JSON.stringify(["a2a-relay-hop/1", relayKeyId, audienceB, requestSha256, grantId, generation, ts])`, with the
 * generation and ts written as decimal strings (L1 A). `requestSha256` digests A's request the same way:
 * `JSON.stringify(["a2a-relay-request/1", audienceB, METHOD, path, bodySha256, [name, value], ...])`, one pair for each
 * `x-a2a-caller…` header by lower-case name, in name order. One proof names one relay, so a request carries one hop
 * (L3 A): the relay signs no request that already carries an `x-a2a-relay-…` header, and a request that carries a header
 * the digest or the proof reads twice, or a relay header the proof does not cover, is not read.
 * Spec and frozen vectors: docs/design/1477-relay-hop.md. This module only digests, signs, reads and verifies; the
 * relay's forwarding and the receiving host's checks against its grants and pairings come with the wiring.
 * @module @nelsonlongxiang/dsh-open-a2a-net/relay-hop
 */
import { sign as edSign, type KeyObject } from 'node:crypto'
import { ORIGIN_CLAIM_SKEW_MS, originBodySha256, originOf, pathOf, verifiesUnder } from './origin-claim.ts'
import { GRANT_ID, PAIR_ID } from './relay-grants.ts'

export const RELAY_HOP_TAG = 'a2a-relay-hop/1'
export const RELAY_REQUEST_TAG = 'a2a-relay-request/1'
export const RELAY_ID_HEADER = 'x-a2a-relay-id'
export const RELAY_GRANT_HEADER = 'x-a2a-relay-grant'
export const RELAY_GEN_HEADER = 'x-a2a-relay-gen'
export const RELAY_TS_HEADER = 'x-a2a-relay-ts'
export const RELAY_SIG_HEADER = 'x-a2a-relay-sig'
const RELAY_HEADERS: ReadonlySet<string> = new Set([RELAY_ID_HEADER, RELAY_GRANT_HEADER, RELAY_GEN_HEADER, RELAY_TS_HEADER, RELAY_SIG_HEADER])
/** No dash, as `x-a2a-caller`: a bare `X-A2A-Relay` is a relay header too, and L3 A rule 3 refuses every one the proof does not cover. */
const RELAY_PREFIX = 'x-a2a-relay'
const CALLER_PREFIX = 'x-a2a-caller'
const BODY_HEADER = 'x-a2a-body-sha256'
const AUD_HEADER = 'x-a2a-caller-aud'
/** A whole number from 1 to 2^53 − 1 in decimal, without leading zeros. */
const DECIMAL_RE = /^[1-9][0-9]{0,15}$/
const SIG_RE = /^[A-Za-z0-9+/]{86}==$/

/** A request as the relay forwards it and the receiving host receives it. */
export interface RelayRequest {
  readonly method: string
  /** The request URL or path; the query is not read. */
  readonly url: string
  /** The headers as received, name and value in turn (`IncomingMessage.rawHeaders`). */
  readonly rawHeaders: readonly string[]
}

/** What the relay's signature covers. */
export interface RelayHopFields {
  readonly relayKeyId: string
  readonly audience: string
  readonly requestSha256: string
  readonly grantId: string
  readonly generation: string
  readonly ts: string
}

/** Why a request has no hop to read: it carries no relay header at all (`none`), or its headers break a rule (`input`). */
export type RelayHopRefusal = 'none' | 'input'

const decimal = (text: string): boolean => DECIMAL_RE.test(text) && Number.isSafeInteger(Number(text))

/** The request carries an `x-a2a-relay…` header: it came through a relay, or says it did. */
export const carriesRelayHeader = (rawHeaders: readonly string[]): boolean =>
  rawHeaders.some((text, i) => i % 2 === 0 && text.toLowerCase().startsWith(RELAY_PREFIX))

/**
 * The headers this module reads, once each: every `x-a2a-caller…` and `x-a2a-relay…` header, and `x-a2a-body-sha256`.
 * @param rawHeaders the headers as received, name and value in turn
 * @returns their values by lower-case name, or undefined when one of them comes twice
 */
function headersOf(rawHeaders: readonly string[]): ReadonlyMap<string, string> | undefined {
  const read = new Map<string, string>()
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const name = (rawHeaders[i] ?? '').toLowerCase()
    if (!name.startsWith(CALLER_PREFIX) && !name.startsWith(RELAY_PREFIX) && name !== BODY_HEADER) continue
    if (read.has(name)) return undefined
    read.set(name, rawHeaders[i + 1] ?? '')
  }
  return read
}

/**
 * The audience and the exact text `requestSha256` digests.
 * @param request the request
 * @param headers what `headersOf` read from it
 * @returns undefined when the request names no audience or has no path
 */
function requestOf(request: RelayRequest, headers: ReadonlyMap<string, string>): { readonly audience: string; readonly canonical: string } | undefined {
  const audience = originOf(headers.get(AUD_HEADER) ?? '')
  const path = pathOf(request.url)
  if (audience === '' || path === '' || request.method === '') return undefined
  const pairs = [...headers].filter(([name]) => name.startsWith(CALLER_PREFIX)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return { audience, canonical: JSON.stringify([RELAY_REQUEST_TAG, audience, request.method.toUpperCase(), path, headers.get(BODY_HEADER) ?? '', ...pairs]) }
}

/**
 * The exact text `requestSha256` digests.
 * @param request the request
 * @returns the text, or undefined when a header comes twice, or the request names no audience or has no path
 */
export function relayRequestCanonical(request: RelayRequest): string | undefined {
  const headers = headersOf(request.rawHeaders)
  return headers === undefined ? undefined : requestOf(request, headers)?.canonical
}

/**
 * The exact text the relay's signature is over.
 * @param f the signed fields
 */
export function relayHopCanonical(f: RelayHopFields): string {
  return JSON.stringify([RELAY_HOP_TAG, f.relayKeyId, f.audience, f.requestSha256, f.grantId, f.generation, f.ts])
}

/**
 * The relay signs the hop for a request it forwards to the receiving host as it received it.
 * @param hop the id of the relay's pairing with the receiving host, and the grant it relays under with its generation
 * @param request the request as the relay received it
 * @param privateKey the relay's Ed25519 key
 * @param now the signing time in epoch milliseconds
 * @returns the five headers to add; `input` when the request already carries a relay header (L3 A rule 1), carries a
 *   header twice, names no audience or has no path, or when the hop is malformed
 */
export function signRelayHop(hop: { readonly relayKeyId: string; readonly grantId: string; readonly generation: number }, request: RelayRequest, privateKey: KeyObject, now: number = Date.now()): { readonly ok: true; readonly headers: Readonly<Record<string, string>> } | { readonly ok: false; readonly reason: 'input' } {
  if (carriesRelayHeader(request.rawHeaders)) return { ok: false, reason: 'input' }
  const headers = headersOf(request.rawHeaders)
  const read = headers === undefined ? undefined : requestOf(request, headers)
  if (read === undefined || !PAIR_ID.test(hop.relayKeyId) || !GRANT_ID.test(hop.grantId) || !Number.isSafeInteger(hop.generation) || hop.generation < 1 || !Number.isSafeInteger(now) || now <= 0) return { ok: false, reason: 'input' }
  const fields: RelayHopFields = { relayKeyId: hop.relayKeyId, audience: read.audience, requestSha256: originBodySha256(read.canonical), grantId: hop.grantId, generation: String(hop.generation), ts: String(now) }
  const signature = edSign(undefined, Buffer.from(relayHopCanonical(fields), 'utf8'), privateKey).toString('base64')
  return { ok: true, headers: { [RELAY_ID_HEADER]: fields.relayKeyId, [RELAY_GRANT_HEADER]: fields.grantId, [RELAY_GEN_HEADER]: fields.generation, [RELAY_TS_HEADER]: fields.ts, [RELAY_SIG_HEADER]: signature } }
}

/**
 * The receiving host reads the hop a request carries.
 * @param request the request as received
 * @returns the signed fields and the signature; `none` when the request carries no relay header at all; `input` when a
 *   header the digest or the proof reads comes twice, a relay header is not one of the five, one of the five is missing
 *   or malformed, or the request names no audience or has no path
 */
export function readRelayHop(request: RelayRequest): { readonly ok: true; readonly fields: RelayHopFields; readonly signature: string } | { readonly ok: false; readonly reason: RelayHopRefusal } {
  if (!carriesRelayHeader(request.rawHeaders)) return { ok: false, reason: 'none' }
  const headers = headersOf(request.rawHeaders)
  if (headers === undefined) return { ok: false, reason: 'input' }
  // L3 A rule 3: a relay header the proof does not cover. One of the five missing reads as '' and fails its format below.
  if ([...headers.keys()].some(name => name.startsWith(RELAY_PREFIX) && !RELAY_HEADERS.has(name))) return { ok: false, reason: 'input' }
  const value = (name: string): string => headers.get(name) ?? ''
  const relayKeyId = value(RELAY_ID_HEADER)
  const grantId = value(RELAY_GRANT_HEADER)
  const generation = value(RELAY_GEN_HEADER)
  const ts = value(RELAY_TS_HEADER)
  const signature = value(RELAY_SIG_HEADER)
  if (!PAIR_ID.test(relayKeyId) || !GRANT_ID.test(grantId) || !decimal(generation) || !decimal(ts) || !SIG_RE.test(signature)) return { ok: false, reason: 'input' }
  const read = requestOf(request, headers)
  if (read === undefined) return { ok: false, reason: 'input' }
  return { ok: true, fields: { relayKeyId, audience: read.audience, requestSha256: originBodySha256(read.canonical), grantId, generation, ts }, signature }
}

/**
 * Whether the relay signed this hop under its pinned key, within the OriginClaim time window.
 * @param fields what `readRelayHop` read
 * @param signature the request's signature
 * @param publicKey the key pinned for the receiving host's pairing with the relay (base64 SPKI DER)
 * @param now the time to hold `ts` against, in epoch milliseconds
 * @returns `ok`; `stale` when ts is more than five minutes from now, or either is not a number; `bad-sig` when the
 *   signature does not verify
 */
export function verifyRelayHop(fields: RelayHopFields, signature: string, publicKey: string, now: number = Date.now()): 'ok' | 'stale' | 'bad-sig' {
  // Written as "not within", so a time that is not a number (`now` or `ts`) is outside the window (#1584 review 应改 1).
  if (!(Math.abs(now - Number(fields.ts)) <= ORIGIN_CLAIM_SKEW_MS)) return 'stale'
  return verifiesUnder(publicKey, relayHopCanonical(fields), signature) ? 'ok' : 'bad-sig'
}
