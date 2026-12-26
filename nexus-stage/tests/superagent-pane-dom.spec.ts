// @vitest-environment jsdom
/**
 * superagent design v4, PR-E: the 团队 tab. What needs a person comes first; the request box is the workbench Source;
 * tickets, the team (pinned keys included) and the settings follow. Records are data: textContent only.
 */
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createSuperagentPane, personTickets, problemsOf, shortSessionId, stageLabel, type SaState, type SaTicket } from '../src/wb-superagent.ts'
import { createWorkbench } from '../src/workbench.ts'

const NOW = Date.parse('2026-11-07T12:00:00Z')
const at = (minutesAgo: number): string => new Date(NOW - minutesAgo * 60_000).toISOString()
const R = 'session-a0000000aaaa1111', M = 'session-b1111111bbbb2222', N = 'session-c2222222cccc3333'
const text = (n: Element | null | undefined): string => n?.textContent ?? ''

function ticket(id: string, over: Partial<SaTicket> = {}): SaTicket {
  return {
    id, title: `工单 ${id}`, createdAt: at(60), updatedAt: at(30),
    mandate: { strength: 'explicit', scope: '只改节点列表', basis: { via: 'addressed' }, actor: { source: 'workbench', id: 'owner' } },
    channels: [{ source: 'workbench', thread: `th-${id}` }], assignments: [], inputs: [], stage: { stage: 'working' }, ...over,
  }
}

function state(over: Partial<SaState> = {}): SaState {
  return {
    canvases: ['ops', 'other'],
    settings: { canvas: 'ops', router: R, members: [M], acceptMode: 'observe', paused: false, sources: { workbench: true, a2a: false }, remoteMembers: [{ ref: 'bravo/dddddddd', key: 'MCowBQYDK2VwAyEAabcdefghijklmnopqrstuvwxyz0123456789', url: 'https://member.example.invalid' }] },
    policyVersion: 'p-1',
    a2a: { enabled: false, address: null, health: {} },
    executor: { bindings: [{ member: M, ticketId: 't-work', at: at(10) }] },
    threads: [{
      key: 'workbench:th-ask', ref: { source: 'workbench', id: 'th-ask' }, createdAt: at(50), lastAt: at(40), evaluating: null,
      triggers: [{ id: 'tr1', actor: { source: 'workbench', id: 'owner' }, at: at(50), text: '给节点列表加搜索框 <img src=x onerror=alert(1)>', disposition: null }],
      decisions: [{ id: 'd1', kind: 'accept', at: at(45), ticketId: 't-ask', reason: [{ code: 'text', values: { text: '属主明确提出' } }] }],
      replies: [{ message: { kind: 'acknowledgement', text: '收到，会加搜索框。' }, status: 'sent' }],
    }],
    tickets: [
      ticket('t-ask', { attention: { question: '搜索要不要支持拼音？' }, stage: { stage: 'person', action: 'answer' }, channels: [{ source: 'workbench', thread: 'th-ask' }] }),
      ticket('t-fail', { stage: { stage: 'person', action: 'failed' }, assignments: [{ id: 'a1', state: 'ended', report: { state: 'failed', summary: '构建挂了', at: at(5) } }] }),
      ticket('t-work', { stage: { stage: 'working' } }),
      ticket('t-queue', { stage: { stage: 'working', action: 'queued' } }),
      ticket('t-done', { stage: null, ended: { at: at(2), outcome: 'completed' } }),
    ],
    ...over,
  }
}
const sessions = [{ id: R, name: '总工', joined: true }, { id: M, name: '成员一', joined: true }, { id: N, name: '会话三', joined: true }]

function mount(act = vi.fn(async (_body: Record<string, unknown>) => ({ ok: true }))) {
  const refresh = vi.fn()
  const pane = createSuperagentPane({ act, refresh })
  document.body.replaceChildren(pane.root)
  return { pane, act, refresh }
}
const button = (root: Element, label: string): HTMLButtonElement => Array.from(root.querySelectorAll('button')).find(b => b.textContent === label)!
const flush = async (): Promise<void> => { for (let i = 0; i < 5; i++) await Promise.resolve() }

describe('team tab helpers', () => {
  it('labels stages as a person reads them and finds what waits on a person', () => {
    const s = state()
    expect(s.tickets.map(stageLabel)).toEqual(['待你回答', '失败', '进行中', '排队等成员', '已结束 · completed'])
    expect(personTickets(s).map(t => t.id).sort()).toEqual(['t-ask', 't-fail'])
  })

  it('names the problems that block the team', () => {
    expect(problemsOf(state(), NOW)).toEqual([])
    const bad = state({ settings: { ...state().settings, router: undefined, members: [], remoteMembers: [], paused: true }, a2a: { enabled: true, address: null, health: { read: { state: 'error', detail: 'cli exited 1' } } } })
    expect(problemsOf(bad, NOW).map(p => p.text).join('\n')).toMatch(/还没有指定总工[\s\S]*成员池是空的[\s\S]*执行已暂停[\s\S]*cli exited 1/)
    // Design v5: unbound, or bound to a canvas that cannot run as the team.
    const { canvas: _bound, ...unbound } = state().settings
    expect(problemsOf(state({ settings: unbound }), NOW)[0]).toMatchObject({ tone: 'danger', text: expect.stringContaining('还没有绑定画布团队') })
    // No team at all (neither a canvas nor a router) is a choice: nothing is missing.
    const { router: _router, ...none } = unbound
    expect(problemsOf(state({ settings: { ...none, members: [], remoteMembers: [] } }), NOW)).toEqual([])
    const sick = problemsOf(state({ health: [{ code: 'member-not-loaded', session: 'session-x', text: '成员会话 小 x 没有加载，也叫不醒（例如已离开网络、会话记录不在了，或日志太大），工单派不给它：让它重新入网，或请总工改派' }, { code: 'ticket-quiet', title: '写文档', minutes: 90, text: '工单「写文档」已经 90 分钟没有动静' }] }), NOW)
    expect(sick.map(p => p.tone)).toEqual(['danger', 'warn'])
    // The banner shows the host's words (#1525); the tone still comes from the code.
    expect(sick.map(p => p.text)).toEqual(['成员会话 小 x 没有加载，也叫不醒（例如已离开网络、会话记录不在了，或日志太大），工单派不给它：让它重新入网，或请总工改派', '工单「写文档」已经 90 分钟没有动静'])
    expect(problemsOf(state({ health: [{ code: 'member-wake-refused', session: 'session-z' }] }), NOW)).toEqual([{ tone: 'danger', text: 'member-wake-refused' }])
    // Field report 2026-11-19: queued tickets say what they wait for; waiting cannot clear a member that left (danger).
    const queued = problemsOf(state({ health: [{ code: 'tickets-queued', reason: 'member-busy', session: 'session-x', count: 3, minutes: 90, title: 'R1 整改', text: '3 张工单排队超过 90 分钟（最久的是「R1 整改」）：在等成员 小 x，它手上的工单没结束；可让总工用 superagent_assign 改派给空闲成员' }, { code: 'tickets-queued', reason: 'member-absent', session: 'session-y', count: 1, minutes: 70, title: '修文档', text: '1 张工单排队超过 70 分钟（最久的是「修文档」）：在等成员 小 y，它已不在团队里；请总工改派' }] }), NOW)
    expect(queued.map(p => p.tone)).toEqual(['warn', 'danger'])
    expect(queued[0]!.text).toMatch(/3 张工单排队超过 90 分钟（最久的是「R1 整改」）：在等成员 .*改派/)
    expect(queued[1]!.text).toContain('已不在团队里')
    expect(problemsOf(state({ canvasProblem: 'the bound canvas team ops does not exist on this host' }), NOW)[0]).toMatchObject({ tone: 'danger', text: expect.stringContaining('画布团队「ops」不能作为团队运行') })
  })
})

