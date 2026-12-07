// @vitest-environment node
/**
 * #125 S7 preparation, sender side, recovery path: the first send of a returned original receipt ends with an unknown
 * acceptance (the connection resets after the creditor took the request), so the durable receipt outbox may only query the
 * creditor, never post again. When that query answers `receipt_delivery: refused` (what the creditor records after an
 * enforce settlement refusal), the outbox records `RECEIPT_SETTLEMENT_REFUSED`, blocks the receipt, and stops: no repost
 * and no further query. The refusal is put on the creditor's real `/a2a/query` answer: a genuine node returning its own
 * original receipt is on the chain, so enforce would not refuse it. Complements the direct-answer case
 * (gh125-receipt-settlement-refused.spec.ts). Loopback hosts only.
 */
import { it, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { bootNode, reservePort, runContext } from './harness.ts'

afterEach(() => { vi.restoreAllMocks() })
const nativeFetch = globalThis.fetch.bind(globalThis)

it('a receipt whose unknown first send is answered refused on query is blocked and neither reposted nor queried again', async () => {
  const pa = await reservePort(), pb = await reservePort()
  const au = 'http://127.0.0.1:' + pa, bu = 'http://127.0.0.1:' + pb
  const a = await bootNode({ name: 'reconcileA', session: 'reconcileA', team: 'alpha', port: pa, peers: [bu], sessionNodes: true, teamScopeRouting: false, silent: true, asyncNudgeDelayMs: 86_400_000 })
  const b = await bootNode({ name: 'reconcileB', session: 'reconcileB', team: 'beta', port: pb, peers: [au], sessionNodes: true, teamScopeRouting: false, silent: true, asyncNudgeDelayMs: 86_400_000 })
  let posts = 0, queries = 0, refusedAnswers = 0
  let clock: ReturnType<typeof vi.spyOn> | undefined
  const retained = (task: string) => JSON.parse(readFileSync(join(b.home, 'a2a/tasks.json'), 'utf8')).receiptOutbox.find((r: { taskId: string }) => r.taskId === task)
  try {
    for (const n of [a, b]) await nativeFetch(n.baseUrl + '/__dsh_a2a/join', { method: 'POST', body: JSON.stringify({ id: String(n.agents.agent!.id) }) })
    const sent = await a.ctx.tools.get('a2a_route')!.execute({ team: 'beta/01234567', message: 'one piece of work', async: true }, runContext(a.agents.agent)) as { ok: boolean; task_id: string }
    expect(sent.ok).toBe(true)
    const task = sent.task_id, text = '[A2A receipt] task ' + task + ' done'
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const u = String(url)
      if (u === au + '/a2a/direct' && init?.method === 'POST' && String(init.body).includes(text)) {
        posts++
        // The creditor takes the request, then the connection resets: the sender cannot know it was accepted.
        await nativeFetch(url, init)
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) })
      }
      if (u === au + '/a2a/query') {
        queries++
        const res = await nativeFetch(url, init)
        const body = await res.json() as Record<string, unknown>
        if (body.found !== true || body.status !== 'completed') return new Response(JSON.stringify(body), { status: res.status, headers: { 'Content-Type': 'application/json' } })
        refusedAnswers++
        return new Response(JSON.stringify({ ...body, receipt_delivery: 'refused' }), { status: res.status, headers: { 'Content-Type': 'application/json' } })
      }
      return nativeFetch(url, init)
    })
    const first = await b.ctx.tools.get('a2a_route')!.execute({ team: 'alpha/01234567', message: text, async: true }, runContext(b.agents.agent)) as { ok: boolean }
    expect(first.ok).toBe(false)
    expect(posts).toBe(1)
    const pending = retained(task)
    expect(pending?.phase, 'an unknown acceptance is kept query-only, not blocked yet').not.toBe('blocked')
    // Due again: the outbox queries the creditor and reads the refusal.
    clock = vi.spyOn(Date, 'now').mockReturnValue(pending.nextAt + 1)
    const second = await b.ctx.tools.get('a2a_route')!.execute({ team: 'alpha/01234567', message: text, async: true }, runContext(b.agents.agent)) as { ok: boolean }
    expect(second.ok).toBe(false)
    expect(refusedAnswers, 'the query reached the creditor and was answered refused').toBeGreaterThan(0)
    expect(posts, 'an unknown acceptance is never reposted').toBe(1)
    const blocked = retained(task)
    expect({ phase: blocked.phase, code: blocked.code }).toEqual({ phase: 'blocked', code: 'RECEIPT_SETTLEMENT_REFUSED' })
    // Long after that, a re-route and a scan neither post nor query again.
    const queriesAtBlock = queries
    clock.mockReturnValue(blocked.nextAt + 3_600_000)
    const third = await b.ctx.tools.get('a2a_route')!.execute({ team: 'alpha/01234567', message: text, async: true }, runContext(b.agents.agent)) as { ok: boolean }
    expect(third.ok).toBe(false)
    await new Promise(resolve => setTimeout(resolve, 1500))
    expect({ posts, queries }).toEqual({ posts: 1, queries: queriesAtBlock })
    expect({ phase: retained(task).phase, code: retained(task).code }).toEqual({ phase: 'blocked', code: 'RECEIPT_SETTLEMENT_REFUSED' })
  } finally { clock?.mockRestore(); vi.restoreAllMocks(); await b.dispose(); await a.dispose() }
}, 60_000)
