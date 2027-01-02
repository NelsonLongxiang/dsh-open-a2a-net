/** Owner-only GETs. The signed team routes and their hand, request numbers and receipts stay separate. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { hostname } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import type WebServer from '@deepseek-ai/dsh-host-webserver'
import type { Machine } from '../machine.ts'
import { ownerRouteAction, scopeRefusal } from '../superagent/host/owner-delegate-scope.ts'
import { browserOwnerProof } from '../superagent/host/owner-proof.ts'
import { ownerLedger, ownerQuery, type OwnerQuery } from '../terminal/owner-view.ts'
import { ownerReadEnabled, type Policy } from '../terminal/settings.ts'
import type { TerminalService } from '../terminal/service.ts'
import { newOwnerAuditRequestId, OWNER_REQUEST_ID, OWNER_REQUEST_ID_HEADER } from '../user-sessions.ts'
import { registerFace } from './route-policy.ts'

type Handler = (req: IncomingMessage, res: ServerResponse) => void
export interface ViewHost {
  ctx: Context
  controlRoute(handler: Handler, refuse: (res: ServerResponse, code: string) => void): Handler
  machine(): Machine | undefined
}
interface Views {
  config: string
  ledger: string
  policy(team: string): Policy
  service: Pick<TerminalService, 'ownerTerminals' | 'ownerScreen'>
}
const paths = { list: '/__dsh_a2a/user/terminals', screen: '/__dsh_a2a/user/terminal/screen', ledger: '/__dsh_a2a/user/terminal/ledger' } as const

function send(res: ServerResponse, status: number, payload: object): void {
  if (res.destroyed || res.writableEnded) return
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  res.end(JSON.stringify(payload))
}
const missing = (res: ServerResponse) => send(res, 404, { ok: false, code: 'not-found' })
// A valid delegate missing the scope gets the same answer for every selector, before any resource lookup.
const refuse = (res: ServerResponse, code: string) =>
  code === scopeRefusal.code ? send(res, 403, scopeRefusal) : missing(res)
const failed = (res: ServerResponse) => send(res, 503, { ok: false, code: 'unavailable' })

function snapshot(host: ViewHost, d: Views, query: OwnerQuery) {
  if (query.view === 'screen') return d.service.ownerScreen(query.address)
  if (query.view === 'ledger') return ownerLedger(d.ledger, query)
  const machine = host.machine()
  const where = machine ? { id: machine.id, name: machine.name } : null
  // An ordinary Windows account may have a host name but no access to the board number.
  const hostName = machine?.name || hostname()
  return { items: d.service.ownerTerminals(query.team).map(row => ({ ...row, host: where, hostName })) }
}

export function registerTerminalViews(server: WebServer, host: ViewHost, d: Views): () => void {
  let active = true
  const register = (view: keyof typeof paths) => {
    const path = paths[view]
    const read = host.controlRoute(async (req, res) => {
      if (!active || req.method !== 'GET' || ownerRouteAction(req) !== 'terminal.read') return missing(res)
      const prove = () => {
        let connection: unknown
        try { connection = host.ctx.get('connection' as never) } catch { /* Missing login service cannot prove a browser. */ }
        return browserOwnerProof(connection, req, { deferAudit: true })
      }
      const proof = prove()
      if (!proof.ok) return refuse(res, proof.code)
      // This identifier belongs to the browser audit only. Never treat it as a
      // stop receipt or pass it to the signed terminal service.
      const params = new URL(req.url!, 'http://local').searchParams
      const given = params.get('request_id') ?? req.headers[OWNER_REQUEST_ID_HEADER]
      const valid = typeof given === 'string' && OWNER_REQUEST_ID.test(given) && params.getAll('request_id').length <= 1
      const id = valid ? given : newOwnerAuditRequestId()
      res.setHeader('X-DSH-Request-Id', id)
      if (valid) params.delete('request_id')
      const query = ownerQuery(view, params)
      const allowed = () => active && ownerReadEnabled(d.config) &&
        (query?.team === undefined || d.policy(query.team).on)
      const audit = (outcome: string) => proof.commit({ action: 'terminal.' + view, request_id: id, outcome, ...(query?.team && { target: query.team }) })
      if (!query || !allowed()) { audit('not-found'); return missing(res) }
      let value, unavailable = false
      try { value = await snapshot(host, d, query) }
      catch { unavailable = true }
      // A slow PTY read may outlive the login, delegate, binding, terminal or this plugin.
      const current = prove()
      if (!current.ok || current.delegate?.id !== proof.delegate?.id || !allowed()) {
        audit('not-found')
        return missing(res)
      }
      if (unavailable) { audit('unavailable'); return failed(res) }
      if (!value) { audit('not-found'); return missing(res) }
      if (!audit('ok')) return failed(res)
      send(res, 200, { ...value, asOf: Date.now() })
    }, refuse)
    return registerFace(server, { kind: 'exact', path, handler: read })
  }
  const dispose = [register('list'), register('screen'), register('ledger')]
  return () => { active = false; for (const remove of dispose) remove() }
}