describe('team tab', () => {

  it('separates owner outbound reconciliation/recovery from ticket retry and never accepts replacement payload', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    onTestFinished(() => confirm.mockRestore())
    const { pane, act } = mount()
    const outbound = { card: 'approved-card', ticketId: 't-fail', address: 'other/aaaaaaaa', text: '<img src=x onerror=alert(1)> approved', state: 'failed', task: 'out-original', approval: {}, attempts: [{ task: 'out-original', delivery: 'not-sent' }] }
    pane.update(state({ outbound: [outbound] }), sessions, NOW)
    const detail = pane.root.querySelector<HTMLElement>('[data-outbound="approved-card"]')!
    expect(detail).not.toBeNull()
    expect(detail.querySelector('img')).toBeNull()
    expect(text(detail)).toContain(outbound.text)
    button(detail, '核对原外发').click(); await flush()
    expect(act).toHaveBeenLastCalledWith({ action: 'outbound-reconcile', card_id: 'approved-card', task_id: 'out-original' })
    button(detail, '恢复原批准外发').click(); await flush()
    expect(confirm).toHaveBeenCalledOnce()
    expect(act).toHaveBeenLastCalledWith({ action: 'outbound-retry', card_id: 'approved-card', task_id: 'out-original' })
    expect(act.mock.calls.every(([body]) => !('address' in body) && !('text' in body))).toBe(true)
  })

  it('never offers resend for unknown, legacy, accepted, ended, refused or declined outbound records', async () => {
    const { pane } = mount()
    const base = { card: 'record', ticketId: 't-fail', address: 'other/aaaaaaaa', text: 'approved', state: 'unknown', task: 'out-current' }
    for (const row of [base, { ...base, state: 'failed' }, { ...base, state: 'refused', approval: {}, attempts: [{ task: base.task, delivery: 'unknown' }] }, { ...base, state: 'sent', approval: {}, attempts: [{ task: base.task, delivery: 'accepted' }] }, { ...base, state: 'declined' }]) {
      pane.update(state({ outbound: [row] }), sessions, NOW)
      const detail = pane.root.querySelector<HTMLElement>('[data-outbound="record"]')!
      expect(detail).not.toBeNull()
      expect(Array.from(detail.querySelectorAll('button')).some(b => b.textContent === '恢复原批准外发')).toBe(false)
      if (row.state === 'refused') expect(text(detail)).toContain('对端拒收')
    }
    pane.update(state({ tickets: [ticket('t-fail', { ended: { at: at(1), outcome: 'completed' } })], outbound: [{ ...base, state: 'failed', approval: {}, attempts: [{ task: base.task, delivery: 'not-sent' }] }] }), sessions, NOW)
    onTestFinished(() => pane.select('person'))
    pane.select('tickets')
    expect(Array.from(pane.root.querySelectorAll('button')).some(b => b.textContent === '恢复原批准外发')).toBe(false)
  })

  it('honours explicit cancellation of recovery and disables a pending click', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    onTestFinished(() => confirm.mockRestore())
    let finish!: () => void
    const act = vi.fn(async (_body: Record<string, unknown>) => { await new Promise<void>(r => { finish = r }); return { ok: true } })
    const { pane } = mount(act)
    pane.update(state({ outbound: [{ card: 'card', ticketId: 't-fail', address: 'other/aaaaaaaa', text: 'approved', state: 'failed', task: 'out-old', approval: {}, attempts: [{ task: 'out-old', delivery: 'not-sent' }] }] }), sessions, NOW)
    const detail = pane.root.querySelector<HTMLElement>('[data-outbound="card"]')!
    const retry = button(detail, '恢复原批准外发')
    retry.click(); await flush(); expect(act).not.toHaveBeenCalled()
    confirm.mockReturnValue(true)
    retry.click(); expect(retry.disabled).toBe(true)
    retry.click(); expect(act).toHaveBeenCalledTimes(1)
    finish(); await flush(); expect(retry.disabled).toBe(false)
  })

  it('opens on what needs a person: an answer box on the request thread, retry on a failed ticket; badge counts them', async () => {
    const { pane, act, refresh } = mount()
    const out = pane.update(state(), sessions, NOW)
    expect(out).toEqual({ badge: '2', tone: 'warn' })
    const cards = Array.from(pane.root.querySelectorAll<HTMLElement>('.wb-sa-ticket'))
    expect(cards.map(c => c.dataset.ticket)).toEqual(['t-ask', 't-fail'])
    expect(text(cards[0])).toContain('搜索要不要支持拼音？')
    const box = cards[0]!.querySelector('textarea')!
    box.value = '要支持'
    button(cards[0]!, '回答').click()
    await flush()
    expect(act).toHaveBeenCalledWith({ action: 'request', text: '要支持', thread: 'th-ask' })
    expect(refresh).toHaveBeenCalled()
    expect(box.value).toBe('')
    expect(text(cards[1])).toContain('构建挂了')
    button(cards[1]!, '重试工单（不重发外发）').click()
    await flush()
    expect(act).toHaveBeenLastCalledWith({ action: 'retry', ticket_id: 't-fail' })
  })

  it('a question on a ticket an agent asked for is the owner\'s to answer here', async () => {
    const { pane, act } = mount()
    pane.update(state({ tickets: [ticket('t-bot', { attention: { question: '用哪种格式？' }, stage: { stage: 'person', action: 'answer' }, channels: [{ source: 'a2a', thread: 'a2a:ctx' }] })] }), sessions, NOW)
    const card = pane.root.querySelector<HTMLElement>('.wb-sa-ticket')!
    const box = card.querySelector('textarea')!
    box.value = '用 CSV'
    button(card, '回答').click()
    await flush()
    expect(act).toHaveBeenCalledWith({ action: 'answer', ticket_id: 't-bot', text: '用 CSV' })
    expect(box.value).toBe('')
  })

  it.each([
    ['an answer on the request it belongs to', 'person', '[data-ticket="t-ask"] textarea', { action: 'request', text: '一句话', thread: 'th-ask' }],
    ['an answer to an agent', 'person', '[data-ticket="t-bot"] textarea', { action: 'answer', ticket_id: 't-bot', text: '一句话' }],
    ['an addition to a request', 'request', '.wb-sa-thread textarea', { action: 'request', text: '一句话', thread: 'th-ask' }],
    ['a new request', 'request', '.wb-sa-form textarea', { action: 'request', text: '一句话' }],
  ] as const)('Ctrl or ⌘ + Enter sends %s, once however long it is held, and again when it was refused', async (_, view, where, body) => {
    let answer: (result: { ok: boolean; error?: string }) => void = () => undefined
    const { pane, act } = mount(vi.fn((_body: Record<string, unknown>) => new Promise<{ ok: boolean }>(done => { answer = done })))
    const tickets = [...state().tickets, ticket('t-bot', { attention: { question: '用哪种格式？' }, stage: { stage: 'person', action: 'answer' }, channels: [{ source: 'a2a', thread: 'a2a:ctx' }] })]
    pane.update(state({ tickets }), sessions, NOW)
    pane.select(view)
    const box = pane.root.querySelector<HTMLTextAreaElement>(where)!
    const press = (held: Partial<KeyboardEventInit>): boolean => box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...held }))
    expect(box.getAttribute('aria-label')).toBeTruthy()
    press({ ctrlKey: true }) // nothing is written yet
    box.value = '一句话'
    expect(press({})).toBe(true) // a new line
    expect(press({ ctrlKey: true, isComposing: true })).toBe(true) // the input method's own
    expect(act).not.toHaveBeenCalled()
    for (const repeat of [false, true, true, false]) expect(press({ ctrlKey: true, repeat })).toBe(false) // held, then pressed again
    expect(act.mock.calls).toEqual([[body]])
    answer({ ok: false, error: '队伍正忙' })
    await flush()
    expect([box.value, text(pane.root)]).toEqual(['一句话', expect.stringContaining('没有成功：队伍正忙')])
    expect(press({ ctrlKey: true, repeat: true })).toBe(false) // the same press still
    expect(act).toHaveBeenCalledTimes(1)
    press({ metaKey: true })
    expect(act.mock.calls).toEqual([[body], [body]])
    answer({ ok: true })
    await flush()
    expect(box.value).toBe('')
  })

  it.each([
    ['an answer on the request it belongs to', 'person', '[data-ticket="t-ask"]', '回答', '先写回答'],
    ['an answer to an agent', 'person', '[data-ticket="t-bot"]', '回答', '先写回答'],
    ['an addition to a request', 'request', '.wb-sa-thread', '追加', '先写要追加的话'],
    ['a new request', 'request', '.wb-sa-form', '提交需求', '先写需求'],
  ] as const)('%s: with nothing written it is asked for, and what is on its way is said', (_, view, where, press, missing) => {
    const { pane, act } = mount(vi.fn(() => new Promise<{ ok: boolean }>(() => undefined)))
    document.body.append(pane.root)
    const tickets = [...state().tickets, ticket('t-bot', { attention: { question: '用哪种格式？' }, stage: { stage: 'person', action: 'answer' }, channels: [{ source: 'a2a', thread: 'a2a:ctx' }] })]
    pane.update(state({ tickets }), sessions, NOW)
    pane.select(view)
    const at = pane.root.querySelector<HTMLElement>(where)!, box = at.querySelector('textarea')!, note = pane.root.querySelector<HTMLElement>('.wb-sa-note')!
    const said = (): unknown[] => [act.mock.calls.length, note.textContent, note.classList.contains('is-danger')]
    box.value = ' \n'
    button(at, press).click()
    expect([...said(), document.activeElement]).toEqual([0, missing, true, box])
    box.value = '一句话'
    button(at, press).click()
    expect(said()).toEqual([1, '正在提交…', false])
    pane.root.remove()
  })

  it('a request on its way to one team does not hold up the same words to another', () => {
    const { pane, act } = mount(vi.fn(() => new Promise<{ ok: boolean }>(() => undefined)))
    for (const [team, sent] of [['', 1], ['', 1], ['bbbbbbbb', 2]] as const) {
      pane.update(state({ selectedTeam: team }), sessions, NOW)
      pane.select('request')
      const box = pane.root.querySelector<HTMLTextAreaElement>('.wb-sa-form textarea')!
      box.value = '一句话'
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }))
      expect(act).toHaveBeenCalledTimes(sent)
    }
  })

  it('a request on its way holds up no other one', () => {
    const { pane, act } = mount(vi.fn(() => new Promise<{ ok: boolean }>(() => undefined)))
    pane.update(state({ tickets: ['t-1', 't-2'].map(id => ticket(id, { attention: { question: '用哪种格式？' }, stage: { stage: 'person', action: 'answer' }, channels: [{ source: 'a2a', thread: id }] })) }), sessions, NOW)
    pane.select('person')
    for (const box of pane.root.querySelectorAll<HTMLTextAreaElement>('[data-ticket] textarea')) { box.value = 'CSV'; box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true })) }
    expect(act.mock.calls).toEqual(['t-1', 't-2'].map(id => [{ action: 'answer', ticket_id: id, text: 'CSV' }]))
  })

  it('the request box is the workbench Source; a thread shows the request, the decision and the reply as text', async () => {
    const { pane, act } = mount()
    pane.update(state(), sessions, NOW)
    pane.select('request')
    const thread = pane.root.querySelector<HTMLElement>('.wb-sa-thread')!
    expect(text(thread)).toContain('给节点列表加搜索框 <img src=x onerror=alert(1)>')
    expect(thread.querySelector('img')).toBeNull()
    expect(text(thread)).toContain('总工：接单 · 属主明确提出 · t-ask')
    expect(text(thread)).toContain('收到，会加搜索框。')
    const ask = pane.root.querySelector<HTMLTextAreaElement>('.wb-sa-form textarea')!
    ask.value = '再加一个导出按钮'
    button(pane.root, '提交需求').click()
    await flush()
    expect(act).toHaveBeenCalledWith({ action: 'request', text: '再加一个导出按钮' })
  })

  it('a turned-down request offers 重新判断 once; an accepted one or one being judged does not', async () => {
    const { pane, act } = mount()
    const thread = (over: Record<string, unknown>) => ({ key: 'workbench:th-no', ref: { source: 'workbench', id: 'th-no' }, createdAt: at(30), lastAt: at(20), evaluating: null,
      triggers: [{ id: 'tr-no', actor: { source: 'workbench', id: 'owner' }, at: at(30), text: '把导出按钮做了', disposition: null }],
      decisions: [{ id: 'd-no', kind: 'ignore', at: at(25), triggerIds: ['tr-no'], reason: [{ code: 'said', values: { text: '不在规则内' } }] }], replies: [], ...over })
    pane.update(state({ threads: [thread({}), ...state().threads] } as never), sessions, NOW)
    pane.select('request')
    const card = pane.root.querySelector<HTMLElement>('.wb-sa-thread[data-thread="th-no"]')!
    const again = Array.from(card.querySelectorAll('button')).find(b => b.textContent === '重新判断')!
    expect(again).toBeDefined()
    again.click()
    await flush()
    expect(act).toHaveBeenCalledWith({ action: 'reevaluate', trigger_id: 'tr-no' })
    expect(again.disabled).toBe(true)
    // The accepted thread has no such button; nor does a thread the router is judging right now.
    const accepted = pane.root.querySelector<HTMLElement>('.wb-sa-thread[data-thread="th-ask"]')!
    expect(Array.from(accepted.querySelectorAll('button')).some(b => b.textContent === '重新判断')).toBe(false)
    pane.update(state({ threads: [thread({ evaluating: { id: 'e', triggerIds: ['tr-no'] } })] } as never), sessions, NOW + 120_000)
    pane.select('request')
    expect(Array.from(pane.root.querySelectorAll('button')).some(b => b.textContent === '重新判断')).toBe(false)
  })

  it('a refused write is said, and the input is kept', async () => {
    const { pane } = mount(vi.fn(async () => ({ ok: false, error: 'workbench Source is off' })))
    pane.update(state(), sessions, NOW)
    pane.select('request')
    const ask = pane.root.querySelector<HTMLTextAreaElement>('.wb-sa-form textarea')!
    ask.value = '一个需求'
    button(pane.root, '提交需求').click()
    await flush()
    expect(text(pane.root.querySelector('.wb-sa-note'))).toContain('workbench Source is off')
    expect(ask.value).toBe('一个需求')
  })

  it('tickets by stage; stop asks first', async () => {
    const { pane, act } = mount()
    pane.update(state(), sessions, NOW)
    pane.select('tickets')
    const heads = Array.from(pane.root.querySelectorAll('.wb-led-group-head')).map(h => text(h.firstElementChild))
    expect(heads).toEqual(['待你处理', '进行中', '已结束（最近 20）'])
    const work = pane.root.querySelector<HTMLElement>('[data-ticket="t-work"]')!
    expect(text(work)).toContain('成员一')
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
    button(work, '停止').click()
    await flush()
    expect(act).not.toHaveBeenCalled()
    button(work, '停止').click()
    await flush()
    expect(act).toHaveBeenCalledWith({ action: 'stop', ticket_id: 't-work', reason: '属主在工作台停止' })
    confirm.mockRestore()
    expect(pane.root.querySelector('[data-ticket="t-done"] button')).toBeNull()
  })

  it('the team page shows the router, each member\'s slot, remote members with their pinned key, and the queue', () => {
    const { pane } = mount()
    pane.update(state(), sessions, NOW)
    pane.select('team')
    const t = text(pane.root)
    expect(t).toContain('总工（a0000000）')
    expect(t).toContain('在做「工单 t-work」')
    expect(t).toContain('bravo/dddddddd')
    expect(t).toContain('MCowBQYDK2Vw…')
    expect(t).not.toContain('abcdefghijklmnopqrstuvwxyz')
    expect(t).toContain('工单 t-queue')
    // Design v5 (D4): the team this host serves shows its canvas id.
    pane.update({ ...state(), settings: { ...state().settings, serves: { url: 'https://team.example.invalid', key: 'MCowBQYDK2VwAyEAabcdefghijklmnopqrstuvwxyz0123456789', members: [M], team: 'alpha/canvas/team@0123abcd' } } }, sessions, NOW + 61_000)
    expect(text(pane.root)).toContain('alpha/canvas/team@0123abcd')
  })

  it('labels a seat by the short id the host shows, an imported session by import- and its 8 hex (#1552)', () => {
    expect(shortSessionId('session-c2222222cccc3333')).toBe('c2222222')
    expect(shortSessionId('2d98ac34-1111-4222-8333-444444444444')).toBe('2d98ac34')
    expect(shortSessionId('import-0123abcd-4444-4555-8666-777777777777')).toBe('import-0123abcd')
    expect(shortSessionId('session-import-0123abcdef99')).toBe('import-0123abcd')
    const I = 'import-c3333333-cccc-4333-8333-333333333333'
    const { pane } = mount()
    const queued = ticket('t-imported', { priority: 'priority', stage: { stage: 'working', action: 'queued' } })
    pane.update(state({ tickets: [queued], executor: { bindings: [], queued: [{ ticketId: 't-imported', designated: I }] } }), [...sessions, { id: I, name: '导入会话', joined: true }], NOW)
    pane.select('tickets')
    expect(text(pane.root.querySelector('[data-ticket="t-imported"]')!)).toContain('指定席位导入会话（import-c3333333）')
  })

  it('marks priority and the designated seat on the queue and the ticket card, with nothing to press (#965)', () => {
    const { pane } = mount()
    const queued = (id: string, over: Partial<SaTicket> = {}): SaTicket => ticket(id, { stage: { stage: 'working', action: 'queued' }, ...over })
    const tickets = [
      queued('t-first', { priority: 'priority' }),
      queued('t-plain', { priority: 'normal' }),
      ticket('t-over', { priority: 'priority', stage: null, ended: { at: at(2), outcome: 'completed' } }),
    ]
    pane.update(state({ tickets, executor: { bindings: [], queued: [{ ticketId: 't-first', designated: N }, { ticketId: 't-plain' }, { ticketId: 't-over', designated: N }] } }), sessions, NOW)
    const marks = (card: Element): Array<string | undefined> => [card.querySelector('.wb-sa-badge.is-priority')?.textContent, /指定席位.*?）/.exec(text(card))?.[0]]
    pane.select('team')
    const rows = Array.from(pane.root.querySelectorAll('.wb-led-card')).filter(c => c.querySelector('.wb-sa-queued') !== null)
    expect(rows.map(marks)).toEqual([['优先', '指定席位会话三（c2222222）'], [undefined, undefined]])
    expect(rows[0]!.querySelector('button')).toBeNull()
    pane.select('tickets')
    const card = (id: string): Element => pane.root.querySelector(`[data-ticket="${id}"]`)!
    expect(marks(card('t-first'))).toEqual(['优先', '指定席位会话三（c2222222）'])
    expect(marks(card('t-plain'))).toEqual([undefined, undefined])
    expect(marks(card('t-over'))).toEqual([undefined, undefined])
  })

  it('remembers the sub-tab across a reload', () => {
    // jsdom here has no localStorage (opaque origin): give this test one, and take it away after.
    const data = new Map<string, string>()
    const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, String(v)) }, removeItem: (k: string) => { data.delete(k) } }
    Object.defineProperty(window, 'localStorage', { value: storage, configurable: true })
    onTestFinished(() => { Object.defineProperty(window, 'localStorage', { value: undefined, configurable: true }) })
    const first = mount()
    first.pane.select('tickets')
    const again = mount()
    expect(again.pane.root.querySelector('[role=tab][aria-selected="true"]')!.textContent).toBe('工单')
    window.localStorage.setItem('dsh-a2a.superagent.view', 'nonsense')
    expect(mount().pane.root.querySelector('[role=tab][aria-selected="true"]')!.textContent).toBe('待你处理')
  })

  describe('several teams', () => {
    const teams = [{ id: '', canvas: 'ops' }, { id: 'aaaaaaaa', canvas: 'docs' }]
    const open = () => {
      const selectTeam = vi.fn(), addTeam = vi.fn(async () => ({ ok: true, id: 'bbbbbbbb' }))
      const pane = createSuperagentPane({ act: vi.fn(async () => ({ ok: true })), refresh: vi.fn(), selectTeam, addTeam })
      document.body.replaceChildren(pane.root)
      pane.update({ ...state(), teams, selectedTeam: 'aaaaaaaa', canvases: ['ops', 'docs', 'new'] }, sessions, NOW)
      return { pane, selectTeam, addTeam, picker: pane.root.querySelector<HTMLSelectElement>('[aria-label="当前团队"]')! }
    }
    it('lists the teams, shows the current one, and switches', () => {
      const { picker, selectTeam } = open()
      expect(Array.from(picker.options).map(o => o.text)).toEqual(['ops', 'docs'])
      expect(picker.value).toBe('aaaaaaaa')
      picker.value = ''
      picker.dispatchEvent(new Event('change'))
      expect(selectTeam).toHaveBeenCalledWith('')
    })
    it('offers only canvases no team holds, adds the team, and switches to it', async () => {
      const { pane, selectTeam, addTeam } = open()
      button(pane.root, '新增团队').click()
      const canvas = pane.root.querySelector<HTMLSelectElement>('[aria-label="新团队的画布"]')!
      expect(Array.from(canvas.options).map(o => o.value)).toEqual(['', 'new'])
      const router = pane.root.querySelector<HTMLSelectElement>('[aria-label="新团队的总工"]')!
      canvas.value = 'new'
      router.value = router.options[1]!.value
      button(pane.root, '添加').click()
      await flush()
      expect(addTeam).toHaveBeenCalledWith('new', router.value)
      expect(selectTeam).toHaveBeenCalledWith('bbbbbbbb')
    })
    const editSettings = (pane: ReturnType<typeof open>['pane']) => {
      pane.select('settings')
      const mode = pane.root.querySelector<HTMLSelectElement>('select[aria-label="接单模式"]')!
      mode.value = 'auto'
      mode.dispatchEvent(new Event('change'))
    }
    const toPrimary = (picker: HTMLSelectElement) => { picker.value = ''; picker.dispatchEvent(new Event('change')) }

    it('keeps unsaved settings when the person declines to switch', () => {
      const { pane, picker, selectTeam } = open()
      editSettings(pane)
      vi.stubGlobal('confirm', () => false)
      toPrimary(picker)
      vi.unstubAllGlobals()
      expect(selectTeam).not.toHaveBeenCalled()
      expect(picker.value).toBe('aaaaaaaa')
      expect(pane.root.querySelector<HTMLSelectElement>('select[aria-label="接单模式"]')!.value).toBe('auto')
    })

    it('drops unsaved settings on a switch, so they cannot be saved to the other team', () => {
      const { pane, picker, selectTeam } = open()
      editSettings(pane)
      vi.stubGlobal('confirm', () => true)
      toPrimary(picker)
      vi.unstubAllGlobals()
      expect(selectTeam).toHaveBeenCalledWith('')
      expect(pane.root.querySelector('select[aria-label="接单模式"]')).toBeNull()
      pane.update({ ...state(), teams, selectedTeam: '', canvases: ['ops', 'docs', 'new'] }, sessions, NOW)
      expect(pane.root.querySelector<HTMLSelectElement>('select[aria-label="接单模式"]')!.value).toBe('observe')
    })

    it('drops them too when the page comes to show another team by itself, also after it had none to show', () => {
      for (const between of [[], [null]]) {
        const { pane } = open(), mode = () => pane.root.querySelector<HTMLSelectElement>('select[aria-label="接单模式"]')!.value
        editSettings(pane)
        expect(mode()).toBe('auto')
        for (const none of between) pane.update(none, sessions, NOW)
        pane.update({ ...state(), teams, selectedTeam: 'aaaaaaaa', canvases: ['ops', 'docs', 'new'] }, sessions, NOW)
        expect(mode()).toBe('auto') // the same team: what was edited stays
        for (const none of between) pane.update(none, sessions, NOW)
        pane.update({ ...state(), teams, selectedTeam: '', canvases: ['ops', 'docs', 'new'] }, sessions, NOW)
        expect([mode(), pane.root.querySelector<HTMLElement>('.wb-sa-unsaved')!.hidden]).toEqual(['observe', true])
      }
    })

    it('ignores the old team\'s state arriving after a switch', () => {
      const { pane, picker } = open()
      pane.select('settings')
      toPrimary(picker)
      pane.update({ ...state(), teams, selectedTeam: 'aaaaaaaa', canvases: [] }, sessions, NOW)
      expect(pane.root.querySelector('select[aria-label="接单模式"]')).toBeNull()
    })

    it('builds no view from the old team while the switch is out, whichever sub-tab is picked', () => {
      const { pane, picker } = open()
      toPrimary(picker)
      button(pane.root, '工单').click()
      expect(pane.root.querySelector('.wb-sa-body')!.textContent).toBe('正在读取团队状态…')
      pane.select('settings')
      expect(pane.root.querySelector('select[aria-label="接单模式"]')).toBeNull()
      pane.update({ ...state(), teams, selectedTeam: '', canvases: [] }, sessions, NOW)
      expect(pane.root.querySelector('select[aria-label="接单模式"]')).not.toBeNull()
    })

    it('says in the picker how many tickets wait on a person in each other team', () => {
      const { pane, picker } = open()
      pane.update({ ...state(), teams: [{ id: '', canvas: 'ops', waiting: 2 }, { id: 'aaaaaaaa', canvas: 'docs' }], selectedTeam: 'aaaaaaaa', canvases: [] }, sessions, NOW)
      expect(Array.from(picker.options).map(o => o.text)).toEqual(['ops（2 待你处理）', 'docs'])
    })

    it('offers a session that is not loaded as router too, and says so, for a new team and in the settings', () => {
      const { pane } = open()
      // The router's own row does not say, as an older host's does not: nothing is said of it.
      pane.update(state(), sessions.map(row => row.id === R ? row : { ...row, live: row.id !== N }), NOW)
      button(pane.root, '新增团队').click()
      pane.select('settings')
      for (const label of ['新团队的总工', '总工']) {
        const options = [...pane.root.querySelectorAll<HTMLOptionElement>(`[aria-label="${label}"] option`)]
        expect(options.filter(o => o.text.endsWith('（未载入）')).map(o => o.value)).toEqual([N])
      }
    })

    it('asks for both, and shows a refusal', async () => {
      const { pane, addTeam } = open()
      document.body.append(pane.root)
      const toggle = button(pane.root, '新增团队'), said = pane.root.querySelector('[role=status]')!, asked = (): HTMLElement => pane.root.querySelector<HTMLElement>('[aria-label="新团队的画布"]')!
      toggle.click()
      expect(document.activeElement).toBe(asked())
      button(pane.root, '添加').click()
      expect(addTeam).not.toHaveBeenCalled()
      expect([said.textContent, said.classList.contains('is-danger')]).toEqual(['先选画布团队和总工', true])
      addTeam.mockResolvedValueOnce({ ok: false, error: 'router must be a local session' } as never)
      const canvas = pane.root.querySelector<HTMLSelectElement>('[aria-label="新团队的画布"]')!, router = pane.root.querySelector<HTMLSelectElement>('[aria-label="新团队的总工"]')!
      canvas.value = 'new'
      button(pane.root, '添加').click()
      expect([addTeam.mock.calls.length, document.activeElement]).toEqual([0, router])
      router.value = router.options[1]!.value
      button(pane.root, '添加').click()
      button(pane.root, '添加').click() // the first is still on its way
      expect(addTeam).toHaveBeenCalledTimes(1)
      await flush()
      expect(said.textContent).toContain('router must be')
      addTeam.mockRejectedValueOnce(new Error('Failed to fetch'))
      button(pane.root, '添加').click()
      await flush()
      expect([addTeam.mock.calls.length, said.textContent]).toEqual([2, '没有添加成功：Error: Failed to fetch'])
      const shut = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      canvas.focus()
      canvas.dispatchEvent(shut)
      expect([shut.defaultPrevented, toggle.getAttribute('aria-expanded'), canvas.closest<HTMLElement>('.wb-sa-addteam')!.hidden, document.activeElement]).toEqual([true, 'false', true, toggle])
      pane.root.remove()
    })
  })

  it('settings bind a canvas team and name its router (members come from the canvas); an open form survives the poll', async () => {
    const { pane, act } = mount()
    pane.update(state(), sessions, NOW)
    pane.select('settings')
    const router = pane.root.querySelector<HTMLSelectElement>('select[aria-label="总工"]')!
    expect(router.value).toBe(R)
    const canvas = pane.root.querySelector<HTMLSelectElement>('select[aria-label="画布团队"]')!
    expect(canvas.value).toBe('ops')
    expect(Array.from(canvas.options).map(o => o.value)).toEqual(['', 'ops', 'other'])
    // Members are shown from the canvas, not edited here.
    expect(pane.root.querySelectorAll('.wb-sa-check input')).toHaveLength(0)
    expect(text(pane.root)).toContain('成员（来自画布）')
    canvas.value = 'other'
    canvas.dispatchEvent(new Event('change'))
    // A poll while the form is dirty does not reset it.
    pane.update(state(), sessions, NOW + 3000)
    expect(pane.root.querySelector<HTMLSelectElement>('select[aria-label="画布团队"]')!.value).toBe('other')
    button(pane.root, '保存').click()
    await flush()
    expect(act).toHaveBeenCalledWith({ action: 'settings', settings: { canvas: 'other', router: R, acceptMode: 'observe', sources: { workbench: true, a2a: false }, paused: false } })
  })

  it('the settings say when something is not saved, until it is or is let go of; every field for text looks like one', async () => {
    const { pane, act } = mount()
    pane.update(state(), sessions, NOW)
    pane.select('settings')
    const unsaved = (): boolean => !pane.root.querySelector<HTMLElement>('.wb-sa-unsaved')!.hidden
    const fields = Array.from(pane.root.querySelectorAll<HTMLElement>('.wb-sa-settings textarea, .wb-sa-settings input:not([type="checkbox"])'))
    expect(fields.filter(field => !field.classList.contains('wb-sa-input'))).toEqual([])
    const write = (): void => { const box = pane.root.querySelector('textarea.wb-sa-prompt')!; box.dispatchEvent(new Event('input')) }
    expect(unsaved()).toBe(false)
    write()
    pane.update(state(), sessions, NOW + 3000)
    expect(unsaved()).toBe(true)
    button(pane.root, '放弃修改').click()
    expect(unsaved()).toBe(false)
    write()
    act.mockResolvedValueOnce({ ok: false })
    button(pane.root, '保存').click()
    await flush()
    expect(unsaved()).toBe(true)
    button(pane.root, '保存').click()
    await flush()
    expect(unsaved()).toBe(false)
  })

  describe('the settings that are lists', () => {
    const q = <T extends Element>(root: Element, label: string): T => root.querySelector<T>(`[aria-label="${label}"]`)!
    const type = (box: HTMLInputElement | HTMLTextAreaElement, value: string): void => { box.value = value; box.dispatchEvent(new Event('input')) }
    const open = (settings: Record<string, unknown> = {}) => {
      const m = mount()
      m.pane.update({ ...state(), settings: { ...state().settings, ...settings } }, sessions, NOW)
      m.pane.select('settings')
      return m
    }
    const sent = (act: ReturnType<typeof vi.fn>): Record<string, unknown> => act.mock.calls.at(-1)![0].settings

    it('shows what is set, and a save without edits writes none of them', async () => {
      const { pane, act } = open({ rules: [{ name: 'docs', text: '核对文档', enabled: false }], bots: { a2a: ['bot/1'] }, allowed: { github: ['Owner'] }, reviewer: 'dsh/aaaaaaaa', repos: { [M]: 'o/net' } })
      expect(q<HTMLInputElement>(pane.root, '规则名称').value).toBe('docs')
      expect(q<HTMLTextAreaElement>(pane.root, '规则内容').value).toBe('核对文档')
      expect(q<HTMLInputElement>(pane.root, '启用规则').checked).toBe(false)
      expect(q<HTMLTextAreaElement>(pane.root, '允许发需求的机器').value).toBe('bot/1')
      expect(q<HTMLTextAreaElement>(pane.root, '算人的 GitHub 账号').value).toBe('Owner')
      expect(q<HTMLInputElement>(pane.root, '送审地址').value).toBe('dsh/aaaaaaaa')
      button(pane.root, '保存').click()
      await flush()
      const written = sent(act)
      for (const key of ['rules', 'bots', 'allowed', 'reviewer', 'repos']) expect(written).not.toHaveProperty(key)
    })

    it('writes what was edited: a rule, the lists, a repository, the review address', async () => {
      const { pane, act } = open()
      button(pane.root, '添加规则').click()
      type(q<HTMLTextAreaElement>(pane.root, '规则内容'), '  以 [ops] 开头的文档核对  ')
      type(q<HTMLTextAreaElement>(pane.root, '允许发需求的机器'), 'bot/1\nbot/2, bot/1')
      type(q<HTMLTextAreaElement>(pane.root, '算人的 GitHub 账号'), 'Owner')
      type(pane.root.querySelector<HTMLInputElement>(`[aria-label$="的仓库"]`)!, 'o/net')
      type(q<HTMLInputElement>(pane.root, '送审地址'), 'dsh/aaaaaaaa')
      button(pane.root, '保存').click()
      await flush()
      expect(sent(act)).toMatchObject({
        rules: [{ name: 'rule-1', text: '以 [ops] 开头的文档核对', enabled: true }], bots: { a2a: ['bot/1', 'bot/2'] }, allowed: { github: ['Owner'] }, repos: { [M]: 'o/net' }, reviewer: 'dsh/aaaaaaaa',
      })
    })

    it('clears a review address and removes a rule', async () => {
      const { pane, act } = open({ rules: [{ name: 'docs', text: '核对文档', enabled: true }], reviewer: 'dsh/aaaaaaaa' })
      button(pane.root, '删除').click()
      type(q<HTMLInputElement>(pane.root, '送审地址'), '')
      button(pane.root, '保存').click()
      await flush()
      expect(sent(act)).toMatchObject({ rules: [], reviewer: null })
    })

    it('edits a member\'s role and rules and the dispatch rules; an untouched profile is not rewritten', async () => {
      const { pane, act } = open({ profiles: { [M]: { role: '写文档', rules: [{ name: 'docs', text: '文档类', enabled: true }] } }, dispatch: '看角色' })
      expect(q<HTMLTextAreaElement>(pane.root, '派单规则').value).toBe('看角色')
      expect(pane.root.querySelector<HTMLInputElement>('[aria-label$="的角色"]')!.value).toBe('写文档')
      button(pane.root, '保存').click()
      await flush()
      expect(sent(act)).not.toHaveProperty('profiles')
      expect(sent(act)).not.toHaveProperty('dispatch')
      type(pane.root.querySelector<HTMLInputElement>('[aria-label$="的角色"]')!, '写代码')
      type(q<HTMLTextAreaElement>(pane.root, '派单规则'), '看仓库')
      button(pane.root, '保存').click()
      await flush()
      expect(sent(act)).toMatchObject({ profiles: { [M]: { role: '写代码', rules: [{ name: 'docs', text: '文档类', enabled: true }] } }, dispatch: '看仓库' })
    })

    it('the team page says which member is the observer and which ticket it opened', () => {
      const m = mount()
      const base = state()
      m.pane.update({ ...base, settings: { ...base.settings, observers: [M] }, tickets: [ticket('t1', { mandate: { strength: 'explicit', scope: 's', basis: { via: 'listed' }, actor: { source: 'workbench', id: `observer:${M}` } } })] }, sessions, NOW)
      m.pane.select('team')
      expect(text(m.pane.root)).toContain('观察者')
      m.pane.select('tickets')
      expect(text(m.pane.root)).toContain('观察者开单')
    })

    it('the team page shows each member\'s role and rules, the team\'s rules, and pending and last changes', () => {
      const m = mount()
      const base = state()
      m.pane.update({ ...base, settings: { ...base.settings, rules: [{ name: 'ops', text: '核对文档', enabled: true }], dispatch: '看角色', profiles: { [M]: { role: '写文档', rules: [{ name: 'docs', text: '文档类', enabled: true }] } } },
        ruleChanges: { pending: { [`member:${M}`]: { at: at(1), by: M, reason: '想收窄', value: { role: '只写中文文档', rules: [] } } }, last: { team: { at: at(5), by: R, message: '同意' } } } }, sessions, NOW)
      m.pane.select('team')
      const page = text(m.pane.root)
      for (const words of ['写文档', '文档类', '核对文档', '看角色', '待你确认的修改', '想收窄', '只写中文文档', '最近修改', '同意']) expect(page).toContain(words)
    })

    it('an edit survives the poll', () => {
      const { pane } = open()
      button(pane.root, '添加规则').click()
      type(q<HTMLTextAreaElement>(pane.root, '规则内容'), '写到一半')
      pane.update(state(), sessions, NOW + 3000)
      expect(q<HTMLTextAreaElement>(pane.root, '规则内容').value).toBe('写到一半')
    })

    it.each([
      ['a bad name', (root: Element) => { button(root, '添加规则').click(); type(q(root, '规则名称'), 'Bad Name'); type(q(root, '规则内容'), 'x') }, '只能用小写字母'],
      ['an empty rule', (root: Element) => { button(root, '添加规则').click() }, '还没有写内容'],
      ['a repository without an owner', (root: Element) => { type(root.querySelector<HTMLInputElement>('[aria-label$="的仓库"]')!, 'net') }, 'owner/name'],
    ])('says what is wrong and sends nothing: %s', async (_name, edit, words) => {
      const { pane, act } = open()
      edit(pane.root)
      button(pane.root, '保存').click()
      await flush()
      expect(act).not.toHaveBeenCalled()
      expect(text(pane.root)).toContain(words)
    })
  })

  it('in the workbench the tab shows only while the host answers a superagent state', () => {
    const bench = createWorkbench({
      now: () => NOW, abandon: async () => true, canvasOp: async () => true, copy: async () => true,
      superagent: { act: async () => ({ ok: true }), refresh: () => {} },
    } as never)
    document.body.replaceChildren(bench.root)
    const tab = bench.root.querySelector<HTMLElement>('#wb-tab-team')!
    expect(tab.hidden || tab.classList.contains('is-hidden') || tab.style.display === 'none').toBe(true)
    bench.update({ sessions } as never)
    bench.updateSuperagent(state())
    const pane = bench.root.querySelector<HTMLElement>('.wb-sa')!
    expect(pane.classList.contains('is-hidden')).toBe(false)
    bench.updateSuperagent(null)
    expect(pane.classList.contains('is-hidden')).toBe(true)
  })

  it('a host without that tab has a terminal\'s pairing on its hosts page, counted on the tab', async () => {
    let rows = [{ id: 'pair-1', code: 'ABCD-2345', name: 'laptop', days: 7, expiresAt: '2026-12-30T00:00:00Z', state: 'waiting' }]
    const act = vi.fn(async (_body: unknown) => { rows = []; return { status: 200, body: { ok: true } } })
    const bench = createWorkbench({
      now: () => NOW, abandon: async () => true, canvasOp: async () => true, copy: async () => true,
      superagent: { act: async () => ({ ok: true }), refresh: () => {}, pairings: { list: async () => ({ pairings: rows, delegates: [] }), act } },
      board: { root: document.createElement('div'), activate: () => {}, deactivate: () => {}, available: () => true },
    } as never)
    document.body.replaceChildren(bench.root)
    const asked = (): Element | null => bench.root.querySelector('#wb-panel-hosts .wb-sa-pairing')
    const badge = (): string => bench.root.querySelector('#wb-tab-hosts .wb-tab-badge')!.textContent!
    // With the tab, and before the host has said whether it has one, the question is not here.
    for (const more of [() => {}, () => { bench.updateSuperagent(state()) }]) {
      more(); bench.update({ sessions } as never); await flush()
      expect([asked(), badge()]).toEqual([null, ''])
    }
    bench.updateSuperagent(null); bench.update({ sessions } as never); await flush()
    expect(asked()!.textContent).toContain('ABCD-2345')
    expect(badge()).toBe('待确认 1')
    button(asked()!, '允许').click(); await flush()
    expect(act).toHaveBeenCalledWith({ action: 'pair-approve', id: 'pair-1' })
    expect([asked(), badge()]).toEqual([null, ''])
    // Should the host get the tab later, the question goes there.
    rows = [{ id: 'pair-2', code: 'EFGH-2345', name: 'laptop', days: 7, expiresAt: '2026-12-30T00:00:00Z', state: 'waiting' }]
    bench.update({ sessions } as never); await flush()
    expect(badge()).toBe('待确认 1')
    bench.updateSuperagent(state()); bench.update({ sessions } as never); await flush()
    expect([bench.root.querySelector('#wb-panel-hosts .wb-sa-pairings'), badge()]).toEqual([null, ''])
  })
})

