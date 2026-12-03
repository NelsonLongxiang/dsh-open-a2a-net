// @vitest-environment node
/** #934: a card that is no longer waiting leaves the list, and deciding it says where it went. */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { AUTO_ACK_TEXT, ticketCardId, type DecisionSpec } from '../../src/superagent/host/decisions.ts'

const spec = (level: DecisionSpec['level'] = 'P2'): DecisionSpec => ({ level, options: ['甲', '乙'], recommended: '甲' })

async function team(withObserver = false, now?: () => string) {
  const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
  const { routeItem } = await import('../../src/superagent/host/tools.ts')
  const sent: Array<[string, string]> = []
  const home = mkdtempSync(join(tmpdir(), 'sa-cards-'))
  const presetOf = (id: string) => id === 'session-o' ? 'superagent-observer' : id === 'session-r' ? 'superagent-router' : 'superagent-member'
  const h = new SuperagentHost({
    canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-m', ...(withObserver ? ['session-o'] : [])], remote: [] } : undefined, home, logger: { info: () => {}, warn: () => {} },
    presetOf, sessionLoaded: () => true, bootSettled: () => true, ...(now === undefined ? {} : { now }),
    deliverToSession: (id: string, text: string) => { sent.push([id, text]); return true }, interval: () => () => {}, memberTurn: () => ({ quiet: true, text: '' }), sessionName: (id: string) => id,
  } as never)
  expect(h.saveSettings({ canvas: 'team', router: 'session-r' }, () => true, presetOf)).toMatchObject({ ok: true })
  h.start()
  const openTicket = async (): Promise<string> => {
    const asked = h.request('做事') as { triggerId: string }
    h.pass()
    const ticket = (routeItem(h, { trigger_id: asked.triggerId, kind: 'accept', title: '做事', scope: 's', reason: 'r' } as never) as { ticket_id: string }).ticket_id
    await vi.waitFor(() => { expect(h.executor.bindingOf('session-m')?.ticketId).toBe(ticket) })
    return ticket
  }
  const candidates = () => sent.filter(([id, t]) => id === 'session-r' && t.startsWith('[superagent candidate]')).map(([, t]) => t)
  return { h, home, sent, openTicket, candidates }
}

