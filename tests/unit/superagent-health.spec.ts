// @vitest-environment node
/** docs/design/superagent-reliability.md R6: what keeps a team from working. */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { QUIET_MINUTES } from '../../src/superagent/host/index.ts'
import { HEALTH_TICK_MS } from '../../src/superagent/host/health-reminders.ts'
import { DecisionBook } from '../../src/superagent/host/decisions.ts'

async function team(loaded: Set<string>, settled = () => true, deliver: (id: string, text: string) => boolean = () => true, sessionName: (id: string) => string = id => id, extra: Record<string, unknown> = {}) {
  const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
  const { routeItem } = await import('../../src/superagent/host/tools.ts')
  const clock = { ms: Date.parse('2026-11-10T00:00:00Z') }
  const home = mkdtempSync(join(tmpdir(), 'sa-health-'))
  let tick = () => {}
  const h = new SuperagentHost({
    canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-a'], remote: [] } : undefined, home, logger: { info: () => {}, warn: () => {} },
    deliverToSession: deliver, interval: (fn: () => void, ms: number) => { if (ms === HEALTH_TICK_MS) tick = fn; return () => {} }, memberTurn: () => ({ quiet: true, text: '' }), sessionName,
    sessionLoaded: (id: string) => loaded.has(id), bootSettled: settled, now: () => new Date(clock.ms).toISOString(), ...extra,
  } as never)
  expect(h.saveSettings({ canvas: 'team', router: 'session-r' }, () => true)).toMatchObject({ ok: true })
  h.start()
  const open = (): string => { const a = h.request('做事') as { triggerId: string }; h.pass(); return (routeItem(h, { trigger_id: a.triggerId, kind: 'accept', title: '做事', scope: 's', reason: 'r' } as never) as { ticket_id: string }).ticket_id }
  return { h, clock, open, home, tick: () => tick() }
}

