// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSuperagentPane, type SaState, type SaTicket } from '../src/wb-superagent.ts'
const ticket: SaTicket = { id: 'final-ticket', title: 'usable result', createdAt: '2026-11-25T00:00:00Z', updatedAt: '2026-11-25T00:00:00Z', mandate: { strength: 'explicit', scope: 'only this result', basis: { via: 'addressed' }, actor: { source: 'workbench', id: 'owner' } }, channels: [], assignments: [], inputs: [], stage: null, ended: { at: '2026-11-25T00:00:00Z', outcome: 'completed' } }
const row = { deliverableId: ticket.id, displayId: 'Team-final-ti', ticketIds: [ticket.id], result: '<img src=x onerror=alert(1)>', to: 'owner', rework: 1, ownerScore: 3, ownerReason: 'original', scoredAt: '2026-11-24T00:00:00Z', window: { start: '2026-11-23T00:00:00Z', end: '2026-11-25T00:00:00Z' } }
const state = (over: Partial<SaState> = {}): SaState => ({ settings: { canvas: 'team', router: 'router', members: ['member'], acceptMode: 'observe', paused: false, sources: { workbench: true, a2a: false }, remoteMembers: [] }, selectedTeam: '1234abcd', policyVersion: 'v', a2a: { enabled: false, address: null, health: {} }, executor: { bindings: [] }, threads: [], tickets: [ticket], deliverables: [row], deliverablesReady: true, ...over })
afterEach(() => { document.body.replaceChildren(); localStorage.clear() })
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
})
