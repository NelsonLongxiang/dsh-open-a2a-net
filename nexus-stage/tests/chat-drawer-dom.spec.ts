// @vitest-environment jsdom
/**
 * The rewritten chat drawer (wb-chat, 2026-10-23), driven directly:
 * conversation shown by default with line breaks kept, sends echoed as
 * bubbles that track their receipt through the ledger (发送中 → 已派发 →
 * 待回执 → 已结算 / 死信), owed ledger rows visible after a reload, a refused
 * send handed back to the composer, and a poll that never rebuilds the
 * composer or repaints an unchanged thread.
 */
import { describe, expect, it, vi } from 'vitest'
import { createChatDrawer, type ChatDrawerDeps } from '../src/wb-chat.ts'
import type { ArchivedRow, SentWork, StateBody } from '../src/workbench.ts'

const NOW = 1_800_000_000_000
const TEAM = 'dsh/11111111'
const session = { kind: 'session' as const, id: 'session-11111111-aaaa', title: 'scout-01', sub: TEAM, team: TEAM, live: true }
const baseState: StateBody = {
  sessions: [{ id: session.id, label: 'dsh-host-x-11111111', team: TEAM, name: 'scout-01', live: true, joined: true }],
  tasks: [],
  tasksDead: [],
}

function drawer(over: Partial<ChatDrawerDeps> = {}) {
  let resolveSend: ((v: { ok: boolean; task_id?: string; error?: string }) => void) | undefined
  const dispatchQuick = vi.fn((_team: string, _message: string) => new Promise<{ ok: boolean; task_id?: string; error?: string }>(r => { resolveSend = r }))
  const sessionLog = vi.fn(async () => ({ ok: true, messages: [
    { role: 'user', text: '列出户外低毛利 SKU' },
    { role: 'assistant', text: '户外：\n1. 帐篷\n2. 睡袋' },
  ] }))
  const d = createChatDrawer({ now: () => NOW, sessionLog, dispatchQuick, ...over })
  document.body.appendChild(d.root)
  return { d, dispatchQuick, sessionLog, resolve: (v: { ok: boolean; task_id?: string; error?: string }) => resolveSend?.(v) }
}

const q = <T extends Element = HTMLElement>(root: Element, sel: string) => root.querySelector(sel) as T
const statuses = (root: Element) => [...root.querySelectorAll('.wb-chat-sent .wb-msg-status')].map(n => n.textContent)

function send(root: Element, message: string): void {
  const area = q<HTMLTextAreaElement>(root, '.wb-dispatch-text')
  area.value = message
  area.dispatchEvent(new Event('input'))
  area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
}

