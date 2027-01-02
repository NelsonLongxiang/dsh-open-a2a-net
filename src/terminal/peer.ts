/** One signed hop between paired A2A homes. Only the owner of the PTY decides who can act. */
import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { PairedPeers, PairedPeer } from '../paired-peers.ts'
import type { PairedTrustReader } from '../paired-trust.ts'
import { hostKeyFingerprint } from '../pair-intake.ts'
import type { PinnedVerifyInput, PinnedVerdict } from '../pinned-verify.ts'
import { CLI_HANDLE_RE } from '../cli-deposit.ts'
import { cliHomeOrigin } from '../cli-home.ts'
import { bodyBoundCanonical, originBodySha256, ORIGIN_CLAIM_SKEW_MS, verifiesUnder, type OriginClaimTarget } from '../origin-claim.ts'
import { MAX_BODY, parseAction, refused, teamOf, uuid, type Action, type Reply } from './protocol.ts'
import type { Principal, TerminalService } from './service.ts'
import type { Policy } from './settings.ts'

export const PEER_PATH = '/a2a/terminal/peer'
export const MAX_PACKET = MAX_BODY * 2 + 4096
// Separate signature purpose. There is no HTTP handler here, nor any polling or unsolicited delivery.
const RECEIPT_PATH = PEER_PATH + '/receipt'
const MAX_ANSWER = 512 * 1024
const missing = () => refused('not-found')
const validOrigin = (url: unknown): url is string => typeof url === 'string' && cliHomeOrigin(url) === url

export interface TerminalLinks {
  enabled(): boolean
  paired: Pick<PairedPeers, 'lookup'>
  trust: PairedTrustReader
  own(peer: string): string
  verify(input: PinnedVerifyInput): PinnedVerdict
  sign(target: OriginClaimTarget): Record<string, string>
  key(peer: string): string | undefined
  accepts(req: IncomingMessage, peer: string): boolean
  fetch: typeof globalThis.fetch
}

interface Routing {
  destination(team: string): string | undefined
  policy(team: string): Policy
  home(handle: string): string | undefined
}

interface Packet {
  nonce: string
  raw: string
  handle: string
  url: string
  ts: number
  sig: string
}

export function decodeRequest(raw: string) {
  let input: unknown
  try { input = JSON.parse(raw) } catch { return }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return
  const { host, ...rest } = input as Record<string, unknown>
  if (host !== undefined && !validOrigin(host)) return
  const action = parseAction(rest)
  if (action) return { action, host }
}

// Keep the exact body and delegation boundary. Do not send either home's API key, CLI private material or cookies.
function cliProof(packet: Packet, home: string, publicKey: string): boolean {
  const { raw, handle, url, ts, sig } = packet
  if (typeof handle !== 'string' || typeof url !== 'string' || url.length > 2048 || typeof sig !== 'string'
    || !Number.isSafeInteger(ts) || Math.abs(Date.now() - ts) > ORIGIN_CLAIM_SKEW_MS) return false
  const name = CLI_HANDLE_RE.exec(handle)?.[1]
  if (!name || !url.endsWith('/a2a/cli/' + encodeURIComponent(handle))) return false
  const canonical = bodyBoundCanonical(name, url, ts, home, 'POST', '/a2a/terminal', originBodySha256(raw))
  return verifiesUnder(publicKey, canonical, sig)
}

/** Only the signature bound to this body may cross the terminal link, including on a receipt. */
function bodyHeaders(sign: TerminalLinks['sign'], url: string, body: string) {
  const headers = sign({ url, method: 'POST', body })
  delete headers['X-A2A-Caller-Sig']
  delete headers['X-A2A-Caller-Sig2']
  return headers
}

async function answer(response: Response): Promise<Buffer> {
  if (!response.body) throw Error()
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > MAX_ANSWER) throw Error()
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

export class TerminalPeers {
  private pending = 0
  constructor(private readonly d: TerminalLinks, private readonly routes: Routing) {}

  private link(origin: string): PairedPeer | undefined {
    if (!this.d.enabled() || !validOrigin(origin)) return
    const pair = this.d.paired.lookup(origin)
    if (pair.state !== 'active' || cliHomeOrigin(pair.peer.baseUrl) !== origin) return
    const current = this.d.trust.lookupForPinnedKey({ team: pair.peer.team, callerUrl: origin })
    if (current.state === 'active' && current.row.id === pair.peer.id && current.row.publicKey === pair.peer.publicKey) return pair.peer
  }

  /** Called again inside the terminal queue, including after an asynchronous preview. No peer call for admission. */
  remote(team: string, handle: string, who?: Principal, pinned?: string): boolean | undefined {
    const home = this.routes.home(handle)
    const policy = this.routes.policy(team)
    const key = policy.remoteKeys?.get(handle)
    // Only an entirely local seat can fall through to the local CLI deposit.
    if (!home && !who?.via && !key) return
    if (!home || (who && who.via?.home !== home) || !policy.on || policy.owner === handle) return false
    if (!key || (pinned && pinned !== key) || (who && who.publicKey !== key)) return false
    const peer = this.link(home)
    // A machine key must never double as a member key, even if it was pasted into the seat configuration.
    return !!peer && hostKeyFingerprint(key) !== hostKeyFingerprint(peer.publicKey) && (!who || who.via?.pairId === peer.id)
  }

