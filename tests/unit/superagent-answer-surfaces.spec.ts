// @vitest-environment node
/**
 * #1013 acceptance: a ticket at person/answer always has a way to be answered. The question's card may be gone, held by the
 * observer, or never have had options; each owner surface (decisions list, `decide`, `answer` with and without an option)
 * either answers it or says what to do instead — none leaves the ticket waiting on a card nobody can decide.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ticketCardId, type DecisionSpec } from '../../src/superagent/host/decisions.ts'

const spec = (): DecisionSpec => ({ level: 'P1', options: ['甲', '乙'], recommended: '甲' })
const needsInputSpec = (): DecisionSpec => ({ level: 'P1', options: ['甲', '乙'], recommended: '甲', inputs: { 甲: { kind: 'text', prompt: '说明依据' } } })
const AT_ANSWER = { stage: 'person', action: 'answer' }

async function team(withObserver = false) {
  const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
  const { routeItem } = await import('../../src/superagent/host/tools.ts')
  const home = mkdtempSync(join(tmpdir(), 'sa-1013-'))
  const presetOf = (id: string) => id === 'session-o' ? 'superagent-observer' : id === 'session-r' ? 'superagent-router' : 'superagent-member'
  const deps = {
    canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-m', ...(withObserver ? ['session-o'] : [])], remote: [] } : undefined, home, logger: { info: () => {}, warn: () => {} },
    presetOf, sessionLoaded: () => true, bootSettled: () => true,
    deliverToSession: () => true, interval: () => () => {}, memberTurn: () => ({ quiet: true, text: '' }), sessionName: (id: string) => id,
  }
  const h = new SuperagentHost(deps as never)
  expect(h.saveSettings({ canvas: 'team', router: 'session-r' }, () => true, presetOf)).toMatchObject({ ok: true })
  h.start()
  const asked = h.request('做事') as { triggerId: string }
  h.pass()
  const id = (routeItem(h, { trigger_id: asked.triggerId, kind: 'accept', title: '做事', scope: 's', reason: 'r' } as never) as { ticket_id: string }).ticket_id
  const restart = async (host: typeof h) => { await host.stop(); const next = new SuperagentHost(deps as never); next.start(); return next }
  return vi.waitFor(() => { expect(h.executor.bindingOf('session-m')?.ticketId).toBe(id) }).then(() => ({ h, id, home, restart }))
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

  it('a needsInput question whose card is gone drops phantom needsInput and remains answerable via answer and decide', async () => {
    const { h, id } = await team()
    try {
      h.report('session-m', { state: 'waiting', summary: '要填', question: '请提供依据？', decision: needsInputSpec() }, id)
      const cardId = ticketCardId(id, '请提供依据？')
      const before = (h.state() as { tickets: Array<{ id: string; attention?: { needsInput?: boolean } }> }).tickets.find(t => t.id === id)!
      expect(before.attention?.needsInput).toBe(true)

      h.decisions.withdraw(cardId)
      const after = (h.state() as { tickets: Array<{ id: string; attention?: { needsInput?: boolean } }> }).tickets.find(t => t.id === id)!
      expect(after.attention?.needsInput).toBeUndefined()
      expect(h.decisionCards().find(c => c.id === cardId)).toMatchObject({ ticketId: id, options: [] })
      expect(h.answer(id, '', 'o1')).toMatchObject({ ok: false, code: 'no-card' })
      expect(h.decide(cardId, 'choose', undefined, '属主文字决断')).toMatchObject({ ok: true, ticket_id: id })
      expect(h.store.tickets.get(id)!.attention).toBeUndefined()
      expect(h.ticket(id)!.stage).not.toEqual(AT_ANSWER)
    } finally { await h.stop() }
  })

  it('a stale questionVersion on an undecided needsInput card does not strand state, decide, or answer', async () => {
    const { h, id, home, restart } = await team()
    h.report('session-m', { state: 'waiting', summary: '要填', question: '版本漂移？', decision: needsInputSpec() }, id)
    const cardId = ticketCardId(id, '版本漂移？')
    await h.stop()

    // Corrupt stored card's questionVersion so it no longer matches ticket.attention.id.
    const bookPath = join(home, 'superagent', 'decisions.json')
    const cards = JSON.parse(readFileSync(bookPath, 'utf8')) as Array<Record<string, unknown>>
    const target = cards.find(c => c.id === cardId) as { observerBinding?: { target?: { questionVersion?: string } } }
    target.observerBinding!.target!.questionVersion = 'stale-attention-version'
    writeFileSync(bookPath, JSON.stringify(cards))

    const h2 = await restart(h)
    try {
      const row = (h2.state() as { tickets: Array<{ id: string; attention?: { needsInput?: boolean } }> }).tickets.find(t => t.id === id)!
      expect(row.attention?.needsInput).toBeUndefined()
      // Decision list derives a clean ticket card instead of serving the mismatched-version card.
      expect(h2.decisionCards().find(c => c.id === cardId)).toMatchObject({ ticketId: id, options: [] })
      // Deciding that fallback card clears the CURRENT ticket.attention rather than stranding it at person/answer.
      expect(h2.decide(cardId, 'choose', undefined, '清掉旧版本卡')).toMatchObject({ ok: true, ticket_id: id })
      expect(h2.store.tickets.get(id)!.attention).toBeUndefined()
      expect(h2.ticket(id)!.stage).not.toEqual(AT_ANSWER)
    } finally { await h2.stop() }
  })

  it('re-asking the same question text without options after an earlier decision stays listed and answerable', async () => {
    const { h, id } = await team()
    try {
      h.report('session-m', { state: 'waiting', summary: '第一次问', question: '还要继续吗？', decision: spec() }, id)
      const cardId = ticketCardId(id, '还要继续吗？')
      expect(h.answer(id, '', 'o1')).toMatchObject({ ok: true })
      expect(h.store.tickets.get(id)!.attention).toBeUndefined()

      // Member re-asks the exact same question text without structured options (new attention version, same card id).
      h.report('session-m', { state: 'waiting', summary: '第二次问', question: '还要继续吗？' }, id)
      expect(h.store.tickets.get(id)!.attention).toBeDefined()
      expect(h.decisionCards().find(c => c.id === cardId)).toMatchObject({ ticketId: id, options: [] })
      expect(h.decide(cardId, 'choose', undefined, '继续')).toMatchObject({ ok: true, ticket_id: id })
      expect(h.store.tickets.get(id)!.attention).toBeUndefined()
    } finally { await h.stop() }
  })

  it('reconciles a legacy pre-#1018 decided card (no observerBinding) whose human trigger already reached the ticket', async () => {
    const { h, id, home, restart } = await team()
    h.report('session-m', { state: 'waiting', summary: '旧版卡', question: '旧版问题？', decision: spec() }, id)
    const cardId = ticketCardId(id, '旧版问题？')
    const savedAttention = structuredClone(h.store.tickets.get(id)!.attention!)
    expect(h.answer(id, '', 'o1')).toMatchObject({ ok: true })
    await h.stop()

    // Simulate pre-#1018 state: decided card has no observerBinding, and ticket.attention was never cleared.
    const bookPath = join(home, 'superagent', 'decisions.json')
    const cards = JSON.parse(readFileSync(bookPath, 'utf8')) as Array<Record<string, unknown>>
    for (const c of cards) if (c.id === cardId) delete c.observerBinding
    writeFileSync(bookPath, JSON.stringify(cards))
    const storePath = join(home, 'superagent', 'state.json')
    const store = JSON.parse(readFileSync(storePath, 'utf8')) as { tickets: Array<{ id: string; attention?: unknown }> }
    store.tickets.find(t => t.id === id)!.attention = savedAttention
    writeFileSync(storePath, JSON.stringify(store))

    const h2 = await restart(h)
    try {
      expect(h2.store.tickets.get(id)!.attention).toBeUndefined()
      expect(h2.ticket(id)!.stage).not.toEqual(AT_ANSWER)
    } finally { await h2.stop() }
  })

  it('an observer-held needsInput question directs plain-text answer straight to user answer --option (not user decide)', async () => {
    const { h, id } = await team(true)
    try {
      h.report('session-m', { state: 'waiting', summary: '需依据', question: '暂留需填？', decision: needsInputSpec() }, id)
      const refused = h.answer(id, '只写了字')
      expect(refused).toMatchObject({ ok: false, code: 'needs-input', observerHeld: true })
      expect(String(refused.error)).toContain(`user answer ${id} --option`)
      expect(String(refused.error)).not.toContain('用 user decide')
      expect(h.answer(id, '已核对', 'o1')).toMatchObject({ ok: true })
      expect(h.store.tickets.get(id)!.attention).toBeUndefined()
    } finally { await h.stop() }
  })
})
