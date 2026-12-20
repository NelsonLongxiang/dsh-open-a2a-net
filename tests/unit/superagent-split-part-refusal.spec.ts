// @vitest-environment node
/**
 * #1519, review of #1544 (should-fix 1, 2): a part request's refusal names the part's own ticket for every part, not only the
 * first one's; and when the parent has left the team state, the refusal says so, reached by a real sequence: a held cleanup
 * whose parent the owner stopped and retention archived.
 */
import { cleanupBeforeTempDirs, mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SENDER_TAKE, SuperagentHost } from '../../src/superagent/host/index.ts'

const ASKED = '请分成两项、由总工拆单分给两个成员'
const TEXT = '[ops] 写一段问候语。请分成两项、由总工拆单分给两个成员：甲 列出三种中文问候语；乙 从中挑一种并说明理由。'
const bot = 'market/0123456789abcdef'
const parts = [{ title: '甲：三种问候语', scope: '列出三种中文问候语' }, { title: '乙：挑一种', scope: '从中挑一种并说明理由' }]

function mount(listed: boolean, keepDays?: number) {
  const time = { now: Date.parse('2026-11-11T17:00:00.000Z') }
  const home = mkdtempSync(join(tmpdir(), 'split-part-refusal-'))
  const host = new SuperagentHost({ canvasTeam: (team: string) => team === 'team' ? { local: ['session-r', 'session-a', 'session-b'], remote: [] } : undefined,
    home, ...(keepDays !== undefined ? { stateKeepDays: keepDays, stateDir: join(home, 'superagent') } : {}), logger: { info: () => {}, warn: () => {} },
    deliverToSession: () => true, interval: () => () => {}, homeUrl: () => 'http://127.0.0.1:1', now: () => new Date(time.now).toISOString(), sessionName: (id: string) => id,
    runCli: async (args: string[]) => args[0] === 'admission' ? JSON.stringify({ admitted: true, rule: 'cli-deposit' }) : '{}' } as never)
  cleanupBeforeTempDirs(() => host.stop())
  expect(host.saveSettings({ canvas: 'team', router: 'session-r', sources: { a2a: true }, acceptMode: 'auto', ...(listed ? { bots: { a2a: [bot] } } : {}), rules: [{ name: 'deps', text: 'Do what the market dispatches.' }] }, () => true)).toMatchObject({ ok: true })
  host.engine.receive({ id: '1', source: 'a2a', threads: [{ source: 'a2a', id: 'ctx-1' }], actor: { source: 'a2a', id: bot }, human: false, addressed: 'direct', at: new Date(time.now).toISOString(), text: TEXT,
    channel: { source: 'a2a', thread: 'a2a:ctx-1', address: { caller: bot, task: 'direct-000000000001', context: 'ctx-1' } }, meta: { proof: 'cli-identity', admission: 'cli-deposit', taskId: 'direct-000000000001' } } as never)
  const settle = async (): Promise<void> => { for (let i = 0; i < 8; i++) { host.pass(); await new Promise(resolve => setTimeout(resolve, 5)) } }
  const take = async () => {
    const card = host.decisionCards().find(c => c.source === 'sender' && c.by === '1')
    expect(host.decide(card!.id, 'choose', SENDER_TAKE)).toMatchObject({ ok: true, taken: true })
    await settle()
  }
  return { host, time, settle, take }
}

describe('#1519 a part request\'s refusal names where its work is (review of #1544)', () => {
  it.each([['taken', false], ['listed', true]])('(a) each part request names its own ticket, not another part\'s (%s)', async (_name, listed) => {
    const { splitRequest } = await import('../../src/superagent/host/tools.ts')
    const m = mount(listed)
    await m.settle()
    if (!listed) await m.take()
    const out = splitRequest(m.host, { trigger_id: '1', title: 'Both', scope: 'Both', reason: 'requested', ...(listed ? { rules: ['deps'] } : {}), asked: ASKED, parts }) as { ok: boolean; ticket_id: string; parts: string[] }
    expect(out).toMatchObject({ ok: true })
    await m.settle()
    for (const child of out.parts) {
      const part = m.host.store.tickets.get(child)!.origin.triggerId
      expect(m.host.reevaluate(part)).toEqual({ ok: false, code: 'splitPart', error: `this message is the host's copy of request 1, made for one part of the split of ticket ${out.ticket_id}; `
        + `a part is not judged on its own: its work is in its own ticket ${child}, one part of that ticket` })
    }
  })

  it('(b) a held cleanup whose parent the owner stopped and retention archived: the parent "has left the team state"', async () => {
    const { splitRequest } = await import('../../src/superagent/host/tools.ts')
    const m = mount(false, 2)
    await m.settle()
    await m.take()
    // The second part's accept fails and the cleanup cannot stop part 1: the cleanup is held, part 2's request waits.
    const engine = m.host.engine as unknown as { decide: (id: string, outcome: unknown) => unknown; stopTicket: (id: string, reason: string) => unknown }
    const decide = engine.decide.bind(m.host.engine)
    let calls = 0
    engine.decide = (id: string, outcome: unknown) => { calls += 1; if (calls === 3) throw new Error('synthetic failure'); return decide(id, outcome) }
    engine.stopTicket = () => { throw new Error('synthetic stop failure') }
    let out: Record<string, unknown>
    try { out = splitRequest(m.host, { trigger_id: '1', title: 'Both', scope: 'Both', reason: 'requested', asked: ASKED, parts }) }
    finally { delete (engine as { decide?: unknown }).decide; delete (engine as { stopTicket?: unknown }).stopTicket }
    expect(out).toMatchObject({ ok: false, code: 'split-cleanup' })
    await m.settle()
    const parent = out.ticket_id as string
    const partRequests = [...(m.host.store as unknown as { triggerRows: Map<string, { id: string; meta?: { splitOf?: string } }> }).triggerRows.values()].filter(t => t.meta?.splitOf === parent).map(t => t.id)
    const part2 = partRequests.find(id => m.host.store.tickets.list().every(t => t.origin.triggerId !== id))!
    // The owner gives the request up: stops the parent and the part the cleanup could not stop.
    for (const t of m.host.store.tickets.list().filter(t => t.id === parent || partRequests.includes(t.origin.triggerId))) m.host.stopTicket(t.id, 'stopped')
    await m.settle()
    m.time.now += 3 * 24 * 60 * 60_000
    ;(m.host as unknown as { stateRetentionTick: () => void }).stateRetentionTick.call(m.host)
    expect(m.host.store.tickets.get(parent)).toBeUndefined()
    expect(m.host.reevaluate(part2)).toEqual({ ok: false, code: 'splitPart', error: `this message is the host's copy of a request, made for one part of the split of ticket ${parent}; `
      + 'a part is not judged on its own: its work is in that ticket, which has left the team state' })
  })
})
