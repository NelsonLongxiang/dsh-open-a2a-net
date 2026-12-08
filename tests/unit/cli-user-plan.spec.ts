// @vitest-environment node
/** #903 plan: the read-only roll-up of one plan's blueprints across nodes. A plan id is a label, never a permission. */
import { describe, expect, it, vi } from 'vitest'
import { INVENTORY_VIEW_LIMIT, PLAN_BLUEPRINTS_PER_NODE_MAX, PLAN_NOTICE, collectPlan, planLines } from '../../cli/user-plan.mjs'

const PATH = '/__dsh_a2a/superagent/builder'
const A = 'http://a.example:1', B = 'http://b.example:1', C = 'http://c.example:1'

type Bp = { id: string; state?: string; plan?: string | null; sha256?: string; summary?: string; review?: { verdict: string } | null; reviewStale?: boolean; validity?: { valid: boolean }; threadId?: string | null }
/** A fake node set: per home, the blueprints it holds; a string value is a failure code for the whole node. */
/** `viewLimit`: how many blueprints the inventory view lists (the real one: its newest 20); `total`: whether it says how many it holds (an older node does not). */
function world(nodes: Record<string, Bp[] | string>, unreadable: string[] = [], opts: { viewLimit?: number; total?: boolean } = {}) {
  const seen: string[] = []
  const read = vi.fn(async (path: string, base: string) => {
    seen.push(base + path)
    const node = nodes[base]
    if (typeof node === 'string') return { ok: false, home: base, code: node, error: node + ' on ' + base }
    if (node === undefined) return { ok: false, home: base, code: 'no-delegate', error: 'no owner delegate saved for ' + base }
    if (path.startsWith(PATH + '?view=plan&')) return { ok: false, home: base, code: 'view', error: 'view must be inventory, builders, thread, blueprint, or standing-preview' }
    if (path === PATH + '?view=inventory') return { ok: true, home: base, staffing: node.slice(-(opts.viewLimit ?? INVENTORY_VIEW_LIMIT)).map(b => ({ id: b.id, state: b.state ?? 'awaiting', source: 'owner-local', at: 't', ops: [] })), ...(opts.total !== false ? { staffingTotal: node.length } : {}), teams: [] }
    const id = decodeURIComponent(path.split('&id=')[1] ?? '')
    if (unreadable.includes(id)) return { ok: false, home: base, code: 'http-500', error: 'boom' }
    const b = node.find(x => x.id === id)!
    return { ok: true, home: base, blueprint: { id: b.id, state: b.state ?? 'awaiting', sha256: b.sha256 ?? 'f'.repeat(64), summary: b.summary ?? '', at: '2026-12-06T10:00:00Z', plan: b.plan ?? null, review: b.review ?? null, reviewStale: b.reviewStale ?? false, validity: b.validity ?? { valid: true }, threadId: b.threadId ?? null, ops: [{ op: 'team.rules.set', params: { value: 'SECRET RULE TEXT' } }], diff: ['SECRET DIFF LINE'] } }
  })
  return { read, seen }
}
const run = (w: ReturnType<typeof world>, bases: string[], plan = 'plan-q4') => collectPlan({ bases, plan, path: PATH, read: w.read })

