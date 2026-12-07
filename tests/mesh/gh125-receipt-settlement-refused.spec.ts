// @vitest-environment node
/**
 * #125 S7 preparation, sender side: once the creditor answers a returned original receipt with a settlement refusal
 * (`settlement.status: refused`, what enforce answers for an off-chain settler), the sender's durable receipt outbox records
 * `RECEIPT_SETTLEMENT_REFUSED`, blocks the receipt and never posts it again — not on a later due scan, not on a re-route.
 * The refusal is put on the creditor's real answer at the wire: a genuine node returning its own original receipt is on the
 * chain, so enforce would not refuse it. Everything else (client parsing, outbox bookkeeping, persistence) is the product path.
 * Loopback hosts only.
 */
import { it, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { bootNode, reservePort, runContext } from './harness.ts'

afterEach(() => { vi.restoreAllMocks() })
const nativeFetch = globalThis.fetch.bind(globalThis)

it('a settlement-refused original receipt is blocked with RECEIPT_SETTLEMENT_REFUSED and never posted again', async () => {
  const pa = await reservePort(), pb = await reservePort()
  const au = 'http://127.0.0.1:' + pa, bu = 'http://127.0.0.1:' + pb
  const a = await bootNode({ name: 'refusedA', session: 'refusedA', team: 'alpha', port: pa, peers: [bu], sessionNodes: true, teamScopeRouting: false, silent: true, asyncNudgeDelayMs: 86_400_000 })
  const b = await bootNode({ name: 'refusedB', session: 'refusedB', team: 'beta', port: pb, peers: [au], sessionNodes: true, teamScopeRouting: false, silent: true, asyncNudgeDelayMs: 86_400_000 })
  let posts = 0
  let clock: ReturnType<typeof vi.spyOn> | undefined
  const retained = (task: string) => JSON.parse(readFileSync(join(b.home, 'a2a/tasks.json'), 'utf8')).receiptOutbox.find((r: { taskId: string }) => r.taskId === task)
  try {
    for (const n of [a, b]) await nativeFetch(n.baseUrl + '/__dsh_a2a/join', { method: 'POST', body: JSON.stringify({ id: String(n.agents.agent!.id) }) })
    const sent = await a.ctx.tools.get('a2a_route')!.execute({ team: 'beta/01234567', message: 'one piece of work', async: true }, runContext(a.agents.agent)) as { ok: boolean; task_id: string }
    expect(sent.ok).toBe(true)
    const task = sent.task_id, text = '[A2A receipt] task ' + task + ' done'
    // The creditor answers the returned receipt with a settlement refusal; every other request passes through untouched.
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const res = await nativeFetch(url, init)
      if (String(url) !== au + '/a2a/direct' || init?.method !== 'POST' || !String(init.body).includes(text)) return res
      posts++
      const body = await res.json() as Record<string, unknown>
      return new Response(JSON.stringify({ ...body, settlement: { status: 'refused', reason: 'settler-off-chain', task_id: task } }), { status: res.status, headers: { 'Content-Type': 'application/json' } })
    })
    const first = await b.ctx.tools.get('a2a_route')!.execute({ team: 'alpha/01234567', message: text, async: true }, runContext(b.agents.agent)) as { ok: boolean }
    expect(posts).toBe(1)
    expect(first.ok).toBe(false)
    const kept = retained(task)
    expect(kept, 'the refused receipt stays in the outbox for the operator, not dropped').toBeDefined()
    expect({ phase: kept.phase, code: kept.code }).toEqual({ phase: 'blocked', code: 'RECEIPT_SETTLEMENT_REFUSED' })
    // Long past the due time, neither a re-route of the same receipt nor the outbox scan posts it again.
    clock = vi.spyOn(Date, 'now').mockReturnValue(kept.nextAt + 3_600_000)
    const again = await b.ctx.tools.get('a2a_route')!.execute({ team: 'alpha/01234567', message: text, async: true }, runContext(b.agents.agent)) as { ok: boolean }
    expect(again.ok).toBe(false)
    await new Promise(resolve => setTimeout(resolve, 1500))
    expect(posts, 'a settlement-refused receipt must not be retried').toBe(1)
    expect({ phase: retained(task).phase, code: retained(task).code }).toEqual({ phase: 'blocked', code: 'RECEIPT_SETTLEMENT_REFUSED' })
  } finally { clock?.mockRestore(); vi.restoreAllMocks(); await b.dispose(); await a.dispose() }
}, 60_000)
