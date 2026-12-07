// @vitest-environment node
/**
 * #125 S7 preparation, sender side: once the creditor answers a returned original receipt with a settlement refusal
 * (`settlement.status: refused`, what enforce answers for an off-chain settler), the sender's durable receipt outbox records
 * `RECEIPT_SETTLEMENT_REFUSED`, blocks the receipt and never posts it again: not on a re-route, and not on a later outbox
 * scan. The scan is exercised for real: a second receipt whose first send was refused before connecting is retried by the
 * outbox's own scheduled scan, which must pick that due receipt and pass over the blocked one (the blocked one is older, so
 * a scan that did not skip blocked rows would spend itself on it and the second receipt would never go out).
 * The refusal is put on the creditor's real answer at the wire: a genuine node returning its own original receipt is on the
 * chain, so enforce would not refuse it. Everything else (client parsing, outbox bookkeeping, scan, persistence) is the
 * product path. Loopback hosts only.
 */
import { it, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { bootNode, reservePort, runContext } from './harness.ts'

afterEach(() => { vi.restoreAllMocks() })
const nativeFetch = globalThis.fetch.bind(globalThis)

it('a settlement-refused original receipt is blocked, never posted again, and does not hold up the next due receipt', async () => {
  const pa = await reservePort(), pb = await reservePort()
  const au = 'http://127.0.0.1:' + pa, bu = 'http://127.0.0.1:' + pb
  const a = await bootNode({ name: 'refusedA', session: 'refusedA', team: 'alpha', port: pa, peers: [bu], sessionNodes: true, teamScopeRouting: false, silent: true, asyncNudgeDelayMs: 86_400_000 })
  const b = await bootNode({ name: 'refusedB', session: 'refusedB', team: 'beta', port: pb, peers: [au], sessionNodes: true, teamScopeRouting: false, silent: true, asyncNudgeDelayMs: 86_400_000 })
  const posts = new Map<string, number>()
  const refused = new Set<string>(), preconnectOnce = new Set<string>()
  const outbox = () => JSON.parse(readFileSync(join(b.home, 'a2a/tasks.json'), 'utf8')).receiptOutbox as Array<{ taskId: string; phase: string; code?: string; nextAt: number }>
  const retained = (task: string) => outbox().find(r => r.taskId === task)
  const route = async (from: typeof a, team: string, message: string) => await from.ctx.tools.get('a2a_route')!.execute({ team, message, async: true }, runContext(from.agents.agent)) as { ok: boolean; task_id: string }
  try {
    for (const n of [a, b]) await nativeFetch(n.baseUrl + '/__dsh_a2a/join', { method: 'POST', body: JSON.stringify({ id: String(n.agents.agent!.id) }) })
    const t1 = (await route(a, 'beta/01234567', 'first piece of work')).task_id
    const t2 = (await route(a, 'beta/01234567', 'second piece of work')).task_id
    expect(t1 && t2 && t1 !== t2).toBe(true)
    const r1 = '[A2A receipt] task ' + t1 + ' done', r2 = '[A2A receipt] task ' + t2 + ' done'
    refused.add(r1); preconnectOnce.add(r2)
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (String(url) !== au + '/a2a/direct' || init?.method !== 'POST') return nativeFetch(url, init)
      const text = [r1, r2].find(t => String(init.body).includes(t))
      if (text === undefined) return nativeFetch(url, init)
      posts.set(text, (posts.get(text) ?? 0) + 1)
      // The second receipt's first send is refused before connecting: nothing reached the creditor, so it is retried.
      if (preconnectOnce.delete(text)) throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) })
      const res = await nativeFetch(url, init)
      if (!refused.has(text)) return res
      // The creditor answers the first receipt with a settlement refusal.
      const body = await res.json() as Record<string, unknown>
      return new Response(JSON.stringify({ ...body, settlement: { status: 'refused', reason: 'settler-off-chain', task_id: t1 } }), { status: res.status, headers: { 'Content-Type': 'application/json' } })
    })

    // 1. The refused receipt: one post, then blocked with the refusal code.
    expect((await route(b, 'alpha/01234567', r1)).ok).toBe(false)
    expect(posts.get(r1)).toBe(1)
    expect(retained(t1), 'the refused receipt stays in the outbox for the operator, not dropped').toMatchObject({ phase: 'blocked', code: 'RECEIPT_SETTLEMENT_REFUSED' })

    // 2. A second receipt, refused before connecting: kept ready and due after the blocked one.
    expect((await route(b, 'alpha/01234567', r2)).ok).toBe(false)
    expect(posts.get(r2)).toBe(1)
    expect(retained(t2)?.phase).toBe('ready')
    expect(retained(t2)!.nextAt, 'the blocked receipt is the older one, so a scan that did not skip it would pick it first').toBeGreaterThanOrEqual(retained(t1)!.nextAt)

    // 3. The outbox's own scheduled scan runs: it sends the due second receipt and passes over the blocked one.
    await vi.waitFor(() => { expect(posts.get(r2), 'the scheduled scan must send the due receipt, not stall on the blocked one').toBe(2) }, { timeout: 10_000, interval: 100 })
    await vi.waitFor(() => { expect(retained(t2)).toBeUndefined() }, { timeout: 5_000, interval: 100 })
    expect(posts.get(r1), 'a settlement-refused receipt must not be retried by a scan').toBe(1)
    expect(retained(t1)).toMatchObject({ phase: 'blocked', code: 'RECEIPT_SETTLEMENT_REFUSED' })

    // 4. A re-route of the refused receipt is short-circuited: still no post, still blocked.
    expect((await route(b, 'alpha/01234567', r1)).ok).toBe(false)
    expect(posts.get(r1), 'a re-route must not post a settlement-refused receipt again').toBe(1)
    expect(retained(t1)).toMatchObject({ phase: 'blocked', code: 'RECEIPT_SETTLEMENT_REFUSED' })
  } finally { vi.restoreAllMocks(); await b.dispose(); await a.dispose() }
}, 60_000)
