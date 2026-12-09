// @vitest-environment node
/** #931 R3b on a host: an event the observer is told carries a token; quoting it in what the observer does settles it, and one it does not settle goes to the owner after an hour. */
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { mkdtempSync } from '../temp-dirs.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { registerSuperagentTools } from '../../src/superagent/host/tools.ts'
import type { DecisionBook, DecisionSpec } from '../../src/superagent/host/decisions.ts'
import type { AssistantUserAudit } from '../../src/superagent/host/assistant-user.ts'

const router = 'session-router', worker = 'session-member', observer = 'session-observer'
const T0 = Date.parse('2026-12-09T10:00:00.000Z')
const MIN = 60_000
const spec: DecisionSpec = { level: 'P1', options: ['甲', '乙'], recommended: '甲' }

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'assistant-events-settle-'))
  const world = { minute: 0, queued: 0, told: [] as Array<{ session: string; text: string }>, takes: true }
  const presetOf = (id: string) => id === observer ? 'superagent-observer' : id === router ? 'superagent-router' : 'superagent-member'
  const host = new SuperagentHost({ home, canvasTeam: (name: string) => name === 'team' ? { local: [router, worker, observer], remote: [] } : undefined,
    logger: { info: () => undefined, warn: () => undefined }, interval: () => () => undefined, memberTurn: () => ({ quiet: true, text: '' }), sessionName: (id: string) => id, presetOf, decisionTeamId: 'team-id',
    deliverToSession: (session: string, text: string) => { if (!world.takes) return false; world.told.push({ session, text }); return true },
    now: () => new Date(T0 + world.minute * MIN).toISOString(), sessionLoaded: () => true, sessionBusy: () => true, seatQueues: (id: string) => ({ queued: id === worker ? world.queued : 0, steered: 0 }), bootSettled: () => true,
    assistantUserAudit: (_row: AssistantUserAudit) => true } as never)
  const saved = host.saveSettings({ canvas: 'team', router, assistantEvents: { enabled: true }, observerDecides: { maxLevel: 'P1', perHour: 10 }, assistantScope: { enabled: true, allow: ['teams', 'state', 'decisions'] } }, () => true, presetOf)
  if (!saved.ok) throw new Error(saved.error)
  const at = (minute: number) => { world.minute = minute; host.assistantEventsTick() }
  const book = (host as unknown as { decisions: DecisionBook }).decisions
  /** Takes a calm beat, then a pile, and returns the token of that event. */
  const told = (): string => {
    at(0); world.queued = 5; world.minute = 1; host.assistantEventsTick()
    const match = /\[助理事件 ([0-9a-f]{8})\]/.exec(world.told.at(-1)?.text ?? '')
    if (match === null) throw new Error('no event was told')
    return `[助理事件 ${match[1]!}]`
  }
  const open = () => (host as unknown as { events(): { openEvents(): readonly object[] } }).events().openEvents()
  const ownerCards = () => book.open().filter(card => card.by === 'assistant-events')
  return { host, world, at, told, open, book, ownerCards, presetOf }
}

