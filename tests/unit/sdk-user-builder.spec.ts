// @vitest-environment node
/** #903 S1: the user client's builder methods — what they send, what they refuse locally, and that they never resend. */
import { describe, expect, it, vi } from 'vitest'
import { acceptScopedUserDelegate, createUserClient } from '../../src/sdk/user.ts'
import { ownerRouteAction, validOwnerScope, type OwnerAction } from '../../src/superagent/host/owner-delegate-scope.ts'

const BASE = 'https://node.example'
const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
const scoped = (scope: readonly OwnerAction[], fetch: typeof globalThis.fetch) => {
  const accepted = acceptScopedUserDelegate(scope, { state: 'approved', scope, token: 'tok-' + scope.join('+') })
  if (!accepted.ok) throw new Error(accepted.code)
  return createUserClient({ baseUrl: BASE, delegate: accepted.delegate, onBehalfOf: { id: 'p1', name: 'Pat' }, fetch })
}

describe('the scope table (#903 S1)', () => {
  it('maps the builder face to builder.read (GET) and builder.request (POST), whatever the query', () => {
    expect(ownerRouteAction({ method: 'GET', url: '/__dsh_a2a/superagent/builder?view=thread&id=br-1' })).toBe('builder.read')
    expect(ownerRouteAction({ method: 'POST', url: '/__dsh_a2a/superagent/builder' })).toBe('builder.request')
    expect(ownerRouteAction({ method: 'DELETE', url: '/__dsh_a2a/superagent/builder' })).toBeUndefined()
    expect(ownerRouteAction({ method: 'GET', url: '/__dsh_a2a/superagent/builder/other' })).toBeUndefined()
  })
  it('accepts the two new names and still refuses any name that is not an action (no review or withdraw scope yet)', () => {
    expect(validOwnerScope(['builder.read', 'builder.request'])).toBe(true)
    expect(validOwnerScope(['builder.review'])).toBe(false)
    expect(validOwnerScope(['builder.withdraw'])).toBe(false)
    expect(validOwnerScope(['builder'])).toBe(false)
  })
})

