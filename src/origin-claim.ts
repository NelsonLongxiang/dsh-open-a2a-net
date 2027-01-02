/**
 * OriginClaim envelope (gh#9+gh#10, docs/protocol/delivery-origin-auth.md):
 * the signer every outbound peer request stamps and the verifier every peer
 * face (card, /a2a/direct, /a2a/log, /a2a/canvas-op, /a2a/canvas-changed)
 * runs.
 *
 * Three canonical forms share the base caller headers
 * (X-A2A-Caller / -Url / -Ts):
 *   · bound (v2, §2.1): JSON.stringify([tag, caller, callerUrl, ts,
 *     audience, METHOD, path]) in X-A2A-Caller-Sig2, the audience origin in
 *     X-A2A-Caller-Aud. The verifier requires the audience to be one of its
 *     own origins and signs-over its own method and path, so an envelope is
 *     good at exactly the host and route it was made for.
 *   · unbound (v1, legacy): JSON.stringify([caller, callerUrl, ts]) in
 *     X-A2A-Caller-Sig. Emitted and accepted only while the unbound window
 *     is open (originClaimUnboundWindow); accepted ones are counted.
 * A present Sig3 requires the exact raw body and v3 signature, with no downgrade.
 * Without Sig3, once the window closes a present Sig2 is the only thing verified. While
 * it is open, a Sig2 that misses (audience or signature) falls back to the
 * Sig the envelope also carries — no more than stripping Sig2 would give —
 * and the miss is counted, so a peer dialled by an unlisted name keeps
 * working through the rollout and shows on the gauge.
 */
import { createHash, createPublicKey, sign as edSign, verify as edVerify, type KeyObject } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { TLSSocket } from 'node:tls'
import { verifyCard } from './card.ts'
import type { A2aFetch } from './a2a-client.ts'
import type { CardCacheEntry } from './runtime.ts'
import type { A2aPeerCard } from './types.ts'

/** ts skew tolerance (protocol constant, §7). */
export const ORIGIN_CLAIM_SKEW_MS = 5 * 60_000
/** Local verification work budget, including response body reads. */
export const ORIGIN_CLAIM_VERIFY_MS = 5_000
/** Domain tag of the bound form: a v1 signature can never verify as v2. */
export const ORIGIN_CLAIM_BOUND_TAG = 'a2a-origin-claim/2'
export const ORIGIN_CLAIM_BODY_TAG = 'a2a-origin-claim/3'

/** Digest the exact UTF-8 string/bytes passed to transport, never reserialized JSON. */
export const originBodySha256 = (body: string | Uint8Array): string => createHash('sha256').update(body).digest('base64url')

/** Where an outbound request goes: the bound form signs both. */
export interface OriginClaimTarget {
  readonly url: string
  readonly method: string
  readonly body?: string | Uint8Array
}

export type OriginClaimRefusal = 'absent' | 'bad-caller-shape' | 'bad-ts' | 'no-card' | 'bad-sig' | 'not-derivable' | 'wrong-audience' | 'unbound-closed' | 'body-mismatch' | 'verification-timeout'
  /** #1477 C-min: the pinned-key path's own refusals (src/pinned-verify.ts). */
  | 'paired-store-unreadable' | 'paired-revoked' | 'paired-ambiguous' | 'paired-unreviewed' | 'paired-url-not-allowed' | 'paired-bad-sig' | 'paired-sig-version' | 'paired-key-conflict'
  /** #1477 3b-3b: a request through a relay that this host does not take; why stays in this host's log and counters. */
  | 'relay-hop'

/**
 * What a host that is not known here is told. Those who sent (a session's tool, the page, `a2a-net route`) read this sentence and
 * nothing beside it, so it says which host is meant and who can do what.
 */
export const unknownHostText = (caller: string, callerUrl: string): string =>
  `"${caller}" is signed by the host at ${callerUrl.slice(0, 256)}, which the receiving host does not know. Sending again changes nothing: the owner of the receiving host has to list that address in its \`peers\`, or to pair the two hosts`

/**
 * Shared actionable next step when OriginClaim verification fails because the unbound window
 * is closed (`unbound-closed`) or the signed audience is not listed on this host (`wrong-audience`).
 * Returns `undefined` for other reasons so each face keeps its own default guidance.
 */
export function originClaimRefusalNext(reason?: string): string | undefined {
  if (reason === 'unbound-closed') return 'upgrade the caller to a version that sends audience-bound signatures (X-A2A-Caller-Aud, -Sig2/-Sig3), or set originClaimUnboundWindow: true on the receiving host'
  if (reason === 'wrong-audience') return 'dial an address this host lists as its card URL, or add the dialled origin to originClaimAudiences on the receiving host'
  return undefined
}

