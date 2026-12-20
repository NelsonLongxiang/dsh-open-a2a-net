// @vitest-environment node
/**
 * #1488: a member the host unloaded for being idle is woken by the card it is offered. The team offers work to a loaded
 * member first, and a card that starts such a member's wake waits for that wake instead of waking the next one too.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

async function makeTeam(members: string[], released: Set<string>, opts: { wakeStarts?: boolean } = {}) {
  const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
  const { routeItem } = await import('../../src/superagent/host/tools.ts')
  const home = mkdtempSync(join(tmpdir(), 'sa-1488-order-'))
  const workspace = mkdtempSync(join(tmpdir(), 'sa-1488-order-ws-'))
  const offered: string[] = []
  const waking = new Set<string>()
  let seq = 0
  const h = new SuperagentHost({
    canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', ...members], remote: [] } : undefined,
    home,
    logger: { info: () => {}, warn: () => {} },
    interval: () => () => {},
    deliverToSession: (member: string, _text: string, meta?: { ticketId: string; kind: string }) => {
      if (member !== 'session-r' && meta?.ticketId !== undefined) offered.push(member)
      // A released member has no node: the card is refused, and the refusal starts its wake (or, in a wake's quiet
      // period, does not).
      if (released.has(member)) { if (opts.wakeStarts !== false) waking.add(member); return false }
      return { ok: true, messageId: `msg-${String(++seq)}` }
    },
    sessionLoaded: () => true,
    idleReleased: (id: string) => released.has(id),
    waking: (id: string) => waking.has(id),
    sessionBusy: () => false,
    memberTurn: () => ({ quiet: true, text: '' }),
    sessionName: (id: string) => id,
    presetOf: () => undefined,
    workspaceOf: () => workspace,
  } as never)
  expect(h.saveSettings({ canvas: 'team', router: 'session-r' }, () => true, () => undefined)).toMatchObject({ ok: true })
  h.start()
  const accept = (title: string): string => {
    const triggerId = (h.request(title) as { triggerId: string }).triggerId
    h.pass()
    const res = routeItem(h, { trigger_id: triggerId, kind: 'accept', title, scope: 's', reason: 'r' } as never) as { ok?: boolean; ticket_id: string }
    expect(res.ok).toBe(true)
    return res.ticket_id
  }
  /** The wake loaded the member: it is no longer released, and the team retries the work that waited (the host's `woken`). */
  const woken = (member: string): void => { released.delete(member); waking.delete(member); h.resumeHeld() }
  const settle = async (): Promise<void> => { await new Promise(resolve => setTimeout(resolve, 100)) }
  return { h, offered, accept, woken, settle }
}

describe('#1488 work for a team with members the host unloaded for being idle', () => {
  it('goes to a loaded member, and no released member is offered it (none is woken for nothing)', async () => {
    const t = await makeTeam(['session-m1', 'session-m2', 'session-n'], new Set(['session-m1', 'session-m2']))
    try {
      const ticketId = t.accept('核对一份清单')
      await vi.waitFor(() => { expect(t.h.executor.bindingOf('session-n')?.ticketId).toBe(ticketId) })
      await t.settle()
      expect(t.offered).toEqual(['session-n'])
    } finally { t.h.stop() }
  })

  it('waits for the one released member whose wake it started, and that member takes it once woken', async () => {
    const t = await makeTeam(['session-m1', 'session-m2'], new Set(['session-m1', 'session-m2']))
    try {
      const ticketId = t.accept('核对一份清单')
      await vi.waitFor(() => { expect(t.offered).toContain('session-m1') })
      // Every pass offers it to the member whose wake is under way, and to nobody else.
      await t.settle()
      expect(new Set(t.offered)).toEqual(new Set(['session-m1']))
      t.woken('session-m1')
      await vi.waitFor(() => { expect(t.h.executor.bindingOf('session-m1')?.ticketId).toBe(ticketId) })
      await t.settle()
      expect(new Set(t.offered)).toEqual(new Set(['session-m1']))
    } finally { t.h.stop() }
  })

  it('tries the next released member when the card started no wake (a failed wake waits out its quiet period)', async () => {
    const t = await makeTeam(['session-m1', 'session-m2'], new Set(['session-m1', 'session-m2']), { wakeStarts: false })
    try {
      t.accept('核对一份清单')
      await vi.waitFor(() => { expect(new Set(t.offered)).toEqual(new Set(['session-m1', 'session-m2'])) })
      expect(t.offered.slice(0, 2)).toEqual(['session-m1', 'session-m2'])
    } finally { t.h.stop() }
  })
})
