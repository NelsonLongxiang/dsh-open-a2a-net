// @vitest-environment node
/**
 * #1013 acceptance: a ticket at person/answer always has a way to be answered. The question's card may be gone, held by the
 * observer, or never have had options; each owner surface (decisions list, `decide`, `answer` with and without an option)
 * either answers it or says what to do instead — none leaves the ticket waiting on a card nobody can decide.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ticketCardId, type DecisionSpec } from '../../src/superagent/host/decisions.ts'

const spec = (): DecisionSpec => ({ level: 'P1', options: ['甲', '乙'], recommended: '甲' })
const AT_ANSWER = { stage: 'person', action: 'answer' }

async function team(withObserver = false) {
  const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
  const { routeItem } = await import('../../src/superagent/host/tools.ts')
  const home = mkdtempSync(join(tmpdir(), 'sa-1013-'))
  const presetOf = (id: string) => id === 'session-o' ? 'superagent-observer' : id === 'session-r' ? 'superagent-router' : 'superagent-member'
  const h = new SuperagentHost({
    canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-m', ...(withObserver ? ['session-o'] : [])], remote: [] } : undefined, home, logger: { info: () => {}, warn: () => {} },
    presetOf, sessionLoaded: () => true, bootSettled: () => true,
    deliverToSession: () => true, interval: () => () => {}, memberTurn: () => ({ quiet: true, text: '' }), sessionName: (id: string) => id,
  } as never)
  expect(h.saveSettings({ canvas: 'team', router: 'session-r' }, () => true, presetOf)).toMatchObject({ ok: true })
  h.start()
  const asked = h.request('做事') as { triggerId: string }
  h.pass()
  const id = (routeItem(h, { trigger_id: asked.triggerId, kind: 'accept', title: '做事', scope: 's', reason: 'r' } as never) as { ticket_id: string }).ticket_id
  return vi.waitFor(() => { expect(h.executor.bindingOf('session-m')?.ticketId).toBe(id) }).then(() => ({ h, id }))
}

describe('#1013 the owner can always answer a ticket at person/answer', () => {
  it('a question whose card is gone: still listed, --option says to answer with text, and the text answer ends the wait', async () => {
    const { h, id } = await team()
    try {
      h.report('session-m', { state: 'waiting', summary: '要定', question: '用哪个？', decision: spec() }, id)
      const cardId = ticketCardId(id, '用哪个？')
      h.decisions.withdraw(cardId)
      expect(h.decisions.get(cardId)).toBeUndefined()
      expect(h.ticket(id)!.stage).toEqual(AT_ANSWER)
      // The owner's list is derived from the ticket: the question is still there, as a card with no options.
      expect(h.decisionCards().find(card => card.id === cardId)).toMatchObject({ ticketId: id, options: [] })
      // Answering by option has no option to take: it says so and names the way out.
      expect(h.answer(id, '', 'o1')).toMatchObject({ ok: false, code: 'no-card', error: expect.stringContaining('text alone') })
      expect(h.store.tickets.get(id)!.attention).toBeDefined()
      expect(h.answer(id, '属主答复')).toMatchObject({ ok: true })
      expect(h.store.tickets.get(id)!.attention).toBeUndefined()
      expect(h.ticket(id)!.stage).not.toEqual(AT_ANSWER)
      expect(h.decisionCards().map(card => card.id)).not.toContain(cardId)
    } finally { await h.stop() }
  })

  it('a free-text question (no options): listed, refused for --option, answered by text', async () => {
    const { h, id } = await team()
    try {
      h.report('session-m', { state: 'waiting', summary: '问一句', question: '写什么标题？' }, id)
      const cardId = ticketCardId(id, '写什么标题？')
      expect(h.decisionCards().find(card => card.id === cardId)).toMatchObject({ ticketId: id, options: [] })
      expect(h.answer(id, '', 'o1')).toMatchObject({ ok: false, code: 'no-card' })
      expect(h.answer(id, '就叫它甲')).toMatchObject({ ok: true })
      expect(h.store.tickets.get(id)!.attention).toBeUndefined()
      expect(h.decisionCards()).toEqual([])
    } finally { await h.stop() }
  })

  it('a question with options: deciding the card by option clears the question, the stage and the list together', async () => {
    const { h, id } = await team()
    try {
      h.report('session-m', { state: 'waiting', summary: '要定', question: '用哪个？', decision: spec() }, id)
      const cardId = ticketCardId(id, '用哪个？')
      expect(h.decisionCards().map(card => card.id)).toEqual([cardId])
      expect(h.answer(id, '', 'o1')).toMatchObject({ ok: true })
      expect(h.store.tickets.get(id)!.attention).toBeUndefined()
      expect(h.ticket(id)!.stage).not.toEqual(AT_ANSWER)
      expect(h.decisionCards()).toEqual([])
      expect(h.decisions.get(cardId)?.decided).toBeDefined()
    } finally { await h.stop() }
  })

  it('held by the observer: not listed yet, deciding the card says observer-held, an explicit answer by option still resolves it', async () => {
    const { h, id } = await team(true)
    try {
      h.report('session-m', { state: 'waiting', summary: '要定', question: '用哪个？', decision: spec() }, id)
      const cardId = ticketCardId(id, '用哪个？')
      expect(h.ticket(id)!.stage).toEqual(AT_ANSWER)
      expect(h.decisionCards()).toEqual([])
      expect(h.decide(cardId, 'choose', '甲')).toMatchObject({ ok: false, code: 'observer-held' })
      expect(h.answer(id, '', 'o1')).toMatchObject({ ok: true })
      expect(h.store.tickets.get(id)!.attention).toBeUndefined()
      expect(h.ticket(id)!.stage).not.toEqual(AT_ANSWER)
    } finally { await h.stop() }
  })
})
