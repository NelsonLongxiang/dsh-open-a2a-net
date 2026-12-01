// @vitest-environment node
/**
 * #1003 review P2-1: when a split fails after its parent was accepted, the parts it already created must not survive
 * beside the parent. The parent then runs the request as one ticket, and nothing is executed twice.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const bot = 'market/0123456789abcdef'
const TEXT = '[ops] 写一段问候语。请分成两项、由总工拆单分给两个成员：甲 列出三种中文问候语；乙 从中挑一种并说明理由。'
const ASKED = '请分成两项、由总工拆单分给两个成员'
const parts = [{ title: '甲：三种问候语', scope: '列出三种中文问候语' }, { title: '乙：挑一种', scope: '从中挑一种并说明理由' }]

/** The same fixture as superagent-split.spec.ts: members resolvable, the accept matches a rule. */
async function team() {
  const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
  const host = new SuperagentHost({ canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-a', 'session-b'], remote: [] } : undefined,
    home: mkdtempSync(join(tmpdir(), 'sa-split-atomic-')), logger: { info: () => {}, warn: () => {} }, deliverToSession: () => true, interval: () => () => {},
    homeUrl: () => 'http://127.0.0.1:1', now: () => new Date(Date.parse('2026-11-11T17:00:00.000Z')).toISOString(), sessionName: (id: string) => id,
    runCli: async (args: string[]) => (args[0] === 'admission' ? JSON.stringify({ admitted: true, rule: 'cli-deposit' }) : '{}') } as never)
  expect(host.saveSettings({ canvas: 'team', router: 'session-r', sources: { a2a: true }, acceptMode: 'auto', bots: { a2a: [bot] }, rules: [{ name: 'deps', text: 'Do what the market dispatches.' }] }, () => true)).toMatchObject({ ok: true })
  host.engine.receive({ id: '1', source: 'a2a', threads: [{ source: 'a2a', id: 'ctx-1' }], actor: { source: 'a2a', id: bot }, human: false, addressed: 'direct', at: '2026-11-11T17:00:00.000Z', text: TEXT,
    channel: { source: 'a2a', thread: 'a2a:ctx-1', address: { caller: bot, task: 'direct-000000000001', context: 'ctx-1' } }, meta: { proof: 'cli-identity', admission: 'cli-deposit', taskId: 'direct-000000000001' } } as never)
  host.pass()
  return host
}

/** Fail the n-th decide (1 is the parent's accept), so a chosen part fails after earlier parts were created. */
function failing(host: Awaited<ReturnType<typeof team>>, nth: number): void {
  const decide = host.engine.decide.bind(host.engine)
  let calls = 0
  ;(host.engine as unknown as { decide: unknown }).decide = (id: string, outcome: unknown) => {
    calls += 1
    if (calls === nth) throw new Error('synthetic part failure')
    return decide(id as never, outcome as never)
  }
}

const settle = async (host: Awaited<ReturnType<typeof team>>): Promise<void> => {
  for (let i = 0; i < 20; i++) { host.pass(); await new Promise(resolve => setTimeout(resolve, 5)) }
}

describe('a split that fails after its parent was accepted leaves no part behind (#1003 review P2-1)', () => {
  it('stops the part it already created and lets the parent run the request once', async () => {
    const { splitRequest } = await import('../../src/superagent/host/tools.ts')
    const host = await team()
    failing(host, 3)
    const out = splitRequest(host, { trigger_id: '1', title: '问候语（两项）', scope: '写一段问候语', reason: '需求要求分成两项', rules: ['deps'], asked: ASKED, parts })
    expect(out).toMatchObject({ ok: false, code: 'part' })
    const parent = out.ticket_id as string
    const tickets = host.store.tickets.list()
    expect(tickets.filter(t => t.ended === undefined).map(t => t.id)).toEqual([parent])
    const created = tickets.filter(t => t.id !== parent)
    expect(created).toHaveLength(1)
    expect(created[0]!.ended).toMatchObject({ outcome: 'stopped' })
    expect(host.splits.parentIds()).toEqual([])
    await settle(host)
    expect(host.executor.list().map(b => b.ticketId)).toEqual([parent])
    await host.stop()
  })

  it('creates no part when the first part fails, and the parent still runs once', async () => {
    const { splitRequest } = await import('../../src/superagent/host/tools.ts')
    const host = await team()
    failing(host, 2)
    const out = splitRequest(host, { trigger_id: '1', title: '问候语（两项）', scope: '写一段问候语', reason: '需求要求分成两项', rules: ['deps'], asked: ASKED, parts })
    expect(out).toMatchObject({ ok: false, code: 'part' })
    const parent = out.ticket_id as string
    expect(host.store.tickets.list().map(t => t.id)).toEqual([parent])
    expect(host.splits.parentIds()).toEqual([])
    await settle(host)
    expect(host.executor.list().map(b => b.ticketId)).toEqual([parent])
    await host.stop()
  })
})
