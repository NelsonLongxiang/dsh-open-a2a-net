// @vitest-environment node
/** #903: the SDK's read-only plan roll-up — one client per node, and the same report `a2a-net user builder plan` builds. */
import { describe, expect, it, vi } from 'vitest'
import { INVENTORY_VIEW_LIMIT, PLAN_BLUEPRINTS_PER_NODE_MAX, collectPlan } from '../../cli/user-plan.mjs'
import { acceptScopedUserDelegate, collectBuilderPlan, createUserClient } from '../../src/sdk/user.ts'
import type { OwnerAction } from '../../src/superagent/host/owner-delegate-scope.ts'

const PATH = '/__dsh_a2a/superagent/builder'
const A = 'https://a.example', B = 'https://b.example'
const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })

interface Node { blueprints: Record<string, unknown>[]; unreadable?: string[]; refuse?: string; listed?: number; total?: number | false; planView?: Record<string, unknown> }
/** The builder reads a node serves, as parsed bodies; the CLI and the SDK are fed from the same function. A node without `planView` is an older one. */
function answer(node: Node, query: URLSearchParams): { status: number; body: Record<string, unknown> } {
  if (node.refuse !== undefined) return { status: 403, body: { ok: false, code: node.refuse, error: 'refused: ' + node.refuse } }
  if (query.get('view') === 'plan') {
    return node.planView === undefined ? { status: 400, body: { ok: false, code: 'view', error: 'view must be inventory or blueprint' } } : { status: 200, body: { ok: true, plan: node.planView } }
  }
  if (query.get('view') === 'inventory') {
    return { status: 200, body: { ok: true, staffing: node.blueprints.slice(-(node.listed ?? INVENTORY_VIEW_LIMIT)).map(b => ({ id: b.id, state: b.state })), ...(node.total === false ? {} : { staffingTotal: node.total ?? node.blueprints.length }) } }
  }
  const id = query.get('id') ?? ''
  if (node.unreadable?.includes(id)) return { status: 500, body: { ok: false, code: 'boom', error: 'could not read' } }
  return { status: 200, body: { ok: true, blueprint: node.blueprints.find(b => b.id === id)! } }
}
function world(nodes: Record<string, Node>) {
  const requests: { url: URL; method: string; token: string }[] = []
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = new URL(String(input))
    requests.push({ url, method: String(init?.method), token: (init?.headers as Record<string, string>)['x-dsh-owner-delegate']! })
    const out = answer(nodes[url.origin]!, url.searchParams)
    return json(out.status, out.body)
  })
  const source = (home: string, scope: readonly OwnerAction[] = ['builder.read']) => {
    const accepted = acceptScopedUserDelegate(scope, { state: 'approved', scope, token: 'token-of ' + home })
    if (!accepted.ok) throw new Error(accepted.code)
    return { home, client: createUserClient({ baseUrl: home, delegate: accepted.delegate, fetch }) }
  }
  const cli = (bases: string[], plan: string) => collectPlan({ bases, plan, path: PATH, read: async (path: string, base: string) => answer(nodes[base]!, new URL(path, base).searchParams).body })
  return { fetch, requests, source, cli }
}
const bp = (id: string, extra: Record<string, unknown> = {}) => ({ id, state: 'awaiting', plan: 'plan-q4', sha256: 'f'.repeat(64), summary: 's'.repeat(200), at: '2026-12-08T00:00:00Z', review: null, reviewStale: false, validity: { valid: true }, threadId: null, ops: [{ op: 'SECRET OP' }], diff: ['SECRET DIFF'], ...extra })

