// @vitest-environment node
/** #1019: workbench replies & closeout receipts for member/observer a2a_ticket_request must deliver to and wake the proposer. */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { END_RECEIPT_GRACE_MS, SuperagentHost } from '../../src/superagent/host/index.ts'
import { registerSuperagentTools, routeItem } from '../../src/superagent/host/tools.ts'
import { problemKey, problemText } from '../../src/superagent/host/health-reminders.ts'
import { memberActor, observerActor } from '../../src/superagent/host/policy.ts'

const REMOTE = { ref: 'far/abcd1234@0badf00d', key: 'remote-key', url: 'https://member-host.example' }
const T0 = Date.parse('2026-12-01T10:00:00Z')

interface TeamFixtureOpts {
  home?: string
  initialMs?: number
  loaded?: Set<string>
  signedPost?: (url: string, path: string, body: unknown) => Promise<Record<string, unknown>>
  remoteUrl?: string
  warned?: string[]
}

function makeTeam(opts: TeamFixtureOpts = {}) {
  const home = opts.home ?? mkdtempSync(join(tmpdir(), 'sa-proposer-reply-'))
  let clock = opts.initialMs ?? T0
  const loaded = opts.loaded ?? new Set(['session-r', 'session-a', 'session-b', 'session-o'])
  const sent: Array<[string, string]> = []
  const remote = { ...REMOTE, ...(opts.remoteUrl !== undefined ? { url: opts.remoteUrl } : {}) }
  const presets: Record<string, string> = {
    'session-r': 'superagent-router',
    'session-a': 'superagent-member',
    'session-b': 'superagent-member',
    'session-o': 'superagent-observer',
  }
  const h = new SuperagentHost({
    canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-a', 'session-b', 'session-o'], remote: [remote] } : undefined,
    home,
    logger: { info: () => {}, warn: (text: string) => { opts.warned?.push(text) } },
    deliverToSession: (id: string, text: string) => {
      if (!loaded.has(id)) return false
      sent.push([id, text])
      return true
    },
    sessionLoaded: (id: string) => loaded.has(id),
    bootSettled: () => true,
    interval: () => () => {},
    memberTurn: () => ({ quiet: true, text: '' }),
    sessionName: (id: string) => id,
    presetOf: (id: string) => presets[id],
    now: () => new Date(clock).toISOString(),
    ...(opts.signedPost !== undefined ? { signedPost: opts.signedPost } : {}),
  } as never)
  if (opts.home === undefined) {
    expect(h.saveSettings({ canvas: 'team', router: 'session-r' }, () => true, id => presets[id])).toMatchObject({ ok: true })
  }
  h.start()

  const registered = new Map<string, { execute(args: unknown, exec: unknown): Promise<Record<string, any>> }>()
  registerSuperagentTools(
    { tools: { register: (tool: { name: string }) => { registered.set(tool.name, tool as never) } } } as never,
    id => h.roleOf(id) !== undefined ? h : undefined,
  )
  const callTool = (name: string, as: string, args: Record<string, unknown>) =>
    registered.get(name)!.execute(args, { agent: { id: as }, signal: new AbortController().signal })
  const route = (item: Record<string, unknown>) => routeItem(h, item as never) as Record<string, any>
  const repliesFor = (id: string) => sent.filter(([target, text]) => target === id && text.startsWith('[superagent reply]')).map(([, text]) => text)
  const flushAsync = async () => { h.pass(); for (let i = 0; i < 20; i++) await Promise.resolve() }

  return {
    home, h, sent, loaded, callTool, route, repliesFor, flushAsync,
    setClock: (ms: number) => { clock = ms },
  }
}

