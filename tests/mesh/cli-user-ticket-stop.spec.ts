// @vitest-environment node
/** #929: the CLI reaches the real team face and persists the existing human-stop record.
 * The outer admission contract is a fixture; credential admission itself remains covered separately.
 */
import { Context } from '@deepseek-ai/cordis'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { mkdirSync, writeFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { routeItem } from '../../src/superagent/host/tools.ts'
import { registerSuperagentFaces, type SuperagentFaceDeps } from '../../src/faces/superagent.ts'
import { cliEnv, tmpHome } from './harness.ts'

it('stops through the real HTTP face and keeps the original human reason across a repeat and store reload', async () => {
  const home = tmpHome()
  const deps = {
    home, canvasTeam: (name: string) => name === 'ops' ? { local: ['session-r', 'session-m'], remote: [] } : undefined,
    logger: { info() {}, warn() {}, error() {} }, deliverToSession: () => true,
    interval: () => () => {}, sessionName: (id: string) => id,
  }
  const h = new SuperagentHost(deps as never)
  const ctx = new Context()
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  try {
    expect(h.saveSettings({ canvas: 'ops', router: 'session-r' }, () => true)).toMatchObject({ ok: true })
    h.start()
    const asked = h.request('isolated fixture work') as { triggerId: string }
    h.pass()
    const accepted = routeItem(h, { trigger_id: asked.triggerId, kind: 'accept', title: 'fixture ticket', scope: 'fixture only', reason: 'fixture request' } as never) as { ticket_id: string }
    expect(accepted.ticket_id).toBeTruthy()
    registerSuperagentFaces(ctx.webServer, {
      ctx, config: { team: 'dsh' }, superagentHost: h,
      superagentTeams: { get: (id?: string) => id === 'ops' ? h : undefined, decisionCards: () => [], health: () => [] },
      controlRoute: handler => (req, res) => {
        if (req.headers['x-api-key'] !== 'fixture-control' || req.headers['x-dsh-owner-delegate'] !== 'dshod_fixture-ticket-stop') {
          res.writeHead(403, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: 'fixture admission' })); return
        }
        handler(req, res)
      },
      readJsonBody: (req, _res, use) => {
        let text = ''; req.on('data', part => { text += String(part) }); req.on('end', () => use(JSON.parse(text)))
      },
    } as SuperagentFaceDeps)
    const base = 'http://127.0.0.1:' + ctx.webServer.port
    const identity = tmpHome()
    mkdirSync(identity, { recursive: true })
    writeFileSync(join(identity, 'owner-delegates.json'), JSON.stringify({ homes: { [base]: { token: 'dshod_fixture-ticket-stop' } } }))
    const run = (reason: string) => promisify(execFile)(process.execPath, [join(process.cwd(), 'cli/a2a.mjs'), '--home', base, '--key', 'fixture-control', 'user', 'ticket', 'stop', accepted.ticket_id, '--team', 'ops', '--reason', reason, '--json'], { env: cliEnv(identity), timeout: 30_000 })
    const first = JSON.parse((await run('owner fixture reason')).stdout)
    expect(first).toMatchObject({ ok: true, ticket: { id: accepted.ticket_id, ended: { by: 'human', outcome: 'stopped', reason: 'owner fixture reason' } } })
    expect(first.ticket.assignments.length).toBeGreaterThan(0)
    expect(first.ticket.assignments.every((assignment: { state: string }) => assignment.state === 'ended')).toBe(true)
    const repeated = JSON.parse((await run('do not replace the original reason')).stdout)
    expect(repeated.ticket.ended).toEqual(first.ticket.ended)
    await h.stop()
    const reopened = new SuperagentHost(deps as never)
    try { expect(reopened.store.tickets.get(accepted.ticket_id)?.ended).toEqual(first.ticket.ended) }
    finally { await reopened.stop() }
  } finally {
    await h.stop()
    await ctx.fiber.dispose()
  }
})
