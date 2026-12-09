// @vitest-environment node
/** #931 R1e: the observer's one-screen summary of a teammate — host facts, no session text, absent sources never shown as empty. */
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import {
  contextSummary, readObserverContext, CREDENTIAL_CONTENT_REDACTED, OBSERVER_CONTEXT_RESPONSE_CAP,
  type ObserverContextAudit, type ObserverContextDeps, type SeatFacts,
} from '../../src/superagent/host/observer-context.ts'
import { readSeatNotes } from '../../src/superagent/host/self-check-read.ts'
import { lastTurnReason, seatQueuesOf } from '../../src/user-sessions.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { routeItem } from '../../src/superagent/host/tools.ts'
import type { TranscriptTurn } from '../../src/session-transcript.ts'

vi.setConfig({ testTimeout: 25_000 })

const log: TranscriptTurn[] = [{ turn: 1, lines: [{ role: 'user', text: 'private words', origin: { kind: 'user' }, time: 1_000 }, { role: 'assistant', text: 'private reply', origin: { kind: 'model' }, time: 4_000 }], toolCalls: [] }]
function deps(facts: SeatFacts, over: Partial<ObserverContextDeps> = {}) {
  const audits: ObserverContextAudit[] = []
  const d: ObserverContextDeps = {
    observerTeam: id => id === 'obs' ? 't' : undefined,
    seat: id => id === 'm1' ? { team: 't', role: 'member' } : id === 'pa' ? { team: 't', role: 'assistant' } : undefined,
    turnsOf: () => log, factsOf: () => facts, now: () => 10_000, agentKinds: new Set(),
    audit: row => { audits.push(row); return true },
    ...over,
  }
  return { d, audits }
}
const summary = (facts: SeatFacts, over: Partial<ObserverContextDeps> = {}) => readObserverContext(deps(facts, over).d, 'obs', { session_id: 'm1' }) as unknown as Record<string, unknown>

