/**
 * #990 zero-snapshot session reads & incremental `/__dsh_a2a/state` `teamRolePrompt` providerCache tests:
 * - `sessionEventCount` / `sessionEventAt` / `sessionEventsView` / `trySessionEventsView` prefer `seq` + `eventAt`
 *   without invoking `snapshotEvents()`, while keeping legacy `snapshotEvents()` / `.events` fallback intact;
 * - `createProviderCacheUsageTracker()` folds each live session incrementally via WeakMap watermark (O(1) on idle polls,
 *   O(new events) on appends, auto-resets on truncation/anchor change, matches `summarizeProviderCacheUsage`);
 * - All migrated readers (`personMessageFrom`, `memberTurnFrom`, `delegateRequestIdFrom`, `lastTurnReason`,
 *   `projectRecentTranscriptEvents`, `projectTranscriptEvents`, `buildThreadView`, `sessionSource`,
 *   `hostEventCount`, `hostInserted`, `ReconciliationInbox.noticeState`) work with zero `snapshotEvents()` calls;
 * - Live `/__dsh_a2a/state` polling with `superagent` + `teamRolePrompt` never calls `snapshotEvents()` and never
 *   re-scans old events across consecutive idle/incremental polls.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { apply, type Config } from '../../src/index.ts'
import {
  sessionEventAt,
  sessionEventCount,
  sessionEventsView,
  trySessionEventsView,
} from '../../src/session-events.ts'
import {
  createProviderCacheUsageTracker,
  summarizeProviderCacheUsage,
} from '../../src/superagent/host/team-role-prompt.ts'
import { memberTurnFrom, personMessageFrom } from '../../src/superagent/session-reads.ts'
import { buildThreadView, delegateRequestIdFrom } from '../../src/superagent/host/builder-requests.ts'
import { projectRecentTranscriptEvents, projectTranscriptEvents } from '../../src/session-transcript.ts'
import { sessionSource } from '../../src/node-self.ts'
import { lastTurnReason } from '../../src/user-sessions.ts'
import { hostEventCount, hostInserted } from '../../src/followup-admission.ts'
import { ReconciliationInbox } from '../../src/reconciliation-inbox.ts'

function makeDirectSession(events: unknown[]) {
  const snapshotEvents = vi.fn(() => { throw new Error('snapshotEvents must not be called when seq + eventAt exist') })
  const eventAt = vi.fn((i: number) => events[i])
  const session = {
    get seq() { return events.length },
    eventAt,
    snapshotEvents,
  }
  return { session, eventAt, snapshotEvents }
}

describe('#990 zero-copy session-events helper', () => {
  it('reads length, positive/negative at(), and iteration via seq + eventAt without calling snapshotEvents()', () => {
    const raw = [{ id: 'e0' }, { id: 'e1' }, { id: 'e2' }]
    const { session, eventAt, snapshotEvents } = makeDirectSession(raw)

    expect(sessionEventCount(session)).toBe(3)
    expect(sessionEventAt(session, 1)).toBe(raw[1])
    expect(sessionEventAt(session, -1)).toBeUndefined()

    const view = sessionEventsView(session)
    expect(view.length).toBe(3)
    expect(view.at(0)).toBe(raw[0])
    expect(view.at(-1)).toBe(raw[2])
    expect(view.at(3)).toBeUndefined()
    expect([...view]).toEqual(raw)
    expect(snapshotEvents).not.toHaveBeenCalled()
    expect(eventAt).toHaveBeenCalled()

    // Fixed cut at view creation time: appending later does not change view.length.
    raw.push({ id: 'e3' })
    expect(view.length).toBe(3)
    expect(view.at(3)).toBeUndefined()
  })

  it('falls back cleanly to snapshotEvents() and legacy .events when seq/eventAt are absent', () => {
    const snap = [{ id: 's0' }, { id: 's1' }]
    const legacySnap = { snapshotEvents: vi.fn(() => snap) }
    expect(sessionEventCount(legacySnap)).toBe(2)
    expect(sessionEventAt(legacySnap, 1)).toBe(snap[1])
    expect([...sessionEventsView(legacySnap)]).toEqual(snap)

    const legacyArr = { events: [{ id: 'a0' }] }
    expect(sessionEventCount(legacyArr)).toBe(1)
    expect(sessionEventAt(legacyArr, 0)).toEqual({ id: 'a0' })
    expect([...sessionEventsView(legacyArr)]).toEqual([{ id: 'a0' }])

    expect(trySessionEventsView(undefined)).toBeUndefined()
    expect(trySessionEventsView({})).toBeUndefined()
  })
})

describe('#990 incremental providerCache usage tracker', () => {
  it('matches summarizeProviderCacheUsage and avoids re-scanning old events on idle and append polls', () => {
    const tracker = createProviderCacheUsageTracker()
    const logA: unknown[] = []
    for (let i = 0; i < 100; i += 1) {
      logA.push({ type: 'user/message', data: { content: [{ type: 'text', text: `u-${i}` }] } })
      logA.push({
        type: 'assistant/message',
        data: {
          usage: {
            inputTokens: 100,
            outputTokens: 20,
            ...(i % 2 === 0 ? { cacheReadTokens: 80, cacheWriteTokens: 10 } : {}),
          },
        },
      })
    }
    const { session: sessA, eventAt: eventAtA, snapshotEvents: snapA } = makeDirectSession(logA)
    const keyA = { id: 'session-a' }

    // Poll 1: initial full fold over 200 events (0 snapshotEvents calls)
    const first = tracker.summarize([{ key: keyA, events: sessionEventsView(sessA) }])
    expect(first).toEqual(summarizeProviderCacheUsage([logA]))
    expect(first).toEqual({
      sessionsScanned: 1,
      assistantSteps: 100,
      usageReportedSteps: 100,
      cacheReportedSteps: 50,
      inputTokens: 10_000,
      outputTokens: 2_000,
      cacheReadTokens: 4_000,
      cacheWriteTokens: 500,
    })
    expect(snapA).not.toHaveBeenCalled()

    // Poll 2 (idle): only checks the single watermark anchor (index 199), zero old events re-scanned!
    eventAtA.mockClear()
    const second = tracker.summarize([{ key: keyA, events: sessionEventsView(sessA) }])
    expect(second).toEqual(first)
    expect(eventAtA.mock.calls.map(c => c[0])).toEqual([199, 199])
    expect(snapA).not.toHaveBeenCalled()

    // Poll 3 (append 2 events: 1 user + 1 assistant with usage): scans ONLY indices 200 & 201!
    logA.push({ type: 'user/message', data: { content: [{ type: 'text', text: 'u-new' }] } })
    logA.push({
      type: 'assistant/message',
      data: { usage: { inputTokens: 300, outputTokens: 40, cacheReadTokens: 250, cacheWriteTokens: 50 } },
    })
    eventAtA.mockClear()
    const third = tracker.summarize([{ key: keyA, events: sessionEventsView(sessA) }])
    expect(third).toEqual(summarizeProviderCacheUsage([logA]))
    expect(third.assistantSteps).toBe(101)
    expect(third.inputTokens).toBe(10_300)
    expect(third.cacheReadTokens).toBe(4_250)
    // Never touched any historical index < 199
    expect(eventAtA.mock.calls.every(([idx]) => idx >= 199)).toBe(true)

    // Removing the session drops it from summary
    const empty = tracker.summarize([])
    expect(empty.sessionsScanned).toBe(0)
    expect(empty.assistantSteps).toBe(0)

    // Log reset / shrink automatically resets watermark and recomputes cleanly
    logA.splice(0, logA.length, {
      type: 'assistant/message',
      data: { usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 5 } },
    })
    const afterReset = tracker.summarize([{ key: keyA, events: sessionEventsView(sessA) }])
    expect(afterReset).toEqual({
      sessionsScanned: 1,
      assistantSteps: 1,
      usageReportedSteps: 1,
      cacheReportedSteps: 1,
      inputTokens: 7,
      outputTokens: 3,
      cacheReadTokens: 5,
      cacheWriteTokens: 0,
    })

    // Same length but anchor object replaced -> detects anchor mismatch and recomputes
    logA[0] = {
      type: 'assistant/message',
      data: { usage: { inputTokens: 11, outputTokens: 2, cacheReadTokens: 9, cacheWriteTokens: 1 } },
    }
    const afterAnchorSwap = tracker.summarize([{ key: keyA, events: sessionEventsView(sessA) }])
    expect(afterAnchorSwap).toEqual({
      sessionsScanned: 1,
      assistantSteps: 1,
      usageReportedSteps: 1,
      cacheReportedSteps: 1,
      inputTokens: 11,
      outputTokens: 2,
      cacheReadTokens: 9,
      cacheWriteTokens: 1,
    })
  })
})

describe('#990 zero-snapshot readers across plugin modules', () => {
  it('runs tail and full readers via sessionEventsView without calling snapshotEvents()', () => {
    const events: unknown[] = []
    for (let i = 0; i < 40; i += 1) {
      events.push({ type: 'turn/start', time: i * 100, data: { turn: i + 1 } })
      events.push({
        type: 'user/message',
        time: i * 100 + 10,
        data: { id: `u-${i}`, source: { kind: 'user' }, content: [{ type: 'text', text: `msg-${i}` }] },
      })
      events.push({
        type: 'assistant/message',
        time: i * 100 + 20,
        data: { message: { role: 'assistant', content: [{ type: 'text', text: `reply-${i}` }] } },
      })
      events.push({ type: 'turn/end', time: i * 100 + 30, data: { turn: i + 1, reason: { kind: 'completed' } } })
    }
    const { session, eventAt, snapshotEvents } = makeDirectSession(events)

    // Reverse tail readers must stop at the tail and never touch index 0
    eventAt.mockClear()
    expect(personMessageFrom(sessionEventsView(session))?.id).toBe('u-39')
    expect(eventAt.mock.calls.some(([idx]) => idx === 0)).toBe(false)

    eventAt.mockClear()
    expect(memberTurnFrom('session-1', sessionEventsView(session), undefined).text).toBe('reply-39')
    expect(eventAt.mock.calls.some(([idx]) => idx === 0)).toBe(false)

    eventAt.mockClear()
    expect(lastTurnReason(sessionEventsView(session))).toBe('completed')
    expect(eventAt.mock.calls.some(([idx]) => idx === 0)).toBe(false)

    // delegateRequestIdFrom reverse scan without [...events].reverse() or snapshotEvents()
    events.push({
      type: 'user/message',
      time: 99999,
      data: { id: 'req-msg-1', source: { kind: 'owner-delegate', requestId: 'breq_abc' }, content: [{ type: 'text', text: 'draft it' }] },
    })
    eventAt.mockClear()
    expect(delegateRequestIdFrom(sessionEventsView(session))).toBe('breq_abc')
    expect(eventAt.mock.calls.some(([idx]) => idx === 0)).toBe(false)

    // Transcript & builder & taint readers work cleanly over IndexedEvents
    const recent = projectRecentTranscriptEvents(sessionEventsView(session), { maxTurns: 3, includeText: true })
    expect(recent.totalTurns).toBe(40)
    expect(recent.turns).toHaveLength(3)
    expect(projectTranscriptEvents(sessionEventsView(session))).toHaveLength(40)
    expect(sessionSource(sessionEventsView(session))).toEqual({ local: false, via: 'owner-delegate', evidence: false })
    const threadView = buildThreadView(
      {
        id: 'breq_abc',
        builder: 'session-1',
        scene: 'create',
        requester: 'owner',
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
        messages: [{ id: 'req-msg-1', kind: 'request', at: new Date(0).toISOString(), by: { id: null, name: 'owner' }, text: 'draft it' }],
      },
      sessionEventsView(session),
      [],
      'idle',
    )
    expect(threadView.id).toBe('breq_abc')

    // followup-admission hostEventCount & hostInserted use seq + eventAt without touching pre-floor indices
    const floor = events.length - 2
    const agent = {
      id: 'session-1',
      inbox: { nextTurn: [], nextStep: [] },
      session: Object.assign({ id: 'session-1' }, session),
    } as unknown as Agent
    eventAt.mockClear()
    expect(hostEventCount(agent)).toBe(events.length)
    expect(eventAt).not.toHaveBeenCalled()
    expect(hostInserted(agent, 'session-1', 'req-msg-1', floor)).toBe(true)
    expect(eventAt.mock.calls.every(([idx]) => idx >= floor)).toBe(true)

    // ReconciliationInbox.noticeState uses seq + eventAt without snapshotEvents()
    const inbox = new ReconciliationInbox({ sender: 'host/router', rows: () => [], taint: () => {} })
    eventAt.mockClear()
    expect(inbox.noticeState(agent, 'req-msg-1')).toBe('taken')
    expect(eventAt.mock.calls.some(([idx]) => idx === 0)).toBe(false)
    expect(inbox.noticeState(agent, 'non-existent-msg')).toBe('gone')

    // Fail-closed: unreadable session still throws REMINDER_HISTORY_UNAVAILABLE
    const unreadableAgent = { id: 'session-2', inbox: { nextTurn: [], nextStep: [] }, session: {} } as unknown as Agent
    expect(() => inbox.noticeState(unreadableAgent, 'x')).toThrow('reconciliation requires a readable session history')

    expect(snapshotEvents).not.toHaveBeenCalled()
  })
})

class SingleAgentService extends Service {
  constructor(ctx: Context, private readonly agent: Agent) { super(ctx, 'agents') }
  requireInitiator(): Agent { return this.agent }
  roots(): Agent[] { return [this.agent] }
  get(id: Agent['id']): Agent | undefined { return this.agent.id === id ? this.agent : undefined }
}

describe('#990 live /__dsh_a2a/state incremental teamRolePrompt without snapshotEvents()', () => {
  it('computes teamRolePrompt.providerCache incrementally across polls with zero snapshotEvents() calls', async () => {
    const home = mkdtempSync(join(tmpdir(), 'a2a-gh990-state-cache-'))
    const memberId = 'session-99000000-0000-4000-8000-000000000001'
    const a2aDir = join(home, 'a2a')
    mkdirSync(join(a2aDir, 'superagent'), { recursive: true })
    writeFileSync(join(a2aDir, 'joined.json'), JSON.stringify({ sessions: [memberId] }))
    writeFileSync(join(a2aDir, 'superagent', 'settings.json'), JSON.stringify({
      version: 1,
      router: memberId,
      members: [],
      rules: [],
      profiles: {},
    }))

    const log: unknown[] = []
    for (let i = 0; i < 30; i += 1) {
      log.push({ type: 'turn/start', data: { turn: i + 1 } })
      log.push({
        type: 'assistant/message',
        data: {
          message: { content: [{ type: 'text', text: `step-${i}` }] },
          usage: { inputTokens: 100, outputTokens: 25, cacheReadTokens: 60, cacheWriteTokens: 15 },
        },
      })
      log.push({ type: 'turn/end', data: { turn: i + 1, reason: { kind: 'completed' } } })
    }
    const { session, eventAt, snapshotEvents } = makeDirectSession(log)
    const agent = {
      id: SessionId(memberId),
      status: 'idle',
      inbox: { nextTurn: [], nextStep: [] },
      session,
      followup: vi.fn(),
      steer: vi.fn(),
    } as unknown as Agent

    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(SingleAgentService, agent)
    apply(ctx, {
      apiKey: '',
      originClaimWindow: true,
      session: 'node-990',
      team: 'dsh',
      routeTimeoutMs: 10_000,
      flushTimeoutMs: 10_000,
      announce: false,
      agentName: 'test node',
      peers: [],
      delegates: [],
      sessionNodes: true,
      superagent: true,
      superagentTeamRoleInPrompt: true,
      wakeJoinedOnBoot: false,
      wakePrewarmDelayMs: 0,
      wakePrewarmQuietMs: 0,
      wakeBootStaggerMs: 3_000,
      wakeReconcile: false,
      wakeReconcileIntervalMs: 60_000,
      wakeReconcileBackoffBaseMs: 5_000,
      wakeReconcileMaxBackoffMs: 600_000,
      stateColdRowsTtlMs: 5_000,
      cardCacheTtlMs: 60_000,
      cardCacheNegativeTtlMs: 30_000,
      remoteRowsTtlMs: 15_000,
      dshHome: home,
      cardTtlMs: 172_800_000,
    } as Config)

    try {
      const port = (ctx as unknown as { webServer: WebServer }).webServer.port
      // Poll 1: populates incremental watermark
      const r1 = await fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`)
      expect(r1.status).toBe(200)
      const b1 = await r1.json() as { teamRolePrompt?: { providerCache?: Record<string, number> } }
      expect(b1.teamRolePrompt?.providerCache).toEqual({
        sessionsScanned: 1,
        assistantSteps: 30,
        usageReportedSteps: 30,
        cacheReportedSteps: 30,
        inputTokens: 3_000,
        outputTokens: 750,
        cacheReadTokens: 1_800,
        cacheWriteTokens: 450,
      })
      expect(snapshotEvents).not.toHaveBeenCalled()

      // Poll 2 (idle): must NOT touch historical indices (0..88)
      eventAt.mockClear()
      const r2 = await fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`)
      expect(r2.status).toBe(200)
      const b2 = await r2.json() as { teamRolePrompt?: { providerCache?: Record<string, number> } }
      expect(b2.teamRolePrompt?.providerCache).toEqual(b1.teamRolePrompt?.providerCache)
      expect(eventAt.mock.calls.every(([idx]) => idx === log.length - 1)).toBe(true)
      expect(snapshotEvents).not.toHaveBeenCalled()

      // Poll 3 (after appending 1 new turn): only scans the newly appended suffix, never old indices!
      const prevTail = log.length - 1
      log.push({ type: 'turn/start', data: { turn: 31 } })
      log.push({
        type: 'assistant/message',
        data: {
          message: { content: [{ type: 'text', text: 'step-30' }] },
          usage: { inputTokens: 200, outputTokens: 50, cacheReadTokens: 150, cacheWriteTokens: 20 },
        },
      })
      log.push({ type: 'turn/end', data: { turn: 31, reason: { kind: 'completed' } } })
      eventAt.mockClear()
      const r3 = await fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`)
      expect(r3.status).toBe(200)
      const b3 = await r3.json() as { teamRolePrompt?: { providerCache?: Record<string, number> } }
      expect(b3.teamRolePrompt?.providerCache).toEqual({
        sessionsScanned: 1,
        assistantSteps: 31,
        usageReportedSteps: 31,
        cacheReportedSteps: 31,
        inputTokens: 3_200,
        outputTokens: 800,
        cacheReadTokens: 1_950,
        cacheWriteTokens: 470,
      })
      expect(eventAt.mock.calls.every(([idx]) => idx >= prevTail)).toBe(true)
      expect(snapshotEvents).not.toHaveBeenCalled()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
