// @vitest-environment node
/**
 * Standing ruling (finance card d-d5743b2f): an old outbound request the network ledger has already archived (an answer,
 * a refusal from the other side, an abandon) or dead-lettered raises no `receipt-unsettled` health problem; the team is
 * told again only when its standing moves back to owed. Real SuperagentHost and real HealthReminders.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
vi.setConfig({ testTimeout: 25_000 })
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { type ToolRunContext } from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { apply } from '../../src/index.ts'
import { TaskLedger } from '../../src/task-ledger.ts'
import type { Trigger } from '../../src/superagent/upstream/dsh-superagent/src/core/index.ts'
import { HealthReminders, HEALTH_TICK_MS } from '../../src/superagent/host/health-reminders.ts'

type Standing = 'pending' | 'dead' | 'archived' | undefined
const OUT = 'direct-out000001', REVIEW = 'direct-rv0001'
const canvasOf = (local: readonly string[]) => (name: string) => name === 'team' ? { local, remote: [] } : undefined
const wb = (id: string): Trigger => ({ id, source: 'workbench', threads: [{ source: 'workbench', id: 't1' }], actor: { source: 'workbench', id: 'owner' }, human: true, addressed: 'direct',
  at: '2026-11-24T00:00:01Z', text: 'request ' + id, channel: { source: 'workbench', thread: 't1', address: { trigger: id } }, meta: {} })

/** A team with one unsettled outbound request and one unsettled review, and a ledger whose standing per task the test moves. */
async function team(initial: Record<string, Standing>, withLookup = true) {
  const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
  const { routeItem } = await import('../../src/superagent/host/tools.ts')
  const home = mkdtempSync(join(tmpdir(), 'sa-quiet-'))
  const standing: Record<string, Standing> = { ...initial }
  const calls: string[] = []
  let broken = false
  const outboundStanding = (task: string): Standing => { calls.push(task); if (broken) throw Error('ledger unreadable'); return standing[task] }
  const host = new SuperagentHost({ canvasTeam: canvasOf(['session-r', 'session-m']), home, logger: { info: () => {}, warn: () => {} },
    deliverToSession: () => true, interval: () => () => {}, sessionLoaded: () => true, outboundStanding } as never)
  expect(host.saveSettings({ canvas: 'team', router: 'session-r' }, () => true)).toMatchObject({ ok: true })
  host.engine.receive(wb('1')); host.pass()
  expect(routeItem(host, { trigger_id: '1', kind: 'accept', title: '调研', scope: 's', reason: 'asked' })).toMatchObject({ ok: true })
  const ticketId = host.store.tickets.list()[0]!.id
  mkdirSync(join(home, 'superagent'), { recursive: true })
  writeFileSync(join(home, 'superagent', 'outbound.json'), JSON.stringify({ c1: { card: 'c1', ticketId, address: 'dsh/canvas/other', text: '原文', by: 'session-r', at: '2026-11-24T00:00:02Z',
    state: 'sent', task: OUT, unsettled: [{ key: 'r-1', at: '2026-11-24T00:00:04Z', settlement: 'refused', reason: 'settler-off-chain' }] } }))
  writeFileSync(join(home, 'superagent', 'reviews.json'), JSON.stringify({ 'o/net#7': { thread: 'o/net#7', ticketId, head: 'abcdef1234567890', task: REVIEW, reviewer: 'dsh/f49961b0',
    at: '2026-11-24T00:00:02Z', unsettled: [{ key: 'v-1', at: '2026-11-24T00:00:05Z', settlement: 'none', reason: 'not-payer' }] } }))
  const fresh = new SuperagentHost({ canvasTeam: canvasOf(['session-r', 'session-m']), home, logger: { info: () => {}, warn: () => {} },
    deliverToSession: () => true, interval: () => () => {}, sessionLoaded: () => true, ...(withLookup ? { outboundStanding } : {}) } as never)
  const unsettled = () => fresh.health().filter(p => p.code === 'receipt-unsettled')
  return { home, ticketId, fresh, standing, calls, unsettled, breakLedger: () => { broken = true } }
}

