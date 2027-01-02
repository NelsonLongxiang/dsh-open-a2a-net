/** Only the owner's three reads. Never dispatch to a signed member action or choose a peer from the request. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type WebServer from '@deepseek-ai/dsh-host-webserver'
import { DiskError, invalid, isCommit } from '../disk/address.ts'
import type { Capacity } from '../disk/capacity.ts'
import { OwnerDisks, type DiskQuery } from '../disk/owner.ts'
import { digest } from '../disk/outbox.ts'
import type { Machine } from '../machine.ts'
import { browserOwnerProof } from '../superagent/host/owner-proof.ts'
import { newOwnerAuditRequestId, OWNER_REQUEST_ID, OWNER_REQUEST_ID_HEADER } from '../user-sessions.ts'
import { registerFace } from './route-policy.ts'

type Handler = (req: IncomingMessage, res: ServerResponse) => void
type View = DiskQuery['view']
const prefix = '/__dsh_a2a/user/'
const views = [
  { view: 'disks', path: '/__dsh_a2a/user/disks' },
  { view: 'disk', path: '/__dsh_a2a/user/disk' },
  { view: 'disk/file', path: '/__dsh_a2a/user/disk/file' },
] as const

export function parseDiskQuery(view: View, url: string): DiskQuery {
  if (url.split('?')[0] !== prefix + view || url.includes('#') || /%(?![0-9a-f]{2})/i.test(url)) invalid()
  const params = new URL(url, 'http://x').searchParams
  const fields = view === 'disks' ? [] : view === 'disk' ? ['team', 'section', 'limit', 'cursor', 'prefix', 'proposal', 'version'] : ['team', 'at']
  for (const [key, value] of params) {
    if (key === 'request_id' && params.getAll(key).length === 1 && OWNER_REQUEST_ID.test(value)) continue
    if (!fields.includes(key) || params.getAll(key).length !== 1 || !value || value.includes('\uFFFD')) invalid()
  }
  if (view === 'disks') return { view }
  const team = params.get('team') ?? invalid()
  if (view === 'disk/file') return { view, team, at: params.get('at') ?? invalid() }
  const section = params.get('section')
  if (section !== 'versions' && section !== 'conflicts' && section !== 'drafts' && section !== 'files' &&
    section !== 'proposals' && section !== 'main-history') invalid()
  const proposal = params.get('proposal')
  const version = params.get('version')
  if (proposal !== null && (section !== 'proposals' || !/^[a-f0-9]{64}$/.test(proposal))) invalid()
  if (version !== null && (section !== 'main-history' || !isCommit(version))) invalid()
  const folder = params.get('prefix')
  if (folder !== null && section !== 'files') invalid()
  const cursor = params.get('cursor') ?? undefined
  const size = params.get('limit') ?? '20'
  if (!/^(?:[1-9]|[1-9]\d|100)$/.test(size) || (cursor && !/^[a-f0-9]{64}$/.test(cursor))) invalid()
  return { view, team, section, limit: Number(size), cursor, ...(folder && { prefix: folder }),
    ...(proposal && { proposal }), ...(version && { version }) }
}

function json(res: ServerResponse, status: number, data: object) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(data))
}

function refuse(res: ServerResponse, code: string) {
  if (code === 'owner-delegate-scope') return json(res, 403, { ok: false, code })
  return json(res, 404, { ok: false, code: 'not-found' })
}

export function readDisk(view: View, disks: Pick<OwnerDisks, 'session'>, connection: () => unknown,
  machine: () => Machine | undefined, active = () => true) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    if (!active()) return refuse(res, 'inactive')
    if (req.method !== 'GET') return json(res, 405, { ok: false, code: 'method' })
    const prove = () => browserOwnerProof(connection(), req, { deferAudit: true })
    const proof = prove()
    if (!proof.ok) return refuse(res, proof.code)
    // Never treat a missing scope as consent, including a legacy delegate on an alternate URL spelling.
    if (proof.delegate && !proof.scope?.includes('disk.read')) return json(res, 403, { ok: false, code: 'owner-delegate-scope' })
    let target: string | undefined
    const given = new URL(req.url ?? '/', 'http://x').searchParams.get('request_id') ?? req.headers[OWNER_REQUEST_ID_HEADER]
    const id = typeof given === 'string' && OWNER_REQUEST_ID.test(given) ? given : newOwnerAuditRequestId()
    res.setHeader('X-DSH-Request-Id', id)
    const audit = (outcome: string) => proof.commit({ action: 'disk.read', target, view, request_id: id, outcome })
    const failed = () => json(res, 503, { ok: false, code: 'audit' })
    let session: ReturnType<OwnerDisks['session']> | undefined
    // Recheck refusals too. A late quota or mount failure must not reveal a disk after revocation.
    const permitted = () => {
      if (!active()) return false
      const fresh = prove()
      if (!fresh.ok || fresh.delegate?.id !== proof.delegate?.id ||
        (fresh.delegate && !fresh.scope?.includes('disk.read'))) return false
      try { session?.check() } catch { return false }
      return true
    }
    const revoked = () => {
      audit('not-found')
      return refuse(res, 'inactive')
    }
    let data
    try {
      if (given !== undefined && given !== id) invalid()
      if (req.headers.range !== undefined && view !== 'disk/file') invalid()
      const request = parseDiskQuery(view, req.url ?? '')
      target = digest(request)
      session = disks.session(machine())
      data = await session.read(request, { range: req.headers.range, ifRange: req.headers['if-range']?.toString() })
    } catch (err) {
      if (!permitted()) return revoked()
      const code = err instanceof DiskError ? err.code : 'unavailable'
      const status = code === 'invalid' ? 400 : code === 'quota' ? 507 :
        code === 'not-found' || code === 'blocked' ? 404 : 503
      const reason = status === 404 ? 'not-found' : status === 503 ? 'unavailable' : code
      if (!audit(reason)) return failed()
      return json(res, status, { ok: false, code: reason })
    }
    if (!permitted()) return revoked()
    if ('kind' in data && data.kind === 'too-large') {
      if (!audit('too-large')) return failed()
      return json(res, 413, { ok: false, code: 'too-large', sizeBytes: data.sizeBytes, bytes: data.sizeBytes, most: data.most })
    }
    if ('kind' in data && data.kind === 'range') {
      if (!audit('range')) return failed()
      res.setHeader('Content-Range', 'bytes */' + String(data.sizeBytes))
      return json(res, 416, { ok: false, code: 'range', bytes: data.sizeBytes })
    }
    if (!audit('ok')) return failed()
    if ('kind' in data && data.kind === 'image') {
      const { part, sizeBytes } = data
      const name = encodeURIComponent(data.name).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase())
      res.writeHead(part.part ? 206 : 200, {
        'Content-Type': data.type, 'Content-Length': data.bytes.length, 'X-Disk-Version': data.version,
        'Last-Modified': new Date(data.modified).toUTCString(), ETag: '"' + data.etag + '"', 'Accept-Ranges': 'bytes',
        ...(part.part && { 'Content-Range': 'bytes ' + part.from + '-' + (part.to - 1) + '/' + sizeBytes }),
        'Content-Disposition': "attachment; filename*=UTF-8''" + name, 'Content-Security-Policy': 'sandbox',
      })
      res.end(data.bytes)
      return
    }
    json(res, 200, { ok: true, ...data })
  }
}

export function registerUserDisks(server: WebServer, deps: {
  ctx: Context; home: string; capacity: Capacity
  controlRoute(handler: Handler, hide: (res: ServerResponse, code: string) => void): Handler
  machine(): Machine | undefined
}) {
  const disks = new OwnerDisks(join(deps.home, 'a2a', 'shared-disks.json'), deps.capacity)
  const connection = () => { try { return deps.ctx.get('connection' as never) } catch { return undefined } }
  for (const { view, path } of views) {
    deps.ctx.effect(() => {
      let active = true
      const handler = deps.controlRoute(readDisk(view, disks, connection, deps.machine, () => active), refuse)
      const remove = registerFace(server, {
        kind: 'exact', path,
        handler: (req, res) => {
          res.setHeader('Cache-Control', 'private, no-store')
          res.setHeader('X-Content-Type-Options', 'nosniff')
          res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox")
          res.setHeader('Referrer-Policy', 'no-referrer')
          handler(req, res)
        },
      })
      return () => { active = false; remove() }
    }, 'a2a: owner disk ' + view)
  }
}
