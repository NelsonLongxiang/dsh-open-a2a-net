// @vitest-environment node
/** #903 plan: the read-only roll-up of one plan's blueprints across nodes. A plan id is a label, never a permission. */
import { describe, expect, it, vi } from 'vitest'
import { PLAN_BLUEPRINTS_PER_NODE_MAX, PLAN_NOTICE, collectPlan, planLines } from '../../cli/user-plan.mjs'

const PATH = '/__dsh_a2a/superagent/builder'
const A = 'http://a.example:1', B = 'http://b.example:1', C = 'http://c.example:1'

type Bp = { id: string; state?: string; plan?: string | null; sha256?: string; summary?: string; review?: { verdict: string } | null; reviewStale?: boolean; validity?: { valid: boolean }; threadId?: string | null }
/** A fake node set: per home, the blueprints it holds; a string value is a failure code for the whole node. */
function world(nodes: Record<string, Bp[] | string>, unreadable: string[] = []) {
  const seen: string[] = []
  const read = vi.fn(async (path: string, base: string) => {
    seen.push(base + path)
    const node = nodes[base]
    if (typeof node === 'string') return { ok: false, home: base, code: node, error: node + ' on ' + base }
    if (node === undefined) return { ok: false, home: base, code: 'no-delegate', error: 'no owner delegate saved for ' + base }
    if (path === PATH + '?view=inventory') return { ok: true, home: base, staffing: node.map(b => ({ id: b.id, state: b.state ?? 'awaiting', source: 'owner-local', at: 't', ops: [] })), teams: [] }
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

  it('reads at most the cap per node and says the rest are not counted', async () => {
    const many = Array.from({ length: PLAN_BLUEPRINTS_PER_NODE_MAX + 5 }, (_, i) => ({ id: 'bp-' + String(i), plan: 'plan-q4' }))
    const w = world({ [A]: many })
    const report = await run(w, [A])
    expect(report.nodes[0]).toMatchObject({ scanned: PLAN_BLUEPRINTS_PER_NODE_MAX, truncated: true })
    expect(report.ok).toBe(false)
    expect(w.read).toHaveBeenCalledTimes(1 + PLAN_BLUEPRINTS_PER_NODE_MAX)
    expect(planLines(report).join('\n')).toContain('the rest are not counted')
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
    for (const call of w.seen) expect(call).toMatch(/^http:\/\/a\.example:1\/__dsh_a2a\/superagent\/builder\?view=(inventory|blueprint&id=)/)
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
})