describe('an address that leads to something waiting for the owner', () => {
  const ROW = { id: 'pair-1', code: 'ABCD-2345', name: 'laptop', days: 7, expiresAt: '2026-12-30T00:00:00Z', state: 'waiting' }
  const HOST = { pairId: 'pair_0123456789abcdef', source: '10.0.0.2', fromUrl: 'http://10.0.0.2:3080', peer: { id: 'p@bbbbbbbb', name: 'other-host', team: 'peer', fp8: 'bbbbbbbb', fingerprint: 'b'.repeat(64) }, ops: [], receivedAt: NOW, expires: NOW + 86_400_000 }
  const answer = (pending: readonly unknown[]) => ({ status: 200, body: { ok: true, own: { hostId: 'h@aaaaaaaa', team: 'h', fp8: 'aaaaaaaa', fingerprint: 'a'.repeat(64) }, pending, paired: { ok: true, peers: [] } } })
  function open(team: boolean, pending: unknown[] = [HOST], read = async () => answer(pending)) {
    const bench = createWorkbench({
      now: () => NOW, abandon: async () => true, canvasOp: async () => true, copy: async () => true,
      superagent: { act: async () => ({ ok: true }), refresh: () => {}, pairings: { list: async () => ({ pairings: [ROW], delegates: [] }), act: vi.fn() } },
      hostPairings: { read, act: async () => ({ status: 200, body: {} }) },
      board: { root: document.createElement('div'), activate: () => {}, deactivate: () => {}, available: () => true },
    } as never)
    document.body.replaceChildren(bench.root)
    bench.update({ sessions } as never); bench.updateSuperagent(team ? state() : null)
    const shown = (): string | undefined => bench.root.querySelector<HTMLElement>('[id^="wb-tab-"][aria-selected="true"]')?.id
    const marked = (): Array<string | undefined> => Array.from(bench.root.querySelectorAll<HTMLElement>('.is-led-to')).map(each => each.closest<HTMLElement>('[role="tabpanel"]')?.id)
    return { bench, shown, marked }
  }
  const narrow = (width: number): void => { const was = window.innerWidth; Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true }); onTestFinished(() => { Object.defineProperty(window, 'innerWidth', { value: was, configurable: true, writable: true }) }) }

  it.each([
    ['a program\'s, on a host with a team page', true, 'pair-1', 'team', 'ABCD-2345'],
    ['a program\'s, on a host without one', false, 'pair-1', 'hosts', 'ABCD-2345'],
    ['another host\'s, whatever there is', true, 'pair_0123456789abcdef', 'hosts', 'other-host'],
  ] as const)('opens %s, at its row', async (_, team, id, tab, says) => {
    const { bench, shown, marked } = open(team)
    bench.openPairing(id); await flush()
    expect([shown(), marked()]).toEqual([`wb-tab-${tab}`, [`wb-panel-${tab}`]])
    expect(document.activeElement).toBe(bench.root.querySelector('.is-led-to')); expect(document.activeElement!.textContent).toContain(says)
    // The next look leaves it as it is; and once it was shown the owner may go on to something else.
    await bench.refreshHostPairings(); await flush()
    expect(document.activeElement).toBe(bench.root.querySelector('.is-led-to'))
    const next = document.createElement('button'); document.body.append(next); next.focus()
    await bench.refreshHostPairings(); await flush()
    expect(document.activeElement).toBe(next)
  })
  it.each([
    ['comes in first', true, []], ['comes in last', false, []], ['fails last', false, undefined],
  ] as const)('a read that began before and %s neither calls it gone nor takes it back', async (_, first, old) => {
    const reads: Array<(pending: readonly unknown[] | undefined) => void> = []
    const { bench, marked } = open(true, [], () => new Promise((resolve, reject) => { reads.push(pending => { if (pending === undefined) reject(new Error('late')); else resolve(answer(pending)) }) }))
    const alert = (): string => bench.root.querySelector('#wb-panel-hosts [role="alert"]')?.textContent ?? ''
    void bench.refreshHostPairings(); bench.openPairing(HOST.pairId)
    expect(reads).toHaveLength(2)
    if (first) { reads[0]!(old); await flush(); expect([marked(), alert()]).toEqual([[], '']) }
    reads[1]!([HOST]); await flush()
    if (!first) { reads[0]!(old); await flush() }
    expect([marked(), alert()]).toEqual([['wb-panel-hosts'], ''])
  })
  it('says of a host\'s that is settled that it is gone; on a narrow screen the pages slide in first', async () => {
    for (const [width, slides] of [[1366, false], [800, true]] as const) {
      narrow(width)
      const { bench, marked } = open(true, [])
      bench.openPairing('pair_0123456789abcdef'); await flush()
      expect([marked(), bench.root.classList.contains('is-rail-open')]).toEqual([[], slides])
      expect(bench.root.querySelector('#wb-panel-hosts [role="alert"]')!.textContent).toBe('没有这个配对提议了：已经处理过，或者过期了。')
    }
  })
})