describe('the health check', () => {
  it('#1502: says a member counted as loaded whose wake failed, with the reason, and only while that holds', async () => {
    const refused = new Map([['session-a', 'memory-budget']])
    const warm = await team(new Set(['session-r', 'session-a']), undefined, undefined, undefined, { wakeRefused: (id: string) => refused.get(id) })
    expect(warm.h.health()).toEqual([{ code: 'member-wake-refused', session: 'session-a', detail: 'memory-budget' }])
    refused.clear()
    expect(warm.h.health()).toEqual([])
    await warm.h.stop()
    // While the host boots, a session not loaded yet is not said, but a wake that failed is.
    const booting = await team(new Set(['session-r', 'session-a']), () => false, undefined, undefined, { wakeRefused: (id: string) => id === 'session-a' ? 'memory-budget' : undefined })
    expect(booting.h.health()).toEqual([{ code: 'member-wake-refused', session: 'session-a', detail: 'memory-budget' }])
    await booting.h.stop()
    // The router sleeps too, and what comes for the team waits for its wake.
    const router = await team(new Set(['session-r', 'session-a']), undefined, undefined, undefined, { wakeRefused: (id: string) => id === 'session-r' ? 'memory-budget' : undefined })
    expect(router.h.health()).toEqual([{ code: 'member-wake-refused', session: 'session-r', detail: 'memory-budget' }])
    await router.h.stop()
    // A member not loaded already has member-not-loaded: the refusal is not said twice.
    const cold = await team(new Set(['session-r']), undefined, undefined, undefined, { wakeRefused: (id: string) => id === 'session-a' ? 'memory-budget' : undefined })
    expect(cold.h.health()).toEqual([{ code: 'member-not-loaded', session: 'session-a' }])
    await cold.h.stop()
    const { problemText } = await import('../../src/superagent/host/health-reminders.ts')
    expect(problemText({ code: 'member-wake-refused', session: 'session-a', detail: 'memory-budget' })).toContain('会话 session-a 睡着，来活时唤醒失败（memory-budget）')
  })

  it('#1512: says a wake held in the queue instead, with the reason, while it is held, even after an earlier one failed', async () => {
    const held = new Map([['session-a', 'memory-budget']])
    const warm = await team(new Set(['session-r', 'session-a']), undefined, undefined, undefined, { wakeHeld: (id: string) => held.get(id), wakeRefused: (id: string) => id === 'session-a' ? 'heap-budget' : undefined })
    expect(warm.h.health()).toEqual([{ code: 'member-wake-held', session: 'session-a', detail: 'memory-budget' }])
    held.set('session-a', 'heap-budget')
    expect(warm.h.health()).toEqual([{ code: 'member-wake-held', session: 'session-a', detail: 'heap-budget' }])
    held.clear()
    expect(warm.h.health()).toEqual([{ code: 'member-wake-refused', session: 'session-a', detail: 'heap-budget' }])
    await warm.h.stop()
    // A member not loaded already has member-not-loaded.
    const cold = await team(new Set(['session-r']), undefined, undefined, undefined, { wakeHeld: (id: string) => id === 'session-a' ? 'memory-budget' : undefined })
    expect(cold.h.health()).toEqual([{ code: 'member-not-loaded', session: 'session-a' }])
    await cold.h.stop()
    const { problemText } = await import('../../src/superagent/host/health-reminders.ts')
    expect(problemText({ code: 'member-wake-held', session: 'session-a', detail: 'memory-budget' })).toContain('会话 session-a 睡着，来活时的唤醒因宿主内存超出唤醒预算（memory-budget）挂在唤醒队列里')
    // #1524: when memory falls the guard checks the wake again, and a log too large to replay is still refused.
    // Review of #1533 (nit 3): the whole card, which the zh banner equals (team-health-banner.client.spec.tsx).
    expect(problemText({ code: 'member-wake-held', session: 'session-a', detail: 'memory-budget' })).toBe('会话 session-a 睡着，来活时的唤醒因宿主内存超出唤醒预算（memory-budget）挂在唤醒队列里，它的活可能还在等这次唤醒。宿主内存回落后唤醒守卫会再查一次，日志太大无法回放（heap-expansion、log-too-large）时仍会被拒，要先轮转它的日志；派给成员的活，也可以请总工改派给已加载的成员')
  })

  it('owner decision card 2026-11-23: a problem about a session carries its seat name or title, the key stays the id', async () => {
    const named = await team(new Set(['session-r']), undefined, undefined, id => id === 'session-a' ? '开发席 (aaaaaaaa)' : id)
    expect(named.h.health()).toEqual([{ code: 'member-not-loaded', session: 'session-a', name: '开发席 (aaaaaaaa)' }])
    await named.h.stop()
    const { problemText, problemKey } = await import('../../src/superagent/host/health-reminders.ts')
    const row = { code: 'member-not-loaded', session: 'session-a', name: '开发席 (aaaaaaaa)' }
    expect(problemText(row)).toContain('成员会话 开发席 (aaaaaaaa) 没有加载')
    expect(problemText(row)).not.toContain('session-a')
    expect(problemKey(row)).toBe(problemKey({ code: 'member-not-loaded', session: 'session-a' }))
    expect(problemText({ code: 'tickets-queued', reason: 'member-busy', session: 'session-a', name: '开发席 (aaaaaaaa)', count: 2, minutes: 70, title: '写文档' } as never)).toContain('在等成员 开发席 (aaaaaaaa)')
    // #846 review M9: the queued reminder's dedupe key must not use the name, or renaming a seat resends the card.
    const queued = { code: 'tickets-queued', reason: 'member-busy', session: 'session-a', count: 2, minutes: 70, title: '写文档' }
    expect(problemKey({ ...queued, name: '开发席 (aaaaaaaa)' } as never)).toBe(problemKey(queued as never))
    expect(problemText({ code: 'member-not-loaded', session: 'session-a' })).toBe('成员会话 session-a 没有加载，也叫不醒（例如已离开网络、会话记录不在了，或日志太大），工单派不给它：让它重新入网，或请总工改派')
    expect(problemText({ code: 'router-not-loaded', session: 'session-r' })).toBe('总工会话 session-r 没有加载，也叫不醒（例如已离开网络、会话记录不在了，或日志太大），需求送不到它：让它重新入网，或给团队换一个总工')
  })

  it('follow-up of the #846 review: a member name is shown without control characters and at most 120 long, the key stays the id', async () => {
    const { problemText, problemKey, cleanName, NAME_MAX } = await import('../../src/superagent/host/health-reminders.ts')
    const dirty = 'a\u0007b\u202ec\u2066d\u200be\nline2\tx'
    expect(NAME_MAX).toBe(120)
    expect(cleanName(dirty)).toBe('abcde line2 x')
    expect(cleanName('x'.repeat(120))).toBe('x'.repeat(120))
    const cut = cleanName('x'.repeat(400))!
    expect(Array.from(cut).length).toBe(120)
    expect(cut.endsWith('…')).toBe(true)
    const emoji = cleanName('😀'.repeat(200))!
    expect(Array.from(emoji).length).toBe(120)
    expect(/[\ud800-\udbff](?![\udc00-\udfff])/.test(emoji)).toBe(false)
    // An address-like name is only text here: the control characters and the length are what is cleaned.
    expect(cleanName('http://example.test:8080/x?token=abc')).toBe('http://example.test:8080/x?token=abc')
    expect(cleanName('开发席 (aaaaaaaa)')).toBe('开发席 (aaaaaaaa)')
    expect(cleanName(undefined)).toBeUndefined()
    expect(cleanName('')).toBeUndefined()
    expect(cleanName('\u0007\u202e \n')).toBeUndefined()
    const row = { code: 'member-not-loaded', session: 'session-a', name: dirty }
    expect(problemText(row)).toContain('成员会话 abcde line2 x 没有加载')
    expect(/[\u0000-\u0008\u000b-\u001f\u202e\u2066]/.test(problemText(row))).toBe(false)
    expect(problemText({ ...row, name: 'y'.repeat(400) })).toContain(`${'y'.repeat(119)}… 没有加载`)
    expect(problemText({ ...row, name: '\u0007\u202e' })).toContain('成员会话 session-a 没有加载')
    expect(problemText({ code: 'tickets-queued', reason: 'member-busy', session: 'session-a', name: dirty, count: 2, minutes: 70, title: '写文档' } as never)).toContain('在等成员 abcde line2 x')
    expect(problemKey(row)).toBe(problemKey({ code: 'member-not-loaded', session: 'session-a' }))
    const named = await team(new Set(['session-r']), undefined, undefined, id => id === 'session-a' ? dirty : id)
    expect(named.h.health()).toEqual([{ code: 'member-not-loaded', session: 'session-a', name: 'abcde line2 x' }])
    await named.h.stop()
    const blank = await team(new Set(['session-r']), undefined, undefined, id => id === 'session-a' ? '\u0007\u202e' : id)
    expect(blank.h.health()).toEqual([{ code: 'member-not-loaded', session: 'session-a' }])
    await blank.h.stop()
  })

  it('is empty when the router and members are loaded and nothing is stuck', async () => {
    const m = await team(new Set(['session-r', 'session-a']))
    expect(m.h.health()).toEqual([])
    await m.h.stop()
  })
  it('names a router or member session that is not loaded', async () => {
    const m = await team(new Set(['session-a']))
    expect(m.h.health()).toEqual([{ code: 'router-not-loaded', session: 'session-r' }])
    const n = await team(new Set(['session-r']))
    expect(n.h.health()).toEqual([{ code: 'member-not-loaded', session: 'session-a' }])
    await m.h.stop(); await n.h.stop()
  })
  it('says nothing of sessions not loaded while the host is still waking them after a start', async () => {
    let settled = false
    const m = await team(new Set(), () => settled)
    expect(m.h.health()).toEqual([])
    settled = true
    expect(m.h.health().map(p => p.code)).toEqual(['router-not-loaded', 'member-not-loaded'])
    await m.h.stop()
  })
  it('names a router whose turn failed (a used-up model quota), with why, until the router decides again', async () => {
    const m = await team(new Set(['session-r', 'session-a']))
    const quota = Object.assign(new Error('GoUsageLimitError: usage limit reached for this period'), { status: 429 })
    m.h.memberFailed('session-r', quota)
    m.clock.ms += 12 * 60_000
    expect(m.h.health(m.clock.ms)).toEqual([{ code: 'router-turn-failed', session: 'session-r', minutes: 12, detail: expect.stringContaining('usage limit') }])
    const { problemText } = await import('../../src/superagent/host/health-reminders.ts')
    expect(problemText(m.h.health(m.clock.ms)[0]!)).toContain('模型额度')
    m.open()
    expect(m.h.health(m.clock.ms)).toEqual([])
    await m.h.stop()
  })
  it('names a working ticket with no change for an hour, and the state carries it', async () => {
    const m = await team(new Set(['session-r', 'session-a']))
    const ticket = m.open()
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-a')?.ticketId).toBe(ticket) })
    expect(m.h.health(m.clock.ms + (QUIET_MINUTES - 1) * 60_000)).toEqual([])
    expect(m.h.health(m.clock.ms + (QUIET_MINUTES + 5) * 60_000)).toEqual([expect.objectContaining({ code: 'ticket-quiet', ticketId: ticket, title: '做事' })])
    expect(m.h.state()).toHaveProperty('health')
    await m.h.stop()
  })
  it('without an explicit time it reads the host\'s clock, as the stamps it compares (#722)', async () => {
    // The fixture's clock sits in 2026-11; the real clock is days or years away. Neither the timer's call nor state() passes a time.
    const m = await team(new Set(['session-r', 'session-a']))
    const ticket = m.open()
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-a')?.ticketId).toBe(ticket) })
    expect(m.h.health()).toEqual([])
    expect(m.h.state().health).toEqual([])
    m.clock.ms += (QUIET_MINUTES + 5) * 60_000
    expect(m.h.health()).toEqual([expect.objectContaining({ code: 'ticket-quiet', ticketId: ticket, minutes: QUIET_MINUTES + 5 })])
    // The state gives each problem in the words its card uses, so the workbench shows them as they are (#1525).
    expect(m.h.state().health).toEqual([expect.objectContaining({ code: 'ticket-quiet', text: `工单「做事」已经 ${String(QUIET_MINUTES + 5)} 分钟没有动静` })])
    await m.h.stop()
  })
})