/** Only the canonical origin root can claim that origin's identity. */
export function isRootOriginUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.username === '' && url.password === '' && url.pathname === '/' && url.search === '' && url.hash === ''
  } catch { return false }
}
/**
 * #189 follow-up: whether a path-prefixed claim URL is EXACTLY a peer URL the operator seeded (a
 * mounted card endpoint, delivery-origin-auth §"挂载卡片端点"): same origin and same path (trailing
 * slashes ignored), neither carrying userinfo, query or fragment. A different path under the same
 * origin is a different publisher and never matches.
 */
export function sameMountedUrl(seeded: string, claimUrl: string): boolean {
  try {
    const a = new URL(seeded)
    const b = new URL(claimUrl)
    const clean = (u: URL): boolean => (u.protocol === 'http:' || u.protocol === 'https:') && u.username === '' && u.password === '' && u.search === '' && u.hash === ''
    const path = (u: URL): string => u.pathname.replace(/\/+$/, '')
    return clean(a) && clean(b) && a.origin === b.origin && path(a) !== '' && path(a) === path(b)
  } catch { return false }
}
export type OriginClaimVerdict =
  | { ok: true; caller: string; callerUrl: string; card: A2aPeerCard; bound: boolean; cli?: true; bodyBound?: true; /** #1477 C-min: verified under the pinned key, no card fetched. */ verifiedVia?: 'paired-pin'; /** #1477 3b-3b: with `verifiedVia`, the pairing whose key that was. */ pairId?: string; /** #1477 3b-3b: it came through a relay, under this grant. */ relay?: { readonly grantId: string; readonly relayPairId: string } }
  | { ok: false; reason: OriginClaimRefusal }

/** The unbound (v1) canonical form. */
export function unboundCanonical(caller: string, callerUrl: string, ts: number): string {
  return JSON.stringify([caller, callerUrl, ts])
}

/** The bound (v2) canonical form; method upper-cased, path without query. */
export function boundCanonical(caller: string, callerUrl: string, ts: number, audience: string, method: string, path: string): string {
  return JSON.stringify([ORIGIN_CLAIM_BOUND_TAG, caller, callerUrl, ts, audience, method.toUpperCase(), path])
}

/** The body-bound v3 form is domain-separated from v1/v2, with the digest appended. */
export function bodyBoundCanonical(caller: string, callerUrl: string, ts: number, audience: string, method: string, path: string, bodySha256: string): string {
  return JSON.stringify([ORIGIN_CLAIM_BODY_TAG, caller, callerUrl, ts, audience, method.toUpperCase(), path, bodySha256])
}

/** An origin in URL's normal form, or '' when the text is not an http(s) URL. */
export function originOf(url: string): string {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : ''
  } catch {
    return ''
  }
}

/** The path a request names, without its query (the bound form signs this). */
export function pathOf(url: string): string {
  try {
    return new URL(url, 'http://x').pathname
  } catch {
    return ''
  }
}

/**
 * The sender's half of #1214, pinned from the live finding: the receiver verifies our envelope
 * with the public key of the card it fetches at `callerUrl`. When that card belongs to another
 * node (two nodes on one IP, both on the default team), every push is refused as `bad-sig` and
 * the receiver's `card.team === caller` rule cannot see it — both cards carry the same team.
 * The only thing the sender can know is what its own callerUrl actually serves, so the refusal
 * names the other node's session and the address, and says which rule it is that fails.
 */
export function originClaimForeignCard(callerUrl: string, servedSession: string): string {
  return `origin claim: the card served at ${callerUrl} is not this host's (its session is "${servedSession}"): the receiver verifies our envelope with that card's key and refuses every push as bad-sig (#1214)`
}

/**
 * Sign one envelope for `target`. The bound form is always present; the
 * unbound one only while `unbound` (the window) is open, so an upgraded
 * host stops signing the unbound form the moment it closes.
 */
