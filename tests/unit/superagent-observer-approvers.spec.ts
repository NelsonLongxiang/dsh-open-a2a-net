// @vitest-environment node
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { DecisionBook, type DecisionSpec } from '../../src/superagent/host/decisions.ts'
import { validObserverCardState } from '../../src/superagent/host/observer-decisions.ts'
import { DEFAULT_SETTINGS, parseSettings } from '../../src/superagent/host/policy.ts'
import { registerSuperagentTools } from '../../src/superagent/host/tools.ts'

const r = 'session-router', a = 'session-author', b = 'session-other-observer', w = 'session-approver', v = 'session-other-member'
const spec: DecisionSpec = { level: 'P2', options: ['continue', 'stop'], recommended: 'continue' }
function fixture(enabled = true) {
  const home = mkdtempSync(join(tmpdir(), 'observer-approvers-'))
  let now = Date.parse('2026-11-30T01:00:00Z')
  const wake = vi.fn(() => true)
  const open = () => new SuperagentHost({ home, decisionTeamId: 'fixture-team',
    canvasTeam: () => ({ local: [r, a, b, w, v], remote: [] }), logger: { info() {}, warn() {} },
    deliverToSession: wake, interval: () => () => {}, now: () => new Date(now).toISOString(),
    presetOf: (id: string) => id === r ? 'superagent-router' : [a, b].includes(id) ? 'superagent-observer' : 'superagent-member',
  })
  const h = open()
  expect(h.saveSettings({ canvas: 'fixture-team', router: r, approvers: [w], ...(enabled ? { observerDecides: { maxLevel: 'P2', perHour: 10 } } : {}) }, () => true)).toMatchObject({ ok: true })
  const advance = (ms = 1) => { now += ms }
  const propose = (s: DecisionSpec = spec, author = a) => {
    advance()
    const out = h.proposeDecision('observer', author, 'fixture observer question ' + now, s)
    expect(out.ok).toBe(true)
    // Host's existing owner read surface; no private book access or injected persisted rows.
    const card = h.decisionCards().find(c => c.id === out.id)!
    return { id: card.id, generation: card.observerBinding!.generation, card }
  }
  const cards = (host = h, who = w) => host.observerDecisionCards(who).cards as Array<Record<string, unknown>>
  const choose = (c: { id: string; generation: string }, who = w, host = h, option = 'o1') => host.observerOrApproverDecide(who, c.id, c.generation, option, 'fixture evidence')
  const auditPath = join(home, 'superagent', 'decisions.json.observer-attempts.jsonl')
  const audits = () => readFileSync(auditPath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  return { h, home, open, wake, advance, propose, cards, choose, auditPath, audits }
}

describe('#821 observer-proposed cards', () => {
  it('lets a named non-observer approve through the real tool runtime and returns a non-human receipt to the author', async () => {
    const f = fixture(), ctx = new Context()
    try {
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      await ctx.plugin({ inject: ['tools'], apply: scoped => { registerSuperagentTools(scoped, () => f.h) } })
      const c = f.propose()
      const run = (name: string, who: string, args: object) => ctx.tools.execute({ callId: name as never, name, arguments: args, agent: { id: who } as never, signal: new AbortController().signal })
      const listed = await run('a2a_ticket_read', w, { kind: 'cards' })
      expect(listed.isError).toBeFalsy()
      expect(listed.value).toMatchObject({ ok: true, cards: [expect.objectContaining({ cardId: c.id, eligible: true, generation: c.generation })] })
      const request = vi.spyOn(f.h, 'request')
      const done = await run('a2a_decision_decide', w, { card_id: c.id, generation: c.generation, option: 'o1', reason: 'fixture evidence' })
      expect(done.isError).toBeFalsy(); expect(done.value).toMatchObject({ ok: true, state: 'applied' })
      expect(request).not.toHaveBeenCalled(); expect(f.h.store.tickets.list()).toEqual([])
      expect(f.h.observerDecisionReceipts(a)).toMatchObject({ ok: true, receipts: [{ human: false, role: 'approver', option: 'continue' }] })
      expect(f.h.observerDecisionReceipts(b)).toMatchObject({ receipts: [] })
      expect(f.wake).toHaveBeenCalledExactlyOnceWith(a, expect.stringContaining('grants no authority'))
      expect(f.choose(c)).toMatchObject({ ok: true, replayed: true })
      expect(f.audits().map(row => row.verdict)).toEqual(['eligible-intent', 'replayed'])
    } finally { await f.h.stop(); await ctx.fiber.dispose() }
  })
  it('requires the current named local approver and blocks an observer without that role and the author', async () => {
    const f = fixture()
    try {
      const c = f.propose()
      expect(f.choose(c, b)).toMatchObject({ ok: false, code: 'not-approver' })
      expect(f.h.saveSettings({ approvers: [w, a] }, () => true).ok).toBe(true)
      expect(f.choose(c, a)).toMatchObject({ ok: false, code: 'own' })
      expect(f.h.saveSettings({ approvers: [v] }, () => true).ok).toBe(true)
      expect(f.choose(c)).toMatchObject({ ok: false, code: 'not-approver' })
      expect(f.h.observerDecisionCards(w)).toMatchObject({ ok: false })
      expect(f.choose(c, v)).toMatchObject({ ok: true })
    } finally { await f.h.stop() }
  })
  it('keeps default delegation off and requires explicit maxLevel', async () => {
    const f = fixture(false)
    try { const c = f.propose(); expect(f.cards()).toMatchObject([{ eligible: false, why: 'off' }]); expect(f.choose(c)).toMatchObject({ ok: false, code: 'off' }) }
    finally { await f.h.stop() }
    expect(parseSettings({ observerDecides: { perHour: 10 } }, DEFAULT_SETTINGS).ok).toBe(false)
  })
  it.each([
    ['P0', { ...spec, level: 'P0' }, 'level'],
    ['P1 above P2', { ...spec, level: 'P1' }, 'level'],
    ['input', { ...spec, inputs: { continue: { kind: 'text', prompt: 'explain' } } }, 'needs-input'],
  ] as const)('refuses %s before effects in both view and submission', async (_name, input, code) => {
    const f = fixture()
    try { const c = f.propose(input); expect(f.cards()).toMatchObject([{ eligible: false, why: code }]); expect(f.choose(c)).toMatchObject({ ok: false, code }); expect(f.wake).not.toHaveBeenCalled() }
    finally { await f.h.stop() }
  })
  it.each([['paused', { paused: true }], ['off', { observerDecides: null }], ['card-age', { observerDecides: { maxLevel: 'P1', perHour: 10 } }]] as const)('rechecks %s on an existing generation', async (code, change) => {
    const f = fixture()
    try { const c = f.propose(); f.advance(); expect(f.h.saveSettings(change, () => true).ok).toBe(true); expect(f.choose(c)).toMatchObject({ ok: false, code }) }
    finally { await f.h.stop() }
  })
  it('shares team quota across both approver roles and refuses a replay after revocation', async () => {
    const f = fixture()
    try {
      f.h.saveSettings({ approvers: [w, b], observerDecides: { maxLevel: 'P2', perHour: 1 } }, () => true)
      const c = f.propose(); expect(f.choose(c)).toMatchObject({ ok: true })
      const next = f.propose(); expect(f.choose(next, b)).toMatchObject({ ok: false, code: 'cap' })
      f.h.saveSettings({ approvers: [b] }, () => true)
      expect(f.choose(c)).toMatchObject({ ok: false, code: 'not-approver' })
    } finally { await f.h.stop() }
  })
  it('binds a real observer seat and blocks an owner-approved move of that seat to the decider', async () => {
    const f = fixture()
    try {
      const c = f.propose(); const target = c.card.observerBinding!.target
      expect(target).toMatchObject({ kind: 'observer-receipt', session: a, seatId: expect.stringMatching(/^seat-/) })
      expect(f.h.named.moveSeat(a, w)).toMatchObject({ ok: true })
      expect(f.choose(c)).toMatchObject({ ok: false, code: 'own' })
      expect(f.h.named.memberOfSeat(f.h.named.seatIdOf(b)!)).toBeUndefined() // identity is not work eligibility
    } finally { await f.h.stop() }
  })
  it('restores the new binding and applied receipt, and rejects malformed source/seat bindings', async () => {
    const f = fixture(); const c = f.propose()
    expect(validObserverCardState(c.card)).toBe(true)
    expect(validObserverCardState({ ...c.card, source: 'router' })).toBe(false)
    expect(validObserverCardState({ ...c.card, observerBinding: { ...c.card.observerBinding!, target: { kind: 'observer-receipt', session: a, seatId: '' } } })).toBe(false)
    expect(f.choose(c)).toMatchObject({ ok: true }); await f.h.stop()
    const restored = f.open()
    try { expect(restored.observerDecisionReceipts(a)).toMatchObject({ receipts: [{ role: 'approver', human: false }] }); expect(restored.observerDecisionBoard()).toMatchObject([{ observerResult: { role: 'approver', state: 'applied' } }]) }
    finally { await restored.stop() }
  })
  it('recovery rechecks a pending approver after revocation using a real interrupted commit', async () => {
    const f = fixture(); const c = f.propose()
    const interrupt = vi.spyOn(DecisionBook.prototype, 'updateObserverDecision').mockImplementationOnce(() => { throw new Error('fixture interrupt before attempt') })
    expect(f.choose(c)).toMatchObject({ ok: true, state: 'pending' }); interrupt.mockRestore()
    f.h.saveSettings({ approvers: [] }, () => true); await f.h.stop()
    const restored = f.open()
    try { restored.pass(); expect(restored.observerDecisionBoard()).toMatchObject([{ observerResult: { state: 'failed' } }]); expect(f.wake).not.toHaveBeenCalled() }
    finally { await restored.stop() }
  })
  it('refuses effects when append-only audit cannot be written and retains rejected attempts without plaintext', async () => {
    const f = fixture()
    try {
      const c = f.propose(); expect(f.choose(c, b)).toMatchObject({ ok: false, code: 'not-approver' })
      expect(f.audits()).toHaveLength(1); const raw = readFileSync(f.auditPath, 'utf8')
      expect(raw).not.toContain(c.card.question); expect(raw).not.toContain('fixture evidence')
      expect(f.audits()[0]).toMatchObject({ role: 'observer', verdict: 'not-approver', cardHash: expect.stringMatching(/^[0-9a-f]{64}$/) })
    } finally { await f.h.stop() }
    const broken = fixture()
    try { const c = broken.propose(); mkdirSync(broken.auditPath); expect(broken.choose(c)).toMatchObject({ ok: false, code: 'audit' }); expect(broken.h.decisionCards().some(row => row.id === c.id)).toBe(true); expect(broken.wake).not.toHaveBeenCalled() }
    finally { await broken.h.stop() }
  })
  it('keeps router cards outside the new non-observer approver scope and requires a reason even on replay', async () => {
    const f = fixture()
    try {
      const out = f.h.proposeDecision('router', r, 'router-only question', spec)
      const raw = f.h.decisionCards().find(c => c.id === out.id)!
      expect(f.h.observerOrApproverDecide(w, raw.id, raw.observerBinding!.generation, 'o1', 'fixture')).toMatchObject({ ok: false, code: 'card' })
      const c = f.propose(); expect(f.choose(c)).toMatchObject({ ok: true })
      expect(f.h.observerOrApproverDecide(w, c.id, c.generation, 'o1', '')).toMatchObject({ ok: false, code: 'reason' })
      expect(f.h.ownerObserverDecision(c.id, 'observer-correct', c.generation, 'o2', 'owner correction')).toMatchObject({ ok: true })
      expect(f.h.observerDecisionReceipts(a)).toMatchObject({ receipts: [{ human: false, correction: 1 }] })
    } finally { await f.h.stop() }
  })
  it('does not resend a persisted attempt after an interrupted result write', async () => {
    const f = fixture(); const c = f.propose()
    const native = DecisionBook.prototype.updateObserverDecision
    let calls = 0
    const interrupt = vi.spyOn(DecisionBook.prototype, 'updateObserverDecision').mockImplementation(function(card, decision) { if (++calls === 2) throw new Error('fixture interrupted result write'); return native.call(this, card, decision) })
    try { expect(f.choose(c)).toMatchObject({ ok: true, state: 'attempting' }) } finally { interrupt.mockRestore() }
    await f.h.stop(); const restored = f.open()
    try { restored.pass(); expect(restored.observerDecisionBoard()).toMatchObject([{ observerResult: { state: 'unknown' } }]); expect(f.wake).not.toHaveBeenCalled() }
    finally { await restored.stop() }
  })
  it.each(['owner-first', 'auto-first'] as const)('preserves owner control for %s without auto stealing a reservation', async order => {
    const f = fixture()
    try {
      f.h.saveSettings({ autoApprove: { enabled: true, levels: ['P2'], sources: ['observer'], afterMinutes: 15, perHour: 10 } }, () => true)
      const c = f.propose(); f.advance(16 * 60_000)
      if (order === 'auto-first') expect(f.h.autoApproveCards()).toBe(1)
      const native = DecisionBook.prototype.reserveOwnerDecision
      const race = vi.spyOn(DecisionBook.prototype, 'reserveOwnerDecision').mockImplementation(function(card, at, option) { const reserved = native.call(this, card, at, option); expect(f.h.autoApproveCards()).toBe(0); return reserved })
      try { expect(f.h.decide(c.id, 'choose', 'o2', 'owner fixture')).toMatchObject({ ok: true }) } finally { race.mockRestore() }
      expect(f.choose(c)).toMatchObject({ ok: false, code: 'stale' })
    } finally { await f.h.stop() }
  })
  it.each(['auto-first', 'approver-first', 'auto-between-check-and-commit'] as const)('makes one winner for %s', async order => {
    const f = fixture()
    try {
      f.h.saveSettings({ autoApprove: { enabled: true, levels: ['P2'], sources: ['observer'], afterMinutes: 15, perHour: 10 } }, () => true)
      const c = f.propose(); f.advance(16 * 60_000)
      if (order === 'auto-first') { expect(f.h.autoApproveCards()).toBe(1); expect(f.choose(c)).toMatchObject({ ok: false, code: 'stale' }) }
      else if (order === 'approver-first') { expect(f.choose(c)).toMatchObject({ ok: true }); expect(f.h.autoApproveCards()).toBe(0) }
      else {
        const native = DecisionBook.prototype.commitObserverDecision
        const race = vi.spyOn(DecisionBook.prototype, 'commitObserverDecision').mockImplementationOnce(function(card, decision) { f.h.autoApproveCards(); return native.call(this, card, decision) })
        try { expect(f.choose(c)).toMatchObject({ ok: false, code: 'stale' }) } finally { race.mockRestore() }
      }
      const rows = JSON.parse(readFileSync(join(f.home, 'superagent', 'decisions.json'), 'utf8'))
      const saved = rows.find((row: { id: string }) => row.id === c.id)
      expect(Boolean(saved.observerDecision)).toBe(order === 'approver-first')
      expect(Boolean(saved.autoApproved)).toBe(order !== 'approver-first')
    } finally { await f.h.stop() }
  })
})
