// @vitest-environment node
/**
 * #1270: a Thread several tickets subscribe to. A person's new message goes to the open ones, or to the one its first line
 * names; an ended ticket is resumed only when nothing else can take it, and then says why on itself.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { namedTicket, skippedTickets } from '../../src/superagent/host/thread-routing.ts'
import { memberActor } from '../../src/superagent/host/policy.ts'

async function makeTeam() {
  const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
  const { routeItem } = await import('../../src/superagent/host/tools.ts')
  const home = mkdtempSync(join(tmpdir(), 'sa-1270-'))
  const workspace = mkdtempSync(join(tmpdir(), 'sa-1270-ws-'))
  const local = ['session-r', 'session-m1', 'session-m2', 'session-m3']
  let msgSeq = 0
  const h = new SuperagentHost({
    canvasTeam: (name: string) => name === 'team' ? { local, remote: [] } : undefined,
    home,
    logger: { info: () => {}, warn: () => {} },
    deliverToSession: () => ({ ok: true, messageId: `host-msg-${String(++msgSeq)}` }),
    interval: () => () => {},
    memberTurn: () => ({ quiet: true, text: '' }),
    sessionName: (id: string) => id,
    presetOf: () => undefined,
    workspaceOf: () => workspace,
  } as never)
  expect(h.saveSettings({ canvas: 'team', router: 'session-r' }, () => true, () => undefined)).toMatchObject({ ok: true })
  h.start()
  const ticket = (id: string) => h.store.tickets.get(id)!
  const open = (title: string): { id: string; thread: string; trigger: string } => {
    const filed = h.request(title) as { triggerId: string; thread: string }
    h.pass()
    const res = routeItem(h, { trigger_id: filed.triggerId, kind: 'accept', title, scope: 's', reason: 'r' } as never) as { ok?: boolean; ticket_id: string }
    expect(res.ok).toBe(true)
    return { id: res.ticket_id, thread: filed.thread, trigger: filed.triggerId }
  }
  const holder = async (id: string): Promise<string> => {
    let member: string | undefined
    await vi.waitFor(() => { member = h.executor.list().find(b => b.ticketId === id && b.card === undefined)?.member; expect(member).toBeDefined() })
    return member!
  }
  const end = async (id: string): Promise<void> => {
    expect(h.report(await holder(id), { state: 'ready', summary: 'done' }, id)).toMatchObject({ ok: true })
    await vi.waitFor(() => { expect(ticket(id).ended).toBeDefined() })
  }
  /** Two tickets on one Thread: B also subscribes the Thread A was filed on. */
  const shared = () => {
    const a = open('ticket A')
    const b = open('ticket B')
    h.engine.attach(b.id, a.trigger)
    return { a: a.id, b: b.id, thread: a.thread }
  }
  const say = (text: string, thread: string): string => (h.request(text, thread) as { triggerId: string }).triggerId
  const got = (id: string, triggerId: string): boolean => ticket(id).inputs.some(i => i.kind === 'trigger' && i.triggerId === triggerId)
  const reopenNotes = (id: string): string[] => ticket(id).inputs.flatMap(i => i.kind === 'note' && i.text.includes('被重开') ? [i.text] : [])
  const subscribers = (thread: string): string[] => h.store.threads.where(t => t.ref.id === thread)[0]!.subscriptions
  return { h, routeItem, ticket, open, end, shared, say, got, reopenNotes, subscribers }
}

it.each([false, true])('#1424 accepts each request from a shared Eval with its own origin and mandate (reverse: %s)', async reverse => {
  const { h, routeItem, ticket } = await makeTeam()
  try {
    const primary = { source: 'workbench', id: 'shared-thread' }
    const requests = [
      { id: 'request-a', actor: { source: 'workbench', id: 'owner' }, human: true, scope: 'scope A', thread: 'detail-a', member: 'session-m1' },
      { id: 'request-b', actor: { source: 'workbench', id: memberActor('session-m2') }, human: false, scope: 'scope B', thread: 'detail-b', member: 'session-m2' },
    ]
    for (const [index, request] of requests.entries()) {
      h.engine.receive({ id: request.id, source: 'workbench', actor: request.actor, human: request.human, addressed: 'direct',
        threads: [primary, { source: 'workbench', id: request.thread }], text: request.scope, meta: {},
        at: new Date(Date.UTC(2026, 11, 15, 0, 0, index)).toISOString() })
    }
    h.pass()
    expect(h.engine.candidate('request-a')?.triggers.map(trigger => trigger.id)).toEqual(['request-a', 'request-b'])
    const ordered = reverse ? requests.toReversed() : requests
    const results = ordered.map(request => routeItem(h, { trigger_id: request.id, kind: 'accept',
      title: request.scope, scope: request.scope, reason: 'owner request', member: request.member }))
    expect(new Set(results.map(result => result.ticket_id)).size).toBe(2)
    for (const [index, request] of ordered.entries()) {
      const result = results[index]!
      expect(result).toMatchObject({ ok: true, trigger_id: request.id, decision: 'accept' })
      const opened = ticket(result.ticket_id as string)
      const decision = h.store.decisions.byThread('workbench:shared-thread').find(row => row.id === result.decision_id)
      expect(opened.origin).toEqual({ triggerId: request.id, triggerIds: [request.id] })
      expect(opened.mandate).toMatchObject({ actor: request.actor, scope: request.scope })
      expect(decision).toMatchObject({ threadKey: 'workbench:shared-thread', triggerIds: [request.id], ticketId: opened.id, mandate: opened.mandate })
      expect(h.store.threads.get('workbench:' + request.thread)?.subscriptions).toEqual([opened.id])
    }
  } finally { await h.stop() }
})

