/**
 * #838 A: the two read-only doctor faces.
 *
 * - `GET /__dsh_a2a/net-doctor` — control-gated: this host's own effective network view and offline checks
 *   (src/net-doctor.ts). Makes no peer call.
 * - `POST /a2a/link-check` — the double-sided check: a peer that already passes the peer gates asks "how does this host
 *   see me". It can only diagnose a failure that happens AFTER verification (an audience miss, a missing admission, a wrong
 *   pinned home); a signature failure never reaches it, and is read from this host's own doctor instead. No gate says why
 *   it refused: every refusal before the answer is the same 404, so a stranger or an unconfigured caller learns nothing.
 *
 * Gate order (design §A-2). Nothing before step 4 may make an outbound request, because verifying a claim fetches the
 * caller's card from the caller's self-declared URL:
 *   1. limit by source address;   2. static key check (apiKey, or the link key for the declared caller origin);
 *   3. the declared caller URL must already be one of this host's peers;   4. only then verify the claim (body-bound) and
 *   run the full peer key gate.
 * A check with the relay headers takes steps 2 to 4 as one: the relayed claim under a grant open to check (#1477 3b-5).
 * The answer holds only facts about the verified caller. It never carries this host's socket address (NAT/forwarding would
 * leak an inner one), peer list, other peers' configuration, member rosters, or any credential.
 * @module @nelsonlongxiang/dsh-open-a2a-net/faces/net-doctor
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type WebServer from '@deepseek-ai/dsh-host-webserver'
import { parseCheckCliHandles, type DoctorMissRow, type TargetCliCheckRow } from '../net-doctor.ts'
import type { RelayGrantScope } from '../relay-grants.ts'
import { carriesRelayHeader } from '../relay-hop.ts'
import type { A2aPeerCard } from '../types.ts'
import type { OriginClaimResult } from './wire.ts'
import { registerFace } from './route-policy.ts'

/** Checks per source address in a sliding minute, and how many addresses the limiter remembers. */
export const LINK_CHECKS_PER_MINUTE = 30
const SOURCES_MAX = 1024
/** The largest body the double-sided check takes; a relay forwarding a check to this face keeps the same cap. */
export const LINK_CHECK_BODY_MAX = 4096

/**
 * #282 S1: one next step for each refusal of the two doctor faces that names its cause. The link-check 404 is not among
 * them: it stays one bare answer, so that no refusal there says why, or that the face is there at all.
 * @param code - the refusal's code.
 * @returns the step to take.
 */
export function netDoctorRefusalNext(code: string): string {
  switch (code) {
    case 'method': return 'read this face with GET; add ?peer=<one of this host\'s configured peer URLs> to also ask that peer how it sees this host'
    case 'peer-unknown': return 'pass peer exactly as it is written in this host\'s configured peers, or leave it out to read this host\'s own report'
    case 'rate-limited': return 'wait a minute before asking again from this address; resending at once will be refused again'
    default: return 'read the error in this reply, correct it and resend'
  }
}

export interface NetDoctorFaceDeps {
  readonly ctx: Context
  readonly controlRoute: (handler: (req: IncomingMessage, res: ServerResponse) => void) => (req: IncomingMessage, res: ServerResponse) => void
  /** This host's own report (built from live config, the home file and the recent-refusal rings). */
  readonly report: () => Record<string, unknown>
  /** Try this host's own address as other hosts do, so that the report speaks of it as it is now. */
  readonly readOwnAddress?: () => Promise<void>
  /** The double-sided half this host initiates: ask one configured peer how it sees us (src/index.ts linkCheckPeer). */
  readonly linkCheck?: (peer: string, options?: { readonly checkCli?: boolean; readonly withinMs?: number }) => Promise<Record<string, unknown>>
  /** #57 S3: read-only target-host evaluation of CLI handles owned by the verified caller peer (never mutates state). */
  readonly checkCli?: (args: {
    readonly handles: readonly string[]
    readonly caller: string
    readonly callerUrl: string
    readonly signerKey: string
    readonly card?: A2aPeerCard
  }) => Promise<readonly TargetCliCheckRow[]>
  /** Step 2: the key check that makes no request (apiKey, or the link key matching the declared caller origin). */
  readonly keyPrecheck: (req: IncomingMessage) => boolean
  /** Step 3: whether the declared caller URL is already one of this host's peers (no request). */
  readonly peerConfigured: (callerUrl: string) => boolean
  readonly verifyOriginClaim: (req: IncomingMessage, options?: { readonly cli?: boolean; readonly rawBody?: Uint8Array; readonly relay?: RelayGrantScope }) => Promise<OriginClaimResult>
  readonly peerKeyAdmits: (req: IncomingMessage, rawBody?: Uint8Array) => Promise<boolean>
  readonly boundMisses: () => readonly DoctorMissRow[]
  readonly pinnedCliHomes: () => ReadonlyArray<readonly [string, string]>
  /** #1477 3b-5 slice 5: a check that came through a relay was answered: the caller, the grant and the relay's pairing. */
  readonly relayedCheck?: (caller: string, relay: { readonly grantId: string; readonly relayPairId: string }) => void
  readonly now?: () => number
}

