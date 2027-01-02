/** A body-bound CLI identity, locally or through one paired home. Only the PTY host can admit an action. */
import { existsSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { OWNER_DELEGATE_HEADER, OWNER_DELEGATE_CALLER_HEADER } from '../superagent/host/owner-delegate.ts'
import { ON_BEHALF_OF_HEADER } from '../superagent/host/owner-delegate-scope.ts'
import type { Context } from '@deepseek-ai/cordis'
import type WebServer from '@deepseek-ai/dsh-host-webserver'
import type { CanvasStore } from '../canvas-store.ts'
import type { CliDepositStore } from '../cli-deposit.ts'
import type { OriginClaimVerdict } from '../origin-claim.ts'
import { dshOpen, type DshHost } from '../terminal/dsh.ts'
import { cliHomeOrigin } from '../cli-home.ts'
import { MAX_BODY, refused, teamOf, type Reply } from '../terminal/protocol.ts'
import { decodeRequest, MAX_PACKET, PEER_PATH, TerminalPeers, type TerminalLinks } from '../terminal/peer.ts'
import { carriesRelayHeader } from '../relay-hop.ts'
import { TerminalService, type Principal } from '../terminal/service.ts'
import { localPolicy, terminalDestination } from '../terminal/settings.ts'
import { workspaceAccess, type TerminalWorkspaces } from '../terminal/workspace.ts'
import { registerFace } from './route-policy.ts'
import { registerTerminalViews, type ViewHost } from './terminal-views.ts'

interface Admission {
  key(req: IncomingMessage): boolean
  deposited(url: string): boolean
  verifyOriginClaim(req: IncomingMessage, options: { cli: true; rawBody: Uint8Array }): Promise<OriginClaimVerdict>
}

const deniedCarrier = (req: IncomingMessage) => carriesRelayHeader(req.rawHeaders)
  || [OWNER_DELEGATE_HEADER, OWNER_DELEGATE_CALLER_HEADER, ON_BEHALF_OF_HEADER].some(h => req.headers[h] !== undefined)
const statusOf = (reply: Reply) => reply.ok ? 200 : reply.code === 'not-found' ? 404 : 409
const jsonHeaders = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }

async function readBody(req: IncomingMessage, limit: number) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size <= limit) chunks.push(chunk)
  }
  if (size <= limit) return Buffer.concat(chunks)
}

/** Copy only a live disk terminal and the CLI's verified audience. Never use Host or forwarded headers. */
export function sharedEntry(team: string, audience: unknown, reply: Reply) {
  if (!reply.ok || reply.running !== true || !reply.diskNotice || typeof reply.address !== 'string'
    || teamOf(reply.address) !== team || typeof audience !== 'string' || cliHomeOrigin(audience) !== audience) return
  return { address: reply.address, host: audience }
}

export function terminalHandler(auth: Admission, service: Pick<TerminalService, 'request'>, peers?: TerminalPeers) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const send = (status: number, reply: Reply) => {
      res.writeHead(status, jsonHeaders)
      res.end(JSON.stringify(reply))
    }
    try {
      if (req.method !== 'POST') return send(405, refused('post-required'))
      if (deniedCarrier(req) || !auth.key(req) || !req.headers['x-a2a-caller-sig3'] || !auth.deposited(String(req.headers['x-a2a-caller-url'] ?? ''))) {
        req.resume()
        return send(403, refused('untrusted-origin'))
      }
      const rawBody = await readBody(req, MAX_BODY)
      if (!rawBody) return send(413, refused('too-large'))
      const claim = await auth.verifyOriginClaim(req, { cli: true, rawBody })
      if (!claim.ok || !claim.cli || !claim.bound || !claim.bodyBound || claim.relay) return send(403, refused('untrusted-origin'))
      let raw: string
      try { raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(rawBody) } catch { return send(400, refused('bad-request')) }
      const input = decodeRequest(raw)
      if (!input) return send(400, refused('bad-request'))
      const reply = input.host
        ? (await peers?.forward(req, claim.caller, raw, input.action, input.host)) ?? refused('not-found')
        : await service.request({ handle: claim.caller, publicKey: claim.card.publicKey }, input.action)
      const entry = !input.host && input.action.act === 'start' && input.action.work
        ? sharedEntry(input.action.team, req.headers['x-a2a-caller-aud'], reply) : undefined
      send(statusOf(reply), reply.ok && entry ? { ...reply, handoff: entry } : reply)
    } catch {
      if (!res.headersSent) send(503, refused('unavailable'))
    }
  }
}