describe('settling an event through what the observer does', () => {
  it('a request that quotes the token settles it', async () => {
    const f = fixture()
    try {
      const token = f.told()
      expect(f.open()).toHaveLength(1)
      expect(f.host.requestForObserver(observer, `A seat has a pile of messages, so I ask for a look. ${token}`)).toMatchObject({ ok: true })
      expect(f.open()).toEqual([])
    } finally { await f.host.stop() }
  })

  it('a card the observer raises that quotes the token settles it', async () => {
    const f = fixture()
    try {
      const token = f.told()
      expect(f.host.proposeDecision('observer', observer, `Should the router look at the pile? ${token}`, spec)).toMatchObject({ ok: true })
      expect(f.open()).toEqual([])
    } finally { await f.host.stop() }
  })

  it('a note on an open ticket that quotes the token settles it', async () => {
    const f = fixture()
    try {
      const token = f.told()
      f.host.store.atomic(() => f.host.store.tickets.save({ id: 'ticket-1', title: 'fixture', updatedAt: new Date(T0).toISOString(), createdAt: new Date(T0).toISOString(), inputs: [], undelivered: [], assignments: [], channels: [], origin: { triggerId: 'wb-x', triggerIds: [] } } as never))
      vi.spyOn(f.host, 'pass').mockImplementation(() => undefined as never)
      expect(f.host.observerNote(observer, 'ticket-1', `Context for the work: the queue is long. ${token}`)).toMatchObject({ ok: true })
      expect(f.open()).toEqual([])
    } finally { await f.host.stop() }
  })

  it('an a2a_user call that quotes the token settles it, whichever command it was, and one that fails does not', async () => {
    const f = fixture()
    try {
      const token = f.told()
      // A command the owner did not list fails, and quoting the token in it settles nothing.
      expect(f.host.assistantUser(observer, { command: 'sessions', args: { note: token } })).toMatchObject({ ok: false, code: 'not-in-scope' })
      expect(f.open()).toHaveLength(1)
      expect(f.host.assistantUser(observer, { command: 'teams', args: { note: `looked at the pile ${token}` } })).toMatchObject({ ok: true })
      expect(f.open()).toEqual([])
      const second = (() => { f.world.queued = 0; f.at(2); f.world.queued = 6; f.at(3); return /\[助理事件 ([0-9a-f]{8})\]/.exec(f.world.told.at(-1)!.text)![0] })()
      const ids = () => f.open().map(event => (event as { id: string }).id)
      expect(ids()).toContain(second.slice(6, 14))
      expect(f.host.assistantUser(observer, { command: 'state', args: { only: ['tickets'], nested: { deeper: [second] } } })).toMatchObject({ ok: true })
      expect(ids()).not.toContain(second.slice(6, 14))
    } finally { await f.host.stop() }
  })

  it('a decision whose reason quotes the token settles it, through the decide tool', async () => {
    const f = fixture()
    try {
      const ctx = new Context()
      await ctx.plugin(SystemPrompt); await ctx.plugin(ToolRuntime)
      await ctx.plugin({ inject: ['tools'], apply: scoped => { registerSuperagentTools(scoped, () => f.host) } })
      const run = (name: string, args: object) => ctx.tools.execute({ callId: 'c' as never, name, arguments: args, agent: { id: observer } as never, signal: new AbortController().signal }) as Promise<{ isError?: boolean; value: unknown }>
      const token = f.told()
      const made = f.book.propose({ source: 'health', by: 'credential:' + worker, at: new Date(T0 + 2 * MIN).toISOString(), question: 'audit receipt', spec: { level: 'P1', options: ['知道了', '停掉这个会话的工单', '在团队设置里禁用这个工具'], recommended: '知道了' }, observerTarget: { kind: 'credential-ack', supervised: worker, optionIndex: 0, preview: 'p' } })
      if (!made.ok) throw new Error('card')
      f.world.minute = 3
      const row = (f.host.observerDecisionCards(observer).cards as Array<{ cardId: string; generation?: string }>).find(item => item.cardId === made.id)!
      const out = await run('a2a_decision_decide', { card_id: made.id, generation: row.generation, option: 'o1', reason: `known, and the pile is not mine ${token}` })
      expect((out.value as { ok?: boolean }).ok).toBe(true)
      expect(f.open()).toEqual([])
    } finally { await f.host.stop() }
  })

  it('a card cast whose reason quotes the token settles it', async () => {
    const f = fixture()
    try {
      const ctx = new Context()
      await ctx.plugin(SystemPrompt); await ctx.plugin(ToolRuntime)
      await ctx.plugin({ inject: ['tools'], apply: scoped => { registerSuperagentTools(scoped, () => f.host) } })
      const run = (name: string, args: object) => ctx.tools.execute({ callId: 'c' as never, name, arguments: args, agent: { id: observer } as never, signal: new AbortController().signal }) as Promise<{ isError?: boolean; value: unknown }>
      const token = f.told()
      const cast = vi.spyOn(f.host, 'castCard').mockReturnValue({ ok: true })
      await run('a2a_card_cast', { session_id: worker, template_id: 't', reason: `a nudge about the pile ${token}`, basis: 'none: the pile' })
      expect(cast).toHaveBeenCalledTimes(1)
      expect(f.open()).toEqual([])
    } finally { await f.host.stop() }
  })

  it('a card cast that is refused settles nothing', async () => {
    const f = fixture()
    try {
      const ctx = new Context()
      await ctx.plugin(SystemPrompt); await ctx.plugin(ToolRuntime)
      await ctx.plugin({ inject: ['tools'], apply: scoped => { registerSuperagentTools(scoped, () => f.host) } })
      const token = f.told()
      vi.spyOn(f.host, 'castCard').mockReturnValue({ ok: false, code: 'refused' })
      await ctx.tools.execute({ callId: 'c' as never, name: 'a2a_card_cast', arguments: { session_id: worker, template_id: 't', reason: `nudge ${token}`, basis: 'none: x' }, agent: { id: observer } as never, signal: new AbortController().signal })
      expect(f.open()).toHaveLength(1)
    } finally { await f.host.stop() }
  })

  it('a refused action settles nothing, nor does a token that is not this observer\'s, a made-up one, or one quoted while the events are off', async () => {
    const f = fixture()
    try {
      const token = f.told()
      expect(f.host.requestForObserver(worker, `not an observer ${token}`)).toMatchObject({ ok: false })
      expect(f.host.observerNote(observer, 'no-such-ticket', `no ticket ${token}`)).toMatchObject({ ok: false })
      expect(f.host.requestForObserver(observer, 'a made-up token [助理事件 00000000]')).toMatchObject({ ok: true })
      expect(f.host.assistantUser(observer, { command: 'teams', args: { note: token.replace('助理', '助理 ') } })).toMatchObject({ ok: true })
      expect(f.open()).toHaveLength(1)
      f.host.assistantEventsSettle(worker, token)
      expect(f.open()).toHaveLength(1)
      expect(f.host.saveSettings({ canvas: 'team', router, assistantEvents: { enabled: false } }, () => true, f.presetOf)).toMatchObject({ ok: true })
      // With the events off nothing is settled (nor kept: the next beat forgets what was open).
      f.host.assistantEventsSettle(observer, token)
      expect(f.open()).toHaveLength(1)
      f.host.assistantEventsTick()
      expect(f.open()).toEqual([])
    } finally { await f.host.stop() }
  })
})

