/** The single-host disk accepts only current, locally published CLI members. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type WebServer from '@deepseek-ai/dsh-host-webserver'
import type { CanvasStore } from '../canvas-store.ts'
import type { CliDepositStore } from '../cli-deposit.ts'
import { address, isCommit, leaf, uri } from '../disk/address.ts'
import { binding, config, DiskNode, enabled } from '../disk/node.ts'
import { Capacity, type Notify } from '../disk/capacity.ts'
import { Replica } from '../disk/replica.ts'
import { digest } from '../disk/outbox.ts'
import { acceptsGuests, guest, owner, peerPath } from '../disk/links.ts'
import { forbidden, route, syncHandler, type Links } from './disk-sync.ts'
import { parseAction, refused, requestBytes, type Action, type Principal, type Response } from '../disk/protocol.ts'
import type { OriginClaimVerdict } from '../origin-claim.ts'
import { registerFace } from './route-policy.ts'

interface Admission {
  key(req: IncomingMessage): boolean
  deposited(url: string): boolean
  verifyOriginClaim(req: IncomingMessage, options: { cli: true; rawBody: Uint8Array }): Promise<OriginClaimVerdict>
}
interface Canvas {
  canvas(team: string): string | undefined
  members: Pick<CanvasStore, 'membersOf' | 'seatKeyOf'> & Partial<Pick<CanvasStore, 'cliHomeOf'>>
  deposits: Pick<CliDepositStore, 'get' | 'heldKey'>
}

// Match the entire signed handle. A matching display name never grants membership.
export function roster(canvas: Canvas, team: string, who: Principal, file?: string) {
  const name = canvas.canvas(team)
  if (!name) return
  // A member who goes offline leaves their saves readable. Only a live deposit can issue a new request.
  const readers = canvas.members.membersOf(name).filter(id => {
    const local = canvas.deposits.heldKey(id)
    const pinned = canvas.members.seatKeyOf(id)
    const origin = canvas.members.cliHomeOf?.(id)
    if (file && origin) {
      const peer = guest(file, team, origin)
      if (!peer || !Object.hasOwn(peer.members, id) || local) return false
      const key = peer.members[id]
      return !!key && (pinned === undefined || pinned === key) &&
        (id !== who.handle || (who.home === origin && who.publicKey === key && who.site === digest([origin, peer.key, key])))
    }
    const key = local
    if (id === who.handle && who.home) return false
    return !!key && (pinned === undefined || pinned === key)
      && (id !== who.handle || (who.publicKey === key && !!canvas.deposits.get(id)))
  })
  if (readers.includes(who.handle)) return readers
}

type Forward = (who: Principal, action: Action, req: IncomingMessage, body: Buffer) => Promise<Response>

/** Expand only after a signed transfer. Keep the original entries and the peer packet size unchanged. */
export function directoryItems(team: string, result: Record<string, unknown>) {
  const { kind, at, entries, version } = result
  if (kind !== 'folder' || typeof at !== 'string' || !Array.isArray(entries) || !isCommit(version)) return
  try {
    const ref = address(team, '', at)
    if (ref.member !== result.member || ref.piece !== result.piece || ref.version !== version
      || uri(team, ref, version, ref.path) !== at) return
    return entries.map(entry => {
      if (typeof entry !== 'string') throw new TypeError('Invalid directory entry')
      const folder = entry.endsWith('/')
      const name = leaf(folder ? entry.slice(0, -1) : entry)
      const path = ref.path ? ref.path + '/' + name : name
      return { name, kind: folder ? 'folder' : 'file', at: uri(team, ref, version, path) }
    })
  } catch { return } // Unsupported reply shapes keep their legacy representation.
}

