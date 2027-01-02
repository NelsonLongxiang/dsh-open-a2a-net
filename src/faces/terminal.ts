/** A body-bound CLI identity on its own DSH host. No routing through a model, relay or control-key shortcut. */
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
import { MAX_BODY, parseAction, refused, type Reply } from '../terminal/protocol.ts'
import { TerminalService, type Principal } from '../terminal/service.ts'
import { localPolicy } from '../terminal/settings.ts'
import { registerFace } from './route-policy.ts'

interface Admission {
  key(req: IncomingMessage): boolean
  deposited(url: string): boolean
  verifyOriginClaim(req: IncomingMessage, options: { cli: true; rawBody: Uint8Array }): Promise<OriginClaimVerdict>
}

export function terminalHandler(auth: Admission, service: Pick<TerminalService, 'request'>) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const send = (status: number, reply: Reply) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(reply))
    }
    try {
      if (req.method !== 'POST') return send(405, refused('post-required'))
      const delegated = [OWNER_DELEGATE_HEADER, OWNER_DELEGATE_CALLER_HEADER, ON_BEHALF_OF_HEADER].some(h => req.headers[h] !== undefined)
      if (delegated || !auth.key(req) || !req.headers['x-a2a-caller-sig3'] || !auth.deposited(String(req.headers['x-a2a-caller-url'] ?? ''))) {
        req.resume()
        return send(403, refused('untrusted-origin'))
      }
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size <= MAX_BODY) chunks.push(chunk)
      }
      if (size > MAX_BODY) return send(413, refused('too-large'))
      const rawBody = Buffer.concat(chunks)
      const claim = await auth.verifyOriginClaim(req, { cli: true, rawBody })
      if (!claim.ok || !claim.cli || !claim.bound || !claim.bodyBound || claim.relay) return send(403, refused('untrusted-origin'))
      let input: unknown
      try { input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawBody)) } catch { /* malformed */ }
      const action = parseAction(input)
      if (!action) return send(400, refused('bad-request'))
      const reply = await service.request({ handle: claim.caller, publicKey: claim.card.publicKey }, action)
      send(reply.ok ? 200 : reply.code === 'not-found' ? 404 : 409, reply)
    } catch {
      if (!res.headersSent) send(503, refused('unavailable'))
    }
  }
}

interface Roster {
  canvas(team: string): string | undefined
  members: Pick<CanvasStore, 'membersOf' | 'seatKeyOf'>
  deposits: Pick<CliDepositStore, 'get' | 'heldKey'>
}

/** Only current members with a live local deposit. A seat with a pinned key must still match it. */
export function terminalRoster(d: Roster) {
  const present = (team: string, handle: string, signedKey?: string) => {
    const name = d.canvas(team)
    if (!name || !d.members.membersOf(name).includes(handle) || !d.deposits.get(handle)) return false
    const key = d.deposits.heldKey(handle)
    const pinned = d.members.seatKeyOf(handle)
    return !!key && (signedKey === undefined || key === signedKey) && (pinned === undefined || key === pinned)
  }
  return { present, admits: (team: string, who: Principal) => present(team, who.handle, who.publicKey) }
}

interface TerminalFaceDeps extends Admission, Roster {
  ctx: Context
  home: string
  hosts: Set<Pick<TerminalService, 'hosts'>>
  warn(message: string): void
  agent: DshHost['agent']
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
    const service = new TerminalService({
      ledger, ...terminalRoster(d), policy: team => localPolicy(config, team, invalidPolicy),
      open: dshOpen({
        context: ctx, directory: join(directory, 'terminal-runtime'), agent: d.agent,
        registry: () => optional.get('terminals') as ReturnType<DshHost['registry']>,
        tools: () => optional.get('tools') as ReturnType<DshHost['tools']>,
      }),
    })
    const unregister = registerFace(server, {
      kind: 'exact', path: '/a2a/terminal', handler: terminalHandler(d, service),
    })
    d.hosts.add(service)
    return () => {
      unregister()
      return service.dispose().finally(() => { d.hosts.delete(service) })
    }
  }, 'a2a: shared Bash terminals')
}