/** No fallback to the local deposit, owner API key, online key discovery or a second forwarding hop. */
export function terminalPeerHandler(peers: TerminalPeers, service: Pick<TerminalService, 'request'>) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      if (req.method === 'POST' && !deniedCarrier(req) && req.headers['x-a2a-caller-sig3']) {
        const bytes = await readBody(req, MAX_PACKET)
        const answer = bytes && await peers.receive(req, bytes, service)
        if (answer) {
          res.writeHead(statusOf(answer.reply), { ...jsonHeaders, ...answer.headers })
          res.end(answer.body)
          return
        }
      } else req.resume()
    } catch { /* A malformed carrier does not learn whether this terminal exists. */ }
    if (!res.headersSent) {
      res.writeHead(404, jsonHeaders)
      res.end(JSON.stringify(refused('not-found')))
    }
  }
}

interface Roster {
  canvas(team: string): string | undefined
  members: Pick<CanvasStore, 'membersOf' | 'seatKeyOf'> & Partial<Pick<CanvasStore, 'cliHomeOf'>>
  deposits: Pick<CliDepositStore, 'get' | 'heldKey'>
}

/** Only current members. A remote CLI cannot be replaced by publishing a local namesake. */
export function terminalRoster(d: Roster, peers?: TerminalPeers) {
  const present = (team: string, handle: string, who?: Principal) => {
    const name = d.canvas(team)
    if (!name || !d.members.membersOf(name).includes(handle)) return false
    const pinned = d.members.seatKeyOf(handle)
    if (who && pinned && who.publicKey !== pinned) return false
    const remote = peers?.remote(team, handle, who, pinned)
    if (remote !== undefined) return remote
    if (who?.via || d.members.cliHomeOf?.(handle)) return false
    const key = d.deposits.get(handle) && d.deposits.heldKey(handle)
    return !!key && (!who || key === who.publicKey) && (pinned === undefined || key === pinned)
  }
  return { present, admits: (team: string, who: Principal) => present(team, who.handle, who) }
}

interface TerminalFaceDeps extends Admission, Roster, ViewHost {
  ctx: Context
  home: string
  hosts: Set<Pick<TerminalService, 'hosts'>>
  warn(message: string): void
  agent: DshHost['agent']
  links: TerminalLinks
}

export function registerTerminalFace(server: WebServer, d: TerminalFaceDeps): void {
  const directory = join(d.home, 'a2a')
  const config = join(directory, 'shared-terminals.json')
  const ledger = join(directory, 'terminal-ledger.sqlite')
  // Keep existing hosts unchanged. The first opt-in takes effect at host startup.
  if (!existsSync(config) && !existsSync(ledger)) return
  const { ctx } = d
  const optional = ctx as unknown as { get(name: string): unknown }
  ctx.effect(() => {
    let warned = false
    const invalidPolicy = () => {
      if (warned) return
      warned = true
      d.warn('a2a: shared-terminals.json is invalid or unreadable. Check the file before using owner privileges.')
    }
    const policy = (team: string) => localPolicy(config, team, invalidPolicy)
    const peers = new TerminalPeers(d.links, {
      policy, destination: team => terminalDestination(config, team, invalidPolicy), home: handle => d.members.cliHomeOf?.(handle),
    })
    const service = new TerminalService({
      ledger, ...terminalRoster(d, peers), policy, warn: d.warn,
      ...workspaceAccess(() => optional.get('a2aTerminalWorkspaces') as TerminalWorkspaces | undefined),
      open: dshOpen({
        context: ctx, directory: join(directory, 'terminal-runtime'), agent: d.agent,
        registry: () => optional.get('terminals') as ReturnType<DshHost['registry']>,
        tools: () => optional.get('tools') as ReturnType<DshHost['tools']>,
      }),
    })
    const unregister = registerFace(server, {
      kind: 'exact', path: '/a2a/terminal', handler: terminalHandler(d, service, peers),
    })
    const unpeer = registerFace(server, { kind: 'exact', path: PEER_PATH, handler: terminalPeerHandler(peers, service) })
    const unview = registerTerminalViews(server, d, { config, ledger, policy, service })
    d.hosts.add(service)
    return () => {
      unpeer()
      unview()
      unregister()
      return service.dispose().finally(() => { d.hosts.delete(service) })
    }
  }, 'a2a: shared Bash terminals')
}
