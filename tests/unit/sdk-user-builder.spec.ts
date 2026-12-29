// @vitest-environment node
/** #903 S1: the user client's builder methods — what they send, what they refuse locally, and that they never resend. */
import { describe, expect, it, vi } from 'vitest'
import { acceptScopedUserDelegate, createUserClient } from '../../src/sdk/user.ts'
import { browserOwnerProof, configureOwnerDelegates, scopedOwnerControl } from '../../src/superagent/host/owner-proof.ts'
import { builderBodyAction, ownerRouteAction, ownerRouteActions, validOwnerScope, type OwnerAction } from '../../src/superagent/host/owner-delegate-scope.ts'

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
  it('accepts the four builder names and still refuses any name that is not an action', () => {
    expect(validOwnerScope(['builder.read', 'builder.request', 'builder.review', 'builder.withdraw'])).toBe(true)
    expect(validOwnerScope(['builder'])).toBe(false)
    expect(validOwnerScope(['builder.approve'])).toBe(false)
    expect(validOwnerScope(['builder.answer'])).toBe(false)
  })
  it('opens the builder POST door to any of the three write actions and to no other; every other route keeps its one action', () => {
    expect(ownerRouteActions({ method: 'POST', url: '/__dsh_a2a/superagent/builder?x=1' })).toEqual(['builder.request', 'builder.review', 'builder.withdraw'])
    expect(ownerRouteActions({ method: 'GET', url: '/__dsh_a2a/superagent/builder?view=inventory' })).toEqual(['builder.read'])
    expect(ownerRouteActions({ method: 'POST', url: '/__dsh_a2a/superagent/decisions' })).toEqual(['decision.decide'])
    expect(ownerRouteActions({ method: 'POST', url: '/__dsh_a2a/superagent/builder/other' })).toEqual([])
    expect(ownerRouteActions({ method: 'DELETE', url: '/__dsh_a2a/superagent/builder' })).toEqual([])
  })
  it('opens the prompt to whoever may bring an agent\'s words, the owner\'s own or a deputy\'s', () => {
    expect(ownerRouteActions({ method: 'POST', url: '/__dsh_a2a/user/session/prompt' })).toEqual(['session.prompt', 'session.owner-voice', 'session.owner-deputy'])
    expect(ownerRouteActions({ method: 'GET', url: '/__dsh_a2a/user/session/prompt' })).toEqual([])
  })
  it('lets whoever may bring words come up to what only the owner\'s own may do: pictures, answers, new sessions, rename, schedules; each of these refuses an agent itself', () => {
    for (const one of ['image', 'answer', 'open', 'rename']) expect(ownerRouteActions({ method: 'POST', url: `/__dsh_a2a/user/session/${one}?id=x` }), one).toEqual(['session.prompt', 'session.owner-voice'])
    expect(ownerRouteActions({ method: 'GET', url: '/__dsh_a2a/user/session/rename?id=x' })).toEqual([])
    expect(ownerRouteActions({ method: 'GET', url: '/__dsh_a2a/user/schedules' })).toEqual(['session.prompt', 'session.owner-voice'])
    expect(ownerRouteActions({ method: 'POST', url: '/__dsh_a2a/user/schedules' })).toEqual([])
    expect(ownerRouteActions({ method: 'GET', url: '/__dsh_a2a/user/session/image?id=x' })).toEqual([])
  })
  it('maps a body action to the one scope it needs, and an unknown one to none', () => {
    expect(['request', 'answer', 'review', 'withdraw'].map(builderBodyAction)).toEqual(['builder.request', 'builder.request', 'builder.review', 'builder.withdraw'])
    for (const other of ['approve', 'apply', 'toString', '', undefined, null, 1, ['review']]) expect(builderBodyAction(other), String(other)).toBeUndefined()
  })
})