export function registerNetDoctorFaces(webServer: WebServer, d: NetDoctorFaceDeps): void {
  const now = d.now ?? (() => Date.now())
  const json = (res: ServerResponse, status: number, body: Record<string, unknown>): void => {
    const payload = JSON.stringify(body)
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
    res.end(payload)
  }
  const hits = new Map<string, number[]>()
  const takeCheck = (source: string): boolean => {
    const at = now()
    for (const [key, times] of hits) if (times.every(t => at - t >= 60_000)) hits.delete(key)
    const recent = (hits.get(source) ?? []).filter(t => at - t < 60_000)
    if (recent.length >= LINK_CHECKS_PER_MINUTE) return false
    if (!hits.has(source) && hits.size >= SOURCES_MAX) return false
    hits.set(source, [...recent, at])
    return true
  }
  const refuse = (res: ServerResponse, status: number, code: string, error: string): void => json(res, status, { ok: false, code, error, next: netDoctorRefusalNext(code) })
  // One answer for every refusal that is not a rate limit: a probe learns neither that the face exists for it nor which gate failed.
  const notFound = (res: ServerResponse): void => json(res, 404, { ok: false, error: 'not found' })

  ctx_effect(d.ctx, () => registerFace(webServer, {
    kind: 'exact',
    path: '/__dsh_a2a/net-doctor',
    handler: d.controlRoute((req: IncomingMessage, res: ServerResponse) => {
      if (req.method !== 'GET') { refuse(res, 405, 'method', 'GET is the only method on this face'); return }
      const peer = new URL(req.url ?? '/', 'http://x').searchParams.get('peer') ?? ''
      if (peer === '') { void Promise.resolve(d.readOwnAddress?.()).finally(() => json(res, 200, { ok: true, ...d.report() })); return }
      // Only a peer this host already has: the doctor is not a way to make this host call an arbitrary URL.
      if (d.linkCheck === undefined || !d.peerConfigured(peer)) { refuse(res, 400, 'peer-unknown', 'peer must be one of this host peers'); return }
      d.linkCheck(peer, { checkCli: true }).then(peerCheck => json(res, 200, { ok: true, ...d.report(), peerCheck }), (error: unknown) => json(res, 200, { ok: true, ...d.report(), peerCheck: { status: 'error', error: error instanceof Error ? error.message : String(error) } }))
    }),
  }), 'a2a: net doctor face')

  ctx_effect(d.ctx, () => registerFace(webServer, {
    kind: 'exact',
    path: '/a2a/link-check',
    handler: async (req: IncomingMessage, res: ServerResponse) => {
      if (req.method !== 'POST') { notFound(res); return }
      if (!takeCheck(req.socket.remoteAddress ?? 'unknown')) { refuse(res, 429, 'rate-limited', 'rate-limited'); return }
      // #1477 3b-5 slice 5: a check through a relay carries no key, and its caller need not be one of this host's peers. Its
      // relayed claim decides it, as on /a2a/direct: the grant this host's owner confirmed, open to `check`, with A's and R's
      // keys pinned here (docs/design/1477-relay-first-contact.md §10).
      const relayed = carriesRelayHeader(req.rawHeaders)
      if (!relayed && !d.keyPrecheck(req)) { notFound(res); return }
      const declared = String(req.headers['x-a2a-caller-url'] ?? '')
      if (declared === '' || (!relayed && !d.peerConfigured(declared))) { notFound(res); return }
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of req) {
        size += (chunk as Buffer).length
        if (size > LINK_CHECK_BODY_MAX) { notFound(res); return }
        chunks.push(chunk as Buffer)
      }
      const rawBody = new Uint8Array(Buffer.concat(chunks))
      const claim = await d.verifyOriginClaim(req, { rawBody, relay: 'check' })
      if (!claim.ok || claim.cli === true || claim.bound !== true || claim.bodyBound !== true) { notFound(res); return }
      const relay = claim.relay
      if (relayed ? relay === undefined : !await d.peerKeyAdmits(req, rawBody)) { notFound(res); return }
      const mine = (name: string): boolean => name === claim.caller || name.startsWith(claim.caller + '/')
      // #838 S2d & #57 S3: parse optional body-bound signed fields (`bilateral`, `checkCli`) only after all peer gates pass.
      let bilateral = false
      let requestedCli: readonly string[] = []
      if (rawBody.length > 0) {
        try {
          const parsedBody = JSON.parse(Buffer.from(rawBody).toString('utf8')) as { bilateral?: unknown; checkCli?: unknown } | null
          if (parsedBody !== null && typeof parsedBody === 'object') {
            bilateral = parsedBody.bilateral === true
            requestedCli = parseCheckCliHandles(parsedBody.checkCli)
          }
        } catch { /* non-JSON body stays single-direction */ }
      }
      // The way back goes as this host sends any check (§10): through the relay its own sender grant open to `check`
      // names, straight otherwise.
      let reverse: Record<string, unknown> | undefined
      if (bilateral && d.linkCheck !== undefined) {
        try {
          // In less time than the asker waits: a relay gives this answer 15 s and a direct check 5 s, so a way back that hangs is
          // told as such, and is not taken for this host being out of reach (#1618).
          reverse = await d.linkCheck(claim.callerUrl, { checkCli: false, withinMs: relay === undefined ? 4_000 : 12_000 })
        } catch (error) {
          reverse = { status: 'error', peer: claim.callerUrl, error: error instanceof Error ? error.message : String(error) }
        }
      }
      let cliChecks: readonly TargetCliCheckRow[] | undefined
      if (requestedCli.length > 0 && d.checkCli !== undefined) {
        cliChecks = await d.checkCli({
          handles: requestedCli,
          caller: claim.caller,
          callerUrl: claim.callerUrl,
          signerKey: typeof claim.card?.publicKey === 'string' ? claim.card.publicKey : '',
          ...(claim.card !== undefined ? { card: claim.card } : {}),
        })
      }
      // §10: each end records a check its peer sent through the relay once the hop and the signature hold.
      if (relay !== undefined) d.relayedCheck?.(claim.caller, relay)
      json(res, 200, {
        ok: true,
        you: {
          caller: claim.caller,
          callerUrl: claim.callerUrl,
          // Through a relay the caller is in no peer list here: the grant admitted it.
          ...(relay === undefined ? { inPeers: true } : {}),
          // The Host header is the address the caller dialled, through a relay the one the relay dialled; it is not this host's
          // socket address.
          dialledHost: String(req.headers.host ?? ''),
          audienceMisses: d.boundMisses().filter(row => row.caller === claim.caller).map(row => ({ audience: row.audience, count: row.count, lastAt: row.lastAt })),
          pinnedCliHomes: d.pinnedCliHomes().filter(([handle]) => mine(handle)).map(([handle, home]) => ({ handle, home })),
        },
        ...(reverse !== undefined ? { reverse } : {}),
        ...(cliChecks !== undefined ? { cliChecks } : {}),
      })
    },
  }), 'a2a: link-check face')
}

const ctx_effect = (ctx: Context, fn: () => (() => void) | void, label: string): void => { ctx.effect(fn as never, label) }
