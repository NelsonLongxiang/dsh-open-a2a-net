// @vitest-environment node
/** docs/design/superagent-outbound-requests.md O1–O5: asking another team on a card the owner or an approver decides. */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdirSync, writeFileSync } from 'node:fs'
import { approverCheck, OUTBOUND_APPROVE, OUTBOUND_DECLINE, OutboundRequests, ownAddresses, type OutboundContext } from '../../src/superagent/host/outbound.ts'
import { DEFAULT_SETTINGS, parseSettings } from '../../src/superagent/host/policy.ts'
import { touchesRules } from '../../src/superagent/host/owner-proof.ts'

const quiet = { warn: () => {} }
const now = () => '2026-11-11T12:00:00.000Z'
const book = (ask = vi.fn(async () => 'direct-out000001' as string | undefined), note = vi.fn()) => ({ out: new OutboundRequests({ path: join(mkdtempSync(join(tmpdir(), 'sa-out-')), 'outbound.json'), ask, note, logger: quiet, now }), ask, note })
const ctx = (over: Partial<OutboundContext> = {}): OutboundContext => ({ role: 'member', ticket: { open: true, holder: 'session-m', title: '调研' }, a2aOn: true, own: ['dsh/canvas/team', 'dsh/aaaaaaaa'], ...over })
const ask = { ticket_id: 't1', address: 'dsh/canvas/other', text: '请帮忙看一下接口', why: '工单需要对方的数据' }

describe('asking (O1, O2)', () => {
  it('a member asks on the ticket it holds, to another team; the card names the address and the exact text', () => {
    const r = book().out.check('session-m', ask, ctx())
    expect(r).toMatchObject({ ok: true, ticketId: 't1', address: 'dsh/canvas/other', text: '请帮忙看一下接口', reason: '工单需要对方的数据' })
    expect((r as { question: string }).question).toContain('dsh/canvas/other')
    expect((r as { question: string }).question).toContain('请帮忙看一下接口')
  })
  it('refuses: no team, A2A off, no open ticket, not the holder, a bad or own address, no text, too many', () => {
    const { out } = book()
    expect(out.check('x', ask, ctx({ role: undefined }))).toMatchObject({ code: 'not-team' })
    expect(out.check('session-m', ask, ctx({ a2aOn: false }))).toMatchObject({ code: 'a2a-off' })
    expect(out.check('session-m', ask, ctx({ ticket: undefined }))).toMatchObject({ code: 'ticket' })
    expect(out.check('session-m', ask, ctx({ ticket: { open: false, title: 't' } }))).toMatchObject({ code: 'ticket' })
    expect(out.check('session-x', ask, ctx())).toMatchObject({ code: 'not-yours' })
    expect(out.check('session-r', ask, ctx({ role: 'router' }))).toMatchObject({ ok: true })
    expect(out.check('session-m', { ...ask, address: 'not an address' }, ctx())).toMatchObject({ code: 'address' })
    expect(out.check('session-m', { ...ask, address: 'dsh/canvas/team@0123abcd' }, ctx())).toMatchObject({ code: 'own' })
    expect(out.check('session-m', { ...ask, address: 'dsh/aaaaaaaa' }, ctx())).toMatchObject({ code: 'own' })
    expect(out.check('session-m', { ...ask, text: ' ' }, ctx())).toMatchObject({ code: 'text' })
    for (const n of ['1', '2', '3']) out.waiting(`c${n}`, 't1', 'dsh/canvas/other', 'x', 'session-m')
    expect(out.check('session-m', ask, ctx())).toMatchObject({ code: 'too-many' })
  })
  it('the team\'s own addresses are its canvas and its sessions\' handles', () => {
    expect(ownAddresses(id => `dsh/${id.slice(8, 16)}`, 'team', ['session-aaaaaaaa', undefined, 'session-bbbbbbbb'])).toEqual(['dsh/canvas/team', 'dsh/aaaaaaaa', 'dsh/bbbbbbbb'])
    expect(ownAddresses(undefined, 'team', ['session-aaaaaaaa'])).toEqual([])
  })
})