describe('the owner-proof door of the builder POST (#903 903-1a)', () => {
  it('both layers admit a scope with any builder write and refuse one with none, before any body is read', () => {
    const request = { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: { 'x-dsh-owner-delegate': 't' } }
    const holding = (scope: readonly OwnerAction[]) => configureOwnerDelegates({ check: () => ({ ok: true, id: 'd1', name: 'D', scope }), audit: () => true })
    try {
      for (const action of ['builder.request', 'builder.review', 'builder.withdraw'] as const) {
        holding([action])
        expect(scopedOwnerControl(request), action).toBe(true)
        expect(browserOwnerProof(undefined, request, { deferAudit: true }), action).toMatchObject({ ok: true, scope: [action] })
      }
      for (const scope of [['builder.read'], ['decision.decide', 'team.read'], []] as const) {
        holding(scope)
        expect(scopedOwnerControl(request), scope.join()).toBe(false)
        expect(browserOwnerProof(undefined, request, { deferAudit: true }), scope.join()).toMatchObject({ ok: false, status: 403, code: 'owner-delegate-scope' })
      }
    } finally { configureOwnerDelegates(undefined) }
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

  it('preserves extra refusal fields (why, next, confirm, request_id, etc.) while keeping ok/status/code/error authoritative', async () => {
    const windowRefused = scoped(['session.owner-voice'], vi.fn<typeof globalThis.fetch>(async () =>
      json(409, { ok: false, code: 'window', error: 'a question stands open', why: 'dialog', confirm: 'ABCD', next: 'use session/answer', request_id: 'r-1', status: 'spoofed' })))
    const res = await windowRefused.prompt('claude-code:one', { mode: 'steer', text: 'hi' })
    expect(res).toEqual({
      ok: false, status: 409, code: 'window', error: 'a question stands open',
      why: 'dialog', confirm: 'ABCD', next: 'use session/answer', request_id: 'r-1',
    })
    if (!res.ok) {
      expect(res.why).toBe('dialog')
      expect(res.confirm).toBe('ABCD')
      expect(res.next).toBe('use session/answer')
      expect(res.request_id).toBe('r-1')
    }
    // Non-JSON refusal still yields the fallback shape without crashing
    const plain502 = scoped(['session.list'], vi.fn<typeof globalThis.fetch>(async () => new Response('bad gateway', { status: 502 })))
    expect(await plain502.sessions()).toEqual({ ok: false, status: 502, code: 'node-refused', error: 'the node refused the request' })
  })

  it('offers no approve or apply method: carrying out a blueprint stays with the owner', () => {
    const c = scoped(['builder.read'], vi.fn<typeof globalThis.fetch>())
    expect(Object.keys(c.builder).sort()).toEqual(['answer', 'blueprint', 'builders', 'inventory', 'plan', 'request', 'review', 'thread', 'withdraw'])
  })

  it('sends review and withdraw as their own body actions, with only the fields given', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => json(200, { ok: true }))
    const reviewer = scoped(['builder.review'], fetch)
    const withdrawer = scoped(['builder.withdraw'], fetch)
    const sha = 'a'.repeat(64)
    await reviewer.builder.review({ blueprint: ' bp-1 ', sha256: ' ' + sha + ' ', verdict: 'changes', notes: 'narrow it' })
    await reviewer.builder.review({ blueprint: 'bp-1', sha256: sha, verdict: 'pass' })
    await withdrawer.builder.withdraw({ blueprint: ' bp-1 ', reason: 'superseded' })
    await withdrawer.builder.withdraw({ blueprint: 'bp-1' })
    expect(fetch.mock.calls.map(call => JSON.parse(String((call[1] as RequestInit).body)))).toStrictEqual([
      { action: 'review', blueprint: 'bp-1', sha256: sha, verdict: 'changes', notes: 'narrow it' },
      { action: 'review', blueprint: 'bp-1', sha256: sha, verdict: 'pass' },
      { action: 'withdraw', blueprint: 'bp-1', reason: 'superseded' },
      { action: 'withdraw', blueprint: 'bp-1' },
    ])
    for (const call of fetch.mock.calls) {
      expect(String(call[0])).toBe(BASE + '/__dsh_a2a/superagent/builder')
      expect((call[1] as RequestInit).method).toBe('POST')
    }
  })

  it('review and withdraw each need their own action: request, read and each other do not imply them; blanks never leave', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => json(200, { ok: true }))
    const input = { blueprint: 'bp-1', sha256: 'a'.repeat(64), verdict: 'pass' as const }
    for (const scope of [['builder.read', 'builder.request', 'builder.withdraw'], ['session.list']] as const) {
      expect(await scoped(scope, fetch).builder.review(input)).toEqual({ ok: false, status: 403, code: 'owner-delegate-scope', error: 'the scoped delegate does not carry builder.review' })
    }
    for (const scope of [['builder.read', 'builder.request', 'builder.review'], ['session.list']] as const) {
      expect(await scoped(scope, fetch).builder.withdraw({ blueprint: 'bp-1' })).toEqual({ ok: false, status: 403, code: 'owner-delegate-scope', error: 'the scoped delegate does not carry builder.withdraw' })
    }
    const both = scoped(['builder.review', 'builder.withdraw'], fetch)
    expect(await both.builder.request({ builder: 'b1', scene: 's', text: 't' })).toMatchObject({ ok: false, code: 'owner-delegate-scope' })
    for (const blank of [{ ...input, blueprint: ' ' }, { ...input, sha256: '' }, { ...input, verdict: '' as 'pass' }]) {
      expect(await both.builder.review(blank)).toMatchObject({ ok: false, status: 400, code: 'invalid-argument' })
    }
    expect(await both.builder.withdraw({ blueprint: ' ' })).toMatchObject({ ok: false, status: 400, code: 'invalid-argument', error: 'blueprint is required' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('a review or withdrawal that did not complete is outcome-unknown, says to read the blueprint back, and is not resent', async () => {
    const lost = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error('socket hang up'))
    const c = scoped(['builder.review', 'builder.withdraw'], lost)
    for (const out of [await c.builder.review({ blueprint: 'bp-1', sha256: 'a'.repeat(64), verdict: 'pass' }), await c.builder.withdraw({ blueprint: 'bp-1' })]) {
      expect(out).toMatchObject({ ok: false, status: 0, code: 'outcome-unknown' })
      expect(!out.ok && out.error).toContain('read the blueprint back')
    }
    expect(lost).toHaveBeenCalledTimes(2)
    // A node that does not know the new scopes answers with its own refusal; the client reports it and does not fall back.
    const old = vi.fn<typeof globalThis.fetch>(async () => json(403, { ok: false, code: 'owner-delegate-scope', error: 'not in scope' }))
    expect(await scoped(['builder.withdraw'], old).builder.withdraw({ blueprint: 'bp-1' })).toEqual({ ok: false, status: 403, code: 'owner-delegate-scope', error: 'not in scope' })
    expect(old).toHaveBeenCalledTimes(1)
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