describe('#1270 a Thread several tickets share', () => {
  it('ended A and open B: a new message reaches B, A stays ended and stays subscribed', async () => {
    const m = await makeTeam()
    try {
      const { a, b, thread } = m.shared()
      const before = m.subscribers(thread)
      await m.end(a)
      const assignments = m.ticket(a).assignments.length
      const trigger = m.say('one more thing', thread)
      expect(m.got(b, trigger)).toBe(true)
      expect(m.got(a, trigger)).toBe(false)
      expect(m.ticket(a).ended).toBeDefined()
      expect(m.ticket(a).assignments.length).toBe(assignments)
      expect(m.reopenNotes(a)).toEqual([])
      expect(m.subscribers(thread)).toEqual(before)
    } finally { await m.h.stop() }
  })

  it('only ended A: it resumes by the existing rule and says why on itself', async () => {
    const m = await makeTeam()
    try {
      const a = m.open('ticket A')
      await m.end(a.id)
      const trigger = m.say('please look again', a.thread)
      expect(m.ticket(a.id).ended).toBeUndefined()
      expect(m.got(a.id, trigger)).toBe(true)
      expect(m.reopenNotes(a.id)).toHaveLength(1)
      expect(m.reopenNotes(a.id)[0]).toContain(trigger)
      expect(m.reopenNotes(a.id)[0]).toContain('这条线程上的消息由本单接')
    } finally { await m.h.stop() }
  })

  it('both ended: the existing rule resumes them, and each says the Thread is shared', async () => {
    const m = await makeTeam()
    try {
      const { a, b, thread } = m.shared()
      await m.end(a)
      await m.end(b)
      m.say('anything new', thread)
      for (const id of [a, b]) {
        expect(m.ticket(id).ended).toBeUndefined()
        expect(m.reopenNotes(id)[0]).toContain('同时订阅 2 张单')
      }
    } finally { await m.h.stop() }
  })

  it('a reply whose first line names open B never lands on A, ended or open', async () => {
    const m = await makeTeam()
    try {
      const { a, b, thread } = m.shared()
      const whileOpen = m.say(`${b.slice(0, 8)}: for this one only`, thread)
      expect(m.got(b, whileOpen)).toBe(true)
      expect(m.got(a, whileOpen)).toBe(false)
      await m.end(a)
      const afterEnd = m.say(`关于工单 ${b}\n补充一点`, thread)
      expect(m.got(b, afterEnd)).toBe(true)
      expect(m.got(a, afterEnd)).toBe(false)
      expect(m.ticket(a).ended).toBeDefined()
    } finally { await m.h.stop() }
  })

  it('a reply naming ended A resumes A alone and records that it was named', async () => {
    const m = await makeTeam()
    try {
      const { a, b, thread } = m.shared()
      await m.end(a)
      const trigger = m.say(`${a.slice(0, 12)} 还差一项`, thread)
      expect(m.ticket(a).ended).toBeUndefined()
      expect(m.got(a, trigger)).toBe(true)
      expect(m.got(b, trigger)).toBe(false)
      expect(m.reopenNotes(a)[0]).toContain('首行点名本单')
    } finally { await m.h.stop() }
  })

  it('leaves messages that are not a person’s, and Threads that carry one ticket, as they were', async () => {
    const m = await makeTeam()
    try {
      const { a, b, thread } = m.shared()
      const fromCli = (m.h.request(`${b} status`, thread, 'cli') as { triggerId: string }).triggerId
      expect(m.got(a, fromCli)).toBe(true)
      expect(m.got(b, fromCli)).toBe(true)
      expect(skippedTickets({ human: false, threads: [{ source: 'workbench', id: thread }], text: b }, m.h.store).size).toBe(0)
      const both = m.say('for everyone', thread)
      expect(m.got(a, both)).toBe(true)
      expect(m.got(b, both)).toBe(true)
    } finally { await m.h.stop() }
  })

  it('names a ticket only on the first line, by at least eight characters of its id, and only one', () => {
    const one = { id: 'aaaaaaaa11111111aaaaaaaa11111111' } as never
    const two = { id: 'bbbbbbbb22222222bbbbbbbb22222222' } as never
    expect(namedTicket('aaaaaaaa please', [one, two])).toBe(one)
    expect(namedTicket('\n\n单号 AAAAAAAA1111：继续', [one, two])).toBe(one)
    expect(namedTicket('aaaaaaa is too short', [one, two])).toBeUndefined()
    expect(namedTicket('hello\naaaaaaaa', [one, two])).toBeUndefined()
    expect(namedTicket('aaaaaaaa and bbbbbbbb', [one, two])).toBeUndefined()
    expect(namedTicket('xaaaaaaaa11111111z', [one, two])).toBeUndefined()
    expect(namedTicket('cccccccc', [one, two])).toBeUndefined()
  })
})
