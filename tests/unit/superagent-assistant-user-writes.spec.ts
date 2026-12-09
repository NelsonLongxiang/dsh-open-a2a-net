// @vitest-environment node
/** #931 5c: the write commands of a2a_user on a host — decide, answer and request go through the observer's own doors, with the same gates. */
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import type { DecisionBook, DecisionSpec } from '../../src/superagent/host/decisions.ts'
import type { AssistantUserAudit } from '../../src/superagent/host/assistant-user.ts'

const router = 'session-router', worker = 'session-member', observer = 'session-observer'
const T0 = Date.parse('2026-12-09T10:00:00Z')
const spec: DecisionSpec = { level: 'P1', options: ['甲', '乙'], recommended: '甲' }

function fixture(perHour = 10) {
  const home = mkdtempSync(join(tmpdir(), 'assistant-user-writes-'))
  const clock = { now: T0 }
  const wake = vi.fn(() => true)
  const audits: AssistantUserAudit[] = []
  const presetOf = (id: string) => id === observer ? 'superagent-observer' : id === router ? 'superagent-router' : 'superagent-member'
  const host = new SuperagentHost({ home, canvasTeam: (name: string) => name === 'team' ? { local: [router, worker, observer], remote: [] } : undefined,
    logger: { info: () => undefined, warn: () => undefined }, deliverToSession: wake, interval: () => () => undefined, memberTurn: () => ({ quiet: true, text: '' }), sessionName: (id: string) => id,
    now: () => new Date(clock.now).toISOString(), presetOf, decisionTeamId: 'team-id', assistantUserAudit: (row: AssistantUserAudit) => { audits.push(row); return true } } as never)
  const saved = host.saveSettings({ canvas: 'team', router, observerDecides: { maxLevel: 'P1', perHour }, assistantScope: { enabled: true, allow: ['decide', 'answer', 'request'] } }, () => true, presetOf)
  if (!saved.ok) throw new Error(saved.error)
  clock.now++
  const book = (host as unknown as { decisions: DecisionBook }).decisions
  const cards = () => host.observerDecisionCards(observer).cards as Array<{ cardId: string; generation?: string; eligible: boolean; why?: string }>
  const credentialCard = (supervised: string) => {
    const made = book.propose({ source: 'health', by: 'credential:' + supervised, at: new Date(clock.now).toISOString(), question: 'audit receipt ' + supervised,
      spec: { level: 'P1', options: ['知道了', '停掉这个会话的工单', '在团队设置里禁用这个工具'], recommended: '知道了' }, observerTarget: { kind: 'credential-ack', supervised, optionIndex: 0, preview: 'redacted' } })
    if (!made.ok) throw new Error('fixture card failed')
    return made.id
  }
  const user = (who: string, args: object) => host.assistantUser(who, args)
  return { host, clock, wake, audits, book, cards, credentialCard, user }
}

