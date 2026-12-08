// @vitest-environment jsdom
/**
 * #1289: the credential summary card shows the accesses it stands for. The host keeps the newest 50 on the card
 * (`accesses`, `accessCount`; src/superagent/host/decisions.ts) and already masks each preview; this bundle reads the
 * four fields it is given and shows them. What is asserted here is that nothing else is read, that only the summary card
 * carries a list, and that the list is the host's — never re-derived, never unmasked.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { ACCESSES_KEPT, cardOf, createDecisionsGroup, isCredentialSummary } from '../../nexus-stage/src/wb-decisions.ts'

const MASKED = 'authorization: [REDACTED]'
const access = (i: number): Record<string, unknown> => ({ at: new Date(Date.UTC(2026, 11, 8, 12, 0, i)).toISOString(), tool: 'a2a_ticket_read', kinds: ['credential', 'header'], preview: `${MASKED} #${String(i)}` })

const summaryCard = (accesses: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'cred-full-1', teamId: 't1', team: '基础设施组', question: '这个会话的未决凭据访问卡已到上限', level: 'P0',
  options: ['知道了', '停止'], recommended: '知道了', reason: '已记 3 次', source: 'health', by: 'credential-full:s1',
  accesses, accessCount: 3, ...extra,
})

afterEach(() => { document.body.innerHTML = '' })

describe('#1289 the access list on the credential summary card', () => {
  it('keeps what the host wrote: time, tool, kinds and the masked preview', () => {
    const card = cardOf(summaryCard([access(1), access(2)]))
    expect(card?.accesses).toHaveLength(2)
    expect(card?.accesses?.[0]).toEqual({ at: '2026-12-08T12:00:01.000Z', tool: 'a2a_ticket_read', kinds: ['credential', 'header'], preview: `${MASKED} #1` })
    expect(card?.accessCount).toBe(3)
  })

  it('drops a record that is not the shape the host writes, and keeps the rest', () => {
    const card = cardOf(summaryCard([{ at: 'not-a-time' }, access(1), { at: 'x', tool: 'a2a_ticket_read' }, { at: 'x', tool: 't', preview: 'p' }]))
    expect(card?.accesses).toHaveLength(2)
    expect(card?.accesses?.map(a => a.at)).toEqual(['2026-12-08T12:00:01.000Z', 'x'])
  })

  it('caps the list at what the host keeps', () => {
    const many = Array.from({ length: ACCESSES_KEPT + 10 }, (_v, i) => access(i % 60))
    const card = cardOf(summaryCard(many))
    expect(card?.accesses).toHaveLength(ACCESSES_KEPT)
  })

  it('carries no list on any other card, even when the payload holds one', () => {
    const ticket = cardOf({ id: 'c2', teamId: 't1', team: 'x', question: 'q', level: 'P1', options: ['ok'], recommended: '', source: 'router', by: 's', accesses: [access(1)] })
    expect(ticket).toBeDefined()
    expect(ticket?.accesses).toBeUndefined()
    expect(isCredentialSummary({ source: 'health', by: 'other:s' })).toBe(false)
  })

  it('renders one row per access with its time, tool, kinds and masked preview, folded away', async () => {
    const group = createDecisionsGroup({
      list: () => Promise.resolve({ decisions: [summaryCard([access(1), access(2), access(3)])] }),
      decide: () => Promise.resolve({ status: 200, body: {} }),
    })
    document.body.append(group.root)
    await group.refresh()
    const details = group.root.querySelector('details.wb-sa-access-log')
    expect(details).not.toBeNull()
    expect(details?.hasAttribute('open')).toBe(false)
    expect(details?.querySelector('summary')?.textContent).toContain('访问记录 3 条')
    expect(details?.querySelectorAll('.wb-sa-access-row')).toHaveLength(3)
    const first = details?.querySelector('.wb-sa-access-row')
    expect(first?.querySelector('.wb-sa-access-tool')?.textContent).toBe('a2a_ticket_read')
    expect(first?.querySelector('.wb-sa-access-kinds')?.textContent).toBe('credential、header')
    expect(first?.querySelector('.wb-sa-access-at')?.textContent).toMatch(/^2026-12-08 \d{2}:\d{2}:\d{2}$/)
    const previews = [...(details?.querySelectorAll('.wb-sa-access-preview') ?? [])].map(n => n.textContent)
    expect(previews).toHaveLength(3)
    expect(previews.every(p => p?.startsWith('authorization: [REDACTED]'))).toBe(true)
  })

  it('shows the total when the host counted more than it kept', async () => {
    const group = createDecisionsGroup({
      list: () => Promise.resolve({ decisions: [summaryCard([access(1)], { accessCount: 812 })] }),
      decide: () => Promise.resolve({ status: 200, body: {} }),
    })
    document.body.append(group.root)
    await group.refresh()
    expect(group.root.querySelector('.wb-sa-access-log-head')?.textContent).toContain('共 812 次')
  })

  it('renders no list at all when the card has none', async () => {
    const group = createDecisionsGroup({
      list: () => Promise.resolve({ decisions: [{ id: 'c3', teamId: 't1', team: 'x', question: 'q', level: 'P1', options: ['ok'], recommended: '', source: 'router', by: 's' }] }),
      decide: () => Promise.resolve({ status: 200, body: {} }),
    })
    document.body.append(group.root)
    await group.refresh()
    expect(group.root.querySelector('.wb-sa-access-log')).toBeNull()
  })
})