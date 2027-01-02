/** A direct, signed A2A link. No global key, session ID, delegated caller or filesystem path crosses it. */
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { DiskError, isCommit, isHandoff, keys, missing } from '../disk/address.ts'
import { envelopeBytes } from '../disk/changes.ts'
import { cliProof, evidence, guest, peerPath, resultPath, safeOrigin, verifies, type Endpoint, type Evidence } from '../disk/links.ts'
import { type DiskNode, type Inbound } from '../disk/node.ts'
import { digest } from '../disk/outbox.ts'
import { parseAction, refused, requestBytes, type Action, type Principal, type Response } from '../disk/protocol.ts'
import type { Send, Transfer } from '../disk/replica.ts'
import type { OriginClaimTarget, OriginClaimVerdict } from '../origin-claim.ts'
import type { RemoteCliProof } from '../task-auth.ts'
import { OWNER_DELEGATE_CALLER_HEADER, OWNER_DELEGATE_HEADER } from '../superagent/host/owner-delegate.ts'
import { ON_BEHALF_OF_HEADER } from '../superagent/host/owner-delegate-scope.ts'

type Claim = Extract<OriginClaimVerdict, { ok: true }>
export interface Links {
  sign(target: OriginClaimTarget): Record<string, string>
  send: typeof globalThis.fetch
  linkKey(origin: string): string | undefined
  secretEqual(expected: string, presented: string): boolean
  peer(req: IncomingMessage, body: Uint8Array): Promise<OriginClaimVerdict>
  proof(handle: string, claim: Claim): Promise<RemoteCliProof | undefined>
}

export function forbidden(req: IncomingMessage) {
  return [OWNER_DELEGATE_HEADER, OWNER_DELEGATE_CALLER_HEADER, ON_BEHALF_OF_HEADER,
    'forwarded', 'x-forwarded-for', 'origin', 'sec-fetch-site'].some(k => req.headers[k] !== undefined)
}

async function bounded(stream: AsyncIterable<Uint8Array>, limit: number) {
  const parts: Uint8Array[] = []
  let size = 0
  for await (const chunk of stream) {
    if ((size += chunk.byteLength) > limit) throw new DiskError('oversize')
    parts.push(chunk)
  }
  return Buffer.concat(parts)
}

interface Packet {
  nonce: string
  command: string
  handle: string
  proof: Evidence
  transfer?: Transfer
}

function inbound(action: Action, transfer: Transfer | undefined, site: string): Inbound {
  if ((action.act === 'save' || action.act === 'close') && isHandoff(action.work)) {
    if (transfer !== undefined) missing()
    return { site }
  }
  if (action.act !== 'save') {
    if (transfer && typeof transfer === 'object' && 'inspect' in transfer && transfer.inspect === '' &&
      (action.act === 'open' || action.act === 'close')) {
      keys(transfer, ['inspect'])
      return { site, inspect: true }
    }
    if (transfer !== undefined) missing()
    return { site }
  }
  if (!transfer || typeof transfer !== 'object') missing()
  if ('inspect' in transfer) {
    keys(transfer, ['inspect'])
    if (typeof transfer.inspect !== 'string' || !/^[0-9a-f]{64}$/.test(transfer.inspect)) missing()
    return { site, inspect: true, fingerprint: transfer.inspect }
  }
  keys(transfer, ['shipment'])
  const { shipment } = transfer
  keys(shipment, ['base', 'delta'])
  if (shipment.base !== null && !isCommit(shipment.base)) missing()
  return { site, shipment, fingerprint: digest(shipment) }
}

const decode = (b: Buffer) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(b)
const write = (res: ServerResponse, status: number, body: string, headers?: Record<string, string>) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers })
  res.end(body)
}