describe('#1330 orphaned running ticket', () => {
  async function orphan() {
    const m = await team(new Set(['session-r', 'session-a']))
    const ticketId = m.open()
    await vi.waitFor(() => expect(m.h.executor.bindingOf('session-a')?.ticketId).toBe(ticketId))
    const assignment = m.h.store.tickets.get(ticketId)!.assignments.at(-1)!
    expect(assignment.state).toBe('running')
    m.tick()
    expect(m.h.decisionCards().some(card => card.orphanStop?.ticketId === ticketId)).toBe(false)
    m.h.executor.dropBinding(assignment.id)
    return { ...m, ticketId, assignment }
  }

  it('raises one owner decision and records the exact reason through the stop path', async () => {
    const m = await orphan()
    try {
      expect(m.h.health()).toContainEqual(expect.objectContaining({ code: 'ticket-orphaned', ticketId: m.ticketId }))
      // Review of #1575, B1: the team page says what the owner's card says, by the ticket's title.
      expect(m.h.state().health).toContainEqual(expect.objectContaining({ code: 'ticket-orphaned', text: '工单「做事」没有持票席：最近一次派单还在进行，却没有成员在做' }))
      m.tick()
      const card = m.h.decisionCards().find(c => c.orphanStop?.ticketId === m.ticketId)!
      expect(card).toMatchObject({ level: 'P0', options: ['结掉', '保留'], orphanStop: { assignmentId: m.assignment.id } })
      expect(m.h.decide(card.id, 'approve')).toMatchObject({ ok: false, code: 'needs-choice' })
      m.clock.ms += 2 * 3_600_000
      m.tick()
      expect(m.h.decisionCards().filter(c => c.orphanStop?.ticketId === m.ticketId).map(c => c.id)).toEqual([card.id])
      const reason = '  属主确认已无需继续\n保留原文  '
      const proxy = { name: 'owner delegate' }
      expect(m.h.decide(card.id, 'choose', '结掉', reason, undefined, false, undefined, proxy)).toMatchObject({ ok: true, stopped: true })
      expect(m.h.store.tickets.get(m.ticketId)).toMatchObject({ ended: { by: 'human', outcome: 'stopped', reason }, assignments: [{ state: 'ended' }] })
      expect(m.h.decide(card.id, 'choose', '结掉')).toMatchObject({ ok: true, stopped: true, replayed: true })
      m.tick()
      expect(m.h.health().some(p => p.ticketId === m.ticketId)).toBe(false)
      const reopened = new DecisionBook(join(m.home, 'superagent', 'decisions.json'))
      expect(reopened.orphanStopCards()).toContainEqual(expect.objectContaining({ id: card.id, decided: expect.objectContaining({ by: 'delegate', delegate: 'owner delegate', orphanStopReason: reason }) }))
    } finally { await m.h.stop() }
  })

  it('a code with no words of its own names itself and its ticket, and judges nothing (review of #1575, B1)', async () => {
    const { problemText } = await import('../../src/superagent/host/health-reminders.ts')
    expect(problemText({ code: 'ticket-unnamed', ticketId: 't-0123abcd', title: '做事' })).toBe('问题 ticket-unnamed（工单「做事」）')
    expect(problemText({ code: 'ticket-unnamed', ticketId: 't-0123abcd' })).toBe('问题 ticket-unnamed（工单「t-0123abcd」）')
  })

  it('keeps the ticket and never renews its card after choosing 保留', async () => {
    const m = await orphan()
    try {
      m.tick()
      const card = m.h.decisionCards().find(c => c.orphanStop?.ticketId === m.ticketId)!
      expect(m.h.decide(card.id, 'choose', '保留')).toMatchObject({ ok: true, stopped: false })
      m.clock.ms += 31 * 24 * 3_600_000
      m.tick()
      expect(m.h.decisionCards().some(c => c.orphanStop?.ticketId === m.ticketId)).toBe(false)
      expect(m.h.store.tickets.get(m.ticketId)?.ended).toBeUndefined()
      // Review of #1575, round two: with no card left to choose on, the row still says only what holds.
      expect(m.h.state().health).toContainEqual(expect.objectContaining({ code: 'ticket-orphaned', text: '工单「做事」没有持票席：最近一次派单还在进行，却没有成员在做' }))
    } finally { await m.h.stop() }
  })

  it('refuses an old card after its assignment gets a holder', async () => {
    const m = await orphan()
    try {
      m.tick()
      const card = m.h.decisionCards().find(c => c.orphanStop?.ticketId === m.ticketId)!
      m.h.executor.rebindRunning(m.h.store.tickets.get(m.ticketId)!, m.assignment, 'session-a', 'parked')
      expect(m.h.decide(card.id, 'choose', '结掉')).toMatchObject({ ok: false })
      m.tick()
      expect(m.h.decisionCards().some(c => c.id === card.id)).toBe(false)
      expect(m.h.store.tickets.get(m.ticketId)?.ended).toBeUndefined()
    } finally { await m.h.stop() }
  })
})