export function signOriginClaim(target: OriginClaimTarget, signer: {
  readonly caller: string
  readonly callerUrl: string
  readonly privateKey: KeyObject
  readonly unbound: boolean
  readonly now: number
}): Record<string, string> {
  const { caller, callerUrl, privateKey, now: ts } = signer
  // #64 prerequisite: refuse here, with a code, what fetch would refuse later with a bare ByteString error. ASCII teams outside
  // ^[a-z0-9-]+$ still sign as before (#312 compatibility boundary: warn, never tighten); only unsendable ones stop.
  if (!headerSafeCaller.test(caller)) throw Object.assign(new Error(`${ORIGIN_CLAIM_CALLER_NOT_ASCII}: the host team cannot be carried in the X-A2A-Caller header; use ^[a-z0-9-]+$`), { code: ORIGIN_CLAIM_CALLER_NOT_ASCII })
  const sign = (text: string): string => edSign(undefined, Buffer.from(text, 'utf8'), privateKey).toString('base64')
  const headers: Record<string, string> = {
    'X-A2A-Caller': caller,
    'X-A2A-Caller-Url': callerUrl,
    'X-A2A-Caller-Ts': String(ts),
  }
  const audience = originOf(target.url)
  if (audience !== '') {
    headers['X-A2A-Caller-Aud'] = audience
    headers['X-A2A-Caller-Sig2'] = sign(boundCanonical(caller, callerUrl, ts, audience, target.method, pathOf(target.url)))
    if (target.body !== undefined) {
      const digest = originBodySha256(target.body)
      headers['X-A2A-Body-Sha256'] = digest
      headers['X-A2A-Caller-Sig3'] = sign(bodyBoundCanonical(caller, callerUrl, ts, audience, target.method, pathOf(target.url), digest))
    }
  }
  if (signer.unbound) headers['X-A2A-Caller-Sig'] = sign(unboundCanonical(caller, callerUrl, ts))
  return headers
}

/** IPv4-mapped and bare IPv6 socket addresses in URL host form. */
function hostForm(address: string): string {
  const plain = address.startsWith('::ffff:') ? address.slice(7) : address
  return plain.includes(':') ? `[${plain}]` : plain
}

/**
 * The origins this host answers to for one request: the configured ones
 * (own card URL, operator aliases) plus the address the request actually
 * arrived on — the socket's LOCAL end, which a sender cannot choose (unlike
 * the Host header). A loopback arrival answers to all its loopback
 * spellings — unless `loopbackArrival` is off (originClaimUrl declares a
 * tunnel or proxy, whose requests all arrive on loopback), and then only
 * when a configured origin is loopback at that port.
 */
export function requestAudiences(req: IncomingMessage, configured: readonly string[], loopbackArrival = true): Set<string> {
  const out = new Set<string>()
  for (const url of configured) {
    const origin = originOf(url)
    if (origin !== '') out.add(origin)
  }
  const socket = req.socket as (TLSSocket & { encrypted?: boolean }) | undefined
  const local = socket?.localAddress
  const port = socket?.localPort
  if (local !== undefined && port !== undefined) {
    const scheme = socket?.encrypted === true ? 'https' : 'http'
    const host = hostForm(local)
    const loopback = host === '[::1]' || /^127\./.test(host)
    const spellings = [host, '127.0.0.1', 'localhost', '[::1]'].map(name => originOf(`${scheme}://${name}:${String(port)}`))
    const names = loopback ? (loopbackArrival || spellings.some(origin => out.has(origin)) ? spellings : []) : [spellings[0]!]
    for (const origin of names) if (origin !== '') out.add(origin)
  }
  return out
}

export const originClaimCallerShape = /^[a-z0-9-]+$/i
/** #64 prerequisite: the code a host team that cannot be carried in an HTTP header is refused with when signing. */
export const ORIGIN_CLAIM_CALLER_NOT_ASCII = 'ORIGIN_CLAIM_CALLER_NOT_ASCII'
/** Printable ASCII only: anything else cannot travel in the X-A2A-Caller header (fetch throws a bare ByteString TypeError). */
const headerSafeCaller = /^[\x20-\x7e]+$/
/** #312: explain unsupported host zone configuration without changing startup or signature policy. */
export function originClaimTeamWarning(team: string): string | undefined {
  if (originClaimCallerShape.test(team)) return undefined
  if (!headerSafeCaller.test(team)) return `a2a: configured host team is not printable ASCII (${ORIGIN_CLAIM_CALLER_NOT_ASCII}); every signed peer request will be refused before it is sent. Use ^[a-z0-9-]+$ for team and keep a display name elsewhere (e.g. seatName).`
  return 'a2a: configured host team contains invalid characters; OriginClaim cannot produce a verifiable host identity. Use ^[a-z0-9-]+$ (no slash).'
}

/**
 * gh#133: a CLI identity deposited on the verifying host — the full handle,
 * the bare name it signs as, and its deposited card (undefined when the
 * deposit no longer verifies).
 */