describe('#934 a card no longer waiting', () => {
  it('#1013 parallel: a legacy text answer without a stored card consumes its question', async () => {
    const m = await team()
    try {
      const id = await m.openTicket()
      m.h.report('session-m', { state: 'waiting', summary: '老格式', question: '缺卡文本问题？' }, id)
      expect(m.h.decisions.get(ticketCardId(id, '缺卡文本问题？'))).toBeUndefined()
      expect(m.h.answer(id, '属主明确答复')).toMatchObject({ ok: true })
      expect(m.h.store.tickets.get(id)!.attention).toBeUndefined()
      expect(m.h.ticket(id)!.stage).not.toEqual({ stage: 'person', action: 'answer' })
    } finally { await m.h.stop() }
  })

  it('#1013 parallel: pruning an answered card cannot resurrect its question', async () => {
    let time = Date.parse('2026-12-01T00:00:00Z')
    const m = await team(false, () => new Date(time).toISOString())
    try {
      const id = await m.openTicket()
      m.h.report('session-m', { state: 'waiting', summary: '要定', question: '已答后不重列？', decision: spec('P1') }, id)
      const cardId = ticketCardId(id, '已答后不重列？')
      expect(m.h.answer(id, '', 'o1')).toMatchObject({ ok: true })
      expect(m.h.decisions.get(cardId)?.decided).toBeDefined()
      time += 90 * 24 * 3_600_000
      m.h.decisions.prune()
      expect(m.h.decisions.get(cardId)).toBeUndefined()
      expect(m.h.decisionCards().map(card => card.id)).not.toContain(cardId)
      expect(m.h.store.tickets.get(id)!.attention).toBeUndefined()
    } finally { await m.h.stop() }
  })

  it('#1013 parallel: failed answer attachment rolls back intake and keeps the question', async () => {
    const m = await team()
    try {
      const id = await m.openTicket()
      m.h.report('session-m', { state: 'waiting', summary: '要定', question: '入单失败仍未答？', decision: spec('P1') }, id)
      const before = { threads: m.h.store.threads.active(), attention: m.h.store.tickets.get(id)!.attention, disk: readFileSync(join(m.home, 'superagent', 'state.json'), 'utf8') }
      const receive = vi.spyOn(m.h.engine, 'receive')
      const attach = vi.spyOn(m.h.engine, 'attach').mockImplementation(() => { throw new Error('fixture attachment failure') })
      const result = m.h.answer(id, '这次不能提交')
      const trigger = receive.mock.calls[0]?.[0]
      attach.mockRestore(); receive.mockRestore()
      expect(result).toMatchObject({ ok: false, code: 'refused' })
      expect(trigger).toBeDefined()
      expect(m.h.store.triggers.get(trigger!.id)).toBeUndefined()
      expect(m.h.store.threads.active()).toEqual(before.threads)
      expect(readFileSync(join(m.home, 'superagent', 'state.json'), 'utf8')).toBe(before.disk)
      expect(m.h.store.tickets.get(id)!.attention).toEqual(before.attention)
      expect(m.h.decisions.get(ticketCardId(id, '入单失败仍未答？'))?.decided).toBeUndefined()
    } finally { await m.h.stop() }
  })
  it.each(['option', 'text'] as const)('#1013 review: the owner can answer a held question with %s', async how => {
    const m = await team(true)
    try {
      const id = await m.openTicket()
      m.h.report('session-m', { state: 'waiting', summary: '要定', question: '观察者暂留？', decision: spec('P1') }, id)
      const cardId = ticketCardId(id, '观察者暂留？')
      expect(m.h.observerQuestions().pending).toContain(id)
      expect(m.h.decisionCards()).toEqual([])
      expect(m.h.answer(id, how === 'text' ? '用甲' : '', how === 'option' ? 'o1' : undefined)).toMatchObject({ ok: true })
      expect(m.h.store.tickets.get(id)!.attention).toBeUndefined()
      expect(m.h.observerQuestions()).toEqual({ pending: [], handled: [] })
      expect(m.h.decisions.get(cardId)?.decided?.triggerId).toEqual(expect.any(String))
      expect(m.h.store.tickets.list()).toHaveLength(1)
    } finally { await m.h.stop() }
  })

  it('#1013 review: a held card reports its live hold rather than pretending the question ended', async () => {
    const m = await team(true)
    try {
      const id = await m.openTicket()
      m.h.report('session-m', { state: 'waiting', summary: '要定', question: '暂留中的卡？', decision: spec('P1') }, id)
      expect(m.h.decide(ticketCardId(id, '暂留中的卡？'), 'choose', 'o1')).toMatchObject({ ok: false, code: 'observer-held', now: { ticket: { id, stage: { stage: 'person', action: 'answer' } } } })
      expect(m.h.store.tickets.get(id)!.attention).toBeDefined()
    } finally { await m.h.stop() }
  })

  it('#1013 review: a held question still enforces the selected option inputs', async () => {
    const m = await team(true)
    try {
      const id = await m.openTicket()
      m.h.report('session-m', { state: 'waiting', summary: '需依据', question: '请填依据？', decision: { ...spec('P1'), inputs: { '甲': { kind: 'text', prompt: '依据' } } } }, id)
      expect(m.h.observerQuestions().pending).toContain(id)
      expect(m.h.answer(id, '文字但未选项')).toMatchObject({ ok: false, code: 'needs-input' })
      expect(m.h.answer(id, '', 'o1')).toMatchObject({ ok: false })
      expect(m.h.store.tickets.get(id)!.attention).toBeDefined()
      expect(m.h.answer(id, '核过原件', 'o1')).toMatchObject({ ok: true })
      expect(m.h.store.tickets.get(id)!.attention).toBeUndefined()
      expect(m.h.observerQuestions().pending).toEqual([])
    } finally { await m.h.stop() }
  })

  it('#1013 review: an explicit answer cannot bypass an owner decision already in progress', async () => {
    const m = await team(true)
    try {
      const id = await m.openTicket()
      m.h.report('session-m', { state: 'waiting', summary: '要定', question: '已占用的决定？', decision: spec('P1') }, id)
      const card = m.h.decisions.get(ticketCardId(id, '已占用的决定？'))!
      expect(m.h.decisions.reserveOwnerDecision(card, new Date().toISOString(), 0)).toBe(true)
      expect(m.h.answer(id, '不要绕开已有决定')).toMatchObject({ ok: false })
      expect(m.h.answer(id, '', 'o1')).toMatchObject({ ok: false })
      expect(m.h.store.tickets.get(id)!.attention).toBeDefined()
      expect(m.h.decisions.get(card.id)?.decided).toBeUndefined()
      expect(m.h.observerQuestions().pending).toContain(id)
    } finally { await m.h.stop() }
  })

  it('#1013 review: correcting an old automatic card preserves the newer question', async () => {
    const m = await team()
    try {
      const id = await m.openTicket()
      m.h.report('session-m', { state: 'waiting', summary: '旧问题', question: '第一个问题？', decision: spec('P2') }, id)
      const [first] = m.h.decisionCards()
      expect(m.h.decisions.autoApproveRecord(first!.id, new Date().toISOString(), 1, 'auto-old-question')).toBe(true)
      expect(m.h.decisions.autoApproveDecide(first!.id)).toBe(true)
      m.h.pass()
      expect(m.h.store.tickets.get(id)!.attention).toBeUndefined()
      m.h.report('session-m', { state: 'waiting', summary: '新问题', question: '第二个新问题？', decision: spec('P1') }, id)
      const current = m.h.store.tickets.get(id)!.attention
      const second = ticketCardId(id, '第二个新问题？')
      expect(m.h.decide(first!.id, 'choose', '乙')).toMatchObject({ ok: true })
      expect(m.h.store.tickets.get(id)!.attention).toEqual(current)
      expect(m.h.decisionCards().map(card => card.id)).toContain(second)
      expect(m.h.decisions.get(second)?.decided).toBeUndefined()
    } finally { await m.h.stop() }
  })

  it.each([false, true])('#1013 review: idle passes do not rewrite the state store (pending=%s)', async pending => {
    const m = await team()
    try {
      if (pending) { const id = await m.openTicket(); m.h.report('session-m', { state: 'waiting', summary: '未答', question: '仍待答？', decision: spec('P1') }, id) }
      const state = join(m.home, 'superagent', 'state.json')
      const inode = () => existsSync(state) ? statSync(state).ino : undefined
      for (let round = 0; round < 3; round++) {
        const before = inode()
        m.h.pass()
        expect(inode()).toBe(before)
      }
    } finally { await m.h.stop() }
  })
  it.each(['option', 'text'] as const)('#1013 owner %s answers retire the matching attention in the same step', async how => {
    const m = await team()
    try {
      const ticket = await m.openTicket()
      m.h.report('session-m', { state: 'waiting', summary: '要定', question: '用哪个？', decision: spec('P1') }, ticket)
      const [card] = m.h.decisionCards()
      expect(m.h.answer(ticket, how === 'text' ? '用甲' : '', how === 'option' ? 'o1' : undefined)).toMatchObject({ ok: true })
      expect(m.h.store.tickets.get(ticket)!.attention).toBeUndefined()
      expect(m.h.ticket(ticket)!.stage).not.toEqual({ stage: 'person', action: 'answer' })
      expect(m.h.decisionCards()).toHaveLength(0)
      expect(m.h.decisions.get(card!.id)?.decided?.triggerId).toEqual(expect.any(String))
    } finally { await m.h.stop() }
  })
  it.each([false, true])('#1013 repairs retained owner answers only for the same attention version (newer=%s)', async newer => {
    const m = await team()
    try {
      const id = await m.openTicket()
      m.h.report('session-m', { state: 'waiting', summary: '要定', question: '用哪个？', decision: spec('P1') }, id)
      const attention = m.h.store.tickets.get(id)!.attention!
      expect(m.h.answer(id, '', 'o1')).toMatchObject({ ok: true })
      // A restart/older host can retain the attention after the owner's accepted trigger reached this ticket.
      const current = m.h.store.tickets.get(id)!
      const retained = { ...attention, ...(newer ? { id: 'a-new-question-with-the-same-words' } : {}) }
      m.h.store.atomic(() => m.h.store.tickets.save({ ...current, attention: retained }))
      m.h.pass()
      expect(m.h.store.tickets.get(id)!.attention).toEqual(newer ? retained : undefined)
    } finally { await m.h.stop() }
  })

  it('#1013 an automatic ticket card also retires when its ticket ends', async () => {
    const m = await team()
    try {
      const id = await m.openTicket()
      m.h.report('session-m', { state: 'waiting', summary: '要定', question: '用哪个？', decision: spec('P2') }, id)
      const [card] = m.h.decisionCards()
      expect(m.h.decisions.autoApproveRecord(card!.id, new Date().toISOString(), 1, 'auto-ended-ticket')).toBe(true)
      expect(m.h.decisions.autoApproveDecide(card!.id)).toBe(true)
      expect(m.h.decisionCards()).toHaveLength(1)
      expect(m.h.report('session-m', { state: 'ready', summary: '完成' }, id)).toMatchObject({ ok: true, stage: { stage: 'ended' } })
      expect(m.h.decisionCards()).toEqual([])
      expect(m.h.decisions.get(card!.id)?.decided).toBeDefined()
    } finally { await m.h.stop() }
  })

  it('leaves the list when its question is replaced, and deciding it names the ticket', async () => {
    const m = await team()
    const ticket = await m.openTicket()
    m.h.report('session-m', { state: 'waiting', summary: '要定', question: '用哪个？', decision: spec('P3') }, ticket)
    const [card] = m.h.decisionCards()
    expect(card).toMatchObject({ source: 'ticket', ticketId: ticket })
    // A plain progress report keeps an open question open (it waits for its answer)…
    m.h.report('session-m', { state: 'progress', summary: '还在等' }, ticket)
    expect(m.h.decisionCards().map(c => c.id)).toContain(card!.id)
    // …a new question replaces it: the old card leaves the list in the same step.
    m.h.report('session-m', { state: 'waiting', summary: '改问', question: '换个问法？', decision: spec('P3') }, ticket)
    expect(m.h.decisionCards().map(c => c.id)).not.toContain(card!.id)
    expect(m.h.decisionCards().some(c => c.question === '换个问法？')).toBe(true)
    const out = m.h.decide(card!.id, 'choose', '甲')
    expect(out).toMatchObject({ ok: false, code: 'stale', now: { ticket: { id: ticket } } })
    // The ticket is still running: its live stage is reported, never 'ended'.
    const stage = (out.now as { ticket: { stage: unknown } }).ticket.stage
    expect(stage).not.toBe('ended')
    expect(stage).toEqual(m.h.ticket(ticket)!.stage)
    expect(String(out.error)).toContain(ticket)
    await m.h.stop()
  })
  it('a card already decided says when, by whom and what', async () => {
    const m = await team()
    const { id } = m.h.proposeDecision('router', 'session-r', '问', spec()) as { id: string }
    expect(m.h.decide(id, 'approve')).toMatchObject({ ok: true })
    const out = m.h.decide(id, 'choose', '乙')
    expect(out).toMatchObject({ ok: false, code: 'stale', now: { decided: { by: 'owner', at: m.h.decisions.get(id)!.decided!.at, text: '决定：甲' } } })
    expect(String(out.error)).toContain('决定：甲')
    await m.h.stop()
  })
  it('an id this host never held says so, with no made-up whereabouts', async () => {
    const m = await team()
    const out = m.h.decide('d-nowhere', 'approve')
    expect(out).toMatchObject({ ok: false, code: 'stale', error: expect.stringContaining('no record') })
    expect(out).not.toHaveProperty('now')
    await m.h.stop()
  })
  it('#938 review B1: a card the host closed on its timeout says the host decided it, not the owner', async () => {
    const m = await team()
    const { id } = m.h.proposeDecision('router', 'session-r', '凭据访问', spec()) as { id: string }
    // Closed by the host two days ago: past the day such cards stay listed.
    const at = new Date(Date.now() - 48 * 3_600_000).toISOString()
    expect(m.h.decisions.autoAcknowledge(id, at, 15)).toBe(true)
    const out = m.h.decide(id, 'approve')
    expect(out).toMatchObject({ ok: false, code: 'stale', now: { decided: { by: 'host', at, text: AUTO_ACK_TEXT } } })
    expect(String(out.error)).toContain('by the host')
    await m.h.stop()
  })
  it('#938 review B1 boundary: the owner deciding an auto-acked card again, in the same millisecond, stays the owner', async () => {
    const m = await team()
    const { id } = m.h.proposeDecision('router', 'session-r', '凭据访问', spec()) as { id: string }
    const at = new Date(Date.now() - 48 * 3_600_000).toISOString()
    expect(m.h.decisions.autoAcknowledge(id, at, 15)).toBe(true)
    // The owner's own decision replaces the host's, at the very same time; the autoAck audit record stays.
    m.h.decisions.decide(id, { at, text: '决定：乙\n说明：我看过了' })
    expect(m.h.decisions.get(id)!.autoAck).toBeDefined()
    const out = m.h.decide(id, 'approve')
    expect(out).toMatchObject({ ok: false, code: 'stale', now: { decided: { by: 'owner', at, text: '决定：乙' } } })
    expect(String(out.error)).not.toContain('by the host')
    await m.h.stop()
  })
  it('a ticket question whose ticket ended reports ended with its outcome', async () => {
    const m = await team()
    const ticket = await m.openTicket()
    m.h.report('session-m', { state: 'waiting', summary: '要定', question: '用哪个？', decision: spec('P3') }, ticket)
    const [card] = m.h.decisionCards()
    const real = m.h.store.tickets.get(ticket)!
    m.h.report('session-m', { state: 'waiting', summary: '改问', question: '换个问法？', decision: spec('P3') }, ticket)
    const spy = vi.spyOn(m.h.store.tickets, 'get').mockImplementation(((id: string) => id === ticket ? { ...real, ended: { outcome: 'dropped' } } : undefined) as never)
    try {
      const out = m.h.decide(card!.id, 'choose', '甲')
      expect(out).toMatchObject({ ok: false, code: 'stale', now: { ticket: { id: ticket, stage: 'ended', outcome: 'dropped' } } })
      expect(String(out.error)).toContain('ended (dropped)')
    } finally { spy.mockRestore() }
    await m.h.stop()
  })
  it('a ticket question whose ticket is no longer on the host reports gone', async () => {
    const m = await team()
    const ticket = await m.openTicket()
    m.h.report('session-m', { state: 'waiting', summary: '要定', question: '还要吗？', decision: spec('P3') }, ticket)
    const id = ticketCardId(ticket, '还要吗？')
    m.h.report('session-m', { state: 'waiting', summary: '改问', question: '换个问法？', decision: spec('P3') }, ticket)
    const spy = vi.spyOn(m.h.store.tickets, 'get').mockImplementation((() => undefined) as never)
    try {
      const out = m.h.decide(id, 'approve')
      expect(out).toMatchObject({ ok: false, code: 'stale', now: { ticket: { id: ticket, stage: 'gone' } } })
      expect(String(out.error)).toContain('no longer on this host')
    } finally { spy.mockRestore() }
    await m.h.stop()
  })
})