describe('createUserClient().builder', () => {
  it('sends the four reads as GET with the delegate and attribution, and no control key', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => json(200, { ok: true }))
    const c = scoped(['builder.read'], fetch)
    await c.builder.inventory(); await c.builder.builders(); await c.builder.thread(' br-1 '); await c.builder.blueprint('bp-9')
    const urls = fetch.mock.calls.map(call => String(call[0]))
    expect(urls).toEqual([
      BASE + '/__dsh_a2a/superagent/builder?view=inventory',
      BASE + '/__dsh_a2a/superagent/builder?view=builders',
      BASE + '/__dsh_a2a/superagent/builder?view=thread&id=br-1',
      BASE + '/__dsh_a2a/superagent/builder?view=blueprint&id=bp-9',
    ])
    for (const call of fetch.mock.calls) {
      const init = call[1] as RequestInit & { headers: Record<string, string> }
      expect(init.method).toBe('GET')
      expect(init.redirect).toBe('error')
      expect(init.headers['x-dsh-owner-delegate']).toBe('tok-builder.read')
      expect(init.headers['x-dsh-on-behalf-of']).toBe(JSON.stringify({ id: 'p1', name: 'Pat' }))
      expect(init.headers['x-api-key']).toBeUndefined()
    }
  })

  it('posts a request and an answer with exactly the fields the face reads', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => json(200, { ok: true, id: 'br-1', builder: 'b1', delivered: true, at: 'now' }))
    const c = scoped(['builder.request'], fetch)
    expect(await c.builder.request({ builder: 'b1', scene: 'qa', text: 'draft it', plan: 'plan-1' })).toMatchObject({ ok: true, id: 'br-1' })
    expect(await c.builder.request({ builder: 'b1', scene: 'qa', text: 'no plan' })).toMatchObject({ ok: true })
    expect(await c.builder.answer({ id: ' br-1 ', text: 'use repo x' })).toMatchObject({ ok: true })
    const bodies = fetch.mock.calls.map(call => JSON.parse(String((call[1] as RequestInit).body)))
    expect(bodies).toEqual([
      { action: 'request', builder: 'b1', scene: 'qa', text: 'draft it', plan: 'plan-1' },
      { action: 'request', builder: 'b1', scene: 'qa', text: 'no plan' },
      { action: 'answer', id: 'br-1', text: 'use repo x' },
    ])
    for (const call of fetch.mock.calls) expect((call[1] as RequestInit).method).toBe('POST')
  })

  it('refuses locally, with no request at all, what the delegate does not carry or what is blank', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => json(200, { ok: true }))
    const reader = scoped(['builder.read'], fetch)
    const requester = scoped(['builder.request'], fetch)
    const other = scoped(['session.list'], fetch)
    expect(await reader.builder.request({ builder: 'b1', scene: 's', text: 't' })).toEqual({ ok: false, status: 403, code: 'owner-delegate-scope', error: 'the scoped delegate does not carry builder.request' })
    expect(await reader.builder.answer({ id: 'br-1', text: 't' })).toMatchObject({ ok: false, code: 'owner-delegate-scope' })
    expect(await requester.builder.inventory()).toMatchObject({ ok: false, status: 403, code: 'owner-delegate-scope' })
    expect(await requester.builder.thread('br-1')).toMatchObject({ ok: false, code: 'owner-delegate-scope' })
    expect(await other.builder.builders()).toMatchObject({ ok: false, code: 'owner-delegate-scope' })
    expect(await reader.builder.thread('  ')).toMatchObject({ ok: false, status: 400, code: 'invalid-argument' })
    expect(await reader.builder.blueprint('')).toMatchObject({ ok: false, status: 400, code: 'invalid-argument' })
    expect(await requester.builder.request({ builder: 'b1', scene: ' ', text: 't' })).toMatchObject({ ok: false, status: 400, code: 'invalid-argument', error: 'scene is required' })
    expect(await requester.builder.answer({ id: 'br-1', text: '' })).toMatchObject({ ok: false, code: 'invalid-argument' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('a legacy delegate is not scope-checked on the client (the node decides)', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => json(200, { ok: true, builders: [] }))
    const c = createUserClient({ baseUrl: BASE, controlKey: 'k', delegate: 'legacy-token', fetch })
    expect(await c.builder.builders()).toMatchObject({ ok: true })
    expect((fetch.mock.calls[0]![1] as { headers: Record<string, string> }).headers['x-api-key']).toBe('k')
  })

  it('a write that did not complete is outcome-unknown and is never resent; a node refusal passes through as it is', async () => {
    const lost = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error('socket hang up'))
    const c = scoped(['builder.read', 'builder.request'], lost)
    const out = await c.builder.request({ builder: 'b1', scene: 's', text: 't' })
    expect(out).toMatchObject({ ok: false, status: 0, code: 'outcome-unknown' })
    expect(!out.ok && out.error).toContain('never resends')
    expect(await c.builder.answer({ id: 'br-1', text: 't' })).toMatchObject({ ok: false, code: 'outcome-unknown' })
    expect(lost).toHaveBeenCalledTimes(2)
    // A read that did not complete is a plain unavailable node: nothing was changed.
    expect(await c.builder.inventory()).toMatchObject({ ok: false, status: 0, code: 'node-unavailable' })
    const refused = scoped(['builder.request'], vi.fn<typeof globalThis.fetch>(async () => json(409, { ok: false, code: 'not-builder', error: 'target session is not a live team builder session' })))
    expect(await refused.builder.request({ builder: 'm1', scene: 's', text: 't' })).toEqual({ ok: false, status: 409, code: 'not-builder', error: 'target session is not a live team builder session' })
  })

  it('has no review or withdraw method: those stay with the owner', () => {
    const c = scoped(['builder.read'], vi.fn<typeof globalThis.fetch>())
    expect(Object.keys(c.builder).sort()).toEqual(['answer', 'blueprint', 'builders', 'inventory', 'request', 'thread'])
  })

  it('#1088 Slice 2: team(teamId?, query?) forwards only/open/summaryMax/summary and stays unchanged when omitted', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => json(200, { ok: true, tickets: [] }))
    const c = createUserClient({ baseUrl: BASE, controlKey: 'k', delegate: 'legacy-token', fetch })
    await c.team()
    expect(String(fetch.mock.calls[0]![0])).toBe(`${BASE}/__dsh_a2a/superagent`)
    await c.team('ops')
    expect(String(fetch.mock.calls[1]![0])).toBe(`${BASE}/__dsh_a2a/superagent?teamId=ops`)
    await c.team('ops', { only: ['tickets', 'health'], openOnly: true, summaryMax: 120, summary: true })
    const url = new URL(String(fetch.mock.calls[2]![0]))
    expect(url.pathname).toBe('/__dsh_a2a/superagent')
    expect(Object.fromEntries(url.searchParams)).toEqual({ teamId: 'ops', only: 'tickets,health', open: '1', summaryMax: '120', summary: '1' })
    // #1122 评审遗留的存活变异：把 openOnly 的处理改成恒发 open=1 后没有用例失败——这一条钉住「显式 false 必须发 open=0」。
    await c.team('ops', { openOnly: false })
    expect(new URL(String(fetch.mock.calls[3]![0])).searchParams.get('open')).toBe('0')
  })
})