describe('chat drawer (wb-chat)', () => {
  it('a command-line client keeps its conversation to itself: its log is not asked for, and it can be written to', () => {
    const remoteSessionLog = vi.fn(async () => ({ ok: true, messages: [] }))
    const { d, dispatchQuick } = drawer({ remoteSessionLog })
    d.update(baseState)
    d.open({ kind: 'remote', team: 'seat/0123456789abcdef', title: 'seat', sub: 'seat/0123456789abcdef' })
    expect(remoteSessionLog).not.toHaveBeenCalled()
    expect(d.root.textContent).toContain('命令行客户端 —— 它的对话记录在它自己那里')
    expect(d.root.querySelector('.is-error')).toBeNull()
    send(d.root, '到哪一步了')
    expect(dispatchQuick).toHaveBeenCalledWith('seat/0123456789abcdef', '到哪一步了')
    d.open({ kind: 'remote', team: 'peer/01234567', title: '远端会话', sub: 'peer/01234567' })
    expect(remoteSessionLog).toHaveBeenCalledWith({ team: 'peer/01234567' })
  })

  it('a conversation that could not be read is read again when it is opened again, one that was read is not', async () => {
    let up = false
    const answer = (good: object) => vi.fn(async () => up ? { ok: true, ...good } : { ok: false, error: 'HTTP 502' })
    const sessionLog = answer({ messages: [{ role: 'user', text: '到哪一步了' }] }), remoteSessionLog = answer({ sessions: [{ id: 'dsh/22222222', mtimeMs: NOW, sizeBytes: 9 }] })
    const { d } = drawer({ sessionLog, remoteSessionLog }), log = () => q(d.root, '.wb-chat-log').textContent!
    const peer = { kind: 'peer' as const, id: 'peer-b.test', title: 'b', sub: 'b.test', url: 'http://b.test' }
    d.update(baseState)
    for (const [target, read, words] of [[session, sessionLog, '到哪一步了'], [peer, remoteSessionLog, '22222222']] as const) {
      up = false; d.open(target); await vi.waitFor(() => expect(log()).toContain('HTTP 502'))
      d.close(); up = true; d.open(target); await vi.waitFor(() => expect(log()).toContain(words))
      d.close(); d.open(target); expect(log()).toContain(words); expect(read).toHaveBeenCalledTimes(2)
      d.close()
    }
  })

  it('shows the conversation by default as bubbles, keeping line breaks, text only', async () => {
    const { d } = drawer({ sessionLog: vi.fn(async () => ({ ok: true, messages: [
      { role: 'user', text: '<img src=x onerror=alert(1)>' },
      { role: 'assistant', text: '户外：\n1. 帐篷\n2. 睡袋' },
    ] })) })
    d.update(baseState)
    d.open(session)
    await vi.waitFor(() => expect(d.root.querySelectorAll('.wb-chat-log .wb-msg').length).toBe(2))
    const texts = [...d.root.querySelectorAll('.wb-chat-log .wb-msg-text')].map(n => n.textContent)
    expect(texts[1]).toBe('户外：\n1. 帐篷\n2. 睡袋')
    expect(texts[0]).toBe('<img src=x onerror=alert(1)>')
    expect(d.root.querySelectorAll('img').length).toBe(0)
    expect(q(d.root, '.wb-chat-info').hidden).toBe(true)
  })

  it('echoes a send and tracks it: 发送中 → 已派发 → 待回执 → 已离开台账', async () => {
    const { d, dispatchQuick, resolve } = drawer()
    d.update(baseState)
    d.open(session)
    send(d.root, '再拉晨光的历史报价')
    expect(dispatchQuick).toHaveBeenCalledWith(TEAM, '再拉晨光的历史报价')
    expect(q<HTMLTextAreaElement>(d.root, '.wb-dispatch-text').value).toBe('')
    expect(statuses(d.root)).toEqual(['发送中…'])
    expect(q(d.root, '.wb-chat-sent .wb-msg-text').textContent).toBe('再拉晨光的历史报价')
    resolve({ ok: true, task_id: 'direct-12345678' })
    await vi.waitFor(() => expect(statuses(d.root)).toEqual(['已派发']))
    expect(q(d.root, '.wb-msg-task').textContent).toBe('direct-12345678')
    // The ledger picks it up as pending, then it leaves the ledger. A host
    // without the archive face (pre-gh#31) gives no per-task outcome, so the
    // drawer claims only that it left (review C3, PR #28).
    d.update({ ...baseState, tasks: [{ taskId: 'direct-12345678', team: TEAM, startedAt: NOW - 5_000, status: 'pending', direction: 'outbound', receiptExpected: true }] })
    expect(statuses(d.root)).toEqual(['待回执'])
    d.update(baseState)
    expect(statuses(d.root)).toEqual(['已离开台账'])
    expect(q(d.root, '.wb-msg-status').title).toContain('放弃或撤回')
    // Only one bubble: the ledger row and the local echo are the same message.
    expect(d.root.querySelectorAll('.wb-chat-sent .wb-msg').length).toBe(1)
  })

  it('a send that left the ledger reads its archived verdict (gh#31)', async () => {
    const { d, resolve } = drawer()
    d.update(baseState)
    d.open(session)
    send(d.root, '复核报价')
    resolve({ ok: true, task_id: 'direct-arch0001' })
    await vi.waitFor(() => expect(statuses(d.root)).toEqual(['已派发']))
    d.update({ ...baseState, tasks: [{ taskId: 'direct-arch0001', team: TEAM, startedAt: NOW - 5_000, status: 'pending', direction: 'outbound', receiptExpected: true }] })
    d.update({ ...baseState, archived: [{ taskId: 'direct-arch0001', team: TEAM, resolvedAt: NOW - 60_000, outcome: 'completed', summary: '<b>3 个 SKU</b> 已调价' }] })
    expect(statuses(d.root)).toEqual(['已回执 · 完成'])
    const chip = q(d.root, '.wb-msg-status')
    expect(chip.classList.contains('is-ok')).toBe(true)
    // The peer's summary is a tooltip, text only.
    expect(chip.title).toContain('<b>3 个 SKU</b> 已调价')
    expect(d.root.querySelectorAll('.wb-chat-sent b').length).toBe(0)
  })

  it('a send settled between two polls is found by id; each verdict has its tone', async () => {
    const { d, resolve } = drawer()
    d.update(baseState)
    d.open(session)
    send(d.root, 'x')
    resolve({ ok: true, task_id: 'direct-arch0002' })
    await vi.waitFor(() => expect(statuses(d.root)).toEqual(['已派发']))
    const verdict = (outcome: string) => {
      d.update({ ...baseState, archived: [{ taskId: 'direct-arch0002', team: TEAM, resolvedAt: NOW - 1_000, outcome }] })
      const chip = q(d.root, '.wb-msg-status')
      return `${chip.textContent}|${[...chip.classList].find(c => c.startsWith('is-'))}`
    }
    // Never seen pending, yet not stuck on 已派发.
    expect(verdict('rejected')).toBe('已回执 · 拒绝|is-warn')
    expect(verdict('failed')).toBe('已回执 · 失败|is-danger')
    // Ours or theirs is unknowable from outcome alone (review A2): neutral.
    expect(verdict('abandoned')).toBe('已放弃（本机或对方）|is-muted')
    expect(q(d.root, '.wb-msg-status').title).toContain('对方回执报告放弃')
    expect(verdict('unclassified')).toBe('已回执|is-ok')
    // Another team's archive row with the same id is not ours.
    d.update({ ...baseState, archived: [{ taskId: 'direct-arch0002', team: 'dsh/99999999', resolvedAt: NOW, outcome: 'completed' }] })
    expect(statuses(d.root)).toEqual(['已派发'])
  })

  it('a receiptless send moved out of the ledger reads 已移出（免回执）, never 已放弃 (gh#68)', async () => {
    const { d, resolve } = drawer()
    d.update(baseState)
    d.open(session)
    send(d.root, 'FYI：库存阈值已调')
    resolve({ ok: true, task_id: 'direct-ff000009' })
    await vi.waitFor(() => expect(statuses(d.root)).toEqual(['已派发']))
    const ended = (row: Partial<ArchivedRow>) => {
      d.update({ ...baseState, archived: [{ taskId: 'direct-ff000009', team: TEAM, resolvedAt: NOW - 1_000, outcome: 'abandoned', endedBy: 'abandoned', ...row }] })
      const chip = q(d.root, '.wb-msg-status')
      return `${chip.textContent}|${[...chip.classList].find(c => c.startsWith('is-'))}`
    }
    expect(ended({ receiptExpected: false })).toBe('已移出（免回执）|is-muted')
    expect(q(d.root, '.wb-msg-status').title).toContain('不是失败')
    // A late receipt after the move is still flagged (review #73).
    expect(ended({ receiptExpected: false, late: true })).toBe('已移出（免回执） · 回执迟到|is-warn')
    // A cancel is a deliberate recall that notifies the peer: 已撤回, not 移出 (review #73).
    expect(ended({ receiptExpected: false, endedBy: 'cancelled' })).toBe('已撤回|is-muted')
    expect(ended({ receiptExpected: false, endedBy: 'cancelled', late: true })).toBe('已撤回 · 回执迟到|is-warn')
    // A receipt-expected abandon (field absent) still reads 已放弃.
    expect(ended({})).toBe('已放弃|is-muted')
    // A receiptless row the peer answered anyway reads its verdict as before.
    expect(ended({ receiptExpected: false, endedBy: 'receipt', outcome: 'completed' })).toBe('已回执 · 完成|is-ok')
  })

  it('endedBy tells who ended it: 对方放弃 vs 已放弃 / 已撤回, and a late receipt is flagged (gh#31 / #32)', async () => {
    const { d, resolve } = drawer()
    d.update(baseState)
    d.open(session)
    send(d.root, 'x')
    resolve({ ok: true, task_id: 'direct-end00001' })
    await vi.waitFor(() => expect(statuses(d.root)).toEqual(['已派发']))
    const ended = (row: Partial<ArchivedRow>) => {
      d.update({ ...baseState, archived: [{ taskId: 'direct-end00001', team: TEAM, resolvedAt: NOW - 1_000, outcome: 'abandoned', ...row }] })
      const chip = q(d.root, '.wb-msg-status')
      return `${chip.textContent}|${[...chip.classList].find(c => c.startsWith('is-'))}`
    }
    expect(ended({ endedBy: 'receipt', summary: '资源不足，放弃' })).toBe('已回执 · 对方放弃|is-warn')
    expect(q(d.root, '.wb-msg-status').title).toContain('资源不足，放弃')
    expect(ended({ endedBy: 'abandoned', summary: 'caller-abandoned: workbench' })).toBe('已放弃|is-muted')
    // The ledger's own caller marker is not the peer's words — never shown.
    expect(q(d.root, '.wb-msg-status').title).not.toContain('caller-abandoned')
    expect(ended({ endedBy: 'cancelled' })).toBe('已撤回|is-muted')
    expect(ended({ endedBy: 'cancelled', late: true })).toBe('已撤回 · 回执迟到|is-warn')
    expect(ended({ endedBy: 'abandoned', late: true })).toBe('已放弃 · 回执迟到|is-warn')
    expect(ended({ endedBy: 'echo', outcome: 'unclassified', summary: '(settled by content echo)' })).toBe('已结算 · 内容回显|is-ok')
    expect(q(d.root, '.wb-msg-status').title).not.toContain('settled by content echo')
    // It left the book because nobody answered; an answer that comes after all is shown as one.
    expect(ended({ endedBy: 'evicted', outcome: 'expired', summary: 'ended without a receipt' })).toBe('没等到回执|is-muted')
    expect(ended({ endedBy: 'evicted', outcome: 'unclassified' })).toBe('没等到回执|is-muted')
    expect(ended({ endedBy: 'evicted', outcome: 'expired', receiptExpected: false })).toBe('已过期（免回执）|is-muted')
    expect(ended({ endedBy: 'evicted', outcome: 'completed', late: true })).toBe('已回执 · 完成|is-ok')
    expect(ended({ endedBy: 'evicted', outcome: 'unclassified', late: true })).toBe('已回执|is-ok')
    // An older host without endedBy keeps the neutral reading.
    expect(ended({})).toBe('已放弃（本机或对方）|is-muted')
    expect(ended({ outcome: 'completed' })).toBe('已回执 · 完成|is-ok')
  })

  it('a dead row says its own direction (gh#31): an inbound one sits on their side unseen before', () => {
    const { d } = drawer()
    d.update({ ...baseState, tasksDead: [{ taskId: 'direct-in000010', team: TEAM, peer: 'http://10.20.30.11:13080', direction: 'inbound', startedAt: NOW - 25 * 3_600_000, deadAt: NOW, reason: 'unconsumed', brief: '远端的请求' }] })
    d.open(session)
    const b = q(d.root, '.wb-chat-sent .wb-msg')
    expect(b.classList.contains('wb-msg-ledger')).toBe(false)
    expect(b.classList.contains('wb-msg-out')).toBe(false)
    expect(statuses(d.root)).toEqual(['死信'])
  })

  it('a dead-lettered send turns red', async () => {
    const { d, resolve } = drawer()
    d.update(baseState)
    d.open(session)
    send(d.root, 'ping')
    resolve({ ok: true, task_id: 'direct-dead0001' })
    await vi.waitFor(() => expect(statuses(d.root)).toEqual(['已派发']))
    d.update({ ...baseState, tasksDead: [{ taskId: 'direct-dead0001', team: TEAM, startedAt: NOW - 90_000_000, deadAt: NOW - 1_000, reason: 'stale TTL' }] })
    expect(statuses(d.root)).toEqual(['死信'])
    expect(q(d.root, '.wb-msg-status').classList.contains('is-danger')).toBe(true)
  })

  it('after a reload, ledger rows still owed by this team show by their brief; old ones read 陈旧', () => {
    const { d } = drawer()
    d.update({ ...baseState, tasks: [
      { taskId: 'direct-old00001', team: TEAM, startedAt: NOW - 2 * 3_600_000, status: 'working', brief: '复核 Q3 选品清单' },
      { taskId: 'direct-new00002', team: TEAM, startedAt: NOW - 60_000, status: 'pending' },
      { taskId: 'direct-other003', team: 'dsh/99999999', startedAt: NOW - 60_000, status: 'pending', brief: '别的队' },
    ] })
    d.open(session)
    const bubbles = [...d.root.querySelectorAll('.wb-chat-sent .wb-msg-text')].map(n => n.textContent)
    expect(bubbles).toEqual(['复核 Q3 选品清单', '（无摘要）'])
    expect(statuses(d.root)).toEqual(['陈旧 · working', '待回执'])
    expect(q(d.root, '.wb-msg-status').classList.contains('is-warn')).toBe(true)
  })

  it('an inbound delivery to this session sits on their side, owed by us (review C1)', () => {
    const { d } = drawer()
    d.update({ ...baseState, tasks: [{ taskId: 'direct-aaaa0001', team: TEAM, peer: 'peer/22222222', startedAt: NOW - 30_000, status: 'pending', direction: 'inbound', receiptExpected: true, brief: '请帮我核一下晨光报价' }] })
    d.open(session)
    const b = q(d.root, '.wb-chat-sent .wb-msg')
    expect(b.classList.contains('wb-msg-in')).toBe(true)
    expect(b.classList.contains('wb-msg-out')).toBe(false)
    expect(q(b, '.wb-msg-who').textContent).toBe('对方')
    expect(q(b, '.wb-msg-text').textContent).toBe('请帮我核一下晨光报价')
    expect(statuses(d.root)).toEqual(['待本机回执'])
    // Once it dead-letters (/state dead rows carry no direction), the learned
    // direction keeps it on their side.
    d.update({ ...baseState, tasksDead: [{ taskId: 'direct-aaaa0001', team: TEAM, startedAt: NOW - 25 * 3_600_000, deadAt: NOW, reason: 'unconsumed', brief: '请帮我核一下晨光报价' }] })
    expect(q(d.root, '.wb-chat-sent .wb-msg').classList.contains('wb-msg-in')).toBe(true)
  })

  it('past its hour, a receipt we owe reads 超 1 小时, never 陈旧; the boundary is the host’s settleable', () => {
    const { d } = drawer()
    const row = { taskId: 'direct-aaaa0002', team: TEAM, peer: 'local:peer/22222222', status: 'pending', direction: 'inbound' as const, receiptExpected: true, brief: '请确认新价格表' }
    d.update({ ...baseState, tasks: [{ ...row, startedAt: NOW - 2 * 3_600_000, settleable: false }] })
    d.open(session)
    expect(statuses(d.root)).toEqual(['待本机回执 · 超 1 小时'])
    expect(q(d.root, '.wb-msg-status').classList.contains('is-warn')).toBe(true)
    // A skewed browser clock calls it old; the host still calls it settleable.
    d.update({ ...baseState, tasks: [{ ...row, startedAt: NOW - 2 * 3_600_000, settleable: true }] })
    expect(statuses(d.root)).toEqual(['待本机回执'])
    // Our own send past the hour is the one that is 陈旧.
    d.update({ ...baseState, tasks: [{ ...row, direction: 'outbound', peer: 'local', startedAt: NOW - 2 * 3_600_000, settleable: false }] })
    expect(statuses(d.root)).toEqual(['陈旧'])
  })

  it('a dead row of unknown direction is a neutral ledger line, never our words', () => {
    const { d } = drawer()
    d.update({ ...baseState, tasksDead: [{ taskId: 'direct-unk00001', team: TEAM, startedAt: NOW - 25 * 3_600_000, deadAt: NOW, reason: 'unconsumed', brief: '谁说的？' }] })
    d.open(session)
    const b = q(d.root, '.wb-chat-sent .wb-msg')
    expect(b.classList.contains('wb-msg-ledger')).toBe(true)
    expect(q(b, '.wb-msg-who').textContent).toBe('台账记录')
    expect(statuses(d.root)).toEqual(['死信'])
  })

  it('a receiptless send never waits for a receipt, and its expiry is not a dead letter (review C2)', () => {
    const { d } = drawer()
    d.update({ ...baseState, tasks: [{ taskId: 'direct-bbbb0001', team: TEAM, peer: 'local', startedAt: NOW - 30_000, status: 'pending', direction: 'outbound', receiptExpected: false, brief: 'fire and forget' }] })
    d.open(session)
    expect(statuses(d.root)).toEqual(['已送达 · 无回执'])
    d.update({ ...baseState, tasksDead: [{ taskId: 'direct-bbbb0001', team: TEAM, peer: 'local', startedAt: NOW - 25 * 3_600_000, deadAt: NOW, reason: 'fire-forget', brief: 'fire and forget' }] })
    expect(statuses(d.root)).toEqual(['已过期（免回执）'])
    expect(q(d.root, '.wb-msg-status').classList.contains('is-muted')).toBe(true)
    expect(q(d.root, '.wb-chat-sent .wb-msg').classList.contains('wb-msg-out')).toBe(true)
  })

  const back = (over: Partial<NonNullable<SentWork['last']>> = {}): NonNullable<SentWork['last']> => ({ at: new Date(NOW - 30_000).toISOString(), from: TEAM, disposition: 'result', outcome: 'completed', summary: '对完了，差两单 (auto)', settled: true, ...over })
  const work = (over: Partial<SentWork> = {}): SentWork => ({ taskId: 'direct-page0001', address: TEAM, brief: '核对九月的单子', at: new Date(NOW - 60_000).toISOString(), ended: true, last: back(), ...over })
  const thread = (root: Element) => [...root.querySelectorAll('.wb-chat-sent .wb-msg')].map(b => [b.classList.contains('wb-msg-out') ? '我' : '对方', q(b, '.wb-msg-text').textContent, q(b, '.wb-msg-status').textContent])

  it('the answer to a send is in the thread in the other side’s words, also on a page that was loaded anew', () => {
    const { d } = drawer()
    d.update({ ...baseState, sent: [work({ taskId: 'direct-page0009', address: 'dsh/99999999', brief: '别人的' }), work({ last: back({ summary: '<b>对完了</b>，差两单 (auto)' }) })] })
    d.open(session)
    expect(thread(d.root)).toEqual([['我', '核对九月的单子', '已回执'], ['对方', '<b>对完了</b>，差两单', '完成']])
    expect(d.root.querySelectorAll('.wb-chat-sent b').length).toBe(0)
    expect(q(d.root, '.wb-msg-in .wb-msg-meta').textContent).toContain('scout-01')
  })

  it('the answer comes after what was sent from here, which is there once, whatever the clocks say', async () => {
    const { d, resolve } = drawer()
    d.update(baseState)
    d.open(session)
    send(d.root, '核对九月的单子')
    resolve({ ok: true, task_id: 'direct-page0001' })
    await vi.waitFor(() => expect(statuses(d.root)).toEqual(['已派发']))
    d.update({ ...baseState, sent: [work({ ended: false, last: undefined })] })
    expect(thread(d.root)).toEqual([['我', '核对九月的单子', '已派发']])
    d.update({ ...baseState, sent: [work({ last: back({ at: new Date(NOW - 3_600_000).toISOString() }) })] })
    expect(thread(d.root).map(row => row[0])).toEqual(['我', '对方'])
  })

  it('a word in between says what it is, and one from somebody else that it is not verified', () => {
    const { d } = drawer()
    d.open(session)
    const said = (over: Partial<NonNullable<SentWork['last']>>) => { d.update({ ...baseState, sent: [work({ ended: false, last: back(over) })] }); return thread(d.root) }
    expect(said({ disposition: 'acknowledged', outcome: undefined, summary: '收到' })).toEqual([['我', '核对九月的单子', '待回执'], ['对方', '收到', '已接手']])
    expect(said({ disposition: 'progress', outcome: undefined, summary: '对了一半' })[1]).toEqual(['对方', '对了一半', '在办'])
    expect(said({ disposition: 'attention', outcome: undefined, summary: '', question: '按含税价对吗？' })[1]).toEqual(['对方', '按含税价对吗？', '有疑问'])
    expect(said({ outcome: 'failed', summary: '账号登不上' })[1]).toEqual(['对方', '账号登不上', '失败'])
    expect(said({ settled: false, summary: '是我做的' })[1]).toEqual(['对方', '是我做的', '来源未核实'])
    expect(said({ disposition: 'note', outcome: undefined, summary: '差两单，等合并' })).toEqual([['我', '核对九月的单子', '待回执'], ['对方', '差两单，等合并', '另外说的']])
    expect(q(d.root, '.wb-msg-in .wb-msg-status').classList.contains('is-muted')).toBe(true)
    const [note, more, other] = [back({ disposition: 'note', outcome: undefined, summary: '更正：差三单' }), back({ disposition: 'attention', outcome: undefined, summary: '', question: '下个月也照这样？' }), back({ settled: false, summary: '是我做的', from: 'dsh/99999999' })]
    d.update({ ...baseState, sent: [work({ beside: [note, more, other] })] })
    expect(thread(d.root)).toEqual([['我', '核对九月的单子', '已回执'], ['对方', '对完了，差两单', '完成'], ['对方', '更正：差三单', '另外说的'], ['对方', '下个月也照这样？', '有疑问'], ['对方', '是我做的', '来源未核实']])
  })

  it('the words stand in the order they were said, under the card and in the drawer: an earlier result above the answer, a correction below it', async () => {
    const { d, resolve } = drawer(), card = document.createElement('div')
    const at = (s: number): string => new Date(NOW - s * 1000).toISOString(), note = (s: number, summary: string) => back({ at: at(s), disposition: 'note', outcome: undefined, summary })
    const both = (over: Partial<SentWork>): string[][] => {
      d.update({ ...baseState, sent: [work(over)] })
      d.paintSentTo(TEAM, card)
      const texts = (root: Element): string[] => [...root.querySelectorAll('.wb-msg-text')].map(x => x.textContent ?? '')
      return [texts(card), texts(q(d.root, '.wb-chat-sent'))]
    }
    const earlier = { last: back({ at: at(10), summary: '重算后全对上了' }), beside: [note(30, '差两单，等合并')] }, later = { last: back({ at: at(30), summary: '全对上了' }), beside: [note(10, '更正：差两单')] }
    d.open(session)
    expect(both(earlier)).toEqual(Array(2).fill(['核对九月的单子', '差两单，等合并', '重算后全对上了']))
    expect(both(later)).toEqual(Array(2).fill(['核对九月的单子', '全对上了', '更正：差两单']))
    // A question stands above the result that came after it; a later piece of work stands on top under the card, last in the drawer.
    expect(both({ ended: false, last: note(10, '差两单，等合并'), beside: [back({ at: at(30), disposition: 'attention', outcome: undefined, summary: '', question: '按含税价对吗？' })] })).toEqual(Array(2).fill(['核对九月的单子', '按含税价对吗？', '差两单，等合并']))
    d.update({ ...baseState, sent: [work({ taskId: 'direct-page0002', brief: '后来的', at: at(5), ended: false, last: undefined }), work(earlier)] })
    d.paintSentTo(TEAM, card)
    expect([...card.querySelectorAll('.wb-msg-text')].map(x => x.textContent)).toEqual(['后来的', '核对九月的单子', '差两单，等合并', '重算后全对上了'])
    expect(thread(d.root).map(row => row[1])).toEqual(['核对九月的单子', '差两单，等合并', '重算后全对上了', '后来的'])
    // Also when the page's clock is ahead of the host's by more than the work took.
    d.update(baseState)
    send(d.root, '核对九月的单子')
    resolve({ ok: true, task_id: 'direct-page0001' })
    await vi.waitFor(() => expect(statuses(d.root)[0]).toBe('已派发'))
    expect(both({ last: back({ at: at(3_600), summary: '重算后全对上了' }), beside: [note(3_700, '差两单，等合并')] })).toEqual(Array(2).fill(['核对九月的单子', '差两单，等合并', '重算后全对上了']))
  })

  it('one that was taken back is not awaited any more, also when the ledger’s window does not show it', () => {
    const { d } = drawer()
    d.open(session)
    for (const last of [undefined, back({ disposition: 'acknowledged', outcome: undefined, summary: '收到' }), back({ settled: false, summary: '是我做的' })]) {
      d.update({ ...baseState, sent: [work({ last })] })
      expect(thread(d.root)[0]).toEqual(['我', '核对九月的单子', '已离开台账'])
    }
  })

  it('a refused send hands the text back to the composer and says why', async () => {
    const { d, resolve } = drawer()
    d.update(baseState)
    d.open(session)
    send(d.root, '跨网消息')
    resolve({ ok: false, error: 'team not linked' })
    await vi.waitFor(() => expect(statuses(d.root)).toEqual(['失败：team not linked']))
    expect(q<HTMLTextAreaElement>(d.root, '.wb-dispatch-text').value).toBe('跨网消息')
    const note = q(d.root, '.wb-dispatch-note')
    expect(note.textContent).toContain('失败：team not linked')
    expect(note.classList.contains('is-error')).toBe(true)
  })

  it('a poll rebuilds neither the composer nor an unchanged thread', async () => {
    const { d } = drawer()
    d.update(baseState)
    d.open(session)
    await vi.waitFor(() => expect(d.root.querySelectorAll('.wb-chat-log .wb-msg').length).toBe(2))
    const area = q<HTMLTextAreaElement>(d.root, '.wb-dispatch-text')
    expect(document.activeElement).toBe(area)
    const firstBubble = q(d.root, '.wb-chat-log .wb-msg')
    d.update({ ...baseState, sessions: [...baseState.sessions!] })
    expect(q(d.root, '.wb-dispatch-text')).toBe(area)
    expect(document.activeElement).toBe(area)
    expect(q(d.root, '.wb-chat-log .wb-msg')).toBe(firstBubble)
    // A title change on the poll reaches the head in place.
    d.update({ ...baseState, sessions: [{ ...baseState.sessions![0]!, name: 'scout-renamed', live: false }] })
    expect(q(d.root, '.wb-chat-title').textContent).toBe('scout-renamed')
    expect(q(d.root, '.wb-chat-dot').classList.contains('is-cold')).toBe(true)
  })

  it('blocks sends over the 4000-character limit and shows the count', () => {
    const { d, dispatchQuick } = drawer()
    d.update(baseState)
    d.open(session)
    const area = q<HTMLTextAreaElement>(d.root, '.wb-dispatch-text')
    area.value = 'x'.repeat(4001)
    area.dispatchEvent(new Event('input'))
    expect(q<HTMLButtonElement>(d.root, '.wb-dispatch-submit').disabled).toBe(true)
    expect(q(d.root, '.wb-dispatch-note').textContent).toBe('4001/4000')
    area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    expect(dispatchQuick).not.toHaveBeenCalled()
  })

  it('read-only targets get a footer instead of a composer; the info panel toggles', () => {
    const { d } = drawer({ remoteSessionLog: vi.fn(async () => ({ ok: true, sessions: [] })) })
    d.update(baseState)
    d.open({ kind: 'log', id: 'session-99998888-archived', title: '…98888-archived', sub: '档案' })
    expect(d.root.querySelector('.wb-dispatch-form')).toBeNull()
    expect(q(d.root, '.wb-chat-readonly').textContent).toContain('只读日志')
    // What can only be read is scrolled by keys at once; a name that is cut off is whole under the pointer.
    expect(document.activeElement).toBe(q(d.root, '.wb-chat-thread'))
    expect(['.wb-chat-title', '.wb-chat-sub'].map(part => q(d.root, part).title)).toEqual(['…98888-archived', '档案'])
    d.open({ kind: 'peer', id: 'peer-10.0.0.5:8787', title: 'http://10.0.0.5:8787', sub: '10.0.0.5:8787', url: 'http://10.0.0.5:8787' })
    expect(q(d.root, '.wb-chat-readonly').textContent).toContain('对端主机')
    const btn = q(d.root, '.wb-chat-info-btn')
    btn.click()
    expect(btn.getAttribute('aria-expanded')).toBe('true')
    expect(q(d.root, '.wb-chat-info').hidden).toBe(false)
    expect(q(d.root, '.wb-chat-info').textContent).toContain('http://10.0.0.5:8787')
  })
})
