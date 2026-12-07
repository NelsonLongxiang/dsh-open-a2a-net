// @vitest-environment node
/**
 * #125 S7 preparation, sender side, recovery path: the first send of a returned original receipt ends with an unknown
 * acceptance (the connection resets after the creditor took the request), so the durable receipt outbox may only query the
 * creditor, never post again. When that query answers `receipt_delivery: refused` (what the creditor records after an
 * enforce settlement refusal), the outbox records `RECEIPT_SETTLEMENT_REFUSED`, blocks the receipt and stops: no repost
 * and no further query, neither from a later outbox scan nor from a re-route.
 * Every scan here is the outbox's own scheduled one on real timers: the query that reads the refusal comes from the retry
 * scan after the unknown send, and a second receipt, refused before connecting, is then retried by a later scan. That
 * second receipt is due after the blocked one, so a scan that did not skip blocked rows would spend itself on the blocked
 * one and the second receipt would never go out.
 * The refusal is put on the creditor's real `/a2a/query` answer: a genuine node returning its own original receipt is on the
 * chain, so enforce would not refuse it. Complements the direct-answer case (gh125-receipt-settlement-refused.spec.ts).
 * Loopback hosts only.
 */
import { it, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { bootNode, reservePort, runContext } from './harness.ts'

afterEach(() => { vi.restoreAllMocks() })
const nativeFetch = globalThis.fetch.bind(globalThis)

it('a receipt refused on the reconcile query is blocked, neither reposted nor queried again, and does not hold up the next due receipt', async () => {
  const pa = await reservePort(), pb = await reservePort()
  const au = 'http://127.0.0.1:' + pa, bu = 'http://127.0.0.1:' + pb
  const a = await bootNode({ name: 'reconcileA', session: 'reconcileA', team: 'alpha', port: pa, peers: [bu], sessionNodes: true, teamScopeRouting: false, silent: true, asyncNudgeDelayMs: 86_400_000 })
  const b = await bootNode({ name: 'reconcileB', session: 'reconcileB', team: 'beta', port: pb, peers: [au], sessionNodes: true, teamScopeRouting: false, silent: true, asyncNudgeDelayMs: 86_400_000 })
  const posts = new Map<string, number>()
  let queries = 0, refusedAnswers = 0, transport1 = ''
  const resetOnce = new Set<string>(), preconnectOnce = new Set<string>()
  const outbox = () => JSON.parse(readFileSync(join(b.home, 'a2a/tasks.json'), 'utf8')).receiptOutbox as Array<{ taskId: string; phase: string; code?: string; nextAt: number }>
  const retained = (task: string) => outbox().find(r => r.taskId === task)
  const route = async (from: typeof a, team: string, message: string) => await from.ctx.tools.get('a2a_route')!.execute({ team, message, async: true }, runContext(from.agents.agent)) as { ok: boolean; task_id: string }
  try {
    for (const n of [a, b]) await nativeFetch(n.baseUrl + '/__dsh_a2a/join', { method: 'POST', body: JSON.stringify({ id: String(n.agents.agent!.id) }) })
    const t1 = (await route(a, 'beta/01234567', 'first piece of work')).task_id
    const t2 = (await route(a, 'beta/01234567', 'second piece of work')).task_id
    expect(t1 && t2 && t1 !== t2).toBe(true)
    const r1 = '[A2A receipt] task ' + t1 + ' done', r2 = '[A2A receipt] task ' + t2 + ' done'
    resetOnce.add(r1); preconnectOnce.add(r2)
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const u = String(url)
      if (u === au + '/a2a/direct' && init?.method === 'POST') {
        const text = [r1, r2].find(t => String(init.body).includes(t))
        if (text === undefined) return nativeFetch(url, init)
        posts.set(text, (posts.get(text) ?? 0) + 1)
        // The outbox queries by the receipt's frozen transport id, not by the task id: note it from the first post.
        if (text === r1 && transport1 === '') transport1 = String((JSON.parse(String(init.body)) as { task_id?: unknown }).task_id ?? '')
        // The second receipt's first send is refused before connecting: nothing reached the creditor, so it is retried.
        if (preconnectOnce.delete(text)) throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) })
        // The first receipt reaches the creditor, then the connection resets: the sender cannot know it was accepted.
        if (resetOnce.delete(text)) { await nativeFetch(url, init); throw new TypeError('fetch failed', { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) }) }
        return nativeFetch(url, init)
      }
      if (u === au + '/a2a/query' && transport1 !== '' && (JSON.parse(String(init?.body)) as { task_id?: unknown }).task_id === transport1) {
        queries++
        const res = await nativeFetch(url, init)
        const body = await res.json() as Record<string, unknown>
        if (body.found === true && body.status === 'completed') { refusedAnswers++; body.receipt_delivery = 'refused' }
        return new Response(JSON.stringify(body), { status: res.status, headers: { 'Content-Type': 'application/json' } })
      }
      return nativeFetch(url, init)
    })

    // 1. The first send's acceptance is unknown: kept query-only, not blocked yet.
    expect((await route(b, 'alpha/01234567', r1)).ok).toBe(false)
    expect(posts.get(r1)).toBe(1)
    expect(transport1, 'the first post carried the receipt transport id').not.toBe('')
    expect(retained(t1)?.phase, 'an unknown acceptance is kept query-only, not blocked yet').not.toBe('blocked')

    // 2. The outbox's own retry scan queries the creditor, reads the refusal and blocks the receipt; it never posts again.
    await vi.waitFor(() => { expect(retained(t1)).toMatchObject({ phase: 'blocked', code: 'RECEIPT_SETTLEMENT_REFUSED' }) }, { timeout: 10_000, interval: 100 })
    expect(refusedAnswers, 'the query reached the creditor and was answered refused').toBeGreaterThan(0)
    expect(posts.get(r1), 'an unknown acceptance is never reposted').toBe(1)
    const queriesAtBlock = queries

    // 3. A second receipt, refused before connecting, created once it will be due after the blocked one.
    const blockedAt = retained(t1)!.nextAt
    await vi.waitFor(() => { expect(Date.now() + 1000).toBeGreaterThan(blockedAt) }, { timeout: 5_000, interval: 50 })
    expect((await route(b, 'alpha/01234567', r2)).ok).toBe(false)
    expect(posts.get(r2)).toBe(1)
    expect(retained(t2)?.phase).toBe('ready')
    expect(retained(t2)!.nextAt, 'the blocked receipt is due first, so a scan that did not skip it would pick it').toBeGreaterThan(blockedAt)

    // 4. The next scheduled scan sends the due second receipt and passes over the blocked one: no post, no query.
    await vi.waitFor(() => { expect(posts.get(r2), 'the scheduled scan must send the due receipt, not stall on the blocked one').toBe(2) }, { timeout: 10_000, interval: 100 })
    await vi.waitFor(() => { expect(retained(t2)).toBeUndefined() }, { timeout: 5_000, interval: 100 })
    expect({ posts: posts.get(r1), queries }).toEqual({ posts: 1, queries: queriesAtBlock })

    // 5. A re-route of the refused receipt is short-circuited: no post, no query, still blocked.
    expect((await route(b, 'alpha/01234567', r1)).ok).toBe(false)
    expect({ posts: posts.get(r1), queries }).toEqual({ posts: 1, queries: queriesAtBlock })
    expect(retained(t1)).toMatchObject({ phase: 'blocked', code: 'RECEIPT_SETTLEMENT_REFUSED' })
  } finally { vi.restoreAllMocks(); await b.dispose(); await a.dispose() }
}, 60_000)
