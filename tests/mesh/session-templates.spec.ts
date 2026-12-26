// @vitest-environment node
/** The prompt templates of a session over the host's address: the plugin beside this one keeps them, behind the host's login. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it } from 'vitest'
import { bootNode, MockGuiConnection, reservePort } from './harness.ts'
import { ASKS, HAS, host } from './owner-sessions.ts'

const APART = 'session-cccccccc55556666'
/** A host with that plugin. As from DSH 0.3.0 on, nobody comes to its route without a decision that names who it is. */
async function made(more: Partial<Parameters<typeof bootNode>[0]> = {}) {
  const h = await host({ stored: {}, ...more }), { ctx } = h.node, came: unknown[] = []; h.begin(APART); await ctx.plugin(MockGuiConnection)
  const decide = ctx.bail.bind(ctx) as (name: string, request: unknown, policy: string) => { kind: string; peer?: unknown } | undefined
  const web = ctx.get('webServer' as never) as unknown as { register(route: { kind: string; path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }): () => void }
  const plugin = (): (() => void) => web.register({ kind: 'prefix', path: '/plugins/dsh-prompt-templates', handler: (req, res) => {
    const decided = decide('webserver/authorize', { headers: req.headers }, 'required')
    came.push([req.method, req.url, (decided?.peer as { id?: string } | undefined)?.id])
    if (decided?.kind !== 'allow' || decided.peer === undefined) { res.writeHead(401).end('unauthorized'); return }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ items: [
      { id: 'a', name: '开工', content: '先读状态。', scope: 'global', session_id: null, category: null }, { id: 'b', name: '交接', content: '写四行。', scope: 'session', session_id: HAS, category: '工坊' },
    ] }))
  } })
  const get = (id: string, by = h.token('session.read')): Promise<Record<string, unknown>> => h.call('GET', `user/session/templates?id=${id}`, undefined, by)
  return { ...h, came, plugin, get, lines: () => h.audit().filter(({ action }) => action === 'templates').map(({ target, outcome, code }) => [target, outcome, code]) }
}
const EVERY = { id: 'a', title: '开工', scope: 'global', text: '先读状态。' }

describe('the prompt templates of a session', () => {
  it('are given of one that is loaded and of one that sleeps, which is not loaded for it', async () => {
    const h = await made(); h.plugin()
    expect(await h.get(ASKS)).toEqual({ status: 200, ok: true, id: ASKS, templates: [EVERY] })
    expect(await h.get(HAS)).toEqual({ status: 200, ok: true, id: HAS, templates: [EVERY, { id: 'b', title: '交接', scope: 'session', category: '工坊', text: '写四行。' }] })
    expect(h.controller.resolveAgent).not.toHaveBeenCalled(); expect(h.came).toEqual(Array(2).fill(['GET', '/plugins/dsh-prompt-templates/templates', 'fixture-browser-owner']))
    // That was for these two requests alone.
    expect((await fetch(`${h.node.baseUrl}/plugins/dsh-prompt-templates/templates`)).status).toBe(401)
    expect(h.lines()).toEqual([[ASKS, undefined, undefined], [HAS, undefined, undefined]])
  })

  it('are for whom may read the session, and of sessions of this host that joined', async () => {
    const h = await made(); h.plugin()
    expect(await h.get(ASKS, h.token('session.list', 'session.prompt'))).toMatchObject({ status: 403, code: 'owner-delegate-scope' }); expect(await h.get(ASKS, h.token())).toMatchObject({ status: 200 })
    expect(await h.call('POST', 'user/session/templates', { id: ASKS }, h.token())).toMatchObject({ status: 405, code: 'method' })
    for (const [id, status, code] of [['nobody', 400, 'id'], [APART, 404, 'unknown-session']] as const) expect(await h.get(id)).toMatchObject({ status, code, next: expect.any(String) })
    expect(h.came).toHaveLength(1); expect(h.lines()).toEqual([[ASKS, undefined, undefined], [undefined, 'refused', 'id'], [APART, 'refused', 'unknown-session']])
  })

  it('come the same way when they are asked for at the port for other hosts', async () => {
    const peerPort = await reservePort(), h = await made({ peerPort, peerHost: '127.0.0.1' }); h.plugin()
    const res = await fetch(`http://127.0.0.1:${String(peerPort)}/__dsh_a2a/user/session/templates?id=${ASKS}`, { headers: { 'x-dsh-owner-delegate': h.token('session.read') } })
    expect([res.status, await res.json()]).toEqual([200, { ok: true, id: ASKS, templates: [EVERY] }])
  })

  it('are not there on a host without that plugin', async () => {
    const h = await made(); expect(await h.get(ASKS)).toMatchObject({ status: 501, ok: false, code: 'no-template-plugin', next: expect.stringContaining('dsh-prompt-templates') })
  })
})