describe('deciding and sending (O3, O4)', () => {
  it('an approver decides others\' outbound cards with a reason; nobody else, nothing else', () => {
    const card = { source: 'outbound', by: 'session-m' }
    expect(approverCheck({ approvers: ['session-o'], role: 'observer', card, session: 'session-o', reason: '对方是合作团队' })).toEqual({ ok: true, reason: '对方是合作团队' })
    expect(approverCheck({ approvers: [], role: 'observer', card, session: 'session-o', reason: 'r' })).toMatchObject({ code: 'not-approver' })
    expect(approverCheck({ approvers: ['session-r'], role: 'router', card, session: 'session-r', reason: 'r' })).toMatchObject({ code: 'not-approver' })
    expect(approverCheck({ approvers: ['session-o'], role: 'observer', card: { source: 'tool', by: 'member:gitbash' }, session: 'session-o', reason: 'r' })).toMatchObject({ code: 'card' })
    expect(approverCheck({ approvers: ['session-m'], role: 'member', card, session: 'session-m', reason: 'r' })).toMatchObject({ code: 'own' })
    expect(approverCheck({ approvers: ['session-o'], role: 'observer', card, session: 'session-o', reason: ' ' })).toMatchObject({ code: 'reason' })
  })
  it('approved: the exact text goes out under a header; declined: nothing goes out; unreachable: the ticket is told', async () => {
    const sent = book()
    sent.out.waiting('c1', 't1', 'dsh/canvas/other', '原文', 'session-m')
    expect(await sent.out.decided('c1', true, 'team', () => '调研')).toBe('direct-out000001')
    expect(sent.ask).toHaveBeenCalledWith('dsh/canvas/other', '[来自 superagent 团队 team 的请求 · 工单「调研」]\n原文', expect.stringMatching(/^out-/), '')
    expect(sent.out.list()[0]).toMatchObject({ state: 'sent', task: 'direct-out000001' })
    expect(await sent.out.decided('c1', true, 'team', () => '调研')).toBeUndefined()
    const declined = book()
    declined.out.waiting('c2', 't1', 'dsh/canvas/other', '原文', 'session-m')
    await declined.out.decided('c2', false, 'team', () => '调研')
    expect(declined.ask).not.toHaveBeenCalled()
    expect(declined.out.list()[0]!.state).toBe('declined')
    expect(declined.note.mock.calls[0]![1]).toContain('未获批准')
    const lost = book(vi.fn(async () => undefined))
    lost.out.waiting('c3', 't1', 'dsh/canvas/other', '原文', 'session-m')
    await lost.out.decided('c3', true, 'team', () => '调研')
    expect(lost.out.list()[0]!.state).toBe('failed')
    expect(lost.note.mock.calls[0]![1]).toContain('接纳状态未知')
  })
})

describe('the answer (O5)', () => {
  it('the other team\'s receipt with a trusted proof reaches the ticket as a note; an untrusted one does not', async () => {
    const { out, note } = book()
    out.waiting('c1', 't1', 'dsh/canvas/other', '原文', 'session-m')
    await out.decided('c1', true, 'team', () => '调研')
    note.mockClear()
    const receipt = (proof: string) => ({ id: 'r', source: 'a2a', threads: [], actor: { source: 'a2a', id: 'dsh/canvas/other' }, human: false, at: now(), text: '[A2A receipt] task direct-out000001 数据在附件里', meta: { receiptFor: 'direct-out000001', proof, settlement: 'settled' } }) as never
    out.received(receipt('unbound'))
    expect(note).not.toHaveBeenCalled()
    out.received(receipt('cli-identity'))
    expect(note).toHaveBeenCalledWith('t1', expect.stringContaining('数据在附件里'))
    expect(out.list()[0]).toMatchObject({ state: 'answered' })
  })
})

