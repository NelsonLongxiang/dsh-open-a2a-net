/**
 * #990 turn-end & history-read memory-bound regression tests:
 * - projectRecentTranscriptEvents matches projectTranscriptEvents parity while skipping older turn text;
 * - readObserverContext uses bounded recentTurnsOf for summary/restricted/errors/turns views;
 * - memberTurnFrom bounds extracted assistant text;
 * - sessionTitleOf / recentActivityOf / endedTurnOf prefer zero-copy session.seq + session.eventAt over snapshotEvents().
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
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
import { projectRecentTranscriptEvents, projectTranscriptEvents } from '../../src/session-transcript.ts'
import { memberTurnFrom } from '../../src/superagent/session-reads.ts'
import { readObserverContext, OBSERVER_VISIBLE_INPUT_KINDS } from '../../src/superagent/host/observer-context.ts'

function buildMixedHistory(turnCount: number) {
  const events: unknown[] = [
    // Unnumbered prefix message before first turn/start
    { type: 'user/message', time: 500, data: { source: { kind: 'a2a-team-assistant' }, content: [{ type: 'text', text: 'prefix note' }] } },
  ]
  for (let t = 1; t <= turnCount; t += 1) {
    const base = t * 1_000
    events.push({ type: 'turn/start', time: base, data: { turn: t } })
    if (t % 7 === 0) {
      // Empty turn (whitespace only) — must be skipped in turn count just like projectTranscriptEvents
      events.push({ type: 'user/message', time: base + 1, data: { source: { kind: 'a2a-team-assistant' }, content: [{ type: 'text', text: '   ' }] } })
      events.push({ type: 'turn/end', time: base + 2, data: { turn: t, reason: { kind: 'completed' } } })
      continue
    }
    if (t % 5 === 0) {
      // Tool-only turn (no text lines) with an error
      events.push({ type: 'tool/call', time: base + 1, data: { callId: `c-${t}`, name: 'bash' } })
      events.push({ type: 'tool/result', time: base + 2, data: { message: { toolCallId: `c-${t}`, isError: true }, error: { code: 'E_FAIL' } } })
      events.push({ type: 'turn/end', time: base + 3, data: { turn: t, reason: { kind: 'completed' } } })
      continue
    }
    events.push({
      type: 'user/message',
      time: base + 10,
      data: {
        source: { kind: 'a2a-team-assistant' },
        content: [{ type: 'text', text: `turn-${t}-u1` }, { type: 'text', text: `turn-${t}-u2` }],
      },
    })
    events.push({ type: 'tool/call', time: base + 20, data: { callId: `c-${t}`, name: 'read_file' } })
    if (t % 4 === 0) {
      events.push({ type: 'tool/result', time: base + 25, data: { message: { toolCallId: `c-${t}`, isError: true }, error: { code: 'ENOENT' } } })
    }
    events.push({
      type: 'assistant/message',
      time: base + 30,
      data: {
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: `turn-${t}-a1` }, { type: 'text', text: `turn-${t}-a2` }],
        },
      },
    })
    events.push({ type: 'turn/end', time: base + 40, data: { turn: t, reason: { kind: 'completed' } } })
  }
  return events
}

describe('#990 bounded transcript tail projection', () => {
  it('matches projectTranscriptEvents parity on mixed turns while skipping text formatting outside the tail window', () => {
    const events = buildMixedHistory(30)
    const full = projectTranscriptEvents(events)
    const shaped = vi.fn((text: string) => text)

    const tail5 = projectRecentTranscriptEvents(events, { maxTurns: 5, includeText: true, shape: shaped })
    expect(tail5.totalTurns).toBe(full.length)
    expect(tail5.turns).toEqual(full.slice(-5))
    const expectedLastTime = full[full.length - 1]!.lines.reduce<number | undefined>((acc, l) => l.time === undefined ? acc : Math.max(acc ?? l.time, l.time), undefined)
    expect(tail5.lastActivityAt).toBe(expectedLastTime)
    // Only the newest 5 turns' text lines should have been formatted (not all 30 turns).
    expect(shaped.mock.calls.length).toBeLessThanOrEqual(10)

    const metaOnly = projectRecentTranscriptEvents(events, { maxTurns: 0, includeText: false, shape: shaped })
    expect(metaOnly.turns).toEqual([])
    expect(metaOnly.totalTurns).toBe(full.length)
    expect(metaOnly.lastActivityAt).toBe(expectedLastTime)

    const errorsOnly = projectRecentTranscriptEvents(events, { maxTurns: 6, includeText: false })
    expect(errorsOnly.totalTurns).toBe(full.length)
    expect(errorsOnly.turns.map(t => ({ turn: t.turn, toolCalls: t.toolCalls })))
      .toEqual(full.slice(-6).map(t => ({ turn: t.turn, toolCalls: t.toolCalls })))
    expect(errorsOnly.turns.every(t => t.lines.every(l => l.text === ''))).toBe(true)
  })

  it('readObserverContext uses recentTurnsOf with minimal text budget per view and preserves redaction', () => {
    const events = buildMixedHistory(25)
    // Inject a credential in the newest turn to confirm redaction still runs identically.
    events.push(
      { type: 'turn/start', time: 30_000, data: { turn: 26 } },
      { type: 'user/message', time: 30_010, data: { source: { kind: 'a2a-team-assistant' }, content: [{ type: 'text', text: 'check status' }] } },
      { type: 'assistant/message', time: 30_020, data: { message: { content: [{ type: 'text', text: 'token is dshod_secretToken123' }] } } },
      { type: 'turn/end', time: 30_030, data: { turn: 26, reason: { kind: 'completed' } } },
    )
    const full = projectTranscriptEvents(events)
    const calls: Array<{ maxTurns: number; includeText: boolean }> = []
    const turnsOf = vi.fn(() => { throw new Error('full turnsOf should not be called when recentTurnsOf is wired') })
    const makeDeps = (restricted = false) => ({
      observerTeam: () => 'team-a',
      seat: () => ({ team: 'team-a', role: 'member' }),
      turnsOf,
      recentTurnsOf: (_id: string, opts: { readonly maxTurns: number; readonly includeText: boolean }) => {
        calls.push(opts)
        return projectRecentTranscriptEvents(events, opts)
      },
      factsOf: () => ({ busy: false, openTickets: [] }),
      restricted: () => restricted,
      now: () => 40_020,
      agentKinds: OBSERVER_VISIBLE_INPUT_KINDS,
      audit: () => true,
    })

    const summary = readObserverContext(makeDeps(false), 'obs', { session_id: 's-1', view: 'summary' })
    expect(summary).toMatchObject({ ok: true, view: 'summary', idleMs: 10_000 })
    expect(calls.at(-1)).toEqual({ maxTurns: 0, includeText: false })

    const restrictedRes = readObserverContext(makeDeps(true), 'obs', { session_id: 's-1', view: 'turns', turns: 5 })
    expect(restrictedRes).toMatchObject({ ok: false, code: 'restricted', turnCount: full.length, lastActivityAt: new Date(30_020).toISOString() })
    expect(calls.at(-1)).toEqual({ maxTurns: 0, includeText: false })

    const errorsRes = readObserverContext(makeDeps(false), 'obs', { session_id: 's-1', view: 'errors', turns: 10 })
    expect(errorsRes).toMatchObject({ ok: true, view: 'errors' })
    expect(calls.at(-1)).toEqual({ maxTurns: 10, includeText: false })

    const turnsRes = readObserverContext(makeDeps(false), 'obs', { session_id: 's-1', view: 'turns', turns: 2 })
    expect(turnsRes).toMatchObject({ ok: true, view: 'turns' })
    expect(calls.at(-1)).toEqual({ maxTurns: 2, includeText: true })
    if (turnsRes.ok && turnsRes.view === 'turns') {
      expect(turnsRes.turns.at(-1)?.assistantText).toContain('<redacted>')
      expect(turnsRes.turns.at(-1)?.assistantText).not.toContain('dshod_secretToken123')
    }
    expect(turnsOf).not.toHaveBeenCalled()
  })

  it('memberTurnFrom bounds extracted assistant text on huge multi-block replies', () => {
    const hugeBlock = 'A'.repeat(100_000)
    const events = [
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: hugeBlock }, { type: 'text', text: hugeBlock }] } } },
    ]
    const result = memberTurnFrom('session-51a6', events, undefined)
    expect(result.quiet).toBe(true)
    expect(result.text.length).toBeLessThanOrEqual(4_096)
    expect(result.text.length).toBeGreaterThan(0)
  })
})

class SingleAgentService extends Service {
  constructor(ctx: Context, private readonly agent: Agent) { super(ctx, 'agents') }
  requireInitiator(): Agent { return this.agent }
  roots(): Agent[] { return [this.agent] }
  get(id: Agent['id']): Agent | undefined { return this.agent.id === id ? this.agent : undefined }
}

describe('#990 zero-copy seq/eventAt tail reads on /__dsh_a2a/state', () => {
  it('reads recentActivity and sessionTitle via session.seq + session.eventAt without invoking snapshotEvents()', async () => {
    const home = mkdtempSync(join(tmpdir(), 'a2a-gh990-zerocopy-'))
    const log = [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '   hello   ' + 'X'.repeat(50_000) }] } } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    const snapshotEvents = vi.fn(() => log)
    const agent = {
      id: SessionId('session-51a60000-0000-0000-0000-000000000001'),
      status: 'idle',
      inbox: { nextTurn: [], nextStep: [] },
      session: {
        get seq() { return log.length },
        eventAt: (i: number) => log[i],
        snapshotEvents,
      },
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
      session: 'node-65',
      team: 'dsh',
      routeTimeoutMs: 10_000,
      flushTimeoutMs: 10_000,
      announce: false,
      agentName: 'test node',
      peers: [],
      delegates: [],
      sessionNodes: true,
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
      const res = await fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`)
      expect(res.status).toBe(200)
      const body = await res.json() as { sessions: Array<{ id: string; description: string }> }
      const row = body.sessions.find(s => s.id === String(agent.id))
      expect(row?.description.startsWith('hello XXXX')).toBe(true)
      expect(row?.description.length).toBeLessThanOrEqual(160)
      expect(snapshotEvents).not.toHaveBeenCalled()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