describe('receipt-unsettled and the ledger standing of the request', () => {
  it.each(['archived', 'dead'] as const)('a %s request and a %s review raise no problem', async state => {
    const t = await team({ [OUT]: state, [REVIEW]: state })
    expect(t.unsettled()).toEqual([])
    expect(t.calls).toEqual(expect.arrayContaining([OUT, REVIEW]))
  })

  it('one that is still owed, and one the ledger has no row for, are reported as before', async () => {
    const owed = await team({ [OUT]: 'pending', [REVIEW]: undefined })
    expect(owed.unsettled().map(p => p.task).sort()).toEqual([OUT, REVIEW])
    const mixed = await team({ [OUT]: 'archived', [REVIEW]: 'pending' })
    expect(mixed.unsettled().map(p => p.task)).toEqual([REVIEW])
  })

  it('a ledger that cannot be read does not hide the problem', async () => {
    const t = await team({ [OUT]: 'archived', [REVIEW]: 'archived' })
    expect(t.unsettled()).toEqual([])
    t.breakLedger()
    expect(t.unsettled().map(p => p.task).sort()).toEqual([OUT, REVIEW])
  })

  it('a host without the ledger lookup behaves as before: both problems are reported', async () => {
    const t = await team({ [OUT]: 'archived', [REVIEW]: 'archived' }, false)
    expect(t.unsettled().map(p => p.task).sort()).toEqual([OUT, REVIEW])
    expect(t.calls).toEqual([])
  })

  it('over the timer: owed is told once, archived and dead say nothing for days, owed again is told again', async () => {
    const t = await team({ [OUT]: 'pending', [REVIEW]: 'archived' })
    const told: string[] = [], raised: string[] = []
    const T0 = Date.parse('2026-12-05T00:00:00Z')
    const r = new HealthReminders(question => { raised.push(question); return 'owner-card' }, () => {}, () => [], () => new Date(T0).toISOString(),
      { pick: () => 'session-o', tell: (_id, text) => { told.push(text); return true } })
    r.tick(t.fresh.health(), T0)
    expect(told).toHaveLength(1)
    expect(told[0]).toContain(OUT)
    expect(told[0]).not.toContain(REVIEW)
    // The request is archived, then dead-lettered in a later book: nothing more for three days of looks.
    t.standing[OUT] = 'archived'
    const day = 24 * 3_600_000
    for (let at = T0 + HEALTH_TICK_MS; at <= T0 + 3 * day; at += HEALTH_TICK_MS) r.tick(t.fresh.health(), at)
    t.standing[OUT] = 'dead'
    for (let at = T0 + 3 * day; at <= T0 + 6 * day; at += HEALTH_TICK_MS) r.tick(t.fresh.health(), at)
    expect(told).toHaveLength(1)
    expect(raised).toEqual([])
    // Its standing moves back to owed: that is news.
    t.standing[OUT] = 'pending'
    r.tick(t.fresh.health(), T0 + 6 * day + HEALTH_TICK_MS)
    expect(told).toHaveLength(2)
    expect(told[1]).toContain(OUT)
    expect(raised).toEqual([])
  })

  it('stays quiet after TaskLedger evicts both rows past ARCHIVE_CAP (64) and across host restarts, and re-alerts if owed again', async () => {
    const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
    const { routeItem } = await import('../../src/superagent/host/tools.ts')
    const home = mkdtempSync(join(tmpdir(), 'sa-quiet-evict-'))
    const ledger = new TaskLedger(join(home, 'tasks.json'))
    ledger.track(OUT, 'dsh/canvas/other', 'local')
    expect(ledger.resolveFromMessage(`[A2A receipt] task ${OUT} 对方拒收：不在服务范围`)).toBeDefined()
    ledger.track(REVIEW, 'dsh/f49961b0', 'local')
    expect(ledger.abandon(REVIEW, 'reviewer closed')).toMatchObject({ outcome: 'cleared' })
    expect(ledger.outboundStanding(OUT)).toBe('archived')
    expect(ledger.outboundStanding(REVIEW)).toBe('archived')

    const setup = new SuperagentHost({ canvasTeam: canvasOf(['session-r', 'session-m']), home, logger: { info: () => {}, warn: () => {} },
      deliverToSession: () => true, interval: () => () => {}, sessionLoaded: () => true } as never)
    expect(setup.saveSettings({ canvas: 'team', router: 'session-r' }, () => true)).toMatchObject({ ok: true })
    setup.engine.receive(wb('1')); setup.pass()
    expect(routeItem(setup, { trigger_id: '1', kind: 'accept', title: '调研', scope: 's', reason: 'asked' })).toMatchObject({ ok: true })
    const ticketId = setup.store.tickets.list()[0]!.id
    mkdirSync(join(home, 'superagent'), { recursive: true })
    writeFileSync(join(home, 'superagent', 'outbound.json'), JSON.stringify({ c1: { card: 'c1', ticketId, address: 'dsh/canvas/other', text: '原文', by: 'session-r', at: '2026-11-24T00:00:02Z',
      state: 'sent', task: OUT, unsettled: [{ key: 'r-1', at: '2026-11-24T00:00:04Z', settlement: 'refused', reason: 'settler-off-chain' }] } }))
    writeFileSync(join(home, 'superagent', 'reviews.json'), JSON.stringify({ 'o/net#7': { thread: 'o/net#7', ticketId, head: 'abcdef1234567890', task: REVIEW, reviewer: 'dsh/f49961b0',
      at: '2026-11-24T00:00:02Z', unsettled: [{ key: 'v-1', at: '2026-11-24T00:00:05Z', settlement: 'none', reason: 'not-payer' }] } }))

    const makeHost = (outboundStanding: (task: string) => Standing) => new SuperagentHost({ canvasTeam: canvasOf(['session-r', 'session-m']), home, logger: { info: () => {}, warn: () => {} },
      deliverToSession: () => true, interval: () => () => {}, sessionLoaded: () => true, outboundStanding } as never)

    const host = makeHost(task => ledger.outboundStanding(task))
    const told: string[] = []
    const T0 = Date.parse('2026-12-06T00:00:00Z')
    const reminders = new HealthReminders(() => 'owner-card', () => {}, () => [], () => new Date(T0).toISOString(),
      { pick: () => 'session-o', tell: (_id, text) => { told.push(text); return true } })

    // First look observes archived standing and persists ledgerClosed on both host records.
    reminders.tick(host.health(), T0)
    expect(host.health().filter(p => p.code === 'receipt-unsettled')).toEqual([])
    expect(told).toEqual([])
    expect((JSON.parse(readFileSync(join(home, 'superagent', 'outbound.json'), 'utf8')) as Record<string, { ledgerClosed?: string }>).c1?.ledgerClosed).toBe('archived')
    expect((JSON.parse(readFileSync(join(home, 'superagent', 'reviews.json'), 'utf8')) as Record<string, { ledgerClosed?: string }>)['o/net#7']?.ledgerClosed).toBe('archived')

    // Archive 70 newer tasks so both OUT and REVIEW are evicted past TaskLedger's ARCHIVE_CAP (64).
    for (let i = 0; i < 70; i++) {
      const id = `direct-newer-${String(i).padStart(3, '0')}`
      ledger.track(id, 'dsh/canvas/other', 'local')
      ledger.resolveFromMessage(`[A2A receipt] task ${id} done`)
    }
    expect(ledger.outboundStanding(OUT)).toBeUndefined()
    expect(ledger.outboundStanding(REVIEW)).toBeUndefined()

    // Eviction must NOT bring back receipt-unsettled or wake the observer.
    expect(host.health().filter(p => p.code === 'receipt-unsettled')).toEqual([])
    reminders.tick(host.health(), T0 + HEALTH_TICK_MS)
    expect(told).toEqual([])

    // Restarting the host with the evicted ledger still keeps both quiet.
    const restarted = makeHost(task => ledger.outboundStanding(task))
    expect(restarted.health().filter(p => p.code === 'receipt-unsettled')).toEqual([])
    reminders.tick(restarted.health(), T0 + 2 * HEALTH_TICK_MS)
    expect(told).toEqual([])

    // If a task moves back to pending, ledgerClosed is cleared on disk and the problem is reported again.
    let overrideOut: Standing = 'pending'
    const reopened = makeHost(task => task === OUT ? overrideOut : ledger.outboundStanding(task))
    expect(reopened.health().filter(p => p.code === 'receipt-unsettled').map(p => p.task)).toEqual([OUT])
    expect((JSON.parse(readFileSync(join(home, 'superagent', 'outbound.json'), 'utf8')) as Record<string, { ledgerClosed?: string }>).c1?.ledgerClosed).toBeUndefined()
    // Once cleared, a subsequent unknown standing also reports normally (it is no longer remembered closed).
    overrideOut = undefined
    expect(reopened.health().filter(p => p.code === 'receipt-unsettled').map(p => p.task)).toEqual([OUT])
  })

  it('stamps ledgerClosed immediately on receipt arrival so eviction before the first health() tick stays quiet', async () => {
    const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
    const { routeItem } = await import('../../src/superagent/host/tools.ts')
    const home = mkdtempSync(join(tmpdir(), 'sa-quiet-on-receive-'))
    const ledger = new TaskLedger(join(home, 'tasks.json'))
    ledger.track(OUT, 'dsh/canvas/other', 'local')
    expect(ledger.resolveFromMessage(`[A2A receipt] task ${OUT} 对方拒收`)).toBeDefined()
    ledger.track(REVIEW, 'dsh/f49961b0', 'local')
    expect(ledger.abandon(REVIEW, 'reviewer closed')).toMatchObject({ outcome: 'cleared' })

    const setup = new SuperagentHost({ canvasTeam: canvasOf(['session-r', 'session-m']), home, logger: { info: () => {}, warn: () => {} },
      deliverToSession: () => true, interval: () => () => {}, sessionLoaded: () => true } as never)
    expect(setup.saveSettings({ canvas: 'team', router: 'session-r', sources: { a2a: true } }, () => true)).toMatchObject({ ok: true })
    setup.engine.receive(wb('1')); setup.pass()
    expect(routeItem(setup, { trigger_id: '1', kind: 'accept', title: '即时落盘', scope: 's', reason: 'asked' })).toMatchObject({ ok: true })
    const ticketId = setup.store.tickets.list()[0]!.id
    mkdirSync(join(home, 'superagent', 'team-cli'), { recursive: true })
    writeFileSync(join(home, 'superagent', 'team-cli', 'cli.json'), JSON.stringify({ handle: 'dsh/0123456789abcdef' }))
    writeFileSync(join(home, 'superagent', 'outbound.json'), JSON.stringify({ c1: { card: 'c1', ticketId, address: 'dsh/canvas/other', text: '原文', by: 'session-r', at: '2026-11-24T00:00:02Z',
      state: 'sent', task: OUT } }))
    writeFileSync(join(home, 'superagent', 'reviews.json'), JSON.stringify({ 'o/net#7': { thread: 'o/net#7', ticketId, head: 'abcdef1234567890', task: REVIEW, reviewer: 'dsh/f49961b0',
      at: '2026-11-24T00:00:02Z' } }))

    let inboxDelivered = false
    const host = new SuperagentHost({
      canvasTeam: canvasOf(['session-r', 'session-m']), home, logger: { info: () => {}, warn: () => {} },
      deliverToSession: () => true, interval: () => () => {}, sessionLoaded: () => true,
      homeUrl: () => 'http://127.0.0.1:1',
      a2aPollSeconds: 10,
      outboundStanding: task => ledger.outboundStanding(task),
      runCli: async args => {
        if (args[0] === 'inbox') {
          if (inboxDelivered) return JSON.stringify({ epoch: 'ep-1', next: 'ep-1:2', lost: 0, epochChanged: false, mail: [] })
          inboxDelivered = true
          return JSON.stringify({
            epoch: 'ep-1',
            next: 'ep-1:2',
            lost: 0,
            epochChanged: false,
            mail: [
              { seq: 1, task_id: 'rx-out-1', from: 'dsh/canvas/other', at: Date.parse('2026-12-06T00:00:01Z'), text: `[A2A receipt] task ${OUT} 对方拒收`, proof: 'origin-claim', receipt_for: OUT, settlement: 'refused', settlement_reason: 'settler-off-chain' },
              { seq: 2, task_id: 'rx-rev-1', from: 'dsh/f49961b0', at: Date.parse('2026-12-06T00:00:02Z'), text: `[A2A receipt] task ${REVIEW} refused`, proof: 'origin-claim', receipt_for: REVIEW, settlement: 'none', settlement_reason: 'not-payer' },
            ],
          })
        }
        return JSON.stringify({ ok: true })
      },
    } as never)

    host.start()
    try {
      for (let i = 0; i < 100; i++) {
        const outJson = JSON.parse(readFileSync(join(home, 'superagent', 'outbound.json'), 'utf8')) as Record<string, { unsettled?: unknown[] }>
        const revJson = JSON.parse(readFileSync(join(home, 'superagent', 'reviews.json'), 'utf8')) as Record<string, { unsettled?: unknown[] }>
        if ((outJson.c1?.unsettled?.length ?? 0) > 0 && (revJson['o/net#7']?.unsettled?.length ?? 0) > 0) break
        await new Promise(r => setTimeout(r, 15))
      }
    } finally {
      await host.stop()
    }
    const outAfter = JSON.parse(readFileSync(join(home, 'superagent', 'outbound.json'), 'utf8')) as Record<string, { unsettled?: unknown[]; ledgerClosed?: string }>
    const revAfter = JSON.parse(readFileSync(join(home, 'superagent', 'reviews.json'), 'utf8')) as Record<string, { unsettled?: unknown[]; ledgerClosed?: string }>
    expect(outAfter.c1?.unsettled).toHaveLength(1)
    expect(revAfter['o/net#7']?.unsettled).toHaveLength(1)
    expect(outAfter.c1?.ledgerClosed).toBe('archived')
    expect(revAfter['o/net#7']?.ledgerClosed).toBe('archived')

    // Evict both tasks past ARCHIVE_CAP (64) BEFORE health() has ever been called.
    for (let i = 0; i < 70; i++) {
      const id = `direct-burst-${String(i).padStart(3, '0')}`
      ledger.track(id, 'dsh/canvas/other', 'local')
      ledger.resolveFromMessage(`[A2A receipt] task ${id} done`)
    }
    expect(ledger.outboundStanding(OUT)).toBeUndefined()
    expect(ledger.outboundStanding(REVIEW)).toBeUndefined()

    expect(host.health().filter(p => p.code === 'receipt-unsettled')).toEqual([])
  })

  it('does not hide an unsettled record whose task id is empty even if the lookup would report archived', async () => {
    const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
    const { routeItem } = await import('../../src/superagent/host/tools.ts')
    const home = mkdtempSync(join(tmpdir(), 'sa-quiet-empty-task-'))
    const setup = new SuperagentHost({ canvasTeam: canvasOf(['session-r', 'session-m']), home, logger: { info: () => {}, warn: () => {} },
      deliverToSession: () => true, interval: () => () => {}, sessionLoaded: () => true } as never)
    expect(setup.saveSettings({ canvas: 'team', router: 'session-r' }, () => true)).toMatchObject({ ok: true })
    setup.engine.receive(wb('1')); setup.pass()
    expect(routeItem(setup, { trigger_id: '1', kind: 'accept', title: '空任务', scope: 's', reason: 'asked' })).toMatchObject({ ok: true })
    const ticketId = setup.store.tickets.list()[0]!.id
    mkdirSync(join(home, 'superagent'), { recursive: true })
    writeFileSync(join(home, 'superagent', 'outbound.json'), JSON.stringify({ cEmpty: { card: 'cEmpty', ticketId, address: 'dsh/canvas/other', text: '原文', by: 'session-r', at: '2026-11-24T00:00:02Z',
      state: 'sent', task: '', unsettled: [{ key: 'r-empty', at: '2026-11-24T00:00:04Z', settlement: 'refused', reason: 'settler-off-chain' }] } }))
    writeFileSync(join(home, 'superagent', 'reviews.json'), JSON.stringify({ 'o/net#9': { thread: 'o/net#9', ticketId, head: 'abcdef1234567890', task: '', reviewer: 'dsh/f49961b0',
      at: '2026-11-24T00:00:02Z', unsettled: [{ key: 'v-empty', at: '2026-11-24T00:00:05Z', settlement: 'none', reason: 'not-payer' }] } }))
    const calls: string[] = []
    const host = new SuperagentHost({ canvasTeam: canvasOf(['session-r', 'session-m']), home, logger: { info: () => {}, warn: () => {} },
      deliverToSession: () => true, interval: () => () => {}, sessionLoaded: () => true,
      outboundStanding: (task: string): Standing => { calls.push(task); return 'archived' } } as never)
    const problems = host.health().filter(p => p.code === 'receipt-unsettled')
    expect(problems).toHaveLength(2)
    expect(problems.map(p => p.task)).toEqual(['', ''])
    expect(calls).toEqual([])
  })

  it('wires taskLedger.outboundStanding into SuperagentTeams through plugin apply()', async () => {
    const routerId = 'session-rr11111122223333'
    const observerId = 'session-oo44444455556666'
    const routerAgent = { id: routerId, status: 'idle', inbox: { nextTurn: [], nextStep: [] } } as unknown as Agent
    const observerAgent = { id: observerId, ctx: 'observer-ctx', status: 'idle', inbox: { nextTurn: [], nextStep: [] } } as unknown as Agent

    class FakeAgentsService extends Service {
      readonly list: Agent[] = [routerAgent, observerAgent]
      constructor(ctx: Context) { super(ctx, 'agents') }
      requireInitiator(): Agent { return observerAgent }
      roots(): Agent[] { return this.list }
      get(id: Agent['id']): Agent | undefined { return this.list.find(a => a.id === id) }
    }
    class FakeAgentPresets extends Service {
      constructor(ctx: Context) { super(ctx, 'agentPresets') }
      inspectCompositions(agentCtx: unknown): ReadonlyArray<{ id: string }> {
        return agentCtx === 'observer-ctx' ? [{ id: 'superagent-observer' }] : []
      }
    }
    class FakeWorkspaceRegistry extends Service {
      readonly archivedSessionIds: readonly string[] = []
      constructor(ctx: Context) { super(ctx, 'workspaceRegistry') }
    }
    class FakeWebServer extends Service {
      constructor(ctx: Context) { super(ctx, 'webServer') }
      register(): () => void { return () => {} }
    }

    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(FakeAgentsService)
    await ctx.plugin(FakeAgentPresets)
    await ctx.plugin(FakeWorkspaceRegistry)
    await ctx.plugin(FakeWebServer)

    const home = mkdtempSync(join(tmpdir(), 'sa-quiet-apply-wire-'))
    mkdirSync(join(home, 'a2a', 'superagent'), { recursive: true })
    writeFileSync(join(home, 'a2a', 'joined.json'), JSON.stringify({ sessions: [routerId, observerId] }), 'utf8')
    writeFileSync(join(home, 'a2a', 'canvas.json'), JSON.stringify({ teams: [{ name: 'wire-quiet', members: [routerId, observerId] }] }), 'utf8')
    writeFileSync(join(home, 'a2a', 'superagent', 'settings.json'), JSON.stringify({
      canvas: 'wire-quiet',
      router: routerId,
      observers: [observerId],
    }), 'utf8')
    writeFileSync(join(home, 'a2a', 'superagent', 'state.json'), JSON.stringify({
      v: 1,
      triggers: [],
      dispositions: [],
      threads: [],
      tickets: [{
        id: 'tk-wire-quiet',
        title: 'wiring check',
        decisionId: 'dec-wire',
        mandate: { goal: 'verify outboundStanding apply wiring', scope: [], constraints: [], doneWhen: [] },
        channels: [],
        assignments: [],
        inputs: [],
        undelivered: [],
        createdAt: '2026-12-06T00:00:00Z',
        updatedAt: '2026-12-06T00:00:00Z',
      }],
      decisions: [],
      outbox: [],
    }), 'utf8')

    const archivedTask = 'direct-wire-archived'
    const pendingTask = 'direct-wire-pending'
    const seedLedger = new TaskLedger(join(home, 'a2a', 'tasks.json'))
    seedLedger.track(archivedTask, 'dsh/canvas/other', 'local')
    expect(seedLedger.resolveFromMessage(`[A2A receipt] task ${archivedTask} 对方拒收`)).toBeDefined()
    seedLedger.track(pendingTask, 'dsh/canvas/other', 'local')

    writeFileSync(join(home, 'a2a', 'superagent', 'outbound.json'), JSON.stringify({
      cArchived: {
        card: 'cArchived', ticketId: 'tk-wire-quiet', address: 'dsh/canvas/other', text: '已归档', by: routerId,
        at: '2026-12-06T00:00:01Z', state: 'sent', task: archivedTask,
        unsettled: [{ key: 'r-arch', at: '2026-12-06T00:00:02Z', settlement: 'refused', reason: 'settler-off-chain' }],
      },
      cPending: {
        card: 'cPending', ticketId: 'tk-wire-quiet', address: 'dsh/canvas/other', text: '仍欠账', by: routerId,
        at: '2026-12-06T00:00:03Z', state: 'sent', task: pendingTask,
        unsettled: [{ key: 'r-pend', at: '2026-12-06T00:00:04Z', settlement: 'pending', reason: 'ledger-pending' }],
      },
    }), 'utf8')

    apply(ctx, {
      dshHome: home,
      session: 'wire-quiet-node',
      team: 'wire-quiet-node',
      sessionNodes: true,
      superagent: true,
      apiKey: 'wire-test-key',
      peers: [],
      delegates: [],
      cardTtlMs: 172_800_000,
    })
    ctx.emit('agent/created', { agent: routerAgent })
    ctx.emit('agent/created', { agent: observerAgent })

    const readTool = ctx.tools.get('a2a_ticket_read')
    expect(readTool).toBeDefined()
    const res = await readTool!.execute(
      { kind: 'health' },
      { signal: new AbortController().signal, agent: observerAgent } as unknown as ToolRunContext,
    ) as { ok: boolean; health?: Array<{ code: string; task?: string }> }
    expect(res.ok).toBe(true)
    const unsettledTasks = (res.health ?? []).filter(p => p.code === 'receipt-unsettled').map(p => p.task)
    expect(unsettledTasks).toEqual([pendingTask])
  })
})
