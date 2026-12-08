// @vitest-environment node
/**
 * #1252: a workbench reply handed to its session is never queued again. The real host answers `{ ok, messageId }`, not
 * `true`; reading that as a refusal queued one more copy of the same reply on every pass.
 */
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { FollowupDelivery } from '../../src/followup-delivery.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { registerSuperagentTools, routeItem } from '../../src/superagent/host/tools.ts'
import { mkdtempSync } from '../temp-dirs.ts'

const REMOTE = { ref: 'far/abcd1234@0badf00d', key: 'remote-key', url: 'https://member-host.example' }
type Handed = { to: string; text: string; options?: { oncePending?: boolean } }

function makeTeam(opts: { answer?: (text: string) => boolean | { ok: boolean; messageId?: string }; signedPost?: (url: string, path: string, body: unknown) => Promise<Record<string, unknown>> } = {}) {
  const handed: Handed[] = []
  const answer = opts.answer ?? ((_text: string) => ({ ok: true, messageId: `m-${String(handed.length)}` }))
  const presets: Record<string, string> = { 'session-r': 'superagent-router', 'session-a': 'superagent-member', 'session-b': 'superagent-member' }
  const h = new SuperagentHost({
    canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-a', 'session-b'], remote: [REMOTE] } : undefined,
    home: mkdtempSync(join(tmpdir(), 'sa-reply-once-')),
    logger: { info: () => {}, warn: () => {} },
    deliverToSession: (to: string, text: string, _meta?: unknown, options?: { oncePending?: boolean }) => { handed.push({ to, text, ...(options !== undefined ? { options } : {}) }); return answer(text) },
    sessionLoaded: () => true,
    bootSettled: () => true,
    interval: () => () => {},
    memberTurn: () => ({ quiet: true, text: '' }),
    sessionName: (id: string) => id,
    presetOf: (id: string) => presets[id],
    ...(opts.signedPost !== undefined ? { signedPost: opts.signedPost } : {}),
  } as never)
  expect(h.saveSettings({ canvas: 'team', router: 'session-r' }, () => true, id => presets[id])).toMatchObject({ ok: true })
  h.start()
  const registered = new Map<string, { execute(args: unknown, exec: unknown): Promise<Record<string, any>> }>()
  registerSuperagentTools({ tools: { register: (tool: { name: string }) => { registered.set(tool.name, tool as never) } } } as never, id => h.roleOf(id) !== undefined ? h : undefined)
  const call = (name: string, as: string, args: Record<string, unknown>) => registered.get(name)!.execute(args, { agent: { id: as }, signal: new AbortController().signal })
  const replies = () => handed.filter(row => row.text.startsWith('[superagent reply]'))
  const passes = async (count = 5) => { for (let i = 0; i < count; i++) { h.pass(); for (let k = 0; k < 20; k++) await Promise.resolve() } }
  /** A ticket the proposer asked for, finished by `session-b` and answered by the router. */
  const answered = async (proposer: 'local' | 'remote') => {
    const filed = proposer === 'local'
      ? await call('a2a_ticket_request', 'session-a', { text: '请核查依赖版本' })
      : h.remoteEvent('ticket-request', REMOTE.ref.replace(/@[0-9a-f]{8}$/, ''), REMOTE.key, { text: '远端成员的请求' }) as Record<string, any>
    h.pass()
    const accepted = routeItem(h, { trigger_id: filed.trigger_id, kind: 'accept', title: '核查', scope: 's', reason: 'r', member: 'session-b' } as never) as { ticket_id: string }
    await vi.waitFor(() => { expect(h.executor.list().some(b => b.ticketId === accepted.ticket_id && b.member === 'session-b')).toBe(true) })
    expect(h.report('session-b', { state: 'ready', summary: '完成' }, accepted.ticket_id)).toMatchObject({ ok: true })
    const reply = await call('superagent_reply', 'session-r', { purpose: 'result', ticket_id: accepted.ticket_id, text: '核查完毕。' })
    return { replyId: reply.reply.id as string, ticketId: accepted.ticket_id }
  }
  const status = (id: string) => h.store.messages.get(id)?.status
  return { h, handed, replies, passes, answered, status }
}

