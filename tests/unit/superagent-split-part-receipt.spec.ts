// @vitest-environment node
/**
 * #1515: a part request of a split is the host's copy of the request. When a split fails and its part request is ignored,
 * the requester hears nothing about that part: the request's one formal answer is its ticket's ending receipt.
 */
import { cleanupBeforeTempDirs, mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SuperagentHost } from '../../src/superagent/host/index.ts'

const ASKED = '请分成两项、由总工拆单分给两个成员'
const TEXT = '[ops] 写一段问候语。请分成两项、由总工拆单分给两个成员：甲 列出三种中文问候语；乙 从中挑一种并说明理由。'
const bot = 'market/0123456789abcdef'
const TASK = 'direct-000000000001'
const parts = [{ title: '甲：三种问候语', scope: '列出三种中文问候语' }, { title: '乙：挑一种', scope: '从中挑一种并说明理由' }]

describe('#1515 a failed split tells the requester only how the request ended', () => {
  it('sends no outcome receipt for an ignored part request, and the ending receipt when the request\'s ticket ends', async () => {
    const { splitRequest } = await import('../../src/superagent/host/tools.ts')
    const time = { now: Date.parse('2026-11-11T17:00:00.000Z') }
    const logs: string[] = []
    const host = new SuperagentHost({ canvasTeam: (team: string) => team === 'team' ? { local: ['session-r', 'session-a', 'session-b'], remote: [] } : undefined,
      home: mkdtempSync(join(tmpdir(), 'sa-split-part-receipt-')), logger: { info: (...args: unknown[]) => { logs.push(args.map(String).join(' | ')) }, warn: () => {} },
      deliverToSession: () => true, interval: () => () => {}, homeUrl: () => 'http://127.0.0.1:1', now: () => new Date(time.now).toISOString(), sessionName: (id: string) => id,
      runCli: async (args: string[]) => (args[0] === 'admission' ? JSON.stringify({ admitted: true, rule: 'cli-deposit' }) : '{}') } as never)
    cleanupBeforeTempDirs(() => host.stop())
    expect(host.saveSettings({ canvas: 'team', router: 'session-r', sources: { a2a: true }, acceptMode: 'auto', bots: { a2a: [bot] }, rules: [{ name: 'deps', text: 'Do what the market dispatches.' }] }, () => true)).toMatchObject({ ok: true })
    host.engine.receive({ id: '1', source: 'a2a', threads: [{ source: 'a2a', id: 'ctx-1' }], actor: { source: 'a2a', id: bot }, human: false, addressed: 'direct', at: new Date(time.now).toISOString(), text: TEXT,
      channel: { source: 'a2a', thread: 'a2a:ctx-1', address: { caller: bot, task: TASK, context: 'ctx-1' } }, meta: { proof: 'cli-identity', admission: 'cli-deposit', taskId: TASK } } as never)
    host.pass()
    // The second part's accept fails; the cleanup stops the first part and ignores the second part's request, and the
    // request runs as one ticket.
    const decide = host.engine.decide.bind(host.engine)
    let calls = 0
    ;(host.engine as unknown as { decide: unknown }).decide = (id: string, outcome: unknown) => { calls += 1; if (calls === 3) throw new Error('synthetic failure'); return decide(id as never, outcome as never) }
    const out = splitRequest(host, { trigger_id: '1', title: 'Both', scope: 'Both', reason: 'requested', rules: ['deps'], asked: ASKED, parts })
    expect(out).toMatchObject({ ok: false, code: 'part' })
    const ignored = host.store.decisions.list().filter(d => d.kind === 'ignore').flatMap(d => d.triggerIds)
    expect(ignored.some(id => id.startsWith('split-'))).toBe(true)
    const settle = async (): Promise<void> => { for (let i = 0; i < 5; i++) { host.pass(); await new Promise(resolve => setTimeout(resolve, 5)) } }
    await settle()
    expect(logs.filter(line => line.includes('got its outcome receipt'))).toEqual([])
    expect((host as unknown as { a2a: { answered: (task: string) => boolean } }).a2a.answered(TASK)).toBe(false)
    host.engine.stopTicket(out.ticket_id as string, 'done by the owner')
    time.now += 10 * 60_000
    await settle()
    expect(logs.some(line => line.includes('got the ending receipt') && line.includes(String(out.ticket_id)) && line.includes(TASK))).toBe(true)
  })
})