describe('collectPlan', () => {
  it('lists each node\'s blueprints of the plan, by state, and leaves out other plans and blueprints with none', async () => {
    const w = world({
      [A]: [{ id: 'bp-1', plan: 'plan-q4', state: 'awaiting', review: { verdict: 'pass' }, threadId: 'br-1' }, { id: 'bp-2', plan: 'other' }, { id: 'bp-3', plan: null }],
      [B]: [{ id: 'bp-9', plan: 'plan-q4', state: 'done', summary: 'rename a seat' }, { id: 'bp-8', plan: 'plan-q4', state: 'withdrawn' }],
    })
    const report = await run(w, [A, B])
    expect(report).toMatchObject({ ok: true, plan: 'plan-q4', summary: { nodes: 2, answered: 2, failed: 0, blueprints: 3, byState: { awaiting: 1, done: 1, withdrawn: 1 } } })
    expect(report.nodes[0]).toMatchObject({ home: A, ok: true, scanned: 3, truncated: false, blueprints: [{ id: 'bp-1', state: 'awaiting', sha256: 'f'.repeat(12), review: { verdict: 'pass', stale: false }, valid: true, thread: 'br-1' }] })
    expect(report.nodes[1]!.blueprints.map((b: { id: string }) => b.id)).toEqual(['bp-9', 'bp-8'])
  })

  it('counts each state across nodes and blueprints', async () => {
    const w = world({ [A]: [{ id: 'a1', plan: 'plan-q4' }, { id: 'a2', plan: 'plan-q4' }, { id: 'a3', plan: 'plan-q4', state: 'done' }], [B]: [{ id: 'b1', plan: 'plan-q4' }, { id: 'b2', plan: 'plan-q4', state: 'done' }] })
    expect((await run(w, [A, B])).summary).toMatchObject({ blueprints: 5, byState: { awaiting: 3, done: 2 } })
    expect(planLines(await run(w, [A, B])).at(-1)).toContain('5 blueprints on 2/2 nodes (awaiting 3, done 2)')
  })

  it('a node that is unreachable or refuses stays as its own failed row; it is never counted as done', async () => {
    const w = world({ [A]: [{ id: 'bp-1', plan: 'plan-q4', state: 'done' }], [B]: 'unauthorized' })
    const report = await run(w, [A, B, C])
    expect(report.ok).toBe(false)
    expect(report.nodes.map((n: { home: string; ok: boolean }) => [n.home, n.ok])).toEqual([[A, true], [B, false], [C, false]])
    expect(report.nodes[1]).toMatchObject({ code: 'unauthorized', error: 'unauthorized on ' + B })
    expect(report.nodes[2]).toMatchObject({ code: 'no-delegate' })
    expect(report.summary).toMatchObject({ nodes: 3, answered: 1, failed: 2, blueprints: 1 })
  })

  it('a blueprint that cannot be read is kept as a row, and the plan is incomplete', async () => {
    const w = world({ [A]: [{ id: 'bp-1', plan: 'plan-q4' }, { id: 'bp-2', plan: 'plan-q4' }] }, ['bp-2'])
    const report = await run(w, [A])
    expect(report.ok).toBe(false)
    expect(report.nodes[0]).toMatchObject({ blueprints: [{ id: 'bp-1' }], unreadable: [{ id: 'bp-2', code: 'http-500', error: 'boom' }] })
  })

  it('a node that holds more blueprints than its inventory lists is incomplete: the newest 20 are read, the rest are said to be missing, the exit code says so', async () => {
    const many = Array.from({ length: 25 }, (_, i) => ({ id: 'bp-' + String(i), plan: i < 3 ? 'plan-q4' : 'other' }))
    const w = world({ [A]: many })
    const report = await run(w, [A])
    expect(report.nodes[0]).toMatchObject({ scanned: INVENTORY_VIEW_LIMIT, held: 25, truncated: true })
    expect(report.nodes[0]!.blueprints).toEqual([])
    expect(report.ok).toBe(false)
    expect(w.read).toHaveBeenCalledTimes(1 + 1 + INVENTORY_VIEW_LIMIT)
    const text = planLines(report).join('\n')
    expect(text).toContain('INCOMPLETE: the node lists only its newest blueprints, 20 of 25; older ones are not counted')
    expect(text).toContain('incomplete: a node, a blueprint or the older blueprints a node did not list are missing from this count')
  })

  it('a node that lists everything it holds is complete, including when it holds exactly the view limit', async () => {
    for (const n of [1, INVENTORY_VIEW_LIMIT - 1, INVENTORY_VIEW_LIMIT]) {
      const w = world({ [A]: Array.from({ length: n }, (_, i) => ({ id: 'bp-' + String(i), plan: 'plan-q4' })) })
      const report = await run(w, [A])
      expect(report.ok, String(n)).toBe(true)
      expect(report.nodes[0], String(n)).toMatchObject({ held: n, truncated: false })
      expect(report.summary.blueprints, String(n)).toBe(n)
    }
  })

  it('an older node that does not say how many it holds is incomplete when it lists a full 20, and complete under that', async () => {
    const full = world({ [A]: Array.from({ length: INVENTORY_VIEW_LIMIT }, (_, i) => ({ id: 'bp-' + String(i), plan: 'plan-q4' })) }, [], { total: false })
    const cut = await run(full, [A])
    expect(cut.nodes[0]).toMatchObject({ held: null, truncated: true })
    expect(cut.ok).toBe(false)
    expect(planLines(cut).join('\n')).toContain('the node lists only its newest blueprints and may hold more')
    const under = world({ [A]: Array.from({ length: INVENTORY_VIEW_LIMIT - 1 }, (_, i) => ({ id: 'bp-' + String(i), plan: 'plan-q4' })) }, [], { total: false })
    expect((await run(under, [A])).ok).toBe(true)
  })

  it('a bad total is ignored like a missing one', async () => {
    for (const staffingTotal of [-1, 1.5, 'many', null]) {
      const w = world({ [A]: [{ id: 'bp-1', plan: 'plan-q4' }] })
      const read = vi.fn(async (path: string, base: string) => { const out = await w.read(path, base); return path.endsWith('view=inventory') ? { ...out, staffingTotal } : out })
      const report = await collectPlan({ bases: [A], plan: 'plan-q4', path: PATH, read })
      expect(report.nodes[0], String(staffingTotal)).toMatchObject({ held: null, truncated: false })
    }
  })

  it('still reads at most the cap of blueprint views per node if a node ever lists more than the view limit', async () => {
    const many = Array.from({ length: PLAN_BLUEPRINTS_PER_NODE_MAX + 5 }, (_, i) => ({ id: 'bp-' + String(i), plan: 'plan-q4' }))
    const w = world({ [A]: many }, [], { viewLimit: 1000 })
    const report = await run(w, [A])
    expect(report.nodes[0]).toMatchObject({ scanned: PLAN_BLUEPRINTS_PER_NODE_MAX, truncated: true })
    expect(report.ok).toBe(false)
    expect(w.read).toHaveBeenCalledTimes(1 + 1 + PLAN_BLUEPRINTS_PER_NODE_MAX)
  })

  it('marks a stale review and an invalid blueprint, and a blueprint with no review as not reviewed', async () => {
    const w = world({ [A]: [{ id: 'bp-1', plan: 'plan-q4', review: { verdict: 'pass' }, reviewStale: true }, { id: 'bp-2', plan: 'plan-q4', validity: { valid: false } }] })
    const text = planLines(await run(w, [A])).join('\n')
    expect(text).toContain('bp-1  awaiting  sha256 ffffffffffff  review pass (STALE)')
    expect(text).toContain('bp-2  awaiting  sha256 ffffffffffff  not reviewed  INVALID')
  })

  it('only reads: every call is a view, nothing is posted, and the answer holds no ops, diff or request text', async () => {
    const w = world({ [A]: [{ id: 'bp-1', plan: 'plan-q4', summary: 'rename a seat' }] })
    const report = await run(w, [A])
    for (const call of w.seen) expect(call).toMatch(/^http:\/\/a\.example:1\/__dsh_a2a\/superagent\/builder\?view=(plan&id=|inventory|blueprint&id=)/)
    expect(Object.keys(report.nodes[0]!.blueprints[0]!).sort()).toEqual(['at', 'id', 'review', 'sha256', 'state', 'summary', 'thread', 'valid'])
    const all = JSON.stringify(report) + planLines(report).join('\n')
    expect(all).not.toContain('SECRET RULE TEXT')
    expect(all).not.toContain('SECRET DIFF LINE')
    expect(report.notice).toBe(PLAN_NOTICE)
    expect(PLAN_NOTICE).toContain('approves nothing')
  })

  it('needs a plan id and at least one node, and trims the id', async () => {
    const w = world({ [A]: [{ id: 'bp-1', plan: 'plan-q4' }] })
    await expect(collectPlan({ bases: [A], plan: '  ', path: PATH, read: w.read })).rejects.toThrow('plan id is required')
    expect((await collectPlan({ bases: [A], plan: ' plan-q4 ', path: PATH, read: w.read })).summary.blueprints).toBe(1)
    expect((await collectPlan({ bases: [], plan: 'plan-q4', path: PATH, read: w.read })).ok).toBe(false)
  })

  it('prefers GET ?view=plan&id=<plan> on supporting nodes: zero 20-item truncation, includes awaiting-draft threads, strips unexpected body fields', async () => {
    const seen: string[] = []
    const read = vi.fn(async (path: string, base: string) => {
      seen.push(base + path)
      expect(path).toBe(`${PATH}?view=plan&id=plan-q4`)
      return {
        ok: true,
        home: base,
        plan: {
          id: 'plan-q4',
          totalEntries: 35,
          blueprints: [
            {
              id: 'bp-old-1', state: 'awaiting', sha256: 'a'.repeat(64), summary: 'old blueprint beyond 20',
              at: '2026-12-01T00:00:00Z', review: { verdict: 'pass', stale: false }, valid: true, thread: 'br-1',
              card: { card: 'card-7', state: 'open' },
              ops: [{ op: 'team.rules.set', params: { value: 'LEAKED_OP' } }],
              diff: ['LEAKED_DIFF'],
            },
          ],
          threads: [
            { id: 'br-1', builder: 'b1', scene: 'first scene', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', turns: 2, blueprints: ['bp-old-1'], awaitingDraft: false, messages: ['LEAKED_MSG'] },
            { id: 'br-pending', builder: 'b2', scene: 'still drafting', createdAt: '2026-12-08T00:00:00Z', updatedAt: '2026-12-08T00:00:00Z', turns: 1, blueprints: [], awaitingDraft: true, messages: ['LEAKED_PENDING'] },
          ],
        },
      }
    })
    const report = await collectPlan({ bases: [A], plan: 'plan-q4', path: PATH, read })
    expect(read).toHaveBeenCalledTimes(1)
    expect(report).toMatchObject({
      ok: true,
      plan: 'plan-q4',
      summary: { nodes: 1, answered: 1, failed: 0, blueprints: 1, threads: 2, awaitingDraft: 1, byState: { awaiting: 1 } },
    })
    expect(report.nodes[0]).toMatchObject({
      home: A, ok: true, source: 'plan-view', scanned: 35, held: 35, truncated: false, unreadable: [],
      blueprints: [{ id: 'bp-old-1', sha256: 'a'.repeat(12), card: { card: 'card-7', state: 'open' }, thread: 'br-1' }],
      threads: [
        { id: 'br-1', awaitingDraft: false, blueprints: ['bp-old-1'] },
        { id: 'br-pending', awaitingDraft: true, blueprints: [], builder: 'b2', scene: 'still drafting' },
      ],
    })
    const rendered = JSON.stringify(report) + '\n' + planLines(report).join('\n')
    expect(rendered).toContain('card card-7 (open)')
    expect(rendered).toContain('thread br-pending  awaiting-draft  builder b2  still drafting')
    expect(rendered).toContain('1 threads awaiting draft')
    expect(rendered).not.toContain('LEAKED_OP')
    expect(rendered).not.toContain('LEAKED_DIFF')
    expect(rendered).not.toContain('LEAKED_MSG')
    expect(rendered).not.toContain('LEAKED_PENDING')
  })

  it('falls back to legacy inventory ONLY on code:view, never on auth/scope/server errors', async () => {
    const legacy = world({ [B]: [{ id: 'bp-b', plan: 'plan-q4', state: 'done' }] })
    const calls: string[] = []
    const read = vi.fn(async (path: string, base: string) => {
      calls.push(base + path)
      if (base === A) {
        return { ok: true, home: A, plan: { id: 'plan-q4', totalEntries: 25, blueprints: [{ id: 'bp-a', state: 'awaiting', sha256: '1234567890ab', summary: 'new', at: 't', review: null, valid: true, thread: 'br-a' }], threads: [{ id: 'br-a', builder: 'b1', scene: 's', createdAt: 't', updatedAt: 't', turns: 1, blueprints: ['bp-a'], awaitingDraft: false }] } }
      }
      if (base === B) return legacy.read(path, base)
      return { ok: false, home: base, code: 'owner-delegate-scope', error: 'forbidden scope' }
    })
    const report = await collectPlan({ bases: [A, B, C], plan: 'plan-q4', path: PATH, read })
    expect(report.ok).toBe(false)
    expect(report.nodes[0]).toMatchObject({ home: A, ok: true, source: 'plan-view', truncated: false })
    expect(report.nodes[1]).toMatchObject({ home: B, ok: true, source: 'inventory-fallback', truncated: false })
    expect(report.nodes[2]).toMatchObject({ home: C, ok: false, code: 'owner-delegate-scope' })
    // C refused scope on view=plan and must NEVER trigger a fallback view=inventory call.
    expect(calls.filter(c => c.startsWith(C))).toEqual([`${C}${PATH}?view=plan&id=plan-q4`])
  })
})