describe('#1252: a reply is handed over once', () => {
  it('takes the real host\'s { ok, messageId } answer as delivered', async () => {
    const m = makeTeam()
    try {
      const { replyId } = await m.answered('local')
      await m.passes()
      expect(m.replies()).toHaveLength(1)
      expect(m.replies()[0]!.options).toEqual({ oncePending: true })
      expect(m.status(replyId)).toBe('sent')
    } finally { await m.h.stop() }
  })

  it('keeps a refused reply pending and sends it once when it is taken', async () => {
    let accept = false
    const m = makeTeam({ answer: text => accept || !text.startsWith('[superagent reply]') ? { ok: true, messageId: 'm' } : { ok: false } })
    try {
      const { replyId } = await m.answered('local')
      expect(m.status(replyId)).toBe('pending')
      accept = true
      const before = m.replies().length
      await m.passes()
      expect(m.replies()).toHaveLength(before + 1)
      expect(m.status(replyId)).toBe('sent')
    } finally { await m.h.stop() }
  })

  it.each(['local', 'remote'] as const)('does not hand a %s reply over again when recording it as sent fails', async proposer => {
    const posts: unknown[] = []
    const m = makeTeam({ signedPost: async (_url, _path, body) => { if ((body as { op?: string }).op === 'reply') posts.push(body); return { ok: true } } })
    const handOvers = () => proposer === 'local' ? m.replies().length : posts.length
    // Every write that would mark a workbench reply as sent fails.
    const save = m.h.store.messages.save.bind(m.h.store.messages)
    const spy = vi.spyOn(m.h.store.messages, 'save').mockImplementation(row => {
      if (row.status === 'sent' && row.message.channel.source === 'workbench') throw new Error('disk')
      return save(row)
    })
    try {
      const { replyId } = await m.answered(proposer)
      await m.passes()
      expect(handOvers()).toBe(1)
      expect(m.status(replyId)).toBe('pending')
      spy.mockRestore()
      await m.passes()
      expect(handOvers()).toBe(1)
      expect(m.status(replyId)).toBe('sent')
    } finally { spy.mockRestore(); await m.h.stop() }
  })

  it('asks for one waiting copy of a reply a team host sends, and not of an assignment', async () => {
    const seen: Array<unknown[]> = []
    const host = new SuperagentHost({
      home: mkdtempSync(join(tmpdir(), 'sa-reply-once-member-')),
      logger: { info: () => {}, warn: () => {} },
      deliverToSession: (...args: unknown[]) => { seen.push(args); return { ok: true, messageId: 'm' } },
      localSessionOf: () => 'session-s',
      presetOf: () => 'superagent-member',
      interval: () => () => {},
    } as never)
    const internal = host as unknown as { settingsValue: Record<string, unknown> }
    internal.settingsValue = { ...internal.settingsValue, serves: { url: 'https://team-host.example', key: 'team-key', members: ['session-s'] } }
    try {
      expect(host.assignedWork('reply', 'far/abcd1234', 'team-key', 'text')).toEqual({ ok: true })
      expect(host.assignedWork('input', 'far/abcd1234', 'team-key', 'text')).toEqual({ ok: true })
      expect(seen[0]![3]).toEqual({ oncePending: true })
      expect(seen[1]).toHaveLength(3)
    } finally { await host.stop() }
  })
})

describe('#1252: the follow-up queue holds a repeatable text at most once', () => {
  /** An agent whose queue behaves as the host's: nothing is taken until `claim`, and a second pending id is refused. */
  const queueing = () => {
    const nextTurn: Array<{ id: string }> = []
    const agent = {
      id: 'session-a', session: { id: 'session-a', events: [] }, inbox: { nextTurn, nextStep: [] },
      followup: (message: { id: string }) => {
        if (nextTurn.some(row => row.id === message.id)) throw new Error(`message "${message.id}" is already pending`)
        nextTurn.push(message)
      },
    }
    return { agent: agent as never, nextTurn, claim: () => { nextTurn.length = 0 } }
  }
  const delivery = () => new FollowupDelivery({ ledger: {} as never, taint: () => {}, warn: () => {} })
  const send = (d: FollowupDelivery, agent: never, text: string, once: boolean) => {
    let id: string | undefined
    d.deliver(agent, text, 'dsh', undefined, undefined, undefined, true, mid => { id = mid }, once)
    return id!
  }

  it('keeps one waiting copy and answers with its id', () => {
    const q = queueing(), d = delivery()
    const first = send(d, q.agent, 'ticket ended', true)
    for (let i = 0; i < 5; i++) expect(send(d, q.agent, 'ticket ended', true)).toBe(first)
    expect(q.nextTurn).toHaveLength(1)
    // A different text is its own message.
    expect(send(d, q.agent, 'another reply', true)).not.toBe(first)
    expect(q.nextTurn).toHaveLength(2)
    // Once taken, the same text can be queued again.
    q.claim()
    expect(send(d, q.agent, 'ticket ended', true)).toBe(first)
    expect(q.nextTurn).toHaveLength(1)
  })

  it('still queues every other follow-up as a new message', () => {
    const q = queueing(), d = delivery()
    expect(send(d, q.agent, 'reminder', false)).not.toBe(send(d, q.agent, 'reminder', false))
    expect(q.nextTurn).toHaveLength(2)
  })
})