describe('#1019 workbench proposer reply delivery', () => {
  it.each([false, true])('#1013 parallel: an owner answer withdraws an unsent question reply (card=%s)', async hasCard => {
    const m = makeTeam()
    try {
      m.loaded.delete('session-o')
      const filed = await m.callTool('a2a_ticket_request', 'session-a', { text: '待答问题回复' })
      const accepted = m.route({ trigger_id: filed.trigger_id, kind: 'accept', title: '问题回复', scope: 's', reason: 'r', member: 'session-b' })
      await vi.waitFor(() => { expect(m.h.executor.list().some(b => b.ticketId === accepted.ticket_id && b.member === 'session-b')).toBe(true) })
      m.loaded.delete('session-a')
      expect(m.h.report('session-b', { state: 'waiting', summary: '待确认', question: '撤回未发问题？', ...(hasCard ? { decision: { level: 'P1' as const, options: ['甲', '乙'], recommended: '甲' } } : {}) }, accepted.ticket_id)).toMatchObject({ ok: true })
      const reply = await m.callTool('superagent_reply', 'session-r', { purpose: 'attention', ticket_id: accepted.ticket_id, question: '撤回未发问题？', text: '这条问题已不用再送' })
      expect(reply).toMatchObject({ ok: true, reply: { status: 'pending' } })
      const attach = vi.spyOn(m.h.engine, 'attach').mockImplementationOnce(() => { throw new Error('fixture attachment failure') })
      expect(m.h.answer(accepted.ticket_id, '这次入单失败')).toMatchObject({ ok: false, code: 'refused' })
      attach.mockRestore()
      expect(m.h.store.messages.get(reply.reply.id)?.status).toBe('pending')
      expect(m.h.store.tickets.get(accepted.ticket_id)!.attention).toBeDefined()
      expect(m.h.answer(accepted.ticket_id, '属主已经明确答复')).toMatchObject({ ok: true })
      expect(m.h.store.tickets.get(accepted.ticket_id)!.attention).toBeUndefined()
      expect(m.h.store.messages.get(reply.reply.id)).toMatchObject({ status: 'dropped', reason: 'withdrawn' })
      m.loaded.add('session-a')
      await m.flushAsync()
      expect(m.repliesFor('session-a').some(text => text.includes('这条问题已不用再送'))).toBe(false)
      expect(m.h.observerDecisionReceipts('session-b', accepted.ticket_id)).toMatchObject({ receipts: [] })
    } finally { await m.h.stop() }
  })
  it('#1013 parallel: an already delivered question reply remains in the delivery audit', async () => {
    const m = makeTeam()
    try {
      m.loaded.delete('session-o')
      const filed = await m.callTool('a2a_ticket_request', 'session-a', { text: '已发问题回复保留' })
      const accepted = m.route({ trigger_id: filed.trigger_id, kind: 'accept', title: '已发审计', scope: 's', reason: 'r', member: 'session-b' })
      await vi.waitFor(() => { expect(m.h.executor.list().some(b => b.ticketId === accepted.ticket_id && b.member === 'session-b')).toBe(true) })
      m.h.report('session-b', { state: 'waiting', summary: '待答', question: '已经送达？' }, accepted.ticket_id)
      const reply = await m.callTool('superagent_reply', 'session-r', { purpose: 'attention', ticket_id: accepted.ticket_id, question: '已经送达？', text: '已经发出的问题' })
      expect(reply).toMatchObject({ ok: true, reply: { status: 'sent' } })
      const before = m.h.store.messages.get(reply.reply.id)
      expect(m.h.answer(accepted.ticket_id, '已经答复')).toMatchObject({ ok: true })
      expect(m.h.store.messages.get(reply.reply.id)).toEqual(before)
    } finally { await m.h.stop() }
  })

  it('acceptance 1: local member proposes -> ticket assigned to another member -> ready -> reply delivers to and wakes proposing member', async () => {
    const m = makeTeam()
    try {
      const filed = await m.callTool('a2a_ticket_request', 'session-a', { text: '请帮我核查依赖版本' })
      expect(filed).toMatchObject({ ok: true, trigger_id: expect.any(String), thread: expect.any(String) })
      expect(m.h.store.triggers.get(filed.trigger_id)?.actor).toEqual({ source: 'workbench', id: memberActor('session-a') })

      m.h.pass()
      const accepted = m.route({ trigger_id: filed.trigger_id, kind: 'accept', title: '核查依赖版本', scope: 's', reason: 'r', member: 'session-b' })
      expect(accepted).toMatchObject({ ok: true, ticket_id: expect.any(String) })
      m.h.pass()
      await vi.waitFor(() => { expect(m.h.executor.list().some(b => b.ticketId === accepted.ticket_id && b.member === 'session-b')).toBe(true) })

      expect(m.h.report('session-b', { state: 'ready', summary: '依赖版本核查完成，无需升级' }, accepted.ticket_id)).toMatchObject({ ok: true })
      const replied = await m.callTool('superagent_reply', 'session-r', { purpose: 'result', ticket_id: accepted.ticket_id, text: '核查完毕：依赖均已是最新。' })
      expect(replied).toMatchObject({ ok: true, reply: { id: expect.any(String), status: 'sent' } })

      expect(m.repliesFor('session-a')).toHaveLength(1)
      expect(m.repliesFor('session-a')[0]).toContain(filed.thread)
      expect(m.repliesFor('session-a')[0]).toContain(accepted.ticket_id)
      expect(m.repliesFor('session-a')[0]).toContain('核查完毕：依赖均已是最新。')
      expect(m.repliesFor('session-b')).toHaveLength(0)

      // Idempotent across subsequent passes and never duplicated by closeout receipt.
      m.setClock(T0 + END_RECEIPT_GRACE_MS + 60_000)
      m.h.pass()
      expect(m.repliesFor('session-a')).toHaveLength(1)
      expect(m.h.health()).toEqual([])
    } finally { await m.h.stop() }
  })

  it('acceptance 2: observer proposes -> ticket completes -> observer receives reply and is woken', async () => {
    const m = makeTeam()
    try {
      const filed = await m.callTool('a2a_ticket_request', 'session-o', { text: '观察到构建缓存积压，建议清理' })
      expect(filed).toMatchObject({ ok: true, trigger_id: expect.any(String) })
      expect(m.h.store.triggers.get(filed.trigger_id)?.actor).toEqual({ source: 'workbench', id: observerActor('session-o') })

      m.h.pass()
      const accepted = m.route({ trigger_id: filed.trigger_id, kind: 'accept', title: '清理构建缓存', scope: 's', reason: 'r', member: 'session-b' })
      m.h.pass()
      await vi.waitFor(() => { expect(m.h.executor.list().some(b => b.ticketId === accepted.ticket_id && b.member === 'session-b')).toBe(true) })

      expect(m.h.report('session-b', { state: 'ready', summary: '缓存已清理' }, accepted.ticket_id)).toMatchObject({ ok: true })
      const replied = await m.callTool('superagent_reply', 'session-r', { purpose: 'result', ticket_id: accepted.ticket_id, text: '构建缓存已清理完毕。' })
      expect(replied).toMatchObject({ ok: true, reply: { status: 'sent' } })

      expect(m.repliesFor('session-o')).toHaveLength(1)
      expect(m.repliesFor('session-o')[0]).toContain('构建缓存已清理完毕。')
      expect(m.h.store.messages.get(replied.reply.id)).toMatchObject({ status: 'sent', sentAt: expect.any(String) })
      expect(m.h.health()).toEqual([])
    } finally { await m.h.stop() }
  })

  it('acceptance 3: unloaded proposer queues reply as pending, exposes reply-undelivered in health, survives restart, and delivers on load', async () => {
    const m = makeTeam()
    let replyId = ''
    try {
      const filed = await m.callTool('a2a_ticket_request', 'session-a', { text: '等待离线恢复后收回复' })
      m.h.pass()
      const accepted = m.route({ trigger_id: filed.trigger_id, kind: 'accept', title: '离线回复测试', scope: 's', reason: 'r', member: 'session-b' })
      m.h.pass()
      await vi.waitFor(() => { expect(m.h.executor.list().some(b => b.ticketId === accepted.ticket_id && b.member === 'session-b')).toBe(true) })

      // Proposer unloads before the ticket finishes and router replies.
      m.loaded.delete('session-a')
      expect(m.h.report('session-b', { state: 'ready', summary: '已完成' }, accepted.ticket_id)).toMatchObject({ ok: true })
      const replied = await m.callTool('superagent_reply', 'session-r', { purpose: 'result', ticket_id: accepted.ticket_id, text: '离线期间的结果回复' })
      replyId = replied.reply.id
      expect(replied).toMatchObject({ ok: true, reply: { id: replyId, status: 'pending' } })

      // Status is honestly pending, never falsely marked sent.
      expect(m.repliesFor('session-a')).toHaveLength(0)
      const row = m.h.store.messages.get(replyId)!
      expect(row.status).toBe('pending')
      expect(row.sentAt).toBeUndefined()

      // Health surfaces reply-undelivered without leaking the reply body.
      const problems = m.h.health(T0 + 120_000)
      const undelivered = problems.find(p => p.code === 'reply-undelivered')
      expect(undelivered).toMatchObject({ code: 'reply-undelivered', session: 'session-a', count: 1, ticketId: accepted.ticket_id, title: '离线回复测试' })
      expect(JSON.stringify(undelivered)).not.toContain('离线期间的结果回复')
      expect(problemKey(undelivered!)).toBe('reply-undelivered:session-a')
      expect(problemText(undelivered!)).toContain('请求回复尚未送达')
    } finally { await m.h.stop() }

    // Restart with proposer still unloaded, then load it and verify delivery on session mount.
    const restarted = makeTeam({ home: m.home, initialMs: T0 + 180_000, loaded: new Set(['session-r', 'session-b', 'session-o']) })
    try {
      expect(restarted.h.store.messages.get(replyId)?.status).toBe('pending')
      expect(restarted.repliesFor('session-a')).toHaveLength(0)
      expect(restarted.h.health().some(p => p.code === 'reply-undelivered' && p.session === 'session-a')).toBe(true)

      restarted.loaded.add('session-a')
      restarted.h.onSessionLoaded('session-a')

      expect(restarted.repliesFor('session-a')).toHaveLength(1)
      expect(restarted.repliesFor('session-a')[0]).toContain('离线期间的结果回复')
      expect(restarted.h.store.messages.get(replyId)).toMatchObject({ status: 'sent', sentAt: expect.any(String) })
      expect(restarted.h.health().some(p => p.code === 'reply-undelivered')).toBe(false)
    } finally { await restarted.h.stop() }
  })

  it('acceptance 4a: remote member receives signed reply via serving host; stays pending on failure/unloaded until delivered', async () => {
    const memberLoaded = new Set<string>()
    const memberDelivered: Array<[string, string]> = []
    const memberHost = new SuperagentHost({
      home: mkdtempSync(join(tmpdir(), 'sa-remote-member-')),
      logger: { info: () => {}, warn: () => {} },
      deliverToSession: (id: string, text: string) => {
        if (!memberLoaded.has(id)) return false
        memberDelivered.push([id, text])
        return true
      },
      localSessionOf: (handle: string) => handle === 'far/abcd1234' ? 'session-s' : undefined,
      presetOf: (id: string) => id === 'session-s' ? 'superagent-member' : undefined,
      interval: () => () => {},
    } as never)
    ;(memberHost as unknown as { settingsValue: Record<string, unknown> }).settingsValue = {
      ...(memberHost as unknown as { settingsValue: Record<string, unknown> }).settingsValue,
      serves: { url: 'https://team-host.example', key: 'team-key', members: ['session-s'] },
    }

    let networkDown = true
    const posts: Array<[string, string, unknown]> = []
    const m = makeTeam({
      signedPost: async (url, path, body) => {
        posts.push([url, path, body])
        if (networkDown) throw new Error('remote host unreachable')
        const payload = body as { op: unknown; member: unknown; text: unknown }
        return memberHost.assignedWork(payload.op, payload.member, 'team-key', payload.text)
      },
    })
    try {
      // Wrong key or non-served member is refused by assignedWork('reply', ...).
      expect(memberHost.assignedWork('reply', 'far/abcd1234', 'wrong-key', 'hi')).toMatchObject({ ok: false, code: 'not-team' })
      expect(memberHost.assignedWork('reply', 'far/other999', 'team-key', 'hi')).toMatchObject({ ok: false, code: 'not-member' })

      const handle = REMOTE.ref.replace(/@[0-9a-f]{8}$/, '')
      const filed = m.h.remoteEvent('ticket-request', handle, REMOTE.key, { text: '远端成员提出的任务' }) as Record<string, any>
      expect(filed).toMatchObject({ ok: true })
      m.h.pass()

      const accepted = m.route({ trigger_id: filed.trigger_id, kind: 'accept', title: '远端任务', scope: 's', reason: 'r', member: 'session-b' })
      m.h.pass()
      await vi.waitFor(() => { expect(m.h.executor.list().some(b => b.ticketId === accepted.ticket_id && b.member === 'session-b')).toBe(true) })
      expect(m.h.report('session-b', { state: 'ready', summary: '远端任务已完成' }, accepted.ticket_id)).toMatchObject({ ok: true })

      const replied = await m.callTool('superagent_reply', 'session-r', { purpose: 'result', ticket_id: accepted.ticket_id, text: '远端任务已搞定。' })
      for (let i = 0; i < 20; i++) await Promise.resolve()
      const replyId = replied.reply.id

      // Network failure: never falsely marked sent, surfaced in health.
      expect(m.h.store.messages.get(replyId)?.status).toBe('pending')
      expect(m.h.health().find(p => p.code === 'reply-undelivered')).toMatchObject({ code: 'reply-undelivered', session: REMOTE.ref, count: 1 })
      expect(memberDelivered).toHaveLength(0)

      // Network up, but remote session still unloaded -> assignedWork returns { ok: false }, still pending!
      networkDown = false
      await m.flushAsync()
      expect(m.h.store.messages.get(replyId)?.status).toBe('pending')
      expect(memberDelivered).toHaveLength(0)

      // Remote session loads -> signed forwarding delivers and marks sent!
      memberLoaded.add('session-s')
      await m.flushAsync()
      expect(m.h.store.messages.get(replyId)).toMatchObject({ status: 'sent', sentAt: expect.any(String) })
      expect(memberDelivered).toHaveLength(1)
      expect(memberDelivered[0]![0]).toBe('session-s')
      expect(memberDelivered[0]![1]).toContain('远端任务已搞定。')
      expect(posts.at(-1)).toEqual([
        REMOTE.url,
        '/a2a/superagent-member',
        expect.objectContaining({ op: 'reply', member: handle, ticket: accepted.ticket_id, thread: filed.thread, text: expect.stringContaining('远端任务已搞定。') }),
      ])
      expect(m.h.health().some(p => p.code === 'reply-undelivered')).toBe(false)
    } finally { await m.h.stop(); await memberHost.stop() }
  })

  it('a reply that a member on another host took, and that could not be noted, is a line in the log and goes out again', async () => {
    const warned: string[] = [], m = makeTeam({ warned, signedPost: async () => ({ ok: true }) })
    try {
      const filed = m.h.remoteEvent('ticket-request', REMOTE.ref.replace(/@[0-9a-f]{8}$/, ''), REMOTE.key, { text: '远端成员提出的任务' }) as Record<string, any>
      m.h.pass()
      const accepted = m.route({ trigger_id: filed.trigger_id, kind: 'accept', title: '远端任务', scope: 's', reason: 'r', member: 'session-b' })
      await vi.waitFor(() => { expect(m.h.executor.list().some(b => b.ticketId === accepted.ticket_id && b.member === 'session-b')).toBe(true) })
      expect(m.h.report('session-b', { state: 'ready', summary: '远端任务已完成' }, accepted.ticket_id)).toMatchObject({ ok: true })
      vi.spyOn(m.h as unknown as { recordReplySent(id: string): void }, 'recordReplySent').mockImplementationOnce(() => { throw new Error('disk full') })
      const { reply } = await m.callTool('superagent_reply', 'session-r', { purpose: 'result', ticket_id: accepted.ticket_id, text: '远端任务已搞定。' })
      await vi.waitFor(() => { expect(warned).toEqual(['superagent: workbench reply %s to remote member %s failed; remains pending']) })
      expect(m.h.store.messages.get(reply.id)?.status).toBe('pending')
      await m.flushAsync()
      expect(m.h.store.messages.get(reply.id)?.status).toBe('sent')
    } finally { await m.h.stop() }
  })

  it('acceptance 4b: host emits closeout receipt when member/observer ticket ends without a router reply', async () => {
    const m = makeTeam()
    try {
      // Stopped ticket gets immediate closeout receipt.
      const filedStop = await m.callTool('a2a_ticket_request', 'session-a', { text: '请求一：稍后被中止' })
      m.h.pass()
      const acceptedStop = m.route({ trigger_id: filedStop.trigger_id, kind: 'accept', title: '任务一', scope: 's', reason: 'r', member: 'session-b' })
      m.h.pass()
      m.h.engine.stopTicket(acceptedStop.ticket_id, 'owner cancelled')
      m.h.pass()
      expect(m.repliesFor('session-a')).toHaveLength(1)
      expect(m.repliesFor('session-a')[0]).toContain('任务一')
      expect(m.repliesFor('session-a')[0]).toContain('stopped')
      expect(m.h.store.messages.get(`wb-end:${acceptedStop.ticket_id}`)?.status).toBe('sent')

      // Completed ticket without router reply gets closeout receipt after END_RECEIPT_GRACE_MS.
      const filedDone = await m.callTool('a2a_ticket_request', 'session-o', { text: '请求二：完成后总工未回复' })
      m.h.pass()
      const acceptedDone = m.route({ trigger_id: filedDone.trigger_id, kind: 'accept', title: '任务二', scope: 's', reason: 'r', member: 'session-b' })
      m.h.pass()
      await vi.waitFor(() => { expect(m.h.executor.list().some(b => b.ticketId === acceptedDone.ticket_id && b.member === 'session-b')).toBe(true) })
      expect(m.h.report('session-b', { state: 'ready', summary: '执行完成摘要' }, acceptedDone.ticket_id)).toMatchObject({ ok: true })
      // Within grace window: host waits for router's own reply.
      m.setClock(T0 + END_RECEIPT_GRACE_MS - 1_000)
      m.h.pass()
      expect(m.repliesFor('session-o')).toHaveLength(0)

      // Past grace window: host emits closeout receipt and delivers to observer.
      m.setClock(T0 + END_RECEIPT_GRACE_MS)
      m.h.pass()
      expect(m.repliesFor('session-o')).toHaveLength(1)
      expect(m.repliesFor('session-o')[0]).toContain('执行完成摘要')
      expect(m.h.store.messages.get(`wb-end:${acceptedDone.ticket_id}`)?.status).toBe('sent')
    } finally { await m.h.stop() }
  })

  it('keeps regular human workbench triggers immediately sent without session delivery', async () => {
    const m = makeTeam()
    try {
      const filed = m.h.request('属主发起的普通请求')
      expect(filed.ok).toBe(true)
      if (!filed.ok) return
      m.h.pass()
      const accepted = m.route({ trigger_id: filed.triggerId, kind: 'accept', title: '属主任务', scope: 's', reason: 'r', member: 'session-b' })
      m.h.pass()
      await vi.waitFor(() => { expect(m.h.executor.list().some(b => b.ticketId === accepted.ticket_id && b.member === 'session-b')).toBe(true) })
      expect(m.h.report('session-b', { state: 'ready', summary: '搞定了' }, accepted.ticket_id)).toMatchObject({ ok: true })

      const replied = await m.callTool('superagent_reply', 'session-r', { purpose: 'result', ticket_id: accepted.ticket_id, text: '属主任务已完成。' })
      expect(replied).toMatchObject({ ok: true, reply: { status: 'sent' } })
      expect(m.h.store.messages.get(replied.reply.id)?.status).toBe('sent')
      expect(m.sent.some(([, text]) => text.startsWith('[superagent reply]'))).toBe(false)
      expect(m.h.health()).toEqual([])
    } finally { await m.h.stop() }
  })
})