describe('decide', () => {
  it('decides an eligible card through the observer\'s own gate, and the audit names the card', async () => {
    const f = fixture()
    try {
      const id = f.credentialCard(worker)
      const row = f.cards().find(item => item.cardId === id)!
      expect(row).toMatchObject({ eligible: true })
      const out = f.user(observer, { command: 'decide', args: { card_id: id, generation: row.generation, option: 'o1', reason: 'known and fine' } })
      expect(out).toMatchObject({ ok: true, command: 'decide', state: 'applied' })
      expect(f.audits.at(-1)).toMatchObject({ action: 'a2a_user.decide', target: id, caller: `a2a_user:team-id:${observer}` })
      expect(f.book.get(id)?.observerDecision).toMatchObject({ session: observer, state: 'applied' })
    } finally { await f.host.stop() }
  })

  it('is refused as the gate refuses: a stale generation, an option that is not offered, no reason, a card of its own, a card above its level', async () => {
    const f = fixture()
    try {
      const id = f.credentialCard(worker)
      const row = f.cards().find(item => item.cardId === id)!
      expect(f.user(observer, { command: 'decide', args: { card_id: id, generation: 'old-generation', option: 'o1', reason: 'r' } })).toMatchObject({ ok: false, code: 'stale' })
      expect(f.user(observer, { command: 'decide', args: { card_id: id, generation: row.generation, option: 'o9', reason: 'r' } })).toMatchObject({ ok: false, code: 'choice' })
      expect(f.user(observer, { command: 'decide', args: { card_id: id, generation: row.generation, option: 'o1', reason: ' ' } })).toMatchObject({ ok: false })
      const own = f.credentialCard(observer)
      const ownRow = f.cards().find(item => item.cardId === own)!
      expect(f.user(observer, { command: 'decide', args: { card_id: own, generation: ownRow.generation, option: 'o1', reason: 'r' } })).toMatchObject({ ok: false })
      expect(f.book.get(own)?.observerDecision).toBeUndefined()
      expect(f.book.get(id)?.observerDecision).toBeUndefined()
      const p0 = f.host.proposeDecision('router', router, 'a card above the level', { level: 'P0', options: ['甲', '乙'], recommended: '甲' }).id as string
      expect(f.user(observer, { command: 'decide', args: { card_id: p0, generation: 'g', option: 'o1', reason: 'r' } })).toMatchObject({ ok: false })
      expect(f.book.get(p0)?.observerDecision).toBeUndefined()
    } finally { await f.host.stop() }
  })

  it('shares the observer\'s hourly quota with the decide tool: a second decision in the hour is refused', async () => {
    const f = fixture(1)
    try {
      const a = f.credentialCard(worker), b = f.credentialCard(router)
      const [ra, rb] = [f.cards().find(item => item.cardId === a)!, f.cards().find(item => item.cardId === b)!]
      expect(f.user(observer, { command: 'decide', args: { card_id: a, generation: ra.generation, option: 'o1', reason: 'r' } })).toMatchObject({ ok: true })
      expect(f.host.observerOrApproverDecide(observer, b, rb.generation, 'o1', 'r')).toMatchObject({ ok: false })
      expect(f.user(observer, { command: 'decide', args: { card_id: b, generation: rb.generation, option: 'o1', reason: 'r' } })).toMatchObject({ ok: false })
    } finally { await f.host.stop() }
  })

  it('refuses a team message grant, which another design decides', async () => {
    const f = fixture()
    try {
      const id = f.credentialCard(worker)
      const row = f.cards().find(item => item.cardId === id)!
      vi.spyOn(f.host, 'isPeerChannelCard').mockReturnValue(true)
      expect(f.user(observer, { command: 'decide', args: { card_id: id, generation: row.generation, option: 'o1', reason: 'r' } })).toMatchObject({ ok: false, code: 'not-granted' })
      expect(f.book.get(id)?.observerDecision).toBeUndefined()
    } finally { await f.host.stop() }
  })

  it('is closed to everyone but the observer', async () => {
    const f = fixture()
    try {
      const id = f.credentialCard(worker)
      for (const who of [worker, router]) expect(f.user(who, { command: 'decide', args: { card_id: id, generation: 'g', option: 'o1', reason: 'r' } }), who).toMatchObject({ ok: false, code: 'not-observer' })
    } finally { await f.host.stop() }
  })
})

