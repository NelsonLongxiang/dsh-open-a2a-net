// @vitest-environment node
/**
 * Standing goals for remote Codex (Windows `codex queue`) and Mac window-typed Claude Code / Antigravity sessions:
 * - `/goal` subcommands, `delivered: 'command'`, `commands: true` old-host gate, `can: ['goal']` eligibility
 * - owner-only + browser gate + re-check on revocation + `via: { id: 'a2a-net-goal' }`
 * - guards (working, dialog, waiting, queued, draft via `noDraft`, 3-minute owner talk grace)
 * - no-answer exponential backoff (1, 2, 4 ... 30 min), restart idempotency, 20-round limit
 * - stop button & Esc in window (Codex `interrupted`, Claude Code `[Request interrupted by user]`, Antigravity `CANCELED`)
 * - `endOf` standalone last-3-lines matching (with quotes/markdown) vs mid-sentence non-matching
 * - duplicate reporter (`ambiguous-session`) refusal, zero goal text in `goals.json` / list / `said.jsonl`.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { endOf, goalAsked, standingGoals } from '../../cli/goals.mjs'
import { MachineReports, readMachineReport } from '../../src/machine-reports.ts'
import { sayInWindow } from '../../src/machine-say.ts'
import { listUserSessions, PromptIdempotency } from '../../src/user-sessions.ts'
import { AT_WORK, deskWith, SCREENS } from '../desk.ts'
import { mkdtempSync } from '../temp-dirs.ts'

vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), platform: () => 'darwin' }))

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

const BROWSER = { id: 'b'.repeat(40), name: 'Chrome · Harbor' }
const MARK = 'a'.repeat(64)
const BROWSER_MARK = { mark: MARK, name: 'Chrome · Harbor' }
const OWNER = { kind: 'owner' as const, id: 'u-1', name: 'Owner' }
const DEPUTY = { kind: 'owner' as const, id: 'u-1', name: 'Owner', via: { id: 'd-1', name: 'Deputy' } }
const CODEX_ID = 'codex:019b0000-0000-7000-8000-000000000011'
const PI_ID = 'pi-web:019b0000-0000-7000-8000-000000000022'
const CLAUDE_ID = 'claude-code:019b0000-0000-7000-8000-000000000033'
const AGY_ID = 'antigravity:conv-1'

describe('endOf & goalAsked', () => {
  it('matches standalone completion/stop phrases in the last 3 lines with punctuation/markdown, ignoring mid-sentence mentions and earlier lines', () => {
    for (const done of ['目标完成', '**目标完成**', '「目标完成」', '“目标完成”', '# 目标完成！', '> `GOAL DONE`.', 'done\n\n目标完成\n\n']) {
      expect(endOf(done), done).toBe('complete')
    }
    for (const blocked of ['目标停下：缺凭据', '**目标停下**', '「目标停下」', '# GOAL STOPPED: missing token', 'line1\n目标停下：卡住\n说明']) {
      expect(endOf(blocked), blocked).toBe('blocked')
    }
    for (const keepGoing of [
      '如果做完就写目标完成',
      '目标完成了吗？还没有',
      '目标停下之后怎么处理',
      'we will write GOAL DONE later',
      '目标完成\n行2\n行3\n行4',
      '目标停下：旧的\n行2\n行3\n行4',
    ]) {
      expect(endOf(keepGoing), keepGoing).toBeUndefined()
    }
    expect(goalAsked('/goal 整理清单')).toBe('整理清单')
    expect(goalAsked('/goal')).toBe('')
    expect(goalAsked('/目标 pause')).toBe('pause')
    expect(goalAsked('/rename x')).toBeUndefined()
    expect(goalAsked('hello')).toBeUndefined()
  })
})

describe('standingGoals lifecycle, guards, backoff, restart, Esc, and browser revocation', () => {
  function harness(startNow = 1_760_000_000_000) {
    let now = startNow
    const folder = mkdtempSync(join(tmpdir(), 'a2a-goals-'))
    const logs: string[] = []
    const sent: Array<Record<string, any>> = []
    let browserAllowed = true
    const places = new Map<string, number>()
    let afterResult: { answer?: string; person: boolean; stopped: boolean; errored?: boolean } = { answer: 'step done', person: false, stopped: false }
    let nextSayResult: Record<string, unknown> = { delivered: 'steered' }
    let placeSeq = 100

    const letIn = Object.assign(
      (b: { mark?: string }) => browserAllowed && b?.mark === MARK ? undefined : { code: 'browser-asks', confirm: 'ABCD' },
      { knows: (b: { mark?: string }) => browserAllowed && b?.mark === MARK },
    )
    const say = vi.fn(async (req: Record<string, any>) => {
      sent.push(req)
      if (nextSayResult.code === undefined) places.set(String(req.request_id), placeSeq += 100)
      return nextSayResult
    })
    const make = () => standingGoals(folder, (m: string) => { logs.push(m) }, {
      say, letIn,
      placeOf: (_s: string, id: string) => places.get(id),
      after: () => afterResult,
      canGoal: (id: string) => id === CODEX_ID || id === CLAUDE_ID || id === AGY_ID,
      now: () => now,
    })
    const row = (over: Record<string, unknown> = {}) => ({
      id: CODEX_ID, state: 'idle', goals: true, mtimeMs: now - 10 * 60_000, ...over,
    })
    return {
      folder, logs, sent, say, make, row, places,
      advance: (ms: number) => { now += ms },
      setAllowed: (v: boolean) => { browserAllowed = v },
      setAfter: (v: typeof afterResult) => { afterResult = v },
      setSayResult: (v: Record<string, unknown>) => { nextSayResult = v },
      rawGoals: () => existsSync(join(folder, 'goals.json')) ? readFileSync(join(folder, 'goals.json'), 'utf8') : '',
    }
  }

  it('handles /goal, edit, pause, resume, clear, status, privacy (zero objective text in goals.json), owner-only & browser gate, and via tag', async () => {
    const h = harness(), g = h.make(), SECRET = 'SECRET_GOAL_OBJECTIVE_9921'
    // Ineligible session (Pi Web) refused as command
    expect(await g.command({ session: PI_ID, text: `/goal ${SECRET}`, browser: BROWSER_MARK, speaker: OWNER, request_id: 'r-pi' })).toEqual({ code: 'command' })
    // Deputy cannot set a goal
    expect(await g.command({ session: CODEX_ID, text: `/goal ${SECRET}`, browser: BROWSER_MARK, speaker: DEPUTY, request_id: 'r-dep' })).toEqual({ code: 'owner-voice-required' })
    // Unapproved browser asks
    h.setAllowed(false)
    expect(await g.command({ session: CODEX_ID, text: `/goal ${SECRET}`, browser: BROWSER_MARK, speaker: OWNER, request_id: 'r-br' })).toEqual({ code: 'browser-asks', confirm: 'ABCD' })
    h.setAllowed(true)

    // Set goal -> round 1 delivered, goal text NEVER persisted to goals.json
    const setRes = await g.command({ session: CODEX_ID, text: `/goal ${SECRET}`, browser: BROWSER_MARK, speaker: OWNER, request_id: 'r-1' })
    expect(setRes).toMatchObject({ delivered: 'command', result: { kind: 'success', text: expect.stringContaining('1/20') } })
    expect(g.of(CODEX_ID)).toEqual({ goal: { state: 'active', rounds: 1, maxRounds: 20 } })
    expect(h.rawGoals()).not.toContain(SECRET)
    expect(JSON.stringify(setRes)).not.toContain(SECRET)
    // Replay same request_id returns replayed: true without calling say again
    expect(await g.command({ session: CODEX_ID, text: `/goal ${SECRET}`, browser: BROWSER_MARK, speaker: OWNER, request_id: 'r-1' })).toMatchObject({ delivered: 'command', replayed: true })
    expect(h.sent).toHaveLength(1)

    // Bare /goal shows status; edit updates rounds + extends maxRounds; pause & resume & clear work
    expect(await g.command({ session: CODEX_ID, text: '/goal', browser: BROWSER_MARK, speaker: OWNER, request_id: 'r-st' })).toMatchObject({ delivered: 'command', result: { kind: 'success', text: expect.stringContaining('1/20') } })
    expect(await g.command({ session: CODEX_ID, text: '/goal pause', browser: BROWSER_MARK, speaker: OWNER, request_id: 'r-p' })).toMatchObject({ delivered: 'command', result: { kind: 'success' } })
    expect(g.of(CODEX_ID)).toEqual({ goal: { state: 'stopped', why: 'paused', rounds: 1, maxRounds: 20 } })
    expect(await g.command({ session: CODEX_ID, text: '/goal resume', browser: BROWSER_MARK, speaker: OWNER, request_id: 'r-res' })).toMatchObject({ delivered: 'command', result: { kind: 'success' } })
    expect(g.of(CODEX_ID)).toEqual({ goal: { state: 'active', rounds: 1, maxRounds: 20 } })

    // Next look sends round 2 with `via: { id: 'a2a-net-goal' }` and `noDraft: true`
    g.look([h.row()])
    await vi.waitFor(() => { expect(h.sent).toHaveLength(2) })
    await new Promise(r => setImmediate(r))
    expect(h.sent[1]).toMatchObject({
      session: CODEX_ID, noDraft: true,
      speaker: { ...OWNER, via: { id: 'a2a-net-goal', name: 'A2A-NET' } },
    })
    expect(g.of(CODEX_ID)).toEqual({ goal: { state: 'active', rounds: 2, maxRounds: 20 } })

    // Browser revoked before round 3 -> pauses automatically without sending
    h.setAllowed(false)
    g.look([h.row()])
    await vi.waitFor(() => { expect(g.of(CODEX_ID)).toEqual({ goal: { state: 'stopped', why: 'paused', rounds: 2, maxRounds: 20 } }) })
    expect(h.sent).toHaveLength(2)

    // Clear removes goal
    h.setAllowed(true)
    expect(await g.command({ session: CODEX_ID, text: '/goal clear', browser: BROWSER_MARK, speaker: OWNER, request_id: 'r-clr' })).toMatchObject({ delivered: 'command', result: { kind: 'success' } })
    expect(g.of(CODEX_ID)).toEqual({})
  })

  it('respects busy/dialog/waiting/queued/3-min-talk guards, exponential backoff (1/2/4/..30m), restart deduplication, stop/Esc pause, end phrases, and 20-round cap', async () => {
    const h = harness(), g = h.make()
    await g.command({ session: CODEX_ID, text: '/goal 跑完回归', browser: BROWSER_MARK, speaker: OWNER, request_id: 'g-1' })

    // Guards: working, dialog, waiting, queued, and recent owner speech (< 3 min) all skip
    for (const blockedRow of [
      h.row({ state: 'working' }),
      h.row({ state: 'stopped', why: 'dialog' }),
      h.row({ waiting: [{ what: 'q', since: 1 }] }),
      h.row({ queued: 1 }),
    ]) { g.look([blockedRow]) }
    h.setAfter({ answer: 'ok', person: true, stopped: false })
    g.look([h.row({ mtimeMs: 1_760_000_000_000 - 60_000 })]) // 1 min ago (< 3 min)
    await new Promise(r => setTimeout(r, 20))
    expect(h.sent).toHaveLength(1)

    // After 3 minutes with no more owner talk, round 2 fires; goals.json must record round 2 BEFORE say resolves so a crash mid-say never sends it twice
    h.advance(3 * 60_000 + 1)
    let roundsOnDiskDuringSay = 0
    h.say.mockImplementationOnce(async (req: Record<string, any>) => {
      h.sent.push(req)
      const restarted = h.make()
      roundsOnDiskDuringSay = restarted.of(CODEX_ID).goal?.rounds ?? 0
      h.places.set(String(req.request_id), 9999)
      return { delivered: 'steered' }
    })
    g.look([h.row({ mtimeMs: 1_760_000_000_000 - 60_000 })])
    await vi.waitFor(() => { expect(h.sent).toHaveLength(2) })
    expect(roundsOnDiskDuringSay).toBe(2)
    expect(g.of(CODEX_ID).goal.rounds).toBe(2)

    // No answer WITH error row -> backoff 1m, 2m, 4m (never before each window!)
    h.setAfter({ answer: undefined, person: false, stopped: false, errored: true })
    h.advance(59_000); g.look([h.row({ state: 'stopped', why: 'error' })]); await new Promise(r => setTimeout(r, 15)); expect(h.sent).toHaveLength(2)
    h.advance(2_000); g.look([h.row({ state: 'stopped', why: 'error' })]); await vi.waitFor(() => { expect(h.sent).toHaveLength(3) }) // 1m elapsed -> round 3 (quiet=1)
    h.advance(119_000); g.look([h.row({ state: 'stopped', why: 'error' })]); await new Promise(r => setTimeout(r, 15)); expect(h.sent).toHaveLength(3)
    h.advance(2_000); g.look([h.row({ state: 'stopped', why: 'error' })]); await vi.waitFor(() => { expect(h.sent).toHaveLength(4) }) // 2m elapsed -> round 4 (quiet=2)
    h.advance(239_000); g.look([h.row({ state: 'stopped', why: 'error' })]); await new Promise(r => setTimeout(r, 15)); expect(h.sent).toHaveLength(4)
    h.advance(2_000); g.look([h.row({ state: 'stopped', why: 'error' })]); await vi.waitFor(() => { expect(h.sent).toHaveLength(5) }) // 4m elapsed -> round 5 (quiet=3)

    // Restart: new standingGoals instance reads goals.json; while errored & < 8m, does NOT resend round 5
    const g2 = h.make()
    expect(g2.of(CODEX_ID)).toEqual({ goal: { state: 'active', rounds: 5, maxRounds: 20 } })
    h.advance(60_000); g2.look([h.row({ state: 'stopped', why: 'error' })]); await new Promise(r => setTimeout(r, 15)); expect(h.sent).toHaveLength(5)

    // No answer AND no error row (e.g. Antigravity Esc pressed before first token) -> treated as user-stopped (paused)
    h.setAfter({ answer: undefined, person: false, stopped: false, errored: false })
    g2.look([h.row()])
    await vi.waitFor(() => { expect(g2.of(CODEX_ID)).toEqual({ goal: { state: 'stopped', why: 'paused', rounds: 5, maxRounds: 20 } }) })
    expect(h.sent).toHaveLength(5)
    // Stays paused even after 10 minutes
    h.advance(10 * 60_000); g2.look([h.row()]); await new Promise(r => setTimeout(r, 15)); expect(h.sent).toHaveLength(5)

    // Esc in window (`stopped: true`) pauses immediately even when partial assistant text was already printed
    await g2.command({ session: CODEX_ID, text: '/goal resume', browser: BROWSER_MARK, speaker: OWNER, request_id: 'g-res-0' })
    g2.look([h.row()])
    await vi.waitFor(() => { expect(h.sent).toHaveLength(6) })
    await new Promise(r => setImmediate(r))
    h.setAfter({ answer: 'partial reply before esc', person: false, stopped: true })
    g2.look([h.row()])
    await vi.waitFor(() => { expect(g2.of(CODEX_ID)).toEqual({ goal: { state: 'stopped', why: 'paused', rounds: 6, maxRounds: 20 } }) })
    expect(h.sent).toHaveLength(6)

    // Resume + stop button (`pause(id)`) pauses immediately
    await g2.command({ session: CODEX_ID, text: '/goal resume', browser: BROWSER_MARK, speaker: OWNER, request_id: 'g-res-1' })
    g2.pause(CODEX_ID)
    expect(g2.of(CODEX_ID)).toEqual({ goal: { state: 'stopped', why: 'paused', rounds: 6, maxRounds: 20 } })

    // Codex `why: 'interrupted'` pauses even before reading `after`
    await g2.command({ session: CODEX_ID, text: '/goal resume', browser: BROWSER_MARK, speaker: OWNER, request_id: 'g-res-2' })
    g2.look([h.row({ state: 'stopped', why: 'interrupted' })])
    await vi.waitFor(() => { expect(g2.of(CODEX_ID)).toEqual({ goal: { state: 'stopped', why: 'paused', rounds: 6, maxRounds: 20 } }) })

    // End phrase `目标完成` transitions to `complete`
    await g2.command({ session: CODEX_ID, text: '/goal resume', browser: BROWSER_MARK, speaker: OWNER, request_id: 'g-res-3' })
    g2.look([h.row()])
    await vi.waitFor(() => { expect(h.sent).toHaveLength(7) })
    await new Promise(r => setImmediate(r))
    h.setAfter({ answer: '全部检查完。\n\n**目标完成**', person: false, stopped: false })
    g2.look([h.row()])
    await vi.waitFor(() => { expect(g2.of(CODEX_ID)).toEqual({ goal: { state: 'stopped', why: 'complete', rounds: 7, maxRounds: 20 } }) })

    // Max 20 rounds cap -> `round-limit`
    const hCap = harness(), gCap = hCap.make()
    await gCap.command({ session: CODEX_ID, text: '/goal run 20', browser: BROWSER_MARK, speaker: OWNER, request_id: 'cap-1' })
    for (let r = 2; r <= 20; r++) {
      gCap.look([hCap.row()])
      await vi.waitFor(() => { expect(hCap.sent).toHaveLength(r) })
      await new Promise(r => setImmediate(r))
    }
    expect(gCap.of(CODEX_ID)).toEqual({ goal: { state: 'active', rounds: 20, maxRounds: 20 } })
    gCap.look([hCap.row()])
    await vi.waitFor(() => { expect(gCap.of(CODEX_ID)).toEqual({ goal: { state: 'stopped', why: 'round-limit', rounds: 20, maxRounds: 20 } }) })
    expect(hCap.sent).toHaveLength(20)
  })

  it('waits for the moment its quota is back, as the row tells it, and uses up no rounds; told to go on before, it does', async () => {
    const h = harness(), g = h.make(), hours = async (n: number, sent: number): Promise<void> => {
      h.advance(n * 3_600_000); g.look([h.row({ state: 'stopped', why: 'limit', until: 1_760_000_000_000 + 72 * 3_600_000 })])
      await new Promise(r => setTimeout(r, 15)); expect(h.sent).toHaveLength(sent)
    }
    await g.command({ session: CODEX_ID, text: '/goal 跑完回归', browser: BROWSER_MARK, speaker: OWNER, request_id: 'q-1' })
    h.setAfter({ answer: undefined, person: false, stopped: false }); await hours(1, 1); await hours(40, 1)
    await g.command({ session: CODEX_ID, text: '/goal resume', browser: BROWSER_MARK, speaker: OWNER, request_id: 'q-2' })
    await hours(0, 2); await hours(30, 2); await hours(1, 3)
    expect(g.of(CODEX_ID)).toEqual({ goal: { state: 'active', rounds: 3, maxRounds: 20 } })
  })

  it('is forgotten after seven days without a round, unless it is active and its session was seen to run in that time', async () => {
    const DAY = 24 * 3_600_000, until = 1_760_000_000_000 + 10 * DAY, limit = { state: 'stopped', why: 'limit', until }
    for (const [what, row, isPaused, kept] of [['waits for its quota', limit, false, true], ['asks something', { state: 'stopped', why: 'dialog' }, false, true], ['paused', limit, true, false], ['its program has ended', { state: 'stopped', why: 'exited' }, false, false], ['gone from the list', undefined, false, false]] as const) {
      const h = harness(), g = h.make()
      await g.command({ session: CODEX_ID, text: '/goal 跑完回归', browser: BROWSER_MARK, speaker: OWNER, request_id: 'f-1' })
      if (isPaused) g.pause(CODEX_ID)
      for (let hour = 0; hour < 8 * 24; hour += 6) { h.advance(6 * 3_600_000); g.look(row === undefined ? [] : [h.row(row)]) }
      // A round in which its program's sessions could not be read, and this program started anew.
      g.look([]); const again = h.make(); again.look([])
      expect(again.of(CODEX_ID), what).toEqual(kept ? { goal: { state: 'active', rounds: 1, maxRounds: 20 } } : {})
    }
    // The seven days begin when it was last seen, not with its last round.
    const h = harness(), g = h.make(); await g.command({ session: CODEX_ID, text: '/goal 跑完回归', browser: BROWSER_MARK, speaker: OWNER, request_id: 'f-2' })
    for (let hour = 0; hour < 6 * 24; hour += 6) { h.advance(6 * 3_600_000); g.look([h.row(limit)]) }
    h.advance(5 * DAY); g.look([]); expect(g.of(CODEX_ID)).toHaveProperty('goal.state', 'active'); h.advance(3 * DAY); g.look([]); expect(g.of(CODEX_ID)).toEqual({})
  })

  it('does not touch a half-typed draft in Claude Code window (noDraft: true) and resumes cleanly once the draft is cleared', async () => {
    const desk = deskWith({ harness: 'claude-code', by: 'tmux', screen: SCREENS['claude-code']('unsent owner words') })
    const folder = join(desk.home, 'cli')
    vi.stubEnv('PATH', desk.path); vi.stubEnv('SystemRoot', desk.windows); vi.resetModules(); mkdirSync(folder)
    writeFileSync(join(folder, 'browsers.json'), JSON.stringify({ [MARK]: { name: BROWSER_MARK.name, allowed: true, at: 1 } }))
    const { browserGate, sayer } = await import('../../cli/say.mjs')
    const letIn = browserGate(folder, () => {})
    const say = sayer(desk.home, folder, () => {}, { letIn, says: true })
    let now = 1_760_000_000_000
    const g = standingGoals(folder, () => {}, {
      say, letIn,
      placeOf: () => 0,
      after: () => ({ answer: 'round 1 done', person: false, stopped: false }),
      canGoal: () => true,
      now: () => now,
    })
    // Seed an active round-1 goal
    writeFileSync(join(folder, 'goals.json'), JSON.stringify({
      [desk.id]: { state: 'active', rounds: 1, maxRounds: 20, zh: true, by: { browser: BROWSER_MARK, speaker: OWNER }, request: 'r1', asked: 'r1', at: now - 10_000, quiet: 0 },
    }))
    const gLive = standingGoals(folder, () => {}, {
      say, letIn,
      placeOf: () => 0,
      after: () => ({ answer: 'round 1 done', person: false, stopped: false }),
      canGoal: () => true,
      now: () => now,
    })
    // While draft stands in box -> refused as draft, ZERO keys typed, rounds stay at 1
    gLive.look([{ id: desk.id, state: 'idle', goals: true, mtimeMs: now - 600_000 }])
    await vi.waitFor(() => { expect(JSON.parse(readFileSync(join(folder, 'goals.json'), 'utf8'))[desk.id].next).toBeGreaterThan(now) })
    expect(desk.typed()).toEqual([])
    expect(gLive.of(desk.id)).toEqual({ goal: { state: 'active', rounds: 1, maxRounds: 20 } })

    // Draft cleared -> next check types round 2 with via: a2a-net-goal
    desk.set({ screen: SCREENS['claude-code']('') })
    now += 15_000
    gLive.look([{ id: desk.id, state: 'idle', goals: true, mtimeMs: now - 600_000 }])
    await vi.waitFor(() => { expect(desk.typed()).toHaveLength(1) })
    expect(gLive.of(desk.id)).toEqual({ goal: { state: 'active', rounds: 2, maxRounds: 20 } })
    expect(g).toBeDefined()
  })

  it('FIRST-184: holds a 15 s grace window when prompt is in log before state flips to working, arms one-shot recheck, pauses past 15 s, and still pauses immediately on explicit Esc', async () => {
    vi.useFakeTimers()
    try {
      const folder = mkdtempSync(join(tmpdir(), 'a2a-goals-grace-'))
      const letIn = Object.assign(
        (b: { mark?: string }) => b?.mark === MARK ? undefined : { code: 'browser-asks', confirm: 'ABCD' },
        { knows: (b: { mark?: string }) => b?.mark === MARK },
      )
      let now = 1_760_000_000_000
      let rechecks = 0
      let afterState = { answer: undefined as string | undefined, person: false, stopped: false, errored: false }
      const g = standingGoals(folder, () => {}, {
        say: async () => ({ delivered: 'steered' }),
        letIn,
        placeOf: () => 10,
        after: () => afterState,
        canGoal: () => true,
        recheck: () => { rechecks += 1 },
        now: () => now,
      })

      // 1. Set goal at t=0; immediate report 1s later sees row still idle & log has prompt with no answer yet -> stays ACTIVE (does NOT pause!)
      await g.command({ session: CODEX_ID, text: '/goal check first seconds', browser: BROWSER_MARK, speaker: OWNER, request_id: 'g-grace-1' })
      now += 1_000
      g.look([{ id: CODEX_ID, state: 'idle', goals: true, mtimeMs: now }])
      await vi.advanceTimersByTimeAsync(100)
      expect(g.of(CODEX_ID)).toEqual({ goal: { state: 'active', rounds: 1, maxRounds: 20 } })

      // Still active at 14s; one-shot recheck has NOT fired early
      now += 13_000 // total 14s < 15s
      g.look([{ id: CODEX_ID, state: 'idle', goals: true, mtimeMs: now }])
      expect(g.of(CODEX_ID)).toEqual({ goal: { state: 'active', rounds: 1, maxRounds: 20 } })
      expect(rechecks).toBe(0)

      // One-shot grace timer fires at the 15s mark (without needing a 60s interval!), and does NOT repeat
      await vi.advanceTimersByTimeAsync(14_000)
      expect(rechecks).toBe(1)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(rechecks).toBe(1)

      // Past 15s with still no answer and no error -> now treated as user-stopped (paused)
      now += 2_000 // total 16s >= 15s
      g.look([{ id: CODEX_ID, state: 'idle', goals: true, mtimeMs: now }])
      await vi.advanceTimersByTimeAsync(50)
      expect(g.of(CODEX_ID)).toEqual({ goal: { state: 'stopped', why: 'paused', rounds: 1, maxRounds: 20 } })

      // 2. Explicit Esc before first word arrived (`stopped: true`) STILL pauses immediately inside the 15s window!
      afterState = { answer: undefined, person: false, stopped: true, errored: false }
      await g.command({ session: CODEX_ID, text: '/goal clear', browser: BROWSER_MARK, speaker: OWNER, request_id: 'g-grace-clr' })
      await g.command({ session: CODEX_ID, text: '/goal check esc early', browser: BROWSER_MARK, speaker: OWNER, request_id: 'g-grace-2' })
      now += 1_000
      g.look([{ id: CODEX_ID, state: 'idle', goals: true, mtimeMs: now }])
      await vi.advanceTimersByTimeAsync(50)
      expect(g.of(CODEX_ID)).toEqual({ goal: { state: 'stopped', why: 'paused', rounds: 1, maxRounds: 20 } })

      // 3. Explicit interrupted row (`row.why === 'interrupted'`) also pauses immediately inside the 15s window!
      afterState = { answer: undefined, person: false, stopped: false, errored: false }
      await g.command({ session: CODEX_ID, text: '/goal clear', browser: BROWSER_MARK, speaker: OWNER, request_id: 'g-grace-clr2' })
      await g.command({ session: CODEX_ID, text: '/goal check interrupted row', browser: BROWSER_MARK, speaker: OWNER, request_id: 'g-grace-3' })
      now += 1_000
      g.look([{ id: CODEX_ID, state: 'idle', why: 'interrupted', goals: true, mtimeMs: now }])
      await vi.advanceTimersByTimeAsync(50)
      expect(g.of(CODEX_ID)).toEqual({ goal: { state: 'stopped', why: 'paused', rounds: 1, maxRounds: 20 } })
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('host integration: commands: true gate, can.goal eligibility, and ambiguous-session refusal', () => {
  it('advertises goal in can only for Codex native and Mac Claude/Antigravity windows, sends commands: true, and refuses ambiguous sessions', async () => {
    const reports = new MachineReports('', () => 1_760_000_000_000)
    const parsed = readMachineReport({
      machine: { id: '112233445566', name: 'box-a' }, home: 'aabbccddeeff',
      sessions: [
        { id: CODEX_ID, harness: 'codex', name: 'Codex', state: 'idle', say: true, delivery: 'native', goals: true, goal: { state: 'active', rounds: 2, maxRounds: 20 } },
        { id: CLAUDE_ID, harness: 'claude-code', name: 'MacClaude', state: 'idle', say: true, goals: true },
        { id: PI_ID, harness: 'pi-web', name: 'Pi', state: 'idle', say: true, delivery: 'native', goals: true },
        { id: 'claude-code:019b0000-0000-7000-8000-000000000044', harness: 'claude-code', name: 'WinClaudePeer', state: 'idle', say: true, delivery: 'native', goals: true },
        { id: 'antigravity:held-1', harness: 'antigravity', name: 'Held', state: 'idle', say: true, folder: '/tmp/w', asksFirst: true, goals: true },
      ],
    })
    if (typeof parsed === 'string') throw new Error(parsed)
    reports.take(parsed.report, 'd-1')

    const listed = listUserSessions({
      live: () => false, joined: () => true, archived: () => false, agent: () => undefined, role: () => null, taint: () => {}, idem: new PromptIdempotency(),
      ids: () => [], name: id => id, team: () => null, reported: () => reports.sessions(), says: () => true, does: () => true,
    })
    const byId = Object.fromEntries(listed.sessions.map(s => [s.id, s]))
    expect(byId[CODEX_ID]).toMatchObject({ can: expect.arrayContaining(['goal']), goal: { state: 'active', rounds: 2, maxRounds: 20 } })
    expect(byId[CLAUDE_ID]!.can).toContain('goal')
    // Pi Web, Windows Claude peer inbox, and held ACP never get `goal`
    expect(byId[PI_ID]!.can).not.toContain('goal')
    expect(byId['claude-code:019b0000-0000-7000-8000-000000000044']!.can).not.toContain('goal')
    expect(byId['antigravity:held-1']!.can).not.toContain('goal')

    // Host sends `commands: true` for goal-capable session and passes back `delivered: 'command'` + `result`
    const asked: Array<Record<string, unknown>> = [], audited: Array<Record<string, unknown>> = []
    const res = await sayInWindow({
      row: id => reports.sessions().find(r => r.id === id),
      hears: () => true,
      ask: async (_rep, _id, words) => { asked.push(words as Record<string, unknown>); return { said: { delivered: 'command', result: { kind: 'success', text: '目标在做，第 1/20 轮' } } } },
      commit: f => { audited.push(f); return true },
    }, {
      id: CODEX_ID, mode: 'steer', text: '/goal SECRET_HOST_GOAL', speaker: OWNER, browser: BROWSER, requestId: 'host-g-1',
      callerTaint: '', delegate: { id: 'd-v', name: 'Market' }, scope: ['session.owner-voice'],
    })
    expect(res).toEqual({ status: 200, response: { ok: true, id: CODEX_ID, delivered: 'command', result: { kind: 'success', text: '目标在做，第 1/20 轮' }, request_id: 'host-g-1' } })
    expect(asked[0]).toMatchObject({ commands: true })
    expect(JSON.stringify(audited)).not.toContain('SECRET_HOST_GOAL')

    // Non-goal session (Pi Web) does NOT send `commands: true`
    asked.length = 0
    const piRes = await sayInWindow({
      row: id => reports.sessions().find(r => r.id === id),
      hears: () => true,
      ask: async (_rep, _id, words) => { asked.push(words as Record<string, unknown>); return { said: { code: 'command' } } },
      commit: () => true,
    }, {
      id: PI_ID, mode: 'steer', text: '/goal nope', speaker: OWNER, browser: BROWSER, requestId: 'host-pi-1',
      callerTaint: '', delegate: { id: 'd-v', name: 'Market' }, scope: ['session.owner-voice'],
    })
    expect(piRes).toMatchObject({ status: 422, response: { ok: false, code: 'command' } })
    expect(asked[0]!.commands).toBeUndefined()

    // Duplicate reporter reporting the same session id -> 409 ambiguous-session, never sent to either machine
    const dup = readMachineReport({
      machine: { id: '665544332211', name: 'box-b' }, home: 'ffeeddccbbaa',
      sessions: [{ id: CODEX_ID, harness: 'codex', name: 'Codex', state: 'idle', say: true, delivery: 'native', goals: true }],
    })
    if (typeof dup === 'string') throw new Error(dup)
    reports.take(dup.report, 'd-1')
    asked.length = 0
    const amb = await sayInWindow({
      row: id => reports.sessions().find(r => r.id === id),
      hears: () => true,
      ask: async (_rep, _id, words) => { asked.push(words as Record<string, unknown>); return { said: { delivered: 'command' } } },
      commit: () => true,
    }, {
      id: CODEX_ID, mode: 'steer', text: '/goal dup', speaker: OWNER, browser: BROWSER, requestId: 'host-amb-1',
      callerTaint: '', delegate: { id: 'd-v', name: 'Market' }, scope: ['session.owner-voice'],
    })
    expect(amb).toMatchObject({ status: 409, response: { ok: false, code: 'ambiguous-session' } })
    expect(asked).toEqual([])
  })

  it('reporter.mjs gates /goal on ask.commands === true (old host gets 422 command) and pauses goal on stop', async () => {
    const desk = deskWith({ harness: 'claude-code', by: 'tmux' }), folder = join(desk.home, 'cli')
    vi.stubEnv('PATH', desk.path); vi.stubEnv('SystemRoot', desk.windows); vi.resetModules(); mkdirSync(folder)
    writeFileSync(join(folder, 'browsers.json'), JSON.stringify({ [MARK]: { name: BROWSER_MARK.name, allowed: true, at: 1 } }))

    const { gunzipSync } = await import('node:zlib')
    const { reporter } = await import('../../cli/reporter.mjs')
    const decode = (body: unknown, headers?: Record<string, string>) =>
      JSON.parse(headers?.['Content-Encoding'] === 'gzip' ? gunzipSync(body as Buffer).toString('utf8') : String(body)) as Record<string, any>
    const reports: Array<Record<string, any>> = [], saidAnswers: Array<Record<string, any>> = []
    const asks = [
      { id: 'ask-old', session: desk.id, text: '/goal old host', request_id: 'req-old', browser: BROWSER_MARK, speaker: OWNER },
      { id: 'ask-new', session: desk.id, text: '/goal 整理文档', request_id: 'req-new', browser: BROWSER_MARK, speaker: OWNER, commands: true },
    ]
    let doesSent = false
    const done = Promise.withResolvers<void>()
    const rep = reporter({
      homeName: 'test-home', machine: { id: '112233445566', name: 'mac' }, home: 'aabbccddeeff',
      files: desk.home, folder, says: true, sources: ['claude-code'],
      fails: (m: string) => { throw new Error(m) }, bytes: async () => undefined,
      call: async (method: string, path: string, body: unknown, _ms: number, headers?: Record<string, string>, signal?: AbortSignal) => {
        if (method === 'POST' && path === '/__dsh_a2a/user/sessions') { reports.push(decode(body, headers)); return { ok: true } }
        if (method === 'POST' && path === '/__dsh_a2a/user/sessions/asked') {
          const ans = decode(body, headers)
          saidAnswers.push(ans)
          if (saidAnswers.length === 3) done.resolve()
          return { ok: true }
        }
        if (method === 'GET' && path.includes('&for=say') && asks.length > 0) {
          return { ok: true, ask: asks.shift() }
        }
        if (method === 'GET' && path.includes('&for=does') && !doesSent && saidAnswers.length >= 2) {
          doesSent = true
          desk.set({ screen: SCREENS['claude-code']('', { foot: AT_WORK['claude-code'] }) })
          return { ok: true, ask: { id: 'ask-stop', request: 'req-stop', does: { do: 'stop', session: desk.id } } }
        }
        await new Promise<void>(r => { const t = setTimeout(r, 30); signal?.addEventListener('abort', () => { clearTimeout(t); r() }, { once: true }) })
        return { ok: true }
      },
    })
    const beforeListeners = new Map(['SIGTERM', 'SIGINT', 'SIGHUP'].map(s => [s, process.listeners(s as NodeJS.Signals).slice()]))
    void rep.on(60)
    await done.promise
    for (const [sig, prev] of beforeListeners) {
      for (const fn of process.listeners(sig as NodeJS.Signals)) if (!prev.includes(fn)) process.removeListener(sig as NodeJS.Signals, fn)
    }

    // First report advertises goals: true on Mac Claude Code window
    expect(reports[0]!.sessions[0]).toMatchObject({ id: desk.id, say: true, goals: true })
    // Old host without commands: true -> refused as command; new host with commands: true -> delivered: 'command'
    expect(saidAnswers.find(a => a.ask === 'ask-old')).toEqual({ ask: 'ask-old', said: { code: 'command' } })
    expect(saidAnswers.find(a => a.ask === 'ask-new')).toMatchObject({ ask: 'ask-new', said: { delivered: 'command', result: { kind: 'success' } } })
    // Stop pauses the goal in goals.json
    const saved = JSON.parse(readFileSync(join(folder, 'goals.json'), 'utf8')) as Record<string, any>
    expect(saved[desk.id]).toMatchObject({ state: 'stopped', why: 'paused', rounds: 1, maxRounds: 20 })
    expect(JSON.stringify(saved)).not.toContain('整理文档')
  })

  it('Antigravity early Esc before first word (USER_INPUT only, no answer, no ERROR_MESSAGE) pauses goal, while ERROR_MESSAGE retries after backoff', async () => {
    const { statSync } = await import('node:fs')
    const desk = deskWith({ harness: 'antigravity', by: 'tmux' }), folder = join(desk.home, 'cli')
    vi.stubEnv('PATH', desk.path); vi.stubEnv('SystemRoot', desk.windows); vi.resetModules(); mkdirSync(folder)
    const { reporter } = await import('../../cli/reporter.mjs')
    const { turnIsOver } = await import('../../cli/report.mjs')
    writeFileSync(join(folder, 'browsers.json'), JSON.stringify({ [MARK]: { name: BROWSER_MARK.name, allowed: true, at: 1 } }))
    const logPath = join(desk.home, '.gemini', 'antigravity-cli', 'brain', desk.id.split(':')[1]!, '.system_generated', 'logs', 'transcript_full.jsonl')
    const baseSize = statSync(logPath).size
    const oldAt = new Date(Date.now() - 5 * 60_000).toISOString()

    // Case 1: early Esc before first word -> only USER_INPUT written after baseSize, no PLANNER_RESPONSE, no ERROR_MESSAGE
    writeFileSync(logPath, readFileSync(logPath, 'utf8') + JSON.stringify({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: oldAt, content: '<USER_REQUEST>\nstart goal\n</USER_REQUEST>' }) + '\n')
    writeFileSync(join(folder, 'said.jsonl'), JSON.stringify({ request_id: 'agy-esc-1', session: desk.id, typed: true, delivered: 'steered', place: baseSize }) + '\n')
    writeFileSync(join(folder, 'goals.json'), JSON.stringify({
      [desk.id]: { state: 'active', rounds: 1, maxRounds: 20, zh: true, by: { browser: BROWSER_MARK, speaker: OWNER }, request: 'agy-esc-1', asked: 'agy-esc-1', at: Date.now() - 5 * 60_000, quiet: 0 },
    }))
    turnIsOver(desk.id.split(':')[1]!, statSync(logPath).size)

    const rep1 = reporter({
      homeName: 'test-home', machine: { id: '112233445566', name: 'mac' }, home: 'aabbccddeeff',
      files: desk.home, folder, says: true, sources: ['antigravity'],
      fails: (m: string) => { throw new Error(m) }, bytes: async () => undefined,
      call: async () => ({ ok: true }),
    })
    await rep1.once()
    await vi.waitFor(() => {
      const saved = JSON.parse(readFileSync(join(folder, 'goals.json'), 'utf8')) as Record<string, any>
      expect(saved[desk.id]).toMatchObject({ state: 'stopped', why: 'paused', rounds: 1 })
    })
    expect(desk.typed()).toEqual([])

    // Case 2: ERROR_MESSAGE row after USER_INPUT (and > 2 min old so antigravity reports stopped/error) -> does NOT pause, retries round 2
    writeFileSync(logPath, readFileSync(logPath, 'utf8') + JSON.stringify({ step_index: 3, type: 'ERROR_MESSAGE', error: 'no capacity', created_at: oldAt }) + '\n')
    writeFileSync(join(folder, 'goals.json'), JSON.stringify({
      [desk.id]: { state: 'active', rounds: 1, maxRounds: 20, zh: true, by: { browser: BROWSER_MARK, speaker: OWNER }, request: 'agy-esc-1', asked: 'agy-esc-1', at: Date.now() - 5 * 60_000, quiet: 0 },
    }))
    const rep2 = reporter({
      homeName: 'test-home', machine: { id: '112233445566', name: 'mac' }, home: 'aabbccddeeff',
      files: desk.home, folder, says: true, sources: ['antigravity'],
      fails: (m: string) => { throw new Error(m) }, bytes: async () => undefined,
      call: async () => ({ ok: true }),
    })
    await rep2.once()
    await vi.waitFor(() => { expect(desk.typed()).toHaveLength(1) })
    const saved2 = JSON.parse(readFileSync(join(folder, 'goals.json'), 'utf8')) as Record<string, any>
    expect(saved2[desk.id]).toMatchObject({ state: 'active', rounds: 2 })
  })

  it('words held for a session out of quota are typed as soon as its goal is told to go on', async () => {
    const desk = deskWith({ harness: 'claude-code', by: 'tmux' }), folder = join(desk.home, 'cli'), now = Date.now(), goals = join(folder, 'goals.json')
    vi.stubEnv('PATH', desk.path); vi.stubEnv('SystemRoot', desk.windows); vi.resetModules(); mkdirSync(folder)
    const { reporter } = await import('../../cli/reporter.mjs')
    writeFileSync(join(folder, 'browsers.json'), JSON.stringify({ [MARK]: { name: BROWSER_MARK.name, allowed: true, at: 1 } }))
    writeFileSync(join(folder, 'held-queue.json'), JSON.stringify([{ said: 'r-1', session: desk.id, at: now, words: 'w', text: 'and the index too', browser: BROWSER_MARK, speaker: OWNER, atConsole: false }]))
    desk.log({ type: 'assistant', timestamp: new Date(now - 60_000).toISOString(), isApiErrorMessage: true, error: 'rate_limit', quotaLimits: { resetsAt: now / 1000 + 3 * 3600 }, message: { role: 'assistant', content: [{ type: 'text', text: 'limit reached' }] } })
    const goal = { state: 'active', rounds: 1, maxRounds: 20, zh: true, by: { browser: BROWSER_MARK, speaker: OWNER }, request: 'g-1', asked: 'g-1', at: now - 5 * 60_000, quiet: 0 }
    const once = async (says = true) => {
      const rows: Array<Record<string, any>> = []
      await reporter({
        homeName: 'test-home', machine: { id: '112233445566', name: 'mac' }, home: 'aabbccddeeff', files: desk.home, folder, says, sources: ['claude-code'],
        fails: (m: string) => { throw new Error(m) }, bytes: async () => undefined,
        call: async (_method: string, _path: string, body: unknown, _ms: number, headers?: Record<string, string>) => { rows.push(...JSON.parse(headers?.['Content-Encoding'] === 'gzip' ? gunzipSync(body as Buffer).toString('utf8') : String(body)).sessions); return { ok: true } },
      }).once()
      return rows[0]
    }
    writeFileSync(goals, JSON.stringify({ [desk.id]: goal }))
    expect(await once()).toMatchObject({ id: desk.id, state: 'stopped', why: 'limit', until: expect.any(Number) }); await new Promise(r => setTimeout(r, 300))
    expect(desk.typed()).toEqual([])
    // Started without `--say` it takes care of no goals; the words are still there to be taken back, and the list goes out.
    const quiet = await once(false); expect(quiet).toMatchObject({ id: desk.id, mute: 'off', ways: { recall: true } }); expect(quiet).not.toHaveProperty('goal')
    writeFileSync(goals, JSON.stringify({ [desk.id]: { ...goal, next: 0 } }))
    await once(); await vi.waitFor(() => { expect(desk.typed()).toEqual([expect.stringContaining('and the index too')]) }, 5_000)
  })

  it('browserGate shares one allowed() check between gate() and knows(): a codex-only grant cannot escalate into --say window typing or goal nudges', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'a2a-gate-codex-'))
    writeFileSync(join(folder, 'browsers.json'), JSON.stringify({
      [MARK]: { name: BROWSER_MARK.name, allowed: true, destinations: ['codex'], at: 1 },
    }))
    vi.resetModules()
    const { browserGate } = await import('../../cli/say.mjs')
    // Allowed for codex-only reporter
    const codexGate = browserGate(folder, () => {}, false, ['codex'])
    expect(codexGate(BROWSER_MARK)).toBeUndefined()
    expect(codexGate.knows(BROWSER_MARK)).toBe(true)
    // Refused for window-typing (--say, destinations = []) reporter in BOTH gate() and knows()
    const sayGate = browserGate(folder, () => {}, false, [])
    expect(sayGate.knows(BROWSER_MARK)).toBe(false)
    expect(sayGate(BROWSER_MARK)).toMatchObject({ code: 'browser-asks' })
    // Goal auto-continuation under --say immediately pauses instead of typing when only codex was granted
    const say = vi.fn(async () => ({ delivered: 'steered' }))
    const g = standingGoals(folder, () => {}, {
      say, letIn: sayGate,
      placeOf: () => 0,
      after: () => ({ answer: 'round 1 done', person: false, stopped: false }),
      canGoal: () => true,
      now: () => 1_760_000_000_000,
    })
    writeFileSync(join(folder, 'goals.json'), JSON.stringify({
      [CLAUDE_ID]: { state: 'active', rounds: 1, maxRounds: 20, zh: true, by: { browser: BROWSER_MARK, speaker: OWNER }, request: 'r1', asked: 'r1', at: 1_760_000_000_000 - 10_000, quiet: 0 },
    }))
    const gReload = standingGoals(folder, () => {}, {
      say, letIn: sayGate,
      placeOf: () => 0,
      after: () => ({ answer: 'round 1 done', person: false, stopped: false }),
      canGoal: () => true,
      now: () => 1_760_000_000_000,
    })
    gReload.look([{ id: CLAUDE_ID, state: 'idle', goals: true, mtimeMs: 1_760_000_000_000 - 600_000 }])
    await vi.waitFor(() => { expect(gReload.of(CLAUDE_ID)).toEqual({ goal: { state: 'stopped', why: 'paused', rounds: 1, maxRounds: 20 } }) })
    expect(say).not.toHaveBeenCalled()
    expect(g).toBeDefined()
  })

  it('Codex rows without a shared server (stop: no-server) expose rename+goal without stop, pause immediately via /goal pause while round 1 runs, and stop continuing from round 2 onward', async () => {
    const noServerCodex = 'codex:019b0000-0000-7000-8000-000000000052'
    const reports = new MachineReports('', () => 1_760_000_000_000)
    const parsed = readMachineReport({
      machine: { id: '112233445566', name: 'mixed' }, home: 'aabbccddeeff',
      renames: true,
      sessions: [
        { id: noServerCodex, harness: 'codex', name: 'CodexNoSrv', state: 'working', say: true, delivery: 'native', rename: true, goals: true, ways: { queue: true, steer: 'no-server', stop: 'no-server' } },
      ],
    })
    if (typeof parsed === 'string') throw new Error(parsed)
    reports.take(parsed.report, 'd-1')

    const listed = listUserSessions({
      live: () => false, joined: () => true, archived: () => false, agent: () => undefined, role: () => null, taint: () => {}, idem: new PromptIdempotency(),
      ids: () => [], name: id => id, team: () => null, reported: () => reports.sessions(), says: () => true, does: () => true,
    })
    const byId = Object.fromEntries(listed.sessions.map(s => [s.id, s]))
    expect(byId[noServerCodex]!.can).toContain('rename')
    expect(byId[noServerCodex]!.can).toContain('goal')
    expect(byId[noServerCodex]!.can).not.toContain('stop')
    expect(byId[noServerCodex]!.cannot).toMatchObject({ stop: 'no-server', steer: 'no-server' })

    // A Codex session without a shared server stops continuing from round 2 onward after /goal pause during in-flight round 1,
    // and can also pause/clear even while a dialog temporarily removes canGoal(id)
    for (const id of [noServerCodex]) {
      let capable = true, placeSeq = 100
      const now = 1_760_000_000_000
      const folder = mkdtempSync(join(tmpdir(), 'a2a-goals-nostop-'))
      const places = new Map<string, number>()
      const sent: Array<Record<string, any>> = []
      const letIn = Object.assign(
        (b: { mark?: string }) => b?.mark === MARK ? undefined : { code: 'browser-asks', confirm: 'ABCD' },
        { knows: (b: { mark?: string }) => b?.mark === MARK },
      )
      const say = vi.fn(async (req: Record<string, any>) => {
        sent.push(req)
        places.set(String(req.request_id), placeSeq += 100)
        return { delivered: 'queued', until: 'turn' }
      })
      const g = standingGoals(folder, () => {}, {
        say,
        letIn,
        placeOf: (sid: string, reqId: string) => sid === id ? places.get(reqId) : undefined,
        after: () => ({ answer: 'round 1 finished naturally', person: false, stopped: false }),
        canGoal: () => capable,
        now: () => now,
      })
      // Round 1 starts via /goal
      const started = await g.command({ session: id, text: '/goal 跑完任务', browser: BROWSER_MARK, speaker: OWNER, request_id: `start-${id}` })
      expect(started).toMatchObject({ delivered: 'command', result: { kind: 'success' } })
      expect(sent).toHaveLength(1)
      expect(g.of(id)).toEqual({ goal: { state: 'active', rounds: 1, maxRounds: 20 } })

      // While round 1 is still working (no remote stop button), owner sends /goal pause -> pauses immediately
      const paused = await g.command({ session: id, text: '/goal pause', browser: BROWSER_MARK, speaker: OWNER, request_id: `pause-${id}` })
      expect(paused).toMatchObject({ delivered: 'command', result: { kind: 'success' } })
      expect(g.of(id)).toEqual({ goal: { state: 'stopped', why: 'paused', rounds: 1, maxRounds: 20 } })

      // Round 1 finishes and comes to rest -> round 2 is NEVER queued
      g.look([{ id, state: 'idle', goals: true, mtimeMs: now - 600_000 }])
      await new Promise(r => setTimeout(r, 20))
      expect(sent).toHaveLength(1)
      expect(g.of(id)).toEqual({ goal: { state: 'stopped', why: 'paused', rounds: 1, maxRounds: 20 } })

      // Even if dialog pops up (canGoal becomes false), owner can still /goal pause and /goal clear an existing goal
      await g.command({ session: id, text: '/goal resume', browser: BROWSER_MARK, speaker: OWNER, request_id: `resume-${id}` })
      capable = false
      const pausedInDialog = await g.command({ session: id, text: '/goal pause', browser: BROWSER_MARK, speaker: OWNER, request_id: `pause-dlg-${id}` })
      expect(pausedInDialog).toMatchObject({ delivered: 'command', result: { kind: 'success' } })
      expect(g.of(id)).toEqual({ goal: { state: 'stopped', why: 'paused', rounds: 1, maxRounds: 20 } })
      const cleared = await g.command({ session: id, text: '/goal clear', browser: BROWSER_MARK, speaker: OWNER, request_id: `clear-dlg-${id}` })
      expect(cleared).toMatchObject({ delivered: 'command', result: { kind: 'success' } })
      expect(g.of(id)).toEqual({})
    }
  })
})