export function syncHandler(file: string, links: Links, disk: Pick<DiskNode, 'request'>) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const absent = () => write(res, 404, JSON.stringify(refused('not-found')))
    try {
      const url = String(req.headers['x-a2a-caller-url'] ?? '')
      // Reject before buffering. peer() repeats the check after the body arrives
      // so a revoked link cannot finish a request under the old configuration.
      const keyHeader = req.headers['x-api-key']
      const link = safeOrigin(url) ? links.linkKey(url) : undefined
      if (req.method !== 'POST' || forbidden(req) || !link || typeof keyHeader !== 'string' ||
        !links.secretEqual(link, keyHeader) || !req.headers['x-a2a-caller-sig3']) {
        req.resume()
        return absent()
      }
      const body = await bounded(req, envelopeBytes)
      const packet: Packet = JSON.parse(decode(body))
      keys(packet, ['nonce', 'command', 'handle', 'proof', 'transfer'])
      const { command, handle, proof, nonce, transfer } = packet
      if (typeof nonce !== 'string' || !/^[a-f0-9-]{36}$/.test(nonce) || typeof command !== 'string'
        || Buffer.byteLength(command) > requestBytes || typeof handle !== 'string') return absent()
      const action = parseAction(JSON.parse(command))
      if (!action) return absent()
      const home = guest(file, action.team, url)
      if (!home) return absent()
      const key = cliProof(home, handle, proof, command)
      const claim = await links.peer(req, body)
      if (!claim.ok || claim.cli || claim.relay || !claim.bound || !claim.bodyBound ||
        claim.callerUrl !== url || claim.card.publicKey !== home.key) return absent()
      const current = await links.proof(handle, claim)
      if (!current?.bound || !current.online || current.origin !== url || current.viaUrl !== url || current.key !== key) return absent()
      const site = digest([url, home.key, key])
      const who = { handle, publicKey: key, home: url, site }
      const answer = await disk.request(who, action, inbound(action, transfer, site))
      if (!answer.ok && answer.code === 'not-found') return absent()
      let raw = JSON.stringify({ nonce, answer })
      if (Buffer.byteLength(raw) > envelopeBytes) raw = JSON.stringify({ nonce, answer: refused('oversize', action.requestId) })
      const headers = links.sign({ url: url + resultPath, method: 'POST', body: raw })
      if (!headers['X-A2A-Caller-Sig3']) return absent()
      return write(res, 200, raw, headers)
    } catch { if (!res.headersSent) absent() }
  }
}

export function route(links: Links, endpoint: Endpoint, who: Principal, action: Action, req: IncomingMessage, raw: Buffer): Send {
  const proof = evidence(req)
  const command = decode(raw)
  const url = endpoint.origin + peerPath
  return async transfer => {
    const link = links.linkKey(endpoint.origin)
    if (!link) missing()
    const nonce = randomUUID()
    const packet: Packet = { nonce, handle: who.handle, proof, command, transfer }
    const body = JSON.stringify(packet)
    if (Buffer.byteLength(body) > envelopeBytes) throw new DiskError('oversize')
    const signature = links.sign({ url, method: 'POST', body })
    const audience = signature['X-A2A-Caller-Url']
    if (!audience || !signature['X-A2A-Caller-Sig3']) missing()
    const response = await links.send(url, { method: 'POST', redirect: 'error', body,
      headers: { 'Content-Type': 'application/json', 'X-API-Key': link, ...signature }, signal: AbortSignal.timeout(20_000) })
    if (response.status === 404) {
      await response.body?.cancel()
      return refused('not-found')
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      throw Error('No disk receipt')
    }
    const text = decode(await bounded(response.body as unknown as AsyncIterable<Uint8Array>, envelopeBytes))
    const get = (key: string) => response.headers.get('x-a2a-caller' + key) ?? ''
    const reply: Evidence = { caller: get(''), url: get('-url'), audience: get('-aud'), time: Number(get('-ts')), signature: get('-sig3') }
    if (reply.url !== endpoint.origin || !verifies(endpoint.key, reply, audience, resultPath, text)) throw Error('Unverified disk receipt')
    const row: { nonce: string; answer: Response } = JSON.parse(text)
    const result = row.answer
    if (row.nonce !== nonce || !result || typeof result.ok !== 'boolean' || result.requestId !== action.requestId ||
      (result.ok && (result.caller !== who.handle || result.team !== action.team || result.act !== action.act))) {
      throw Error('Unrelated disk receipt')
    }
    return result
  }
}