describe('answer', () => {
  const open = (f: ReturnType<typeof fixture>, ticketId = 'ticket-1') => {
    const question = 'a pending question'
    f.host.store.atomic(() => f.host.store.tickets.save({ id: ticketId, title: 'fixture', updatedAt: new Date(T0).toISOString(), createdAt: new Date(T0).toISOString(), attention: { id: 'q1', question }, inputs: [], undelivered: [], assignments: [], channels: [], origin: { triggerId: 'wb-x', triggerIds: [] } } as never))
    vi.spyOn(f.host.executor, 'memberOfTicket').mockReturnValue({ member: worker } as never)
    vi.spyOn(f.host, 'pass').mockImplementation(() => undefined as never)
    return question
  }

  it('with text only leaves a note on an open ticket, and refuses a ticket that is not open', async () => {
    const f = fixture()
    try {
      open(f)
      expect(f.user(observer, { command: 'answer', args: { ticket_id: 'ticket-1', text: 'a fact for the work' } })).toMatchObject({ ok: true, command: 'answer' })
      expect(f.host.store.tickets.get('ticket-1')!.inputs.at(-1)).toMatchObject({ kind: 'note', text: expect.stringContaining('a fact for the work') })
      expect(f.user(observer, { command: 'answer', args: { ticket_id: 'no-such-ticket', text: 'x' } })).toMatchObject({ ok: false, code: 'ticket' })
      expect(f.user(observer, { command: 'answer', args: { ticket_id: 'ticket-1', text: 'y'.repeat(4001) } })).toMatchObject({ ok: false, code: 'text' })
      expect(f.user(worker, { command: 'answer', args: { ticket_id: 'ticket-1', text: 'x' } })).toMatchObject({ ok: false, code: 'not-observer' })
    } finally { await f.host.stop() }
  })

  it('with an option decides the ticket\'s own question card through the gate, and the note path is never used for it', async () => {
    const f = fixture()
    try {
      const question = open(f)
      f.book.forTicket({ ticketId: 'ticket-1', question, questionVersion: 'q1', by: worker, at: new Date(f.clock.now).toISOString(), spec })
      const row = f.cards().find(item => item.eligible)!
      const inputsBefore = f.host.store.tickets.get('ticket-1')!.inputs.length
      const out = f.user(observer, { command: 'answer', args: { ticket_id: 'ticket-1', card_id: row.cardId, generation: row.generation, option: 'o1', text: 'the first option fits' } })
      expect(out).toMatchObject({ ok: true, command: 'answer', state: 'applied' })
      const ticket = f.host.store.tickets.get('ticket-1')!
      expect(ticket.attention).toBeUndefined()
      expect(ticket.inputs).toHaveLength(inputsBefore + 1)
      expect(ticket.inputs.at(-1)).toMatchObject({ kind: 'note', observerDecision: { human: false, cardId: row.cardId, option: 0, session: observer } })
    } finally { await f.host.stop() }
  })

  it('with an option refuses the question card of another ticket, though it is the observer\'s to decide', async () => {
    const f = fixture()
    try {
      const question = open(f, 'ticket-1')
      open(f, 'ticket-2')
      f.book.forTicket({ ticketId: 'ticket-2', question, questionVersion: 'q1', by: worker, at: new Date(f.clock.now).toISOString(), spec })
      const row = f.cards().find(item => item.eligible)!
      expect(f.user(observer, { command: 'answer', args: { ticket_id: 'ticket-1', card_id: row.cardId, generation: row.generation, option: 'o1', text: 'x' } })).toMatchObject({ ok: false, code: 'not-this-ticket' })
      expect(f.host.store.tickets.get('ticket-2')!.attention).toBeDefined()
      expect(f.user(observer, { command: 'answer', args: { ticket_id: 'ticket-2', card_id: row.cardId, generation: row.generation, option: 'o1', text: 'x' } })).toMatchObject({ ok: true, state: 'applied' })
    } finally { await f.host.stop() }
  })

  it('with an option refuses a card that is not this ticket\'s question, and one whose generation is stale', async () => {
    const f = fixture()
    try {
      const question = open(f)
      const id = f.credentialCard(worker)
      const credential = f.cards().find(item => item.cardId === id)!
      expect(f.user(observer, { command: 'answer', args: { ticket_id: 'ticket-1', card_id: id, generation: credential.generation, option: 'o1', text: 'x' } })).toMatchObject({ ok: false, code: 'not-this-ticket' })
      expect(f.user(observer, { command: 'answer', args: { ticket_id: 'ticket-1', card_id: 'no-such-card', generation: 'g', option: 'o1', text: 'x' } })).toMatchObject({ ok: false, code: 'not-this-ticket' })
      f.book.forTicket({ ticketId: 'ticket-1', question, questionVersion: 'q1', by: worker, at: new Date(f.clock.now).toISOString(), spec })
      const row = f.cards().find(item => item.eligible && item.cardId !== id)!
      expect(f.user(observer, { command: 'answer', args: { ticket_id: 'ticket-1', card_id: row.cardId, generation: 'stale-generation', option: 'o1', text: 'x' } })).toMatchObject({ ok: false, code: 'stale' })
      expect(f.book.get(id)?.observerDecision).toBeUndefined()
      expect(f.host.store.tickets.get('ticket-1')!.attention).toBeDefined()
    } finally { await f.host.stop() }
  })
})