  private signed(headers: Headers, body: Uint8Array, path: string, sender: string, own: string) {
    const get = (name: string) => headers.get('x-a2a-caller' + name) ?? ''
    if (!validOrigin(own) || get('-url') !== sender || get('-aud') !== own || !get('-sig3')) return
    const verdict = this.d.verify({
      caller: get(''), callerUrl: sender, ts: Number(get('-ts')), audience: own, audiences: [own],
      method: 'POST', path, sig3: get('-sig3'), bodySha256: headers.get('x-a2a-body-sha256') ?? '',
      rawBody: body, now: Date.now(),
    })
    if (verdict.ok && verdict.bodyBound) return verdict.pairId
  }

  /** Local CLI requests only. Target selection is entirely from operator configuration. No retries or redirect following. */
  async forward(req: IncomingMessage, handle: string, raw: string, action: Action, requested: string): Promise<Reply> {
    if (action.act === 'start') return missing()
    const team = teamOf(action.address)!
    const host = this.routes.destination(team)
    if (!host || host !== requested) return missing()
    const link = this.link(host)
    if (!link) return missing()
    const home = this.d.own(host)
    if (!validOrigin(home) || home === host || req.headers['x-a2a-caller-aud'] !== home) return missing()
    if (this.pending >= 16) return refused('busy')
    const packet: Packet = {
      raw, handle, nonce: randomUUID(), url: String(req.headers['x-a2a-caller-url']),
      ts: Number(req.headers['x-a2a-caller-ts']), sig: String(req.headers['x-a2a-caller-sig3']),
    }
    const body = JSON.stringify(packet), url = host + PEER_PATH
    if (Buffer.byteLength(body) > MAX_PACKET) return refused('too-large')
    let headers: Record<string, string>
    try { headers = bodyHeaders(this.d.sign, url, body) } catch { return refused('not-sent') }
    if (!headers['X-A2A-Caller-Sig3'] || headers['X-A2A-Caller-Url'] !== home) return refused('not-sent')
    const key = this.d.key(host)
    this.pending++
    let connected = false
    try {
      const res = await this.d.fetch(url, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(20_000),
        headers: { 'Content-Type': 'application/json', ...headers, ...(key ? { 'X-API-Key': key } : {}) }, body,
      })
      connected = true
      const bytes = await answer(res)
      if (this.signed(res.headers, bytes, RECEIPT_PATH, host, home) !== link.id) return refused('no-receipt')
      const result = JSON.parse(bytes.toString('utf8'))
      if (result.request !== originBodySha256(body) || typeof result.reply?.ok !== 'boolean') return refused('no-receipt')
      if (this.link(host)?.id !== link.id || this.routes.destination(team) !== host) return missing()
      return result.reply
    } catch (error) {
      // Only failures before a connection can safely say the request did not arrive. A reset is ambiguous.
      const code = (error as { cause?: { code?: string } })?.cause?.code
      return refused(!connected && code && ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)
        ? 'not-sent' : 'no-receipt')
    } finally { this.pending-- }
  }

  /** Verify the link and then the original CLI bytes. Never treat the paired host as a team member. */
  async receive(req: IncomingMessage, bytes: Buffer, service: Pick<TerminalService, 'request'>) {
    const from = req.headers['x-a2a-caller-url']
    if (!validOrigin(from) || !this.d.accepts(req, from)) return
    const peer = this.link(from)
    if (!peer) return
    const own = this.d.own(from)
    const headers = new Headers()
    for (const [name, value] of Object.entries(req.headers)) {
      if (name.startsWith('x-a2a-') && typeof value === 'string') headers.set(name, value)
    }
    if (this.signed(headers, bytes, PEER_PATH, from, own) !== peer.id) return
    const respond = (reply: Reply) => {
      const body = JSON.stringify({ request: originBodySha256(bytes), reply })
      const headers = bodyHeaders(this.d.sign, from + RECEIPT_PATH, body)
      if (headers['X-A2A-Caller-Sig3'] && headers['X-A2A-Caller-Url'] === own) return { body, reply, headers }
    }
    let p: Packet
    try { p = JSON.parse(bytes.toString('utf8')) } catch { return respond(missing()) }
    if (typeof p?.raw !== 'string' || Buffer.byteLength(p.raw) > MAX_BODY || typeof p.handle !== 'string'
      || typeof p.nonce !== 'string' || !uuid.test(p.nonce)) return respond(missing())
    const input = decodeRequest(p.raw)
    if (!input || input.host !== own || input.action.act === 'start') return respond(missing())
    const team = teamOf(input.action.address)!
    const key = this.routes.policy(team).remoteKeys?.get(p.handle)
    if (!key || !cliProof(p, from, key)) return respond(missing())
    const who: Principal = { handle: p.handle, publicKey: key, via: { home: from, pairId: peer.id } }
    if (!this.remote(team, p.handle, who)) return respond(missing())
    return respond(await service.request(who, input.action))
  }
}