describe('queued tickets (field report 2026-11-19: eleven queued for days beside idle members, health empty)', () => {
  const later = (m: { clock: { ms: number } }, minutes: number): number => m.clock.ms + minutes * 60_000

  it('names tickets queued past the quiet time behind busy members, as one problem with the count and the oldest', async () => {
    const m = await team(new Set(['session-r', 'session-a']))
    const first = m.open()
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-a')?.ticketId).toBe(first) })
    const second = m.open()
    m.clock.ms += 60_000
    const third = m.open()
    expect(m.h.executor.queued().map(q => [q.ticketId, q.reason])).toEqual([[second, 'all-busy'], [third, 'all-busy']])
    expect(m.h.health(later(m, QUIET_MINUTES - 2)).filter(p => p.code === 'tickets-queued')).toEqual([])
    const [queued] = m.h.health(later(m, QUIET_MINUTES + 1)).filter(p => p.code === 'tickets-queued')
    expect(queued).toEqual({ code: 'tickets-queued', reason: 'all-busy', count: 2, ticketId: second, title: '做事', minutes: QUIET_MINUTES + 2 })
    await m.h.stop()
  })

  it('says which member a ticket is kept for, busy or gone, and which repository nobody works in', async () => {
    const m = await team(new Set(['session-r', 'session-a']))
    const first = m.open()
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-a')?.ticketId).toBe(first) })
    const busy = m.open(), gone = m.open(), repo = m.open()
    m.h.executor.setMember(busy, 'session-a')
    m.h.executor.setMember(gone, 'session-gone')
    m.h.executor.setRepo(repo, 'acme/widgets')
    expect(Object.fromEntries(m.h.executor.queued().map(q => [q.ticketId, [q.reason, q.member ?? q.repo]]))).toEqual({
      [busy]: ['member-busy', 'session-a'], [gone]: ['member-absent', 'session-gone'], [repo]: ['no-repo-member', 'acme/widgets'],
    })
    const problems = m.h.health(later(m, QUIET_MINUTES + 1)).filter(p => p.code === 'tickets-queued')
    expect(problems.map(p => [p.reason, p.session ?? p.repo, p.count])).toEqual([['member-busy', 'session-a', 1], ['member-absent', 'session-gone', 1], ['no-repo-member', 'acme/widgets', 1]])
    const { problemKey, problemText } = await import('../../src/superagent/host/health-reminders.ts')
    expect(problems.map(problemKey)).toEqual(['tickets-queued:member-busy:session-a', 'tickets-queued:member-absent:session-gone', 'tickets-queued:no-repo-member:acme/widgets'])
    expect(problemText(problems[0]!)).toContain('superagent_assign')
    expect(problemText(problems[2]!)).toContain('acme/widgets')
    await m.h.stop()
  })

  it('shows the router, observers and the state what a queued ticket waits for; a pending ticket can be reassigned to anyone', async () => {
    const m = await team(new Set(['session-r', 'session-a']))
    const first = m.open()
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-a')?.ticketId).toBe(first) })
    const second = m.open()
    m.h.executor.setMember(second, 'session-a')
    expect(m.h.queueOf(second)).toEqual({ reason: 'member-busy', member: 'session-a', since: expect.any(String), priority: 'normal' })
    expect(m.h.queueOf(first)).toBeUndefined()
    expect((m.h.state().executor as { queued: unknown[] }).queued).toEqual([expect.objectContaining({ ticketId: second, reason: 'member-busy', member: 'session-a', since: expect.any(String) })])
    const { registerSuperagentTools } = await import('../../src/superagent/host/tools.ts')
    const registered = new Map<string, { description: string; execute(a: unknown, e: unknown): Promise<Record<string, any>> }>()
    registerSuperagentTools({ tools: { register: (tool: { name: string }) => { registered.set(tool.name, tool as never) } } } as never, id => (m.h.roleOf(id) !== undefined ? m.h : undefined))
    const asRouter = { agent: { id: 'session-r' }, signal: new AbortController().signal }
    const one = await registered.get('superagent_read')!.execute({ kind: 'ticket', ticket_id: second }, asRouter)
    expect(one.queue).toEqual({ reason: 'member-busy', member: 'session-a', since: expect.any(String), priority: 'normal' })
    const all = await registered.get('superagent_read')!.execute({ kind: 'tickets' }, asRouter)
    expect(all.tickets.find((t: { id: string }) => t.id === second).queue).toMatchObject({ reason: 'member-busy' })
    expect(all.tickets.find((t: { id: string }) => t.id === first).queue).toBeNull()
    // The tool says what the host does: a ticket not started yet moves at any time.
    expect(registered.get('superagent_assign')!.description).toContain('has not started yet')
    expect(m.h.assignTicket(second, 'session-a')).toMatchObject({ ok: true })
    await m.h.stop()
  })
})

