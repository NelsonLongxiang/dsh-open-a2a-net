/**
 * HTTP face for the owner's page: `GET /__dsh_a2a/user/teams`, the plain teams of this host and who is in them (`src/team-roster.ts`).
 *
 * For the owner at the host's own login, and for a delegate whose scope names `session.list`.
 * @module @nelsonlongxiang/dsh-open-a2a-net/faces/teams
 */
import type { Context } from '@deepseek-ai/cordis'
import type WebServer from '@deepseek-ai/dsh-host-webserver'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { browserOwnerProof } from '../superagent/host/owner-proof.ts'
import type { Team } from '../team-roster.ts'
import { registerFace } from './route-policy.ts'
import { userSessionRefusalNext } from './user-sessions.ts'

export interface TeamFaceDeps {
  readonly ctx: Context
  readonly controlRoute: (handler: (req: IncomingMessage, res: ServerResponse) => void) => (req: IncomingMessage, res: ServerResponse) => void
  /** The plain teams of this host as they are now. */
  readonly teams: () => Promise<readonly Team[]>
}

interface Refusal { readonly status: number; readonly code: string; readonly error: string; readonly next?: string }

export function registerTeamFaces(server: WebServer, d: TeamFaceDeps): void {
  d.ctx.effect(() => registerFace(server, { kind: 'exact', path: '/__dsh_a2a/user/teams', handler: d.controlRoute(async (req, res) => {
    const answer = (status: number, value: object): void => {
      const payload = JSON.stringify(value)
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), 'Cache-Control': 'no-store' })
      res.end(payload)
    }
    const refuse = ({ status, next, ...why }: Refusal): void => { answer(status, { ok: false, ...why, next: next ?? userSessionRefusalNext(why.code) }) }
    if (req.method !== 'GET') { refuse({ status: 405, code: 'method', error: 'method must be GET' }); return }
    const proof = browserOwnerProof((() => { try { return d.ctx.get('connection') as unknown } catch { return undefined } })(), req, { deferAudit: true })
    if (!proof.ok) { refuse(proof); return }
    const teams = await d.teams()
    if (!proof.commit({ action: 'teams' })) { refuse({ status: 503, code: 'audit', error: '审计记录写不进去，未执行操作。' }); return }
    answer(200, { ok: true, teams })
  }) }), 'a2a: /__dsh_a2a/user/teams route')
}