describe('the poll leaves the view alone unless it changed (0.8.0 live test: a 停止 click was lost to the 3 s rebuild)', () => {
  it('says it is reading before the first poll, and that there is no team once the host says so', () => {
    const { pane } = mount()
    expect(text(pane.root)).toContain('正在读取团队状态…')
    pane.update(null, sessions, NOW)
    expect(text(pane.root)).toContain('这台主机没有运行 superagent 团队')
  })

  it('an unchanged poll keeps the same buttons; a change or a minute rebuilds them', () => {
    const { pane } = mount()
    pane.update(state(), sessions, NOW)
    const stop = button(pane.root, '停止')
    pane.update(state(), sessions, NOW + 3_000)
    expect(button(pane.root, '停止')).toBe(stop)
    // The A2A Source's heartbeat stamp moves on every read round; the view does not show it.
    pane.update(state({ a2a: { enabled: true, address: null, health: { a2a: { state: 'ready', detail: 'ok', at: at(0) } as never } } }), sessions, NOW + 4_000)
    pane.update(state({ a2a: { enabled: true, address: null, health: { a2a: { state: 'ready', detail: 'ok', at: at(-1) } as never } } }), sessions, NOW + 5_000)
    const steady = button(pane.root, '停止')
    pane.update(state({ a2a: { enabled: true, address: null, health: { a2a: { state: 'ready', detail: 'ok', at: at(-2) } as never } } }), sessions, NOW + 5_500)
    expect(button(pane.root, '停止')).toBe(steady)
    pane.update(state({ policyVersion: 'p-2' }), sessions, NOW + 6_000)
    expect(button(pane.root, '停止')).not.toBe(stop)
    const again = button(pane.root, '停止')
    pane.update(state({ policyVersion: 'p-2' }), sessions, NOW + 6_000 + 60_000)
    expect(button(pane.root, '停止')).not.toBe(again)
  })

  it('a press in progress is never rebuilt away; the next poll after it lands catches up', () => {
    const { pane } = mount()
    pane.update(state(), sessions, NOW)
    const stop = button(pane.root, '停止')
    stop.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    pane.update(state({ policyVersion: 'p-2' }), sessions, NOW + 3_000)
    expect(button(pane.root, '停止')).toBe(stop)
    document.dispatchEvent(new Event('pointerup'))
    pane.update(state({ policyVersion: 'p-2' }), sessions, NOW + 6_000)
    expect(button(pane.root, '停止')).not.toBe(stop)
  })

  it('a button reached by keyboard keeps its place; one clicked with the mouse does not hold the view', () => {
    const { pane } = mount()
    pane.update(state(), sessions, NOW)
    const stop = button(pane.root, '停止')
    stop.focus()
    const matches = vi.spyOn(stop, 'matches').mockImplementation(sel => sel === ':focus-visible')
    pane.update(state({ policyVersion: 'p-2' }), sessions, NOW + 3_000)
    expect(button(pane.root, '停止')).toBe(stop)
    matches.mockImplementation(() => false)
    pane.update(state({ policyVersion: 'p-3' }), sessions, NOW + 6_000)
    expect(button(pane.root, '停止')).not.toBe(stop)
  })
})