describe('queued tickets beside a free member (#744 review R1)', () => {
  it('#1525: a ticket the team keeps offering to a member counts as that member\'s work until the ticket ends', async () => {
    const m = await team(new Set(['session-r', 'session-a']), () => true, (id, text) => !(id === 'session-a' && text.startsWith('[superagent assignment]')))
    const ticket = m.open()
    const workOf = (): number | undefined => m.h.localMemberResetWorkloads('').find(r => r.sessionId === 'session-a')?.openTickets
    await vi.waitFor(() => {
      expect(m.h.executor.list()).toEqual([])
      expect(m.h.executor.queued()).toEqual([expect.objectContaining({ ticketId: ticket, reason: 'delivery-refused', member: 'session-a' })])
    })
    expect(workOf()).toBe(1)
    m.h.stopTicket(ticket, 'test stop')
    expect(workOf()).toBe(0)
    await m.h.stop()
  })
  it('#1525: a ticket the router hands to another member, here a busy one, no longer counts for the member that refused it (review of #1569, N1)', async () => {
    const three = { canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-a', 'session-b'], remote: [] } : undefined }
    const m = await team(new Set(['session-r', 'session-a', 'session-b']), () => true, (id, text) => !(id === 'session-a' && text.startsWith('[superagent assignment]')), id => id, three)
    const workOf = (id: string): number | undefined => m.h.localMemberResetWorkloads('').find(r => r.sessionId === id)?.openTickets
    const first = m.open()
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-b')?.ticketId).toBe(first) })
    const second = m.open()
    await vi.waitFor(() => { expect(m.h.executor.queued()).toEqual([expect.objectContaining({ ticketId: second, reason: 'delivery-refused', member: 'session-a' })]) })
    expect(workOf('session-a')).toBe(1)
    // The team now keeps it for B alone, who is busy with the first: A no longer holds it.
    expect(m.h.assignTicket(second, 'session-b')).toMatchObject({ ok: true })
    await vi.waitFor(() => { expect(m.h.executor.queued()).toEqual([expect.objectContaining({ ticketId: second, reason: 'member-busy', member: 'session-b' })]) })
    expect(workOf('session-a')).toBe(0)
    expect(workOf('session-b')).toBe(2)
    await m.h.stop()
  })
  it('names a ticket whose delivery to a free member keeps being refused, with the member', async () => {
    let attempts = 0
    const m = await team(new Set(['session-r', 'session-a']), () => true, (id, text) => { if (id === 'session-a' && text.startsWith('[superagent assignment]')) { attempts++; return false } return true })
    const ticket = m.open()
    await vi.waitFor(() => { expect(attempts).toBeGreaterThan(0) })
    m.h.executor.launch()
    // A tentative hold exists while the answer is in flight; assert the unchanged refusal postcondition after it settles.
    await vi.waitFor(() => {
      expect(attempts).toBeGreaterThan(1)
      expect(m.h.executor.list()).toEqual([])
      expect(m.h.executor.queued()).toEqual([expect.objectContaining({ ticketId: ticket, reason: 'delivery-refused', member: 'session-a', refusedAt: expect.any(String) })])
    })
    m.clock.ms += (QUIET_MINUTES + 5) * 60_000
    expect(m.h.health().filter(p => p.code === 'tickets-queued')).toEqual([expect.objectContaining({ reason: 'delivery-refused', session: 'session-a', count: 1, ticketId: ticket })])
    expect(m.h.queueOf(ticket)).toMatchObject({ reason: 'delivery-refused', member: 'session-a' })
    const { problemText } = await import('../../src/superagent/host/health-reminders.ts')
    expect(problemText(m.h.health().find(p => p.code === 'tickets-queued')!)).toContain('被拒绝')
    await m.h.stop()
  })

  it('names a launch that has not happened within the quiet time as stalled, and stays quiet before it', async () => {
    const { queuedProblems, queueReason } = await import('../../src/superagent/host/index.ts')
    const t0 = Date.parse('2026-11-19T00:00:00Z')
    const q = [{ ticketId: 't1', assignmentId: 'a1', reason: 'launching' as const }, { ticketId: 't2', assignmentId: 'a2', reason: 'paused' as const }]
    const since = (): string => new Date(t0).toISOString()
    expect(queuedProblems(q, since, id => id, t0 + (QUIET_MINUTES - 1) * 60_000)).toEqual([])
    expect(queuedProblems(q, since, id => id, t0 + (QUIET_MINUTES + 1) * 60_000)).toEqual([{ code: 'tickets-queued', reason: 'launch-stalled', count: 1, ticketId: 't1', title: 't1', minutes: QUIET_MINUTES + 1 }])
    expect(queueReason('launching', 5)).toBe('launching')
    expect(queueReason('launching', QUIET_MINUTES)).toBe('launch-stalled')
    const { problemText } = await import('../../src/superagent/host/health-reminders.ts')
    expect(problemText({ code: 'tickets-queued', reason: 'launch-stalled', count: 1, minutes: 61, title: 't1' })).toContain('原因不明')
  })

  it('a paused team reports its queue as paused, not as a stall', async () => {
    const m = await team(new Set(['session-r', 'session-a']))
    const first = m.open()
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-a')?.ticketId).toBe(first) })
    const second = m.open()
    expect(m.h.saveSettings({ paused: true }, () => true)).toMatchObject({ ok: true })
    expect(m.h.executor.queued()).toEqual([expect.objectContaining({ ticketId: second, reason: 'paused' })])
    expect(m.h.health(m.clock.ms + (QUIET_MINUTES + 5) * 60_000).filter(p => p.code === 'tickets-queued')).toEqual([])
    await m.h.stop()
  })
})