describe('approvers in the settings (O3)', () => {
  it('lists session ids, at most ten; an empty list clears it; changing it needs the owner', () => {
    expect(parseSettings({ approvers: ['session-0123abcd-ef'] }, DEFAULT_SETTINGS)).toMatchObject({ ok: true, settings: { approvers: ['session-0123abcd-ef'] } })
    expect(parseSettings({ approvers: ['dsh/0123abcd'] }, DEFAULT_SETTINGS)).toMatchObject({ ok: false })
    const set = parseSettings({ approvers: ['session-0123abcd-ef'] }, DEFAULT_SETTINGS) as { settings: typeof DEFAULT_SETTINGS }
    expect((parseSettings({ approvers: [] }, set.settings) as { settings: { approvers?: unknown } }).settings.approvers).toBeUndefined()
    expect(touchesRules({ approvers: [] })).toBe(true)
    expect(touchesRules({ observerCast: true })).toBe(true)
  })
})

describe('the whole way, on a team (O1–O5)', () => {
  it.each(['dsh/canvas/other', 'dsh/aaaaaaaa', 'worker/0123456789abcdef'])('a member can request approval and send to %s', async address => {
    const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
    const { routeItem } = await import('../../src/superagent/host/tools.ts')
    const calls: string[][] = []
    const presets: Record<string, string> = { 'session-o': 'superagent-observer' }
    const h = new SuperagentHost({
      canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-m', 'session-o'], remote: [] } : undefined, home: mkdtempSync(join(tmpdir(), 'sa-out-host-')), logger: { info: () => {}, warn: () => {} },
      deliverToSession: () => true, interval: () => () => {}, memberTurn: () => ({ quiet: true, text: '' }), sessionName: (id: string) => id, presetOf: (id: string) => presets[id], handleOf: (id: string) => `dsh/${id}`, homeUrl: () => 'http://127.0.0.1:1',
      runCli: async (args: string[], env: NodeJS.ProcessEnv) => {
        calls.push(args)
        if (args[0] === 'init') { mkdirSync(env.A2A_CLI_HOME!, { recursive: true }); writeFileSync(join(env.A2A_CLI_HOME!, 'cli.json'), JSON.stringify({ handle: 'superagent-team/0123456789abcdef' })); return '{}' }
        if (args[0] === 'admission') {
          if (args[1] === 'worker/0123456789abcdef') return JSON.stringify({ admitted: true, rule: 'remote-ref-cli' })
          if (args[1] === 'worker/1111111111111111') return JSON.stringify({ admitted: true, rule: 'scope-off' })
          if (args[1] === 'worker/2222222222222222') return JSON.stringify({ admitted: false })
          return JSON.stringify({ admitted: true, rule: 'cli-deposit' })
        }
        return args[0] === 'route' ? JSON.stringify({ delivered: true, task_id: args[args.indexOf('--task') + 1] }) : '{}'
      },
    } as never)
    expect(h.saveSettings({ canvas: 'team', router: 'session-r', sources: { a2a: true }, approvers: ['session-o'] }, () => true)).toMatchObject({ ok: true })
    h.start()
    const asked = h.request('需要对方团队的数据') as { triggerId: string }
    h.pass()
    const ticket = (routeItem(h, { trigger_id: asked.triggerId, kind: 'accept', title: '数据', scope: 's', reason: 'r', member: 'session-m' } as never) as { ticket_id: string }).ticket_id
    await vi.waitFor(() => { expect(h.executor.list().find(b => b.ticketId === ticket)?.member).toBeDefined() })
    const holder = h.executor.list().find(b => b.ticketId === ticket)!.member
    expect(await h.requestOutbound(holder, { ticket_id: ticket, address: 'dsh/canvas/team', text: 'x', why: 'w' })).toMatchObject({ code: 'own' })
    if (address.startsWith('worker/')) {
      for (const unavailable of ['worker/1111111111111111', 'worker/2222222222222222']) {
        expect(await h.requestOutbound(holder, { ticket_id: ticket, address: unavailable, text: 'x', why: 'w' })).toMatchObject({ ok: false, code: 'address' })
      }
      expect(h.decisionCards().filter(c => c.source === 'outbound')).toHaveLength(0)
      expect(calls.some(a => a[0] === 'route')).toBe(false)
    }
    const raised = await h.requestOutbound(holder, { ticket_id: ticket, address, text: '请给我们接口数据', why: '工单要用' }) as { ok: boolean; card_id: string }
    expect(raised.ok).toBe(true)
    expect(h.decisionCards().find(c => c.id === raised.card_id)).toMatchObject({ source: 'outbound', level: 'P0' })
    // An approver finds the waiting card through a2a_ticket_read kind outbound; a member that is no approver cannot.
    const { registerSuperagentTools } = await import('../../src/superagent/host/tools.ts')
    const registered = new Map<string, { execute(a: unknown, e: unknown): Promise<Record<string, any>> }>()
    registerSuperagentTools({ tools: { register: (tool: { name: string }) => { registered.set(tool.name, tool as never) } } } as never, id => (h.roleOf(id) !== undefined ? h : undefined))
    const read = async (as: string) => await registered.get('a2a_ticket_read')!.execute({ kind: 'outbound' }, { agent: { id: as }, signal: new AbortController().signal })
    expect(await read('session-o')).toMatchObject({ ok: true, cards: [expect.objectContaining({ id: raised.card_id, by: holder })] })
    if (holder === 'session-m') expect(await read('session-m')).toMatchObject({ code: 'not-approver' })
    const other = holder === 'session-m' ? 'session-o' : 'session-m'
    // The asker is no approver of its own card; a session not on the list is none at all.
    expect(h.approverDecide(holder, raised.card_id, OUTBOUND_APPROVE, '我自己批')).toMatchObject({ ok: false })
    if (other === 'session-m') expect(h.approverDecide('session-m', raised.card_id, OUTBOUND_APPROVE, 'r')).toMatchObject({ code: 'not-approver' })
    if (holder === 'session-o') { await h.stop(); return }
    expect(h.approverDecide('session-o', raised.card_id, OUTBOUND_APPROVE, '对方是合作团队')).toMatchObject({ ok: true, approved: true })
    await vi.waitFor(() => { expect(calls.some(a => a[0] === 'route' && a[1] === address)).toBe(true) })
    const route = calls.find(a => a[0] === 'route')!
    expect(route.at(-1)).toBe('[来自 superagent 团队 team 的请求 · 工单「数据」]\n请给我们接口数据')
    expect(calls.filter(args => args[0] === 'admission' && args[1] === address)).toHaveLength(address.startsWith('worker/') ? 2 : 0)
    await vi.waitFor(() => { expect((h.state().outbound as Array<{ state: string }>)[0]!.state).toBe('sent') })
    expect(h.approverDecide('session-o', raised.card_id, OUTBOUND_DECLINE, 'r')).toMatchObject({ ok: false })
    await h.stop()
  })

  it('#1338: three peer-refused outbound requests on one ticket do not exhaust the quota; a fourth submission succeeds, while unknown outcomes still count', async () => {
    const sender = 'superagent-team/0123456789abcdef'
    const note = vi.fn()
    const askFn = vi.fn(async (_address: string, _text: string, task?: string) => {
      throw Object.assign(new Error('a2a-net route refused: [superagent-member-inbound] member takes work only from executor'), { task, refused: true as const })
    })
    const out = new OutboundRequests({
      path: join(mkdtempSync(join(tmpdir(), 'sa-out-1338-')), 'outbound.json'),
      ask: askFn, note, logger: quiet, now, sender: async () => sender,
      approval: r => ({ ok: true, at: now(), team: 'team', message: `[来自 superagent 团队 team 的请求 · 工单「调研」]\n${r.text}` }),
      query: async () => ({ delivery: 'not-sent' }),
    })
    // Three consecutive refused outbound requests on ticket t1
    for (const n of ['1', '2', '3']) {
      expect(out.check('session-m', { ...askPayload(n) }, ctx())).toMatchObject({ ok: true })
      out.waiting(`c${n}`, 't1', 'dsh/11111111', `请求 ${n}`, 'session-m')
      expect(await out.decided(`c${n}`, true, 'team', () => '调研')).toBeUndefined()
      const rec = out.list().find(r => r.card === `c${n}`)!
      expect(rec).toMatchObject({ state: 'refused', attempts: [{ delivery: 'unknown' }] })
      expect(rec.error).toContain('superagent-member-inbound')
      // Peer refusal is terminal and MUST NOT authorize outbound-retry
      expect(await out.recover(`c${n}`, rec.task!, true)).toMatchObject({ ok: false, code: 'outbound-state' })
    }
    expect(note.mock.calls.every(call => String(call[1]).includes('被对端拒收'))).toBe(true)
    expect(askFn).toHaveBeenCalledTimes(3)
    // Fourth submission on the SAME ticket (e.g. now targeting the team canvas) succeeds!
    expect(out.check('session-m', ask, ctx())).toMatchObject({ ok: true, ticketId: 't1', address: 'dsh/canvas/other' })

    // A late trusted settled receipt for a refused record still settles to answered
    const firstTask = out.list().find(r => r.card === 'c1')!.task!
    out.received({ id: 'r-late', source: 'a2a', threads: [], actor: { source: 'a2a', id: 'dsh/11111111' }, human: false, at: now(), text: `[A2A receipt] task ${firstTask} 补发回执`, meta: { receiptFor: firstTask, proof: 'origin-claim', settlement: 'settled' } } as never)
    expect(out.list().find(r => r.card === 'c1')!.state).toBe('answered')

    // Contrast: three uncertain (unknown) outcomes STILL consume the 3-slot quota
    const askUnknown = vi.fn(async () => { throw new Error('HTTP timeout: acceptance unknown') })
    const outUnknown = new OutboundRequests({
      path: join(mkdtempSync(join(tmpdir(), 'sa-out-1338-unk-')), 'outbound.json'),
      ask: askUnknown, note: vi.fn(), logger: quiet, now, sender: async () => sender,
    })
    for (const n of ['1', '2', '3']) {
      outUnknown.waiting(`u${n}`, 't1', 'dsh/11111111', `未知 ${n}`, 'session-m')
      await outUnknown.decided(`u${n}`, true, 'team', () => '调研')
      expect(outUnknown.list().find(r => r.card === `u${n}`)!.state).toBe('unknown')
    }
    expect(outUnknown.check('session-m', ask, ctx())).toMatchObject({ ok: false, code: 'too-many' })
    function askPayload(n: string) { return { ticket_id: 't1', address: 'dsh/11111111', text: `请求 ${n}`, why: '需要协作' } }
  })

  it('#1338 end-to-end on SuperagentHost: 3 wire route refusals (local + forwarded) free quota so the 4th request to team canvas succeeds', async () => {
    const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
    const { routeItem } = await import('../../src/superagent/host/tools.ts')
    let routeCalls = 0
    const presets: Record<string, string> = { 'session-o': 'superagent-observer' }
    const h = new SuperagentHost({
      canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-m', 'session-o'], remote: [] } : undefined,
      home: mkdtempSync(join(tmpdir(), 'sa-out-1338-host-')),
      logger: { info: () => {}, warn: () => {} },
      deliverToSession: () => true,
      interval: () => () => {},
      memberTurn: () => ({ quiet: true, text: '' }),
      sessionName: (id: string) => id,
      presetOf: (id: string) => presets[id],
      handleOf: (id: string) => `dsh/${id}`,
      homeUrl: () => 'http://127.0.0.1:1',
      runCli: async (args: string[], env: NodeJS.ProcessEnv) => {
        if (args[0] === 'init') { mkdirSync(env.A2A_CLI_HOME!, { recursive: true }); writeFileSync(join(env.A2A_CLI_HOME!, 'cli.json'), JSON.stringify({ handle: 'superagent-team/0123456789abcdef' })); return '{}' }
        if (args[0] === 'route') {
          routeCalls += 1
          const target = args[1]
          const taskId = args[args.indexOf('--task') + 1]
          if (target === 'dsh/aaaaaaaa') {
            // Mix local refusal (no task_id) and forwarded remote refusal (code -32004 with task_id)
            const payload = routeCalls === 1
              ? { error: '[superagent-member-inbound] a team member takes work only as assignments from the team\'s executor', code: -32000, team: target, task_status: 'TASK_STATE_FAILED', next: 'send to team canvas' }
              : { error: `No live DSH session node — forwarding to "${target}" failed: http://peer: [superagent-member-inbound] member only`, code: -32004, task_id: taskId, team: target, task_status: 'TASK_STATE_FAILED' }
            throw Object.assign(new Error('a2a-net route exited 1'), { exitCode: 1, stdout: JSON.stringify(payload) })
          }
          return JSON.stringify({ delivered: true, task_id: taskId })
        }
        return '{}'
      },
    } as never)
    expect(h.saveSettings({ canvas: 'team', router: 'session-r', sources: { a2a: true }, approvers: ['session-o'] }, () => true)).toMatchObject({ ok: true })
    h.start()
    const asked = h.request('需要跨队协助') as { triggerId: string }
    h.pass()
    const ticket = (routeItem(h, { trigger_id: asked.triggerId, kind: 'accept', title: '跨队', scope: 's', reason: 'r', member: 'session-m' } as never) as { ticket_id: string }).ticket_id
    await vi.waitFor(() => { expect(h.executor.list().find(b => b.ticketId === ticket)?.member).toBe('session-m') })

    for (const n of ['1', '2', '3']) {
      const raised = await h.requestOutbound('session-m', { ticket_id: ticket, address: 'dsh/aaaaaaaa', text: `成员节点请求 ${n}`, why: '尝试发给成员' }) as { ok: boolean; card_id: string }
      expect(raised.ok).toBe(true)
      expect(h.approverDecide('session-o', raised.card_id, OUTBOUND_APPROVE, '批准')).toMatchObject({ ok: true, approved: true })
      await vi.waitFor(() => {
        const rec = (h.state().outbound as Array<{ card: string; state: string; task?: string }>).find(r => r.card === raised.card_id)
        expect(rec?.state).toBe('refused')
      })
      const rec = (h.state().outbound as Array<{ card: string; state: string; task: string }>).find(r => r.card === raised.card_id)!
      expect(h.outboundResult('session-r', ticket, rec.task)).toEqual({ ok: true, status: 'unavailable' })
    }

    // 4th request (now switched to team canvas) MUST be accepted and sent!
    const fourth = await h.requestOutbound('session-m', { ticket_id: ticket, address: 'dsh/canvas/other', text: '改走团队画布的第四次请求', why: '按路线改走团队画布' }) as { ok: boolean; card_id: string }
    expect(fourth.ok).toBe(true)
    expect(h.approverDecide('session-o', fourth.card_id, OUTBOUND_APPROVE, '改走画布')).toMatchObject({ ok: true, approved: true })
    await vi.waitFor(() => {
      const rec = (h.state().outbound as Array<{ card: string; state: string }>).find(r => r.card === fourth.card_id)
      expect(rec?.state).toBe('sent')
    })
    await h.stop()
  })
})