export function diskHandler(auth: Admission, disk: Pick<DiskNode, 'request'>, forward?: Forward) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const answer = (code: number, reply: Response) => {
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(reply))
    }
    const absent = () => answer(404, refused('not-found'))
    try {
      const blocked = forbidden(req)
      if (req.method !== 'POST' || blocked || !['::1', '127.0.0.1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')
        || !auth.key(req) || !req.headers['x-a2a-caller-sig3'] || !auth.deposited(String(req.headers['x-a2a-caller-url'] ?? ''))) {
        req.resume()
        return absent()
      }
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size <= requestBytes) chunks.push(chunk)
      }
      if (size > requestBytes) return answer(413, refused('too-large'))
      const rawBody = Buffer.concat(chunks)
      const claim = await auth.verifyOriginClaim(req, { cli: true, rawBody })
      if (!claim.ok || !claim.cli || !claim.bound || !claim.bodyBound || claim.relay) return absent()
      let input: unknown
      try { input = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(rawBody)) } catch { return answer(400, refused('invalid')) }
      const action = parseAction(input)
      if (!action) return answer(400, refused('invalid'))
      const who = { handle: claim.caller, publicKey: claim.card.publicKey }
      const result = forward ? await forward(who, action, req, rawBody) : await disk.request(who, action)
      if (!result.ok && result.code === 'not-found') return absent()
      if (result.ok && action.act === 'look' && result.act === 'look' && result.team === action.team
        && result.requestId === action.requestId && result.kind === 'folder') {
        const items = directoryItems(action.team, result)
        if (items) return answer(200, { ...result, items })
      }
      return answer(result.ok ? 200 : result.code === 'invalid' ? 400 : 409, result)
    } catch { if (!res.headersSent) answer(503, refused('unresolved')) }
  }
}

export function registerDiskFace(server: WebServer, deps: Admission & Canvas & {
  ctx: Context; home: string; links?: Links; notify?: Notify
  main?: import('../disk/main-roles.ts').MainAuthority
}) {
  const file = join(deps.home, 'a2a', 'shared-disks.json')
  if (!enabled(file)) return
  const capacity = new Capacity(deps.notify)
  const node = new DiskNode({
    main: deps.main,
    binding: team => binding(file, team),
    members: (team, who) => roster(deps, team, who, file),
  }, capacity)
  deps.ctx.effect(() => node.startCleanup(() => Object.keys(config(file)?.teams ?? {})), 'a2a: disk cleanup')
  // A mounted Bash process can grow its overlay without issuing a disk request.
  // Only this host instance owns the observer. Never start a mount or overlap scans.
  deps.ctx.effect(() => {
    let closed = false, checking = false
    const observe = async () => {
      if (checking || closed) return
      checking = true
      try {
        for (const team of Object.keys(config(file)?.teams ?? {})) {
          if (closed) return
          const current = binding(file, team)
          if (current) await capacity.inspect(team, current)
        }
      } catch { /* broken configuration already closes admission */ }
      finally { checking = false }
    }
    const timer = setInterval(() => { void observe() }, 60_000)
    timer.unref()
    void observe()
    return () => { closed = true; clearInterval(timer) }
  })
  const links = deps.links
  if (links && acceptsGuests(file)) {
    deps.ctx.effect(() => registerFace(server, { kind: 'exact', path: peerPath, handler: syncHandler(file, links, node) }), 'a2a: disk link')
  }
  const replica = new Replica(capacity)
  const forward: Forward = async (who, action, req, body) => {
    const { team } = action
    let endpoint
    try { endpoint = owner(file, team) } catch { return refused('not-found') }
    if (!endpoint) return node.request(who, action)
    const local = binding(file, team)
    if (!links || !local) return refused('not-found')
    const authority = digest(endpoint)
    const admitted = () => {
      try {
        const current = binding(file, team)
        const next = owner(file, team)
        const { deposits } = deps
        return !!next && authority === digest(next) && current?.directory === local.directory &&
          current.executable === local.executable && current.quotaMiB === local.quotaMiB &&
          deposits.heldKey(who.handle) === who.publicKey && !!deposits.get(who.handle)
      } catch { return false }
    }
    const reply = await replica.request({ ...local, authority, admitted }, who, action, route(links, endpoint, who, action, req, body))
    return admitted() ? reply : refused('not-found')
  }
  deps.ctx.effect(() => {
    return registerFace(server, { kind: 'exact', path: '/a2a/disk', handler: diskHandler(deps, node, forward) })
  }, 'a2a: shared disk')
  return node
}
