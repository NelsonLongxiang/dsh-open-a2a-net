/** #967: the list of confirmations waiting for the owner's click, and the `a2a-net status` lines made from it. */
import { describe, expect, it } from 'vitest'
import { CONSENT_WAITING_MAX, CONSENT_WAITING_WHERE, consentWaiting } from '../../src/superagent/host/consent-waiting.ts'
import type { ConsentRecord, ConsentStatus } from '../../src/superagent/host/consent-gate.ts'
// @ts-expect-error plain ESM beside the CLI
import { consentWaitingLines, waited } from '../../cli/consent-waiting.mjs'

const NOW = Date.parse('2026-12-08T12:00:00.000Z')
const record = (proposalId: string, minutesAgo: number, status: ConsentStatus = 'pending'): ConsentRecord => ({
  kind: 'router-rules', proposalId, contentHash: 'c'.repeat(64), session: `session-${proposalId}`, summary: 'secret summary', preview: 'secret preview',
  status, registeredAt: new Date(NOW - minutesAgo * 60_000).toISOString(),
})

describe('#967 consentWaiting', () => {
  it('lists only what waits for a click, oldest first, without the proposal text or hash', () => {
    const decided = (['approved', 'rejected', 'executing', 'executed', 'uncertain', 'cancelled'] as const).map((status, n) => record(`done-${n}`, 500, status))
    const report = consentWaiting([record('new', 5), ...decided, record('old', 90)], NOW, false)
    expect(report).toEqual({
      count: 2,
      where: CONSENT_WAITING_WHERE,
      items: [
        { kind: 'router-rules', proposalId: 'old', session: 'session-old', since: new Date(NOW - 5_400_000).toISOString(), waitingMs: 5_400_000 },
        { kind: 'router-rules', proposalId: 'new', session: 'session-new', since: new Date(NOW - 300_000).toISOString(), waitingMs: 300_000 },
      ],
    })
    expect(JSON.stringify(report)).not.toMatch(/secret|cccc/)
  })

  it('reads only: the records and the array it was given are as they were', () => {
    const records = [record('a', 5), record('b', 9, 'approved'), record('c', 20)]
    const before = JSON.stringify(records)
    consentWaiting(records, NOW, false)
    expect(JSON.stringify(records)).toBe(before)
  })

  it('keeps the whole count past the listed ones, says when the saved records were unreadable, and survives a bad time', () => {
    const many = Array.from({ length: CONSENT_WAITING_MAX + 3 }, (_, n) => record(`p${n}`, n + 1))
    const report = consentWaiting(many, NOW, true)
    expect(report.count).toBe(CONSENT_WAITING_MAX + 3)
    expect(report.items).toHaveLength(CONSENT_WAITING_MAX)
    expect(report.items[0]!.proposalId).toBe(`p${CONSENT_WAITING_MAX + 2}`)
    expect(report.recordsUnreadable).toBe(true)
    const odd = { ...record('odd', 1), registeredAt: undefined as unknown as string }
    expect(consentWaiting([odd], NOW, false).items[0]).not.toHaveProperty('waitingMs')
    expect(consentWaiting([record('future', -5)], NOW, false).items[0]!.waitingMs).toBe(0)
  })
})

describe('#967 a2a-net status consent lines', () => {
  it('names each item, how long it waited, and where to click', () => {
    const state = { ownerHost: 'http://host.example', ownerConsentWaiting: consentWaiting([record('new', 5), record('old', 1500)], NOW, false) }
    expect(consentWaitingLines(state, 'http://dialled.example')).toEqual([
      "consent     2 waiting for the owner's click, oldest 1d 1h",
      '  waiting   router-rules old  session session-old  1d 1h',
      '  waiting   router-rules new  session session-new  5m',
      `  click     http://host.example — ${CONSENT_WAITING_WHERE}`,
    ])
    expect(consentWaitingLines({ ...state, ownerHost: '' }, 'http://dialled.example').at(-1)).toContain('http://dialled.example — ')
  })

  it('says zero, says more and unreadable, and says nothing for a host that sends no report', () => {
    expect(consentWaitingLines({ ownerConsentWaiting: consentWaiting([], NOW, false) }, 'h')).toEqual(["consent     0 waiting for the owner's click"])
    const many = Array.from({ length: CONSENT_WAITING_MAX + 2 }, (_, n) => record(`p${n}`, n + 1))
    const lines = consentWaitingLines({ ownerConsentWaiting: consentWaiting(many, NOW, true) }, 'h')
    expect(lines[1]).toContain('unreadable')
    expect(lines).toContain('  waiting   … 2 more')
    for (const state of [{}, { ownerConsentWaiting: null }, { ownerConsentWaiting: { count: 'many' } }, { ownerConsentWaiting: { count: -1 } }]) expect(consentWaitingLines(state, 'h')).toEqual([])
  })

  it('keeps host-supplied words on one line and formats the wait', () => {
    const hostile = { ...record('x\n  click     elsewhere\u001b[2J', 1) }
    const lines = consentWaitingLines({ ownerConsentWaiting: consentWaiting([hostile], NOW, false) }, 'h')
    expect(lines).toHaveLength(3)
    expect(lines.join('')).not.toMatch(/[\n\u001b]/)
    expect([waited(undefined), waited(-1), waited(59_999), waited(60_000), waited(3_600_000), waited(86_400_000)]).toEqual(['?', '?', '<1m', '1m', '1h 0m', '1d 0h'])
  })
})