describe('collectBuilderPlan', () => {
  it('reads each node with its own client and delegate, only by GET, and reports what the CLI reports', async () => {
    const w = world({
      [A]: { blueprints: [bp('bp-1', { review: { verdict: 'pass' }, threadId: 'br-1' }), bp('bp-2', { plan: 'other' }), bp('bp-3', { state: 'done', validity: { valid: false }, review: { verdict: 'changes' }, reviewStale: true })] },
      [B]: { blueprints: [bp('bp-9', { state: 'done' }), bp('bp-8')], unreadable: ['bp-8'] },
    })
    const report = await collectBuilderPlan([w.source(A), w.source(B)], ' plan-q4 ')
    expect(report).toStrictEqual(await w.cli([A, B], 'plan-q4'))
    expect(report).toMatchObject({ ok: false, summary: { nodes: 2, answered: 2, failed: 0, blueprints: 3, byState: { awaiting: 1, done: 2 } } })
    expect(JSON.stringify(report)).not.toContain('SECRET')
    for (const request of w.requests) {
      expect(request.method).toBe('GET')
      expect(request.token).toBe('token-of ' + request.url.origin)
    }
  })

  it('matches the CLI on a refusing node, a node that holds more than it lists, an older node and a full roll-up', async () => {
    const many = Array.from({ length: INVENTORY_VIEW_LIMIT + 1 }, (_, i) => bp('bp-' + String(i)))
    for (const nodes of [
      { [A]: { blueprints: [bp('bp-1')] }, [B]: { blueprints: [], refuse: 'owner-delegate' } },
      { [A]: { blueprints: many }, [B]: { blueprints: [] } },
      { [A]: { blueprints: many, total: false as const }, [B]: { blueprints: [bp('bp-1')], total: false as const } },
      { [A]: { blueprints: [bp('bp-1')] }, [B]: { blueprints: [bp('bp-2')] } },
      { [A]: { blueprints: Array.from({ length: PLAN_BLUEPRINTS_PER_NODE_MAX + 1 }, (_, i) => bp('bp-' + String(i))), listed: PLAN_BLUEPRINTS_PER_NODE_MAX + 1 }, [B]: { blueprints: [] } },
    ] satisfies Record<string, Node>[]) {
      const w = world(nodes)
      expect(await collectBuilderPlan([w.source(A), w.source(B)], 'plan-q4')).toStrictEqual(await w.cli([A, B], 'plan-q4'))
    }
  })

  it('reads a node that serves the plan view in one GET, with its waiting requests, and matches the CLI beside an older node', async () => {
    const planView = {
      id: 'plan-q4', totalEntries: 41,
      blueprints: [{ id: 'bp-1', state: 'awaiting', sha256: 'a'.repeat(12), summary: 'one', at: 't', review: { verdict: 'pass', stale: true }, valid: false, thread: 'br-1', card: { card: 'd-1', state: 'open', note: 'SECRET NOTE' }, ops: ['SECRET OP'] }, null],
      threads: [{ id: 'br-1', builder: 'b', scene: 's'.repeat(200), createdAt: 'c', updatedAt: 'u', turns: 2, blueprints: ['bp-1', 7], awaitingDraft: false, messages: ['SECRET TEXT'] }, { id: 'br-2', builder: 'b', turns: -1 }],
    }
    const w = world({ [A]: { blueprints: [], planView }, [B]: { blueprints: [bp('bp-9', { state: 'done' })] } })
    const report = await collectBuilderPlan([w.source(A), w.source(B)], 'plan-q4')
    expect(report).toStrictEqual(await w.cli([A, B], 'plan-q4'))
    expect(report).toMatchObject({ ok: true, summary: { blueprints: 2, threads: 2, awaitingDraft: 1, byState: { awaiting: 1, done: 1 } }, nodes: [{ source: 'plan-view', scanned: 41, truncated: false }, { source: 'inventory-fallback' }] })
    expect(JSON.stringify(report)).not.toContain('SECRET')
    expect(w.requests.filter(request => request.url.origin === A).map(request => request.url.search)).toEqual(['?view=plan&id=plan-q4'])
  })

  it('falls back only when the node refuses the view itself: any other refusal is that node\'s failed row', async () => {
    for (const refuse of ['owner-delegate', 'owner-delegate-scope', 'unavailable', 'plan']) {
      const w = world({ [A]: { blueprints: [bp('bp-1')], refuse } })
      const report = await collectBuilderPlan([w.source(A)], 'plan-q4')
      expect(report, refuse).toStrictEqual(await w.cli([A], 'plan-q4'))
      expect(report, refuse).toMatchObject({ ok: false, nodes: [{ ok: false, code: refuse }] })
      expect(w.requests.map(request => request.url.searchParams.get('view')), refuse).toEqual(['plan'])
    }
  })

  it('a client without builder.read is its own failed row and sends nothing', async () => {
    const w = world({ [A]: { blueprints: [bp('bp-1')] }, [B]: { blueprints: [bp('bp-2')] } })
    const report = await collectBuilderPlan([w.source(A), w.source(B, ['builder.request'])], 'plan-q4')
    expect(report).toMatchObject({ ok: false, summary: { answered: 1, failed: 1, blueprints: 1 } })
    expect('nodes' in report && report.nodes[1]).toMatchObject({ home: B, ok: false, code: 'owner-delegate-scope' })
    expect(w.requests.every(request => request.url.origin === A)).toBe(true)
  })

  it('refuses a blank plan id or a repeated node before any request, and no nodes is not a complete plan', async () => {
    const w = world({ [A]: { blueprints: [bp('bp-1')] } })
    expect(await collectBuilderPlan([w.source(A)], '  ')).toMatchObject({ ok: false, status: 400, code: 'invalid-argument' })
    expect(await collectBuilderPlan([w.source(A), w.source(A)], 'plan-q4')).toMatchObject({ ok: false, status: 400, code: 'invalid-argument' })
    expect(w.fetch).not.toHaveBeenCalled()
    expect(await collectBuilderPlan([], 'plan-q4')).toMatchObject({ ok: false, summary: { nodes: 0 } })
  })
})