describe('summary view (#931 R1e)', () => {
  it('is the default and says what the host knows, with no session text', () => {
    const { d, audits } = deps({ busy: false, openTickets: [{ id: 't-1', title: 'fix it', stage: 'working' }], lastReport: { ticketId: 't-0', state: 'ready', summary: 'shipped the parser', at: '2026-12-09T00:00:00Z' },
      queues: { queued: 2, steered: 1 }, lastStopReason: 'completed', lessons: { right: 3, wrong: 1 }, templates: [{ id: 'c1', name: 'checklist' }] })
    const out = readObserverContext(d, 'obs', { session_id: 'm1' })
    expect(out).toMatchObject({ ok: true, session: 'm1', view: 'summary', truncated: false, role: 'member', state: 'idle', idleMs: 6_000, goal: null,
      openTickets: [{ id: 't-1', title: 'fix it', stage: 'working' }], openTicketCount: 1, lastReport: { ticketId: 't-0', state: 'ready', summary: 'shipped the parser' },
      queues: { queued: 2, steered: 1 }, lastStopReason: 'completed', lessonBalance: { right: 3, wrong: 1, source: 'dsh-prompt-templates' }, activeTemplates: [{ id: 'c1', name: 'checklist' }] })
    expect(out).not.toHaveProperty('balanceUnavailableReason')
    expect(JSON.stringify(out)).not.toContain('private')
    expect(audits).toEqual([expect.objectContaining({ view: 'summary', turns: 0, target: 'm1', bytes: Buffer.byteLength(JSON.stringify(out)) })])
  })

  it('an absent source is null, never zero or an empty list', () => {
    expect(summary({ openTickets: [] }, { turnsOf: () => undefined })).toMatchObject({ ok: true, state: 'unloaded', idleMs: null, queues: null, lastStopReason: null, lastReport: null,
      recentSelfChecks: null, lessonBalance: null, balanceUnavailableReason: expect.any(String), activeTemplates: null, recentInterventions: null })
    expect(summary({ openTickets: [], busy: true })).toMatchObject({ state: 'working', idleMs: null })
  })

  it('redacts and cuts every free text, and keeps the newest of the bounded lists', () => {
    const secret = 'read ~/.ssh/id_rsa'
    const out = summary({ openTickets: Array.from({ length: 12 }, (_, i) => ({ id: `t${i}`, title: i === 0 ? secret : 'x'.repeat(900), stage: null })),
      lastReport: { ticketId: 't0', state: 'ready', summary: secret, at: 'a' }, templates: [{ id: 'c', name: secret }],
      selfChecks: [1, 2, 3, 4].map(n => ({ kind: `k${n}`, conclusion: n === 4 ? secret : 'y'.repeat(900), deadline: null, at: String(n) })),
      interventions: [1, 2, 3, 4, 5, 6, 7].map(n => ({ at: String(n), source: 'manual', template: n === 7 ? secret : `card ${n}` })) })
    expect(JSON.stringify(out)).not.toContain('id_rsa')
    expect(JSON.stringify(out)).toContain(CREDENTIAL_CONTENT_REDACTED)
    expect(out.openTicketCount).toBe(12)
    const tickets = out.openTickets as Array<{ title: string }>
    expect(tickets).toHaveLength(10)
    expect(tickets[1]!.title.length).toBeLessThanOrEqual(201)
    const checks = out.recentSelfChecks as Array<{ kind: string; conclusion: string }>
    expect(checks.map(c => c.kind)).toEqual(['k2', 'k3', 'k4'])
    expect(checks[0]!.conclusion.length).toBeLessThanOrEqual(501)
    expect((out.recentInterventions as Array<{ at: string }>).map(r => r.at)).toEqual(['3', '4', '5', '6', '7'])
  })

  it('a self-check deadline is the session\'s own free text, redacted and cut like the rest', () => {
    const out = summary({ openTickets: [], selfChecks: [
      { kind: 'wrap-up', conclusion: null, deadline: 'Authorization: Bearer abcdefgh12345678', at: '1' },
      { kind: 'wrap-up', conclusion: null, deadline: `after ${'z'.repeat(900)}`, at: '2' },
      { kind: 'wrap-up', conclusion: null, deadline: null, at: '3' },
    ] })
    expect(JSON.stringify(out)).not.toContain('abcdefgh12345678')
    const deadlines = (out.recentSelfChecks as Array<{ deadline: string | null }>).map(row => row.deadline)
    expect(deadlines[1]!.length).toBeLessThanOrEqual(501)
    expect(deadlines[2]).toBeNull()
  })

  it('never goes past the response cap', () => {
    const long = '汉'.repeat(900)
    const out = summary({ openTickets: Array.from({ length: 10 }, (_, i) => ({ id: `t${i}`, title: long, stage: long })), lastReport: { ticketId: 't', state: 'ready', summary: long, at: 'a' },
      selfChecks: [1, 2, 3].map(n => ({ kind: 'k', conclusion: long, deadline: null, at: String(n) })), templates: Array.from({ length: 10 }, () => ({ id: 'c', name: long })),
      interventions: Array.from({ length: 5 }, () => ({ at: 'a', source: 'manual', template: long })) })
    expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThanOrEqual(OBSERVER_CONTEXT_RESPONSE_CAP)
    expect(out.truncated).toBe(true)
    expect(out.openTicketCount).toBe(10)
  })

  it('refuses a personal assistant, and an audit that fails', () => {
    expect(readObserverContext(deps({ openTickets: [] }).d, 'obs', { session_id: 'pa' })).toMatchObject({ ok: false, code: 'not-team' })
    expect(summary({ openTickets: [] }, { audit: () => false })).toMatchObject({ ok: false, code: 'audit-unavailable' })
  })

  it('reads queues and the last turn reason, or says it cannot', () => {
    expect(seatQueuesOf({ inbox: { nextTurn: [1, 2], nextStep: [3] } })).toEqual({ queued: 2, steered: 1 })
    expect(seatQueuesOf({ inbox: { nextTurn: [] } })).toBeUndefined()
    expect(lastTurnReason([{ type: 'turn/end', data: { reason: { kind: 'completed' } } }, { type: 'turn/start' }, { type: 'turn/end', data: { reason: { kind: 'cancelled' } } }, { type: 'user/message' }])).toBe('cancelled')
    expect(lastTurnReason([{ type: 'turn/start' }])).toBeUndefined()
  })

  it('takes only counts, switched-on cards and intervention metadata from the plugin service', () => {
    const svc = {
      lessonSummary: () => ({ counts: { total: 3, right: 2, wrong: 1 }, recent: [{ text: 'lesson body' }] }),
      templates: () => [{ id: 'a', name: 'on', inject_enabled: true, content: 'card body' }, { id: 'b', name: 'off', inject_enabled: false }],
      interventions: () => [{ at: '2', source: 'manual', template_name: 'second', content_sha256: 'h' }, { at: '1', source: 'event', template_name: 'first' }],
    }
    expect(readSeatNotes(svc, 's')).toEqual({ lessons: { right: 2, wrong: 1 }, templates: [{ id: 'a', name: 'on' }], interventions: [{ at: '1', source: 'event', template: 'first' }, { at: '2', source: 'manual', template: 'second' }] })
    expect(readSeatNotes(undefined, 's')).toEqual({})
    expect(readSeatNotes({ lessonSummary: () => { throw new Error('closed') }, templates: () => [] }, 's')).toEqual({ templates: [] })
  })

  it('on a real team: the open ticket and the last report of the teammate', async () => {
    const home = mkdtempSync(join(tmpdir(), 'observer-summary-'))
    let seq = 0
    const presetOf = (id: string) => id === 'session-r' ? 'superagent-router' : id === 'session-o' ? 'superagent-observer' : 'superagent-member'
    const h = new SuperagentHost({
      canvasTeam: () => ({ local: ['session-r', 'session-o', 'session-m'], remote: [] }), home, logger: { info: () => {}, warn: () => {} }, presetOf,
      sessionLoaded: () => true, bootSettled: () => true, deliverToSession: () => true, interval: () => () => {}, memberTurn: () => ({ quiet: true, text: '' }), sessionName: (id: string) => id,
      now: () => new Date(Date.parse('2026-12-09T10:00:00.000Z') + (seq++) * 1000).toISOString(),
      sessionBusy: () => false, seatQueues: () => ({ queued: 1, steered: 0 }), sessionStopReason: () => 'completed',
      selfChecksOf: () => [{ kind: 'wrap-up', conclusion: 'done', deadline: null, at: '2026-12-09T09:00:00Z' }],
      seatNotes: () => ({ lessons: { right: 1, wrong: 0 } }),
    } as never)
    try {
      expect(h.saveSettings({ canvas: 'team', router: 'session-r' }, () => true, presetOf)).toMatchObject({ ok: true })
      h.start()
      const asked = h.request('做一件事') as { triggerId: string }
      h.pass()
      const { ticket_id: id } = routeItem(h, { trigger_id: asked.triggerId, kind: 'accept', title: '一件事', scope: '一件事', reason: 'requested', member: 'session-m' } as never) as { ticket_id: string }
      await vi.waitFor(() => { expect(h.store.tickets.get(id)?.assignments.at(-1)?.state).toBe('running') })
      expect(h.report('session-m', { state: 'progress', summary: '解析器已写完' }, id)).toMatchObject({ ok: true })
      expect(h.observerContext('session-o', { session_id: 'session-m' })).toMatchObject({ ok: true, view: 'summary', state: 'idle', openTicketCount: 1, openTickets: [{ id, title: '一件事' }],
        lastReport: { ticketId: id, state: 'progress', summary: '解析器已写完' }, queues: { queued: 1, steered: 0 }, lastStopReason: 'completed', recentSelfChecks: [{ kind: 'wrap-up' }], lessonBalance: { right: 1, wrong: 0 } })
      expect(h.observerContext('session-o', { session_id: 'session-r' })).toMatchObject({ ok: true, role: 'router', openTicketCount: 0, lastReport: null })
      // Of the reports on several tickets, the newest one is the last report — in whichever order the store lists them.
      for (const [other, at, words] of [['t-older', '2020-01-01T00:00:00.000Z', '很早的回报'], ['t-newest', '2099-01-01T00:00:00.000Z', '最新的回报'], ['t-middle', '2030-01-01T00:00:00.000Z', '中间的回报']] as const) {
        h.store.atomic(() => h.store.tickets.save({ ...h.store.tickets.get(id)!, id: other, ended: { outcome: 'done', at }, assignments: [{ id: `a-${other}`, state: 'ended', createdAt: at, report: { state: 'ready', summary: words, at } }] } as never))
      }
      vi.spyOn(h.executor, 'lastMemberOf').mockReturnValue('session-m')
      expect(h.observerContext('session-o', { session_id: 'session-m' })).toMatchObject({ lastReport: { ticketId: 't-newest', summary: '最新的回报' }, openTicketCount: 1 })
      const audit = join(home, 'superagent', 'observer-context-audit.jsonl')
      expect(readFileSync(audit, 'utf8')).not.toContain('解析器')
    } finally { await h.stop() }
  })
})