describe('request', () => {
  it('files the request in the observer\'s own name, and repeats of the same text are one request', async () => {
    const f = fixture()
    try {
      const first = f.user(observer, { command: 'request', args: { text: 'the team could use a smoke test for the upload path' } })
      expect(first).toMatchObject({ ok: true, command: 'request' })
      expect(typeof first.trigger_id).toBe('string')
      expect(f.user(observer, { command: 'request', args: { text: 'the team could use a smoke test for the upload path' } })).toMatchObject({ ok: true, reused: true, trigger_id: first.trigger_id })
      expect(f.host.requestStatus(first.trigger_id as string)).toMatchObject({ ok: true })
      expect(f.audits.at(-1)).toMatchObject({ action: 'a2a_user.request' })
      expect(JSON.stringify(f.audits)).not.toContain('smoke test')
      expect(f.user(worker, { command: 'request', args: { text: 'x' } })).toMatchObject({ ok: false, code: 'not-observer' })
    } finally { await f.host.stop() }
  })

  it('stops at the number of open requests an agent may have', async () => {
    const f = fixture()
    try {
      let refused: Record<string, unknown> | undefined
      for (let i = 0; i < 30 && refused === undefined; i++) { const out = f.user(observer, { command: 'request', args: { text: `request number ${String(i)}` } }); if (out.ok !== true) refused = out }
      expect(refused).toMatchObject({ ok: false, code: 'too-many-open' })
    } finally { await f.host.stop() }
  })
})

describe('scope', () => {
  it('answering with an option does not decide the question when the owner listed answer but not decide', async () => {
    const f = fixture()
    try {
      const question = 'a pending question'
      f.host.store.atomic(() => f.host.store.tickets.save({ id: 'ticket-1', title: 'fixture', updatedAt: new Date(T0).toISOString(), createdAt: new Date(T0).toISOString(), attention: { id: 'q1', question }, inputs: [], undelivered: [], assignments: [], channels: [], origin: { triggerId: 'wb-x', triggerIds: [] } } as never))
      vi.spyOn(f.host.executor, 'memberOfTicket').mockReturnValue({ member: worker } as never)
      vi.spyOn(f.host, 'pass').mockImplementation(() => undefined as never)
      f.book.forTicket({ ticketId: 'ticket-1', question, questionVersion: 'q1', by: worker, at: new Date(f.clock.now).toISOString(), spec })
      const row = f.cards().find(item => item.eligible)!
      const presetOf = (who: string) => who === observer ? 'superagent-observer' : who === router ? 'superagent-router' : 'superagent-member'
      expect(f.host.saveSettings({ canvas: 'team', router, assistantScope: { enabled: true, allow: ['answer'] } }, () => true, presetOf)).toMatchObject({ ok: true })
      const args = { ticket_id: 'ticket-1', card_id: row.cardId, generation: row.generation, option: 'o1', text: 'the first option fits' }
      expect(f.user(observer, { command: 'answer', args })).toMatchObject({ ok: false, code: 'not-in-scope' })
      expect(f.book.get(row.cardId)?.observerDecision).toBeUndefined()
      expect(f.host.store.tickets.get('ticket-1')!.attention).toBeDefined()
      expect(f.user(observer, { command: 'answer', args: { ticket_id: 'ticket-1', text: 'a note only' } })).toMatchObject({ ok: true })
      expect(f.book.get(row.cardId)?.observerDecision).toBeUndefined()
      expect(f.host.saveSettings({ canvas: 'team', router, assistantScope: { enabled: true, allow: ['answer', 'decide'] } }, () => true, presetOf)).toMatchObject({ ok: true })
      expect(f.user(observer, { command: 'answer', args })).toMatchObject({ ok: true, state: 'applied' })
    } finally { await f.host.stop() }
  })

  it('none of the writes runs when the owner has not listed it', async () => {
    const f = fixture()
    try {
      const id = f.credentialCard(worker)
      const row = f.cards().find(item => item.cardId === id)!
      expect(f.host.saveSettings({ canvas: 'team', router, assistantScope: { enabled: true, allow: ['teams'] } }, () => true, (who: string) => who === observer ? 'superagent-observer' : who === router ? 'superagent-router' : 'superagent-member')).toMatchObject({ ok: true })
      expect(f.user(observer, { command: 'decide', args: { card_id: id, generation: row.generation, option: 'o1', reason: 'r' } })).toMatchObject({ ok: false, code: 'not-in-scope' })
      expect(f.user(observer, { command: 'answer', args: { ticket_id: 't', text: 'x' } })).toMatchObject({ ok: false, code: 'not-in-scope' })
      expect(f.user(observer, { command: 'request', args: { text: 'x' } })).toMatchObject({ ok: false, code: 'not-in-scope' })
      expect(f.book.get(id)?.observerDecision).toBeUndefined()
    } finally { await f.host.stop() }
  })
})