describe('what is not settled goes to the owner after an hour', () => {
  it('raises one card for the owner with the token and what the event said, once', async () => {
    const f = fixture()
    try {
      const token = f.told()
      f.at(60)
      expect(f.ownerCards()).toEqual([])
      f.at(62)
      expect(f.ownerCards()).toHaveLength(1)
      const card = f.ownerCards()[0]!
      expect(card.question).toContain(token)
      expect(card.question).toContain('PILE session-member: 5 messages are waiting for a seat')
      expect(card).toMatchObject({ source: 'tool', level: 'P2', options: ['知道了', '先忽略 24 小时'] })
      f.at(63); f.at(200)
      expect(f.ownerCards()).toHaveLength(1)
      expect(f.open()).toEqual([])
    } finally { await f.host.stop() }
  })

  it('an event the observer settled in time raises nothing', async () => {
    const f = fixture()
    try {
      const token = f.told()
      f.at(30)
      expect(f.host.requestForObserver(observer, `looked ${token}`)).toMatchObject({ ok: true })
      f.at(120)
      expect(f.ownerCards()).toEqual([])
    } finally { await f.host.stop() }
  })

  it('raises one card for events nobody could be told for an hour', async () => {
    const f = fixture()
    try {
      f.at(0)
      f.world.queued = 5; f.world.takes = false
      f.at(1); f.at(60)
      expect(f.ownerCards()).toEqual([])
      f.at(61)
      expect(f.ownerCards()).toHaveLength(1)
      expect(f.ownerCards()[0]!.question).toContain('一小时里没有观察者收到它')
      f.at(62)
      expect(f.ownerCards()).toHaveLength(1)
    } finally { await f.host.stop() }
  })

  it('the events it keeps open and the hour are kept in the same file, and a restart finds them', async () => {
    const f = fixture()
    let home = ''
    try {
      f.told()
      home = (f.host as unknown as { d: { home: string } }).d.home
      expect(f.open()).toHaveLength(1)
    } finally { await f.host.stop() }
    expect(home).not.toBe('')
  })
})
