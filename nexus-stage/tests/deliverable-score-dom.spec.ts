// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSuperagentPane, type SaState, type SaTicket } from '../src/wb-superagent.ts'
const ticket: SaTicket = { id: 'final-ticket', title: 'usable result', createdAt: '2026-11-25T00:00:00Z', updatedAt: '2026-11-25T00:00:00Z', mandate: { strength: 'explicit', scope: 'only this result', basis: { via: 'addressed' }, actor: { source: 'workbench', id: 'owner' } }, channels: [], assignments: [], inputs: [], stage: null, ended: { at: '2026-11-25T00:00:00Z', outcome: 'completed' } }
const row = { deliverableId: ticket.id, displayId: 'Team-final-ti', ticketIds: [ticket.id], result: '<img src=x onerror=alert(1)>', to: 'owner', rework: 1, ownerScore: 3, ownerReason: 'original', scoredAt: '2026-11-24T00:00:00Z', window: { start: '2026-11-23T00:00:00Z', end: '2026-11-25T00:00:00Z' } }
const state = (over: Partial<SaState> = {}): SaState => ({ settings: { canvas: 'team', router: 'router', members: ['member'], acceptMode: 'observe', paused: false, sources: { workbench: true, a2a: false }, remoteMembers: [] }, selectedTeam: '1234abcd', policyVersion: 'v', a2a: { enabled: false, address: null, health: {} }, executor: { bindings: [] }, threads: [], tickets: [ticket], deliverables: [row], deliverablesReady: true, ...over })
afterEach(() => { document.body.replaceChildren(); window.localStorage?.clear() })
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve() }
describe('delivery owner scoring on the actual ticket card', () => {
  it('uses plain text, exact full id and captured team, with one in-flight score request', async () => {
    let finish!: (x: Record<string, unknown>) => void
    const score = vi.fn(() => new Promise<Record<string, unknown>>(r => { finish = r })), refresh = vi.fn()
    const pane = createSuperagentPane({ act: vi.fn(async () => ({ ok: true })), refresh, scoreDeliverable: score })
    document.body.appendChild(pane.root); pane.update(state(), [], Date.now()); pane.select('tickets')
    expect(pane.root.textContent).toContain('退改后待重评'); expect(pane.root.querySelector('img')).toBeNull()
    const buttons = [...pane.root.querySelectorAll<HTMLButtonElement>('button[aria-label*="评分"]')]
    expect(buttons).toHaveLength(5)
    expect(buttons[2]!.getAttribute('aria-pressed')).toBe('true')
    const reason = pane.root.querySelector<HTMLInputElement>('input[aria-label^="交付评分理由"]')!
    reason.value = 'reviewed result'; buttons[4]!.click(); buttons[4]!.click()
    expect(score).toHaveBeenCalledTimes(1)
    expect(score).toHaveBeenCalledWith({ teamId: '1234abcd', id: ticket.id, score: 5, reason: 'reviewed result' })
    expect(buttons.every(b => b.disabled)).toBe(true)
    finish({ ok: true }); await flush(); expect(refresh).toHaveBeenCalledTimes(1)
  })
  it('renders no score control for intermediate tickets or unavailable storage', () => {
    const pane = createSuperagentPane({ act: vi.fn(async () => ({ ok: true })), refresh() {}, scoreDeliverable: vi.fn(async () => ({ ok: true })) })
    document.body.appendChild(pane.root); pane.update(state({ deliverables: [] }), [], Date.now()); pane.select('tickets')
    expect(pane.root.querySelectorAll('button[aria-label*="评分"]')).toHaveLength(0)
    pane.update(state({ deliverablesReady: false }), [], Date.now() + 1000)
    expect(pane.root.querySelectorAll('button[aria-label*="评分"]')).toHaveLength(0)
  })
  it('does not write through a stale detached card after switching teams', () => {
    const score = vi.fn(async () => ({ ok: true }))
    const pane = createSuperagentPane({ act: vi.fn(async () => ({ ok: true })), refresh() {}, scoreDeliverable: score })
    document.body.appendChild(pane.root); pane.update(state(), [], Date.now()); pane.select('tickets')
    const old = pane.root.querySelector<HTMLButtonElement>('button[aria-label*="评分"]')!
    pane.update(state({ selectedTeam: 'other', deliverables: [] }), [], Date.now() + 1000)
    old.click(); expect(score).not.toHaveBeenCalled()
  })
  it('shares the in-flight lock across same-team polling redraws and related ticket cards', async () => {
    let finish!: (out: Record<string, unknown>) => void
    const score = vi.fn(() => new Promise<Record<string, unknown>>(resolve => { finish = resolve }))
    const refresh = vi.fn(), pane = createSuperagentPane({ act: vi.fn(async () => ({ ok: true })), refresh, scoreDeliverable: score })
    document.body.appendChild(pane.root)
    const related = { ...ticket, id: 'related-ticket' }, relatedRow = { ...row, ticketIds: [ticket.id, related.id] }
    const start = Date.now()
    pane.update(state({ tickets: [ticket, related], deliverables: [relatedRow] }), [], start); pane.select('tickets')
    pane.root.querySelector<HTMLButtonElement>('button[aria-label*="评分"]')!.click()
    pane.update(state({ tickets: [{ ...ticket, title: 'poll changed title' }, related], deliverables: [relatedRow] }), [], start + 61_000)
    const fresh = [...pane.root.querySelectorAll<HTMLButtonElement>('button[aria-label*="评分"]')]
    expect(fresh).toHaveLength(10); expect(fresh.every(b => b.disabled)).toBe(true)
    fresh.at(-1)!.click(); expect(score).toHaveBeenCalledTimes(1)
    finish({ ok: true }); await flush()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(fresh.every(b => !b.disabled)).toBe(true)
  })
  it('does not show an old response as confirmation after leaving and returning to the team', async () => {
    let finish!: (out: Record<string, unknown>) => void
    const score = vi.fn(() => new Promise<Record<string, unknown>>(resolve => { finish = resolve })), refresh = vi.fn()
    const pane = createSuperagentPane({ act: vi.fn(async () => ({ ok: true })), refresh, scoreDeliverable: score })
    document.body.appendChild(pane.root); pane.update(state(), [], Date.now()); pane.select('tickets')
    pane.root.querySelector<HTMLButtonElement>('button[aria-label*="评分"]')!.click()
    pane.update(state({ selectedTeam: 'other', deliverables: [] }), [], Date.now() + 1)
    pane.update(state(), [], Date.now() + 2)
    expect([...pane.root.querySelectorAll<HTMLButtonElement>('button[aria-label*="评分"]')].every(b => b.disabled)).toBe(true)
    finish({ ok: true }); await flush()
    expect(refresh).not.toHaveBeenCalled(); expect(pane.root.textContent).not.toContain('已评分')
  })
  it('renders skip disposition as 不评 and keeps the score reason input empty (#1246 review #2)', async () => {
    const score = vi.fn(async () => ({ ok: true })), refresh = vi.fn()
    const pane = createSuperagentPane({ act: vi.fn(async () => ({ ok: true })), refresh, scoreDeliverable: score })
    const skippedRow = {
      deliverableId: ticket.id, displayId: 'Team-final-ti', ticketIds: [ticket.id],
      result: 'interim draft', to: 'owner', rework: 0,
      disposition: 'skip' as const, ownerReason: '<img src=x onerror=alert(1)> 中间过程单',
      skippedAt: '2026-11-25T01:00:00Z', skippedBy: 'browser-owner',
      window: { start: '2026-11-23T00:00:00Z', end: '2026-11-25T00:00:00Z' },
    }
    document.body.appendChild(pane.root)
    pane.update(state({ deliverables: [skippedRow] }), [], Date.now()); pane.select('tickets')
    expect(pane.root.textContent).toContain('不评')
    expect(pane.root.textContent).toContain('中间过程单')
    expect(pane.root.textContent).not.toContain('未评分')
    expect(pane.root.querySelector('img')).toBeNull()
    const reason = pane.root.querySelector<HTMLInputElement>('input[aria-label^="交付评分理由"]')!
    expect(reason.value).toBe('')
    const buttons = [...pane.root.querySelectorAll<HTMLButtonElement>('button[aria-label*="评分"]')]
    expect(buttons.every(b => b.getAttribute('aria-pressed') === 'false')).toBe(true)
    buttons[3]!.click(); await flush()
    expect(score).toHaveBeenCalledWith({ teamId: '1234abcd', id: ticket.id, score: 4, reason: '' })
  })
})