export interface CliDepositCard {
  readonly handle: string
  readonly name: string
  readonly card: A2aPeerCard | undefined
}

/**
 * Verify one request's envelope. Cheap refusals (shape, ts, audience,
 * closed window) answer before any card fetch; the card is then read from
 * the shared cache or fetched PLAIN from the caller's well-known URL.
 */
export async function verifyOriginClaim(req: IncomingMessage, d: {
  readonly cardCache: Map<string, CardCacheEntry>
  readonly fetch: A2aFetch
  /** This host's configured origins (own card URL, operator aliases). */
  readonly audiences: readonly string[]
  /** The unbound window: accept a Sig-only (v1) envelope. */
  readonly unboundOpen: boolean
  /** Count one accepted unbound envelope (the drain gauge). */
  readonly onUnbound: () => void
  /** Count one bound form that missed and fell back to the unbound one. */
  readonly onBoundMiss?: (miss: { readonly caller: string; readonly audience: string }) => void
  /** A loopback arrival is an audience of its own (default); off when originClaimUrl declares a tunnel or proxy. */
  readonly loopbackArrival?: boolean
  readonly now: number
  /** Internal deterministic test seam; production uses ORIGIN_CLAIM_VERIFY_MS. */
  readonly timeoutMs?: number
  /** Request admission requires a current card read, not a discovery cache assertion. */
  readonly freshCard?: boolean
  /** Exact received bytes, supplied by the bounded body reader. Missing bytes cannot verify Sig3. */
  readonly rawBody?: Uint8Array
  /** On the faces that admit CLI identities: the deposit a claim URL names. */
  readonly cliDeposit?: (callerUrl: string) => CliDepositCard | undefined
}): Promise<OriginClaimVerdict> {
  const header = (name: string): string => String(req.headers[name] ?? '')
  const caller = header('x-a2a-caller')
  const callerUrl = header('x-a2a-caller-url')
  const ts = Number(header('x-a2a-caller-ts'))
  const unboundSig = header('x-a2a-caller-sig')
  const boundSig = header('x-a2a-caller-sig2')
  const audience = header('x-a2a-caller-aud')
  const hasBodySig = req.headers['x-a2a-caller-sig3'] !== undefined
  const bodySig = header('x-a2a-caller-sig3')
  const digest = header('x-a2a-body-sha256')
  // Presence, even malformed/empty, opts into v3. It must never become absent/legacy or fall back to Sig2/v1.
  if (hasBodySig && (!bodySig || !/^[A-Za-z0-9_-]{43}$/.test(digest) || d.rawBody === undefined || originBodySha256(d.rawBody) !== digest)) return { ok: false, reason: 'body-mismatch' }
  const present=Object.keys(req.headers).some(name=>name.startsWith('x-a2a-caller')||name==='x-a2a-body-sha256')
  if (caller === '' || callerUrl === '' || !Number.isFinite(ts) || ts <= 0 || (unboundSig === '' && boundSig === '' && !hasBodySig)) return { ok: false, reason: present ? 'bad-sig' : 'absent' }
  if (!originClaimCallerShape.test(caller)) return { ok: false, reason: 'bad-caller-shape' }
  if (Math.abs(d.now - ts) > ORIGIN_CLAIM_SKEW_MS) return { ok: false, reason: 'bad-ts' }
  const hasBound = boundSig !== '' || hasBodySig
  const audienceOk = hasBound && requestAudiences(req, d.audiences, d.loopbackArrival ?? true).has(originOf(audience))
  const fallback = !hasBodySig && d.unboundOpen && unboundSig !== ''
  if (hasBound && !audienceOk && !fallback) return { ok: false, reason: 'wrong-audience' }
  if (!hasBound && !d.unboundOpen) return { ok: false, reason: 'unbound-closed' }
  const verifies = (card: A2aPeerCard, canonical: string, signature: string): boolean => verifiesUnder(card.publicKey, canonical, signature)
  // Only a successful bound signature is origin proof. A v1/fallback
  // signature is accepted for migration compatibility but remains unbound.
  let bound = false
  const signedBy = (card: A2aPeerCard): boolean => {
    if (hasBodySig) {
      bound = audienceOk && verifies(card, bodyBoundCanonical(caller, callerUrl, ts, audience, req.method ?? '', pathOf(req.url ?? ''), digest), bodySig)
      return bound
    }
    bound = audienceOk && verifies(card, boundCanonical(caller, callerUrl, ts, audience, req.method ?? '', pathOf(req.url ?? '')), boundSig)
    return bound || (fallback && verifies(card, unboundCanonical(caller, callerUrl, ts), unboundSig))
  }
  const accepted = (): void => {
    if (bound) return
    d.onUnbound()
    if (hasBound) d.onBoundMiss?.({ caller, audience: originOf(audience) })
  }
  // gh#133: a CLI identity deposited HERE, decided from the deposit table
  // before any fetch (the CLI may reach its home through a proxy the host
  // cannot dial back). Same forms, audience and window as a zone claim.
  const cli = d.cliDeposit?.(callerUrl)
  if (cli !== undefined) {
    if (cli.card === undefined) return { ok: false, reason: 'no-card' }
    if (!signedBy(cli.card)) return { ok: false, reason: 'bad-sig' }
    if (cli.name !== caller) return { ok: false, reason: 'not-derivable' }
    accepted()
    return { ok: true, caller: cli.handle, callerUrl, card: cli.card, bound, cli: true, ...(bound && hasBodySig ? { bodyBound: true as const } : {}) }
  }
  // Fetch the caller's card PLAIN (REVIEW M2 third-round ruling: the
  // envelope names a BARE ZONE, and derivation is the exact match
  // card.team === caller below — both ride the minimal card's signed core,
  // so a single envelope-less fetch suffices and never recurses). A warm
  // cache may be used by non-admission consumers; admission always requests a fresh read.
  let card: A2aPeerCard | undefined = d.freshCard ? undefined : d.cardCache.get(callerUrl)?.card
  if (card === undefined) {
    try {
      // callerUrl is the caller's BASE URL — the card lives under it.
      const cardBase = new URL(callerUrl)
      cardBase.username = ''
      cardBase.password = ''
      cardBase.pathname = `${cardBase.pathname.replace(/\/+$/, '')}/.well-known/agent-card.json`
      cardBase.search = ''
      cardBase.hash = ''
      const cardUrl = cardBase.toString()
      const controller=new AbortController()
      const ms=d.timeoutMs??ORIGIN_CLAIM_VERIFY_MS,deadline=Date.now()+ms
      let timer:ReturnType<typeof setTimeout>|undefined
      try {
        const expired=new Promise<never>((_resolve,reject)=>{timer=setTimeout(()=>{controller.abort();reject(new Error('verification-timeout'))},ms)})
        const verdict=await Promise.race([(async()=>{
          const response=await d.fetch(cardUrl,{method:'GET',headers:{},redirect:'manual',signal:controller.signal})
          if(response.status>=300&&response.status<400)return undefined
          if(!response.ok)throw Error('card-read-failed')
          const bytes=await response.text()
          if(Date.now()>=deadline)throw Error('verification-timeout')
          return verifyCard(JSON.parse(bytes),Date.now())
        })(),expired])
        if(verdict===undefined)return {ok:false,reason:'not-derivable'}
        if(verdict.ok)card=verdict.card
      } catch(error) {
        if(controller.signal.aborted||Date.now()>=deadline||(error instanceof Error&&error.message==='verification-timeout'))return {ok:false,reason:'verification-timeout'}
        throw error
      } finally {if(timer!==undefined)clearTimeout(timer)}
    } catch {
      card = undefined
    }
  }
  if (card === undefined) return { ok: false, reason: 'no-card' }
  if (!signedBy(card)) return { ok: false, reason: 'bad-sig' }
  // Derivation (REVIEW M2, third-round ruling): card.team === caller EXACT.
  // A zone/id8 envelope is bad-caller-shape at the gate — session identity
  // rides the body's caller_session, judged by N3/S3 against the PUBLISHED
  // roster (the prefix variant let a same-zone foreign host sign a target's
  // session handle with its own key).
  if (card.team !== caller) return { ok: false, reason: 'not-derivable' }
  accepted()
  // #282 S3 review: a verified Sig3 means the body itself was signed (stripping it falls back to Sig2, which has no bodyBound).
  return { ok: true, caller, callerUrl, card, bound, ...(bound && hasBodySig ? { bodyBound: true as const } : {}) }
}

/** Whether `signature` (base64) is an ed25519 signature over `canonical` under `publicKey` (base64 SPKI DER). A key or signature that does not parse is a no. */
export function verifiesUnder(publicKey: string, canonical: string, signature: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' })
    return edVerify(undefined, Buffer.from(canonical, 'utf8'), key, Buffer.from(signature, 'base64'))
  } catch {
    return false
  }
}
