// @vitest-environment node
/**
 * #1281: which tickets an owner-side prompt is not about, what is remembered of it, and when a ready is asked about.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { speaksOfTicket } from '../../src/superagent/host/report-subject.ts'

describe('#1281 whether a summary speaks of its ticket', () => {
  const id = '0123456789abcdef0123456789abcdef'
  const about = { named: ['决策卡推送拒收后重发', '只改 decision-push，见 #1279'], referred: ['补充：评审在 https://github.com/o/r/pull/1280', 'o/r#1280'] }
  it.each([
    ['the ticket id', '01234567 做完了'],
    ['a number the ticket names', 'PR 已开，对应 #1279'],
    ['a number from a message that reached it', '见 #1280'],
    ['a pull request url it follows', 'https://github.com/o/r/pull/1280 已合'],
    ['a word of its title', '决策卡现在会重发'],
    ['a word of its scope', 'decision-push 改好了'],
  ])('%s is enough', (_name, summary) => { expect(speaksOfTicket(summary, id, about)).toBe(true) })
  it('another number and no word of it is not', () => { expect(speaksOfTicket('帮助行补好了，PR #9999 已开', id, about)).toBe(false) })
  it('the words most reports carry do not count', () => { expect(speaksOfTicket('测试通过，验证完成，已经合入', id, { named: ['测试验证', '完成合入'], referred: ['#5'] })).toBe(false) })
  it('a ticket with nothing to compare is not asked about', () => { expect(speaksOfTicket('做完了', id, { named: ['t', 's'], referred: [] })).toBe(true) })
})

async function makeTeam(home = mkdtempSync(join(tmpdir(), 'sa-1281-')), fresh = true) {
  const { runOf } = await import('../../src/superagent/host/executor.ts')
  const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
  const { routeItem } = await import('../../src/superagent/host/tools.ts')
  const workspace = mkdtempSync(join(tmpdir(), 'sa-1281-ws-'))
  const h = new SuperagentHost({
    canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-m'], remote: [] } : undefined,
    home, logger: { info: () => {}, warn: () => {} }, deliverToSession: () => true, interval: () => () => {},
    memberTurn: () => ({ quiet: true, text: '' }), sessionName: (id: string) => id, presetOf: () => undefined, workspaceOf: () => workspace,
  } as never)
  if (fresh) expect(h.saveSettings({ canvas: 'team', router: 'session-r' }, () => true, () => undefined)).toMatchObject({ ok: true })
  h.start()
  const accept = async (title: string): Promise<string> => {
    const triggerId = (h.request(title) as { triggerId: string }).triggerId
    h.pass()
    const id = (routeItem(h, { trigger_id: triggerId, kind: 'accept', title, scope: '决策卡推送', reason: 'r' } as never) as { ticket_id: string }).ticket_id
    await vi.waitFor(() => { expect(h.executor.bindingOf('session-m')?.ticketId).toBe(id); expect(h.executor.bindingOf('session-m')?.card).toBeUndefined() })
    return id
  }
  const park = (id: string): void => {
    h.executor.memberRead('session-m')
    expect(h.report('session-m', { state: 'waiting', summary: 'later' }, id, undefined, runOf(h.executor.bindingOf('session-m')!))).toMatchObject({ ok: true })
  }
  return { h, home, accept, park }
}

describe('#1281 what the host remembers of a prompt', () => {
  it('only a delivered prompt that does not name the held ticket is marked, and the mark is kept', async () => {
    const m = await makeTeam()
    const id = await m.accept('决策卡拒收后重发')
    expect(m.h.proxyPromptNotice('session-m', `接着做 ${id.slice(0, 8)}`)).toBeUndefined()
    m.h.notedProxyPrompt('session-m', `接着做 ${id.slice(0, 8)}`)
    expect(m.h.readyNeedsConfirm('session-m', id, '帮助行补好了')).toBeUndefined()
    expect(m.h.proxyPromptNotice('session-r', '别的事')).toBeUndefined()

    expect(m.h.proxyPromptNotice('session-m', '别的事')).toContain(id)
    // Asking for the line changes nothing: only a delivered prompt is remembered.
    expect(m.h.readyNeedsConfirm('session-m', id, '帮助行补好了')).toBeUndefined()
    m.h.notedProxyPrompt('session-m', '别的事')
    expect(m.h.readyNeedsConfirm('session-m', id, '帮助行补好了')).toMatchObject({ ok: false, code: 'confirm-ticket' })
    expect(m.h.readyNeedsConfirm('session-m', id, '决策卡会重发了')).toBeUndefined()
    // Kept with the binding, on disk.
    const kept = JSON.parse(readFileSync(join(m.home, 'superagent', 'executor.json'), 'utf8')) as { bindings: Array<{ ticketId: string; proxied?: boolean }> }
    expect(kept.bindings.find(binding => binding.ticketId === id)?.proxied).toBe(true)
    await m.h.stop()
  })

  it('a prompt that follows up by a number the ticket names is the ticket\'s own: no line, no mark', async () => {
    const m = await makeTeam()
    const id = await m.accept('决策卡拒收后重发，见 #1281')
    for (const text of ['#1281 返修那处改一下', 'https://github.com/o/r/pull/1281 的评审意见处理一下']) {
      expect(m.h.proxyPromptNotice('session-m', text)).toBeUndefined()
      m.h.notedProxyPrompt('session-m', text)
    }
    expect(m.h.readyNeedsConfirm('session-m', id, '帮助行补好了')).toBeUndefined()
    // Another number, or only a word of the title, is not naming it.
    expect(m.h.proxyPromptNotice('session-m', '#9999 返修那处改一下')).toContain(id)
    expect(m.h.proxyPromptNotice('session-m', '决策卡那边另有一件事')).toContain(id)
    await m.h.stop()
  })

  it('the ticket\'s number beside another one: no line, but the later ready is still asked about', async () => {
    for (const named of [() => '别管 #1281 了，先去评另一个仓的 #999', (id: string) => `放下 ${id.slice(0, 8)}，去看 #999`]) {
      const m = await makeTeam()
      const id = await m.accept('决策卡拒收后重发，见 #1281')
      const text = named(id)
      expect(m.h.proxyPromptNotice('session-m', text)).toBeUndefined()
      m.h.notedProxyPrompt('session-m', text)
      expect(m.h.readyNeedsConfirm('session-m', id, '帮助行补好了')).toMatchObject({ ok: false, code: 'confirm-ticket' })
      expect(m.h.readyNeedsConfirm('session-m', id, '决策卡会重发了')).toBeUndefined()
      await m.h.stop()
    }
  })

  it('a number from a message or a pull request that reached the ticket names it too', async () => {
    const m = await makeTeam()
    const id = await m.accept('决策卡拒收后重发')
    const ticket = m.h.store.tickets.get(id)!
    const later = (m.h.request('补充：见 #4001') as { triggerId: string }).triggerId
    ticket.inputs.push({ id: 'i-1', kind: 'trigger', at: new Date().toISOString(), triggerId: later } as never)
    ticket.inputs.push({ id: 'i-2', kind: 'note', at: new Date().toISOString(), text: '评审在 #4002', author: 'host' } as never)
    ticket.follows = [{ thread: 'github:o/r#4003', own: true }] as never
    m.h.store.tickets.save(ticket)
    for (const number of ['#4001', '#4002', '#4003']) expect(m.h.proxyPromptNotice('session-m', `${number} 那处改一下`), number).toBeUndefined()
    expect(m.h.proxyPromptNotice('session-m', '#4004 那处改一下')).toContain(id)
    await m.h.stop()
  })

  it.each([['parked', true], ['running', false]] as const)('a restart keeps the mark with the Assignment it keeps: a %s ticket asks afterwards: %s', async (state, asks) => {
    const m = await makeTeam()
    const id = await m.accept('决策卡拒收后重发')
    if (state === 'parked') m.park(id)
    else m.h.executor.memberRead('session-m')
    m.h.notedProxyPrompt('session-m', '别的事')
    if (state === 'parked') m.h.executor.memberIdle('session-m', { quiet: true, text: '' })
    const before = m.h.store.tickets.get(id)!.assignments.at(-1)!.id
    await m.h.stop()

    const n = await makeTeam(m.home, false)
    await vi.waitFor(() => { expect(n.h.executor.list().some(b => b.ticketId === id)).toBe(true) })
    expect(n.h.store.tickets.get(id)!.assignments.at(-1)!.id === before).toBe(asks)
    expect(n.h.readyNeedsConfirm('session-m', id, '帮助行补好了') !== undefined).toBe(asks)
    await n.h.stop()
  })
})
