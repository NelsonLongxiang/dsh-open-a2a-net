// @vitest-environment node
/** What on a host only its owner settles, by a press on that host's page, as the owner's list tells of it wherever that is shown. */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { OwnerClick } from '../../src/owner-clicks.ts'
import { bootNode, mockApiLogin, MockGuiConnection, mockGuiLogin } from './harness.ts'
import { host } from './owner-sessions.ts'

type Host = Awaited<ReturnType<typeof host>>
const withLogin = async (): Promise<Host> => { const h = await host({ peers: [] }); h.node.ctx.plugin(MockGuiConnection); return h }
/** What a page or a program sends, with nothing but these headers. */
const ask = async (base: string, path: string, body?: object, headers: Record<string, string> = {}): Promise<Record<string, any>> => {
  const res = await fetch(`${base}/__dsh_a2a/${path}`, body === undefined ? { headers } : { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
  return { status: res.status, ...await res.json() as object }
}
const start = (h: Host, wants: object) => ask(h.node.baseUrl, 'owner-delegates/pair', { action: 'start', ...wants })
const list = (h: Host, delegate?: string, query = '') => h.call('GET', `user/sessions${query}`, undefined, delegate)

describe('what waits for the owner\'s press, in the owner\'s list', () => {
  it('tells of each program that asks for a delegate, until it is settled, and leads to its row', async () => {
    const h = await withLogin(), before = Date.now()
    expect((await list(h)).clicks).toEqual([])
    const one = await start(h, { name: 'reporter', days: 365, scope: ['session.report'] }), all = await start(h, { name: 'laptop' })
    const said = await list(h), clicks = said.clicks as OwnerClick[], row = (of: Record<string, any>) => ({ id: of.id, kind: 'terminal', code: of.code, since: expect.any(Number), until: Date.parse(of.expiresAt), link: `/__dsh_a2a_nexus/?pairing=${String(of.id)}` })
    expect(clicks).toStrictEqual([{ ...row(one), name: 'reporter', scope: ['session.report'], days: 365 }, { ...row(all), name: 'laptop', scope: ['*'], days: 30 }])
    for (const { since } of clicks) expect(since >= before && since <= Date.now()).toBe(true)
    for (const { secret } of [one, all]) expect(JSON.stringify(said)).not.toContain(secret)
    for (const [action, { id }] of [['pair-approve', one], ['pair-deny', all]] as const) expect(await ask(h.node.baseUrl, 'owner-delegates', { action, id }, mockGuiLogin())).toMatchObject({ ok: true })
    expect((await list(h)).clicks).toEqual([])
  })

  it('is for whoever may read the sessions, and stands in no team\'s own list', async () => {
    const h = await withLogin(), { code } = await start(h, { name: 'laptop' }), may = h.token('session.list', 'session.read')
    expect((await list(h, may)).clicks).toHaveLength(1)
    for (const said of [await list(h, h.token('session.list')), await list(h, may, '?team=dsh/team')]) {
      expect(said).toMatchObject({ status: 200, ok: true }); expect(said).not.toHaveProperty('clicks'); expect(JSON.stringify(said)).not.toContain(code)
    }
  })

  it('tells of another host that asks to be paired', async () => {
    // In one process the proof of the owner is that of the host that came up last.
    const other = await bootNode({ name: 'Other', session: 'other-host', team: 'alpha', sessionNodes: true, peers: [] }), h = await withLogin()
    try {
      other.ctx.plugin(MockGuiConnection)
      const { invite } = await ask(h.node.baseUrl, 'pair', { action: 'invite' }, mockGuiLogin())
      const { pairId } = await ask(other.baseUrl, 'pair', { action: 'propose', invite, targetUrl: h.node.baseUrl }, mockGuiLogin())
      const asked = async (): Promise<Record<string, any>> => (await ask(h.node.baseUrl, 'pair', undefined, mockGuiLogin())).pending[0]
      const { receivedAt, expires, peer } = await asked()
      expect((await list(h)).clicks).toStrictEqual([{ id: pairId, kind: 'host', name: peer.name, since: receivedAt, until: expires, link: `/__dsh_a2a_nexus/?pairing=${String(pairId)}` }])
      expect(await ask(h.node.baseUrl, 'pair', { action: 'reject', pairId }, mockGuiLogin())).toMatchObject({ ok: true })
      expect((await list(h)).clicks).toEqual([])
    } finally { await other.dispose() }
  })
})

it('a page is told whether whoever looks may press, and that somebody looked is written down nowhere', async () => {
  const h = await withLogin(), owner = async (headers?: Record<string, string>) => (await ask(h.node.baseUrl, 'owner-delegates', undefined, headers)).owner
  expect([await owner(mockGuiLogin()), await owner(), await owner(mockApiLogin()), await owner({ 'X-DSH-Owner-Delegate': h.token() })]).toEqual([true, false, false, false])
  for (const name of ['owner-refusals-audit.jsonl', 'owner-delegates-audit.jsonl']) expect(existsSync(join(h.home, 'a2a', name)), name).toBe(false)
})
