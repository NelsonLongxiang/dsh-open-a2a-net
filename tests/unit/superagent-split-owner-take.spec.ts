// @vitest-environment node
/**
 * #1519: a split's part request is the host's copy of its parent's request, so the owner's take of an unlisted sender's
 * request on its `sender` card covers the parts: the split goes through, as it does for a listed sender.
 */
import { cleanupBeforeTempDirs, mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SENDER_TAKE, SENDER_TAKE_LIST, SuperagentHost } from '../../src/superagent/host/index.ts'

const ASKED = '请分成两项、由总工拆单分给两个成员'
const TEXT = '[ops] 写一段问候语。请分成两项、由总工拆单分给两个成员：甲 列出三种中文问候语；乙 从中挑一种并说明理由。'
const bot = 'market/0123456789abcdef'
const parts = [{ title: '甲：三种问候语', scope: '列出三种中文问候语' }, { title: '乙：挑一种', scope: '从中挑一种并说明理由' }]

/** A host with a stubbed CLI that has one request from a sender not on the team's list. */
function mount() {
  const time = { now: Date.parse('2026-11-11T17:00:00.000Z') }
  const host = new SuperagentHost({ canvasTeam: (team: string) => team === 'team' ? { local: ['session-r', 'session-a', 'session-b'], remote: [] } : undefined,
    home: mkdtempSync(join(tmpdir(), 'sa-split-owner-take-')), logger: { info: () => {}, warn: () => {} },
    deliverToSession: () => true, interval: () => () => {}, homeUrl: () => 'http://127.0.0.1:1', now: () => new Date(time.now).toISOString(), sessionName: (id: string) => id,
    runCli: async (args: string[]) => args[0] === 'admission' ? JSON.stringify({ admitted: true, rule: 'cli-deposit' }) : '{}' } as never)
  cleanupBeforeTempDirs(() => host.stop())
  expect(host.saveSettings({ canvas: 'team', router: 'session-r', sources: { a2a: true }, acceptMode: 'auto', rules: [{ name: 'deps', text: 'Do what the market dispatches.' }] }, () => true)).toMatchObject({ ok: true })
  const receive = (id: string, task: string, text: string): void => {
    host.engine.receive({ id, source: 'a2a', threads: [{ source: 'a2a', id: `ctx-${id}` }], actor: { source: 'a2a', id: bot }, human: false, addressed: 'direct', at: new Date(time.now).toISOString(), text,
      channel: { source: 'a2a', thread: `a2a:ctx-${id}`, address: { caller: bot, task, context: `ctx-${id}` } }, meta: { proof: 'cli-identity', admission: 'cli-deposit', taskId: task } } as never)
  }
  receive('1', 'direct-000000000001', TEXT)
  const settle = async (): Promise<void> => { for (let i = 0; i < 8; i++) { host.pass(); await new Promise(resolve => setTimeout(resolve, 5)) } }
  const senderCards = () => host.decisionCards().filter(card => card.source === 'sender')
  return { host, settle, senderCards, receive }
}

describe('#1519 the owner\'s take of a request covers the parts of its split', () => {
  it.each([[SENDER_TAKE], [SENDER_TAKE_LIST]])('splits a request the owner took with 「%s」', async choice => {
    const { splitRequest } = await import('../../src/superagent/host/tools.ts')
    const { host, settle, senderCards } = mount()
    await settle()
    const card = senderCards().find(c => c.by === '1')
    expect(card).toBeDefined()
    expect(host.decide(card!.id, 'choose', choice)).toMatchObject({ ok: true, taken: true })
    await settle()
    const out = splitRequest(host, { trigger_id: '1', title: 'Both', scope: 'Both', reason: 'requested', asked: ASKED, parts })
    expect(out).toMatchObject({ ok: true, ticket_id: expect.any(String) })
    const children = out.parts as string[]
    expect(children).toHaveLength(2)
    for (const id of children) expect(host.store.tickets.get(id)?.title).toBeDefined()
    await settle()
    // The owner is asked once, about the request: never about the host's own copies of it.
    expect(senderCards()).toEqual([])
    expect(host.store.decisions.list().filter(d => d.kind === 'ignore' && d.triggerIds.some(id => id.startsWith('split-')))).toEqual([])
  })

  it('takes only the request it was asked about: the sender\'s next message waits on a card of its own', async () => {
    const { host, settle, senderCards, receive } = mount()
    await settle()
    const card = senderCards().find(c => c.by === '1')
    expect(host.decide(card!.id, 'choose', SENDER_TAKE)).toMatchObject({ ok: true, taken: true })
    await settle()
    receive('2', 'direct-000000000002', '[ops] 再写一段问候语。')
    await settle()
    expect(senderCards().map(c => c.by)).toEqual(['2'])
  })
})