describe('ops loop: the team view shows each member\'s repository', () => {
  it('lists the repository on the member card when the settings name one', () => {
    const { pane } = mount()
    const s = state()
    pane.update({ ...s, settings: { ...s.settings, repos: { [M]: 'NelsonLongxiang/agent-atelier' } } }, sessions, NOW)
    pane.select('team')
    expect(text(pane.root)).toContain('仓库NelsonLongxiang/agent-atelier')
    pane.update(s, sessions, NOW + 1_000)
    expect(text(pane.root)).not.toContain('仓库')
  })
})

describe('team tab across reloads and teams (nexus sidebar report 2026-11-13)', () => {
  function memoryStorage(): Storage {
    const m = new Map<string, string>()
    return {
      get length() { return m.size }, clear: () => { m.clear() }, getItem: (k) => m.get(k) ?? null,
      key: (i) => [...m.keys()][i] ?? null, removeItem: (k) => { m.delete(k) }, setItem: (k, v) => { m.set(k, String(v)) },
    }
  }
  const withStorage = (): void => {
    Object.defineProperty(window, 'localStorage', { value: memoryStorage(), configurable: true })
    onTestFinished(() => { Object.defineProperty(window, 'localStorage', { value: undefined, configurable: true }) })
  }

  it('a host without a superagent team is quiet: no badge, one line on how to set a team up', () => {
    const { pane } = mount()
    const { canvas: _canvas, router: _router, ...rest } = state().settings
    expect(pane.update(state({ settings: { ...rest, members: [], remoteMembers: [] }, threads: [], tickets: [] }), sessions, NOW)).toEqual({ badge: '' })
    expect(pane.root.textContent).toContain('本机没有 superagent 团队。要组队：')
    expect(pane.root.textContent).not.toContain('问题')
  })

  it('the rail badge counts every team\'s waiting tickets, not only the shown team\'s', () => {
    const { pane } = mount()
    const teams = [{ id: '', canvas: 'ops' }, { id: 'aaaa1111', canvas: 'market', waiting: 1 }, { id: 'bbbb2222', canvas: 'p7', waiting: 2 }]
    expect(pane.update(state({ teams, selectedTeam: '' }), sessions, NOW)).toEqual({ badge: '5', tone: 'warn' })
    expect(pane.update(state({ teams: [{ id: '', canvas: 'ops' }], selectedTeam: '' }), sessions, NOW)).toEqual({ badge: '2', tone: 'warn' })
  })

  it('an unsent answer or request survives a reload, per team, and is gone once sent', async () => {
    withStorage()
    const teams = [{ id: '', canvas: 'ops' }, { id: 'aaaa1111', canvas: 'market' }]
    const first = mount()
    first.pane.update(state({ teams, selectedTeam: '' }), sessions, NOW)
    const box = first.pane.root.querySelector<HTMLElement>('[data-ticket="t-ask"]')!.querySelector('textarea')!
    box.value = '拼音先不做'
    box.dispatchEvent(new Event('input'))
    first.pane.select('request')
    const request = first.pane.root.querySelector<HTMLTextAreaElement>('textarea[aria-label="需求内容"]')!
    request.value = '加一个导出按钮'
    request.dispatchEvent(new Event('input'))

    const second = mount() // a reload
    second.pane.update(state({ teams, selectedTeam: '' }), sessions, NOW)
    expect(second.pane.root.querySelector<HTMLTextAreaElement>('textarea[aria-label="需求内容"]')!.value).toBe('加一个导出按钮')
    second.pane.select('person')
    const again = second.pane.root.querySelector<HTMLElement>('[data-ticket="t-ask"]')!.querySelector('textarea')!
    expect(again.value).toBe('拼音先不做')
    button(second.pane.root.querySelector('[data-ticket="t-ask"]')!, '回答').click()
    await flush()
    expect(second.act).toHaveBeenCalledWith({ action: 'request', text: '拼音先不做', thread: 'th-ask' })

    const other = mount() // another team shows none of this team's drafts
    other.pane.update(state({ teams, selectedTeam: 'aaaa1111' }), sessions, NOW)
    other.pane.select('request')
    expect(other.pane.root.querySelector<HTMLTextAreaElement>('textarea[aria-label="需求内容"]')!.value).toBe('')

    const third = mount() // after the send, the answer draft is gone; the request draft stays
    third.pane.update(state({ teams, selectedTeam: '' }), sessions, NOW)
    third.pane.select('person')
    expect(third.pane.root.querySelector<HTMLElement>('[data-ticket="t-ask"]')!.querySelector('textarea')!.value).toBe('')
    third.pane.select('request')
    expect(third.pane.root.querySelector<HTMLTextAreaElement>('textarea[aria-label="需求内容"]')!.value).toBe('加一个导出按钮')
  })
})

describe('#888 D4: a ticket question with an option that needs input', () => {
  it('says to decide it in 等你拍板 and offers no answer box, on a request thread or not', () => {
    const { pane } = mount()
    pane.update(state({ tickets: [
      ticket('t-in', { attention: { question: '附哪份合同？', needsInput: true }, stage: { stage: 'person', action: 'answer' }, channels: [{ source: 'workbench', thread: 'th-ask' }] }),
      ticket('t-bot', { attention: { question: '用哪种格式？', needsInput: true }, stage: { stage: 'person', action: 'answer' }, channels: [{ source: 'a2a', thread: 'a2a:ctx' }] }),
    ] }), sessions, NOW)
    for (const card of Array.from(pane.root.querySelectorAll<HTMLElement>('.wb-sa-ticket'))) {
      expect(card.querySelector('.wb-sa-needs-input')?.textContent).toContain('等你拍板')
      expect(card.querySelector('textarea')).toBeNull()
      expect(button(card, '回答')).toBeUndefined()
    }
  })
})
