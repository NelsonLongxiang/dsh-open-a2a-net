// @vitest-environment node
/**
 * Standing goals for remote Codex (Windows `codex queue`) and Mac window-typed Claude Code / Antigravity sessions:
 * - `/goal` subcommands, `delivered: 'command'`, `commands: true` old-host gate, `can: ['goal']` eligibility
 * - owner-only + browser gate + re-check on revocation + `via: { id: 'a2a-net-goal' }`
 * - guards (working, dialog, waiting, queued, what cannot be put aside in the box, 3-minute owner talk grace)
 * - no-answer exponential backoff (1, 2, 4 ... 30 min), restart idempotency, 20-round limit
 * - stop button & Esc in window (Codex `interrupted`, Claude Code `[Request interrupted by user]`, Antigravity `CANCELED`)
 * - `endOf` standalone last-3-lines matching (with quotes/markdown) vs mid-sentence non-matching
 * - duplicate reporter (`ambiguous-session`) refusal, zero goal text in `goals.json` / list / `said.jsonl`.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { endOf, goalAsked, goalIn, standingGoals } from '../../cli/goals.mjs'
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
    const places = new Map<string, number>(), log = new Map<number, string>()
    let afterResult: { answer?: string; person: boolean; stopped: boolean; errored?: boolean } = { answer: 'step done', person: false, stopped: false }
    let nextSayResult: Record<string, unknown> = { delivered: 'steered' }
    let placeSeq = 100

    const letIn = Object.assign(
      (b: { mark?: string }) => browserAllowed && b?.mark === MARK ? undefined : { code: 'browser-asks', confirm: 'ABCD' },
      { knows: (b: { mark?: string }) => browserAllowed && b?.mark === MARK },
    )
    const say = vi.fn(async (req: Record<string, any>) => {
      sent.push(req)
      if (nextSayResult.code === undefined) { places.set(String(req.request_id), placeSeq += 100); log.set(placeSeq, String(req.text)) }
      return nextSayResult
    })
    const make = () => standingGoals(folder, (m: string) => { logs.push(m) }, {
      say, letIn,
      placeOf: (_s: string, id: string) => places.get(id),
      saidAt: (_s: string, place: number) => log.get(place),
      after: () => afterResult,
      canGoal: (id: string) => id === CODEX_ID || id === CLAUDE_ID || id === AGY_ID,
      now: () => now,
    })
    const row = (over: Record<string, unknown> = {}) => ({
      id: CODEX_ID, state: 'idle', goals: true, mtimeMs: now - 10 * 60_000, ...over,
    })
    return {
      folder, logs, sent, say, make, row, places, log,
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
    // Neither a deputy nor an agent can set a goal
    for (const speaker of [DEPUTY, { kind: 'agent', id: 'mcp:helper', name: 'Helper' }]) expect(await g.command({ session: CODEX_ID, text: `/goal ${SECRET}`, browser: BROWSER_MARK, speaker, request_id: 'r-dep' })).toEqual({ code: 'owner-voice-required' })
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

    // Next look sends round 2 with `via: { id: 'a2a-net-goal' }`, as words that come by themselves
    g.look([h.row()])
    await vi.waitFor(() => { expect(h.sent).toHaveLength(2) })
    await new Promise(r => setImmediate(r))
    expect(h.sent[1]).toMatchObject({
      session: CODEX_ID, byItself: expect.any(Function),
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

  it('is said again after ten seconds where the window had no room for it, which is no round that brought nothing; one the owner has told to go on stays told until it is said', async () => {
    const h = harness(), g = h.make(), is = (): Record<string, unknown> => JSON.parse(h.rawGoals())[CODEX_ID], ask = async (request_id: string, text: string): Promise<unknown> => await g.command({ session: CODEX_ID, text, browser: BROWSER_MARK, speaker: OWNER, request_id })
    /** One report later it was tried once more, and what is kept says so. */
    const tried = async (more: object): Promise<void> => { const n = h.sent.length; g.look([h.row()]); await vi.waitFor(() => { expect(h.sent).toHaveLength(n + 1); expect(is()).toMatchObject(more) }) }
    await ask('a', '/goal the harbours'); h.advance(60_000)
    for (const why of ['busy', 'draft', 'busy']) { h.setSayResult({ code: 'window', why }); await tried({ quiet: 0, rounds: 1, next: expect.any(Number) }); g.look([h.row()]); expect(h.sent.at(-1)).not.toBeUndefined(); const n = h.sent.length; h.advance(9_999); g.look([h.row()]); expect(h.sent).toHaveLength(n); h.advance(1) }
    h.setSayResult({ code: 'window', why: 'closed' }); await tried({ quiet: 1 }); h.advance(60_000); await tried({ quiet: 2 })
    // Told to go on it does so with every report, also once it was stopped in between by nobody but the window.
    await ask('b', '/goal pause'); await ask('c', '/goal resume'); h.setAfter({ person: false, stopped: true })
    for (const why of ['busy', 'draft']) { h.setSayResult({ code: 'window', why }); await tried({ state: 'active', next: 0, rounds: 1 }); expect(g.goesOn(CODEX_ID)).toBe(true) }
    h.setSayResult({ delivered: 'steered' }); await tried({ state: 'active', rounds: 2 }); expect(g.goesOn(CODEX_ID)).toBe(false)
    // Paused while it is just being said: it does not go on.
    await ask('d', '/goal resume'); h.say.mockImplementationOnce(async one => { h.sent.push(one); g.pause(CODEX_ID); return { code: 'window', why: 'busy' } }); await tried({ state: 'stopped', why: 'paused' }); expect(g.goesOn(CODEX_ID)).toBe(false)
  })

  it('has its words go in only while it is the goal they were said for and goes on: not once it was changed, paused or cleared while the box was looked at', async () => {
    for (const [asks, goesIn] of [['/goal', true], ['/goal edit the lids first', false], ['/goal pause', false], ['/goal clear', false]] as const) {
      const h = harness(), g = h.make(), tells = (text: string, request_id: string): Promise<unknown> => g.command({ session: CODEX_ID, text, browser: BROWSER_MARK, speaker: OWNER, request_id })
      await tells('/goal sort the shelf', 'r-1'); h.advance(60_000); g.look([h.row()]); await vi.waitFor(() => { expect(h.sent).toHaveLength(2) })
      const { byItself } = h.sent[1] as { byItself(): boolean }; expect(byItself(), asks).toBe(true)
      await tells(asks, 'r-2'); expect(byItself(), asks).toBe(goesIn)
      // Nor while a change is on its way there.
      if (goesIn) { h.say.mockImplementationOnce(() => new Promise(() => {})); void tells('/goal edit the lids first', 'r-3'); expect(byItself()).toBe(false) }
    }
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

  it('has the goal in the words that set it, also before they stand in the log of its session; once this program was started anew it reads them there, long after their number is known no more', async () => {
    const h = harness(), g = h.make(), ask = async (request_id: string, text: string): Promise<unknown> => await g.command({ session: CODEX_ID, text, browser: BROWSER_MARK, speaker: OWNER, request_id })
    const anew = (): ReturnType<typeof h.make> => { const one = h.make(); one.look([h.row({ state: 'working' })]); return one }
    expect(g.words(CODEX_ID)).toEqual({})
    // Words of the owner's that read like ours are part of the goal: only what this program puts behind them is none.
    const GOAL = 'SECRET 整理清单\n\n这是一个常设目标：你每次停下来，A2A-NET 会替我接着说「接着做」，最多 5 轮，是上回写的', told = { goal: { id: 'w-1', objective: GOAL } }
    // They wait in the session's line and stand nowhere in its log: the program knows them, also once the goal has rested and gone on; one that was started anew does not.
    await ask('w-1', `/goal ${GOAL}`); const at = h.places.get('w-1')!; h.places.clear(); g.look([h.row({ state: 'working' })]); expect(g.words(CODEX_ID)).toEqual(told)
    await ask('w-2', '/goal pause'); await ask('w-3', '/goal resume'); g.look([h.row()]); await vi.waitFor(() => { expect(h.sent).toHaveLength(2) })
    expect(g.words(CODEX_ID)).toEqual(told); expect(anew().words(CODEX_ID)).toEqual({}); expect(h.rawGoals()).not.toContain('place')
    // Where they stand is kept with the next report, and stays when it goes on.
    h.places.set('w-1', at); g.look([h.row({ state: 'working' })]); h.advance(60_000); await vi.waitFor(() => { g.look([h.row()]); expect(h.sent).toHaveLength(3) }); h.places.clear()
    for (const one of [g, anew()]) expect(one.words(CODEX_ID)).toEqual(told)
    // One of an older version has no place yet: it is that of the words that set the goal, whatever has been said since.
    const { [CODEX_ID]: { place, ...older } } = JSON.parse(h.rawGoals()); expect(older).toMatchObject({ request: 'w-1', asked: expect.not.stringMatching('w-1') }); writeFileSync(join(h.folder, 'goals.json'), JSON.stringify({ [CODEX_ID]: older }))
    h.places.set('w-1', at); h.make().look([h.row({ state: 'working' })]); h.places.delete('w-1'); expect(h.make().words(CODEX_ID)).toEqual(told)
    // Changed: other words, under an id of their own.
    await ask('w-4', '/goal edit SECRET, but\tin English'); g.look([h.row({ state: 'working' })]); h.places.delete('w-4')
    for (const one of [g, h.make()]) expect(one.words(CODEX_ID)).toEqual({ goal: { id: 'w-4', objective: 'SECRET, but\tin English' } })
    expect(h.rawGoals()).not.toMatch(/SECRET|before/); expect(JSON.stringify(g.of(CODEX_ID))).not.toContain('SECRET')
    // What stands at that place is something else now, or nothing: there is no telling what the goal is.
    for (const [seq] of h.log) h.log.set(seq, 'something else'); expect(h.make().words(CODEX_ID)).toEqual({}); h.log.clear(); expect(h.make().words(CODEX_ID)).toEqual({})
    await ask('w-5', '/goal clear'); expect(g.words(CODEX_ID)).toEqual({})
    for (const other of [undefined, '', '这是一个常设目标：你每次停下来', 'GOAL\n\nThis is a standing goal: do it well']) expect(goalIn(other)).toBeUndefined()
  })

  it('has for each session its own goal; and what stood there before when the words are taken back', async () => {
    const h = harness(), g = h.make(), ask = async (session: string, request_id: string, text: string): Promise<unknown> => await g.command({ session, text, browser: BROWSER_MARK, speaker: OWNER, request_id })
    const at = (state: string) => [CODEX_ID, AGY_ID].map(id => h.row({ id, state })), tells = (id: string, goal?: object): void => { g.look(at('working')); for (const one of [g, h.make()]) expect(one.words(id)).toEqual(goal === undefined ? {} : { goal }) }
    g.recalled(CODEX_ID, 'w-0'); expect(existsSync(join(h.folder, 'goals.json'))).toBe(false)
    await ask(CODEX_ID, 'w-1', '/goal the harbours'); await ask(AGY_ID, 'w-2', '/goal the ferries'); g.look(at('working')); h.places.clear()
    const FERRIES = { id: 'w-2', objective: 'the ferries' }, TRAINS = { id: 'w-6', objective: 'the trains' }; tells(CODEX_ID, { id: 'w-1', objective: 'the harbours' }); tells(AGY_ID, FERRIES)
    // What was not typed changes nothing, and what may have arrived says nothing of a change that came after it.
    h.setSayResult({ code: 'window', why: 'draft' }); await ask(AGY_ID, 'w-4', '/goal edit the trams'); tells(AGY_ID, FERRIES)
    h.say.mockImplementationOnce(async () => { h.setSayResult({ delivered: 'queued' }); await ask(AGY_ID, 'w-6', '/goal edit the trains'); return { code: 'window', why: 'unsent' } }); await ask(AGY_ID, 'w-5', '/goal edit the buses'); tells(AGY_ID, TRAINS)
    // Taken back while they wait, also by a program that was started anew.
    const { goal: trains } = g.of(AGY_ID); await ask(AGY_ID, 'w-7', '/goal edit the planes'); g.recalled(AGY_ID, 'w-2'); g.recalled(PI_ID, 'w-7'); expect(g.words(AGY_ID)).toEqual({ goal: { id: 'w-7', objective: 'the planes' } })
    const anew = h.make(); anew.recalled(AGY_ID, 'w-7'); expect([anew.of(AGY_ID), anew.words(AGY_ID)]).toEqual([{ goal: trains }, { goal: TRAINS }]); g.recalled(AGY_ID, 'w-7'); tells(AGY_ID, TRAINS); expect(g.of(AGY_ID)).toEqual({ goal: trains })
    // Of two that wait the first may go first, and a goal that was paused since stays so.
    await ask(AGY_ID, 'w-16', '/goal edit the barges'); await ask(AGY_ID, 'w-8', '/goal edit the balloons'); g.recalled(AGY_ID, 'w-16'); expect(g.words(AGY_ID)).toEqual({ goal: { id: 'w-8', objective: 'the balloons' } })
    await ask(AGY_ID, 'w-9', '/goal pause'); g.recalled(AGY_ID, 'w-8'); tells(AGY_ID, TRAINS); expect(g.of(AGY_ID)).toEqual({ goal: { ...trains, state: 'stopped', why: 'paused' } })
    // One that was reached stays that; and where there was none, there is none.
    await ask(AGY_ID, 'w-10', '/goal resume'); h.setAfter({ answer: 'GOAL DONE', person: false, stopped: false }); await vi.waitFor(() => { g.look(at('idle')); expect(g.of(AGY_ID)).toMatchObject({ goal: { why: 'complete' } }) })
    await ask(AGY_ID, 'w-11', '/goal the boats'); await ask(AGY_ID, 'w-12', '/goal pause'); g.recalled(AGY_ID, 'w-11'); expect(g.of(AGY_ID)).toMatchObject({ goal: { state: 'stopped', why: 'complete' } }); tells(AGY_ID, TRAINS)
    await ask(AGY_ID, 'w-13', '/goal clear'); await ask(AGY_ID, 'w-14', '/goal the canals'); g.recalled(AGY_ID, 'w-14'); tells(AGY_ID); for (const one of [g, h.make()]) expect(one.of(AGY_ID)).toEqual({})
    // A number that comes once more, long after it was done with, sets nothing: its words were taken back, or the goal has been cleared since. One that was cut off while it was delivered does.
    const late = async (request_id: string, text: string, how: object = { delivered: 'queued' }): Promise<unknown> => { h.say.mockResolvedValueOnce({ ...how, replayed: true } as never); return await ask(AGY_ID, request_id, text) }, none = { delivered: 'command', result: { kind: 'success', text: 'there is no goal' }, replayed: true }
    expect(await late('w-14', '/goal the canals')).toEqual(none); tells(AGY_ID); await ask(AGY_ID, 'w-15', '/goal the locks'); await ask(AGY_ID, 'w-17', '/goal edit the weirs'); await ask(AGY_ID, 'w-18', '/goal clear')
    expect(await late('w-15', '/goal the locks')).toEqual(none); tells(AGY_ID); expect(g.of(AGY_ID)).toEqual({})
    expect(await late('w-19', '/goal the docks', {})).toMatchObject({ result: { text: expect.stringContaining('1/20') } }); tells(AGY_ID); expect(g.of(AGY_ID)).toMatchObject({ goal: { state: 'active' } })
    // Cleared while a change is on its way there, and that is an old one as well: there is none.
    h.say.mockImplementationOnce(async () => { await ask(AGY_ID, 'w-21', '/goal clear'); return { delivered: 'queued', replayed: true } }); expect(await ask(AGY_ID, 'w-20', '/goal edit the quays')).toEqual(none); expect(g.of(AGY_ID)).toEqual({})
  })

  it('says nothing of a goal when nobody can tell which one the session has: of a change that may have arrived, that was cut off, or that may have been taken back, until it is set or changed anew', async () => {
    const h = harness(), g = h.make(), ask = async (request_id: string, text: string): Promise<unknown> => await g.command({ session: CODEX_ID, text, browser: BROWSER_MARK, speaker: OWNER, request_id }), queued = { delivered: 'queued' }, unsent = { code: 'window', why: 'unsent' }
    /** What is said gets this answer, and does not stand in the log of the session yet. */
    const waits = async (answer: object, request_id: string, text: string): Promise<unknown> => { h.say.mockResolvedValueOnce(answer as never); return await ask(request_id, text) }
    /** The words sent under a number stand in the log of the session now. */
    const stands = (id: string, at: number): void => { h.places.set(id, at); h.log.set(at, String(h.say.mock.calls.findLast(([one]) => one.request_id === id)![0].text)) }
    /** This program tells the page, and one that is started anew then. */
    const tells = (id?: string, objective?: string): void => { g.look([h.row({ state: 'working' })]); for (const one of [g, h.make()]) expect(one.words(CODEX_ID)).toEqual(id === undefined ? {} : { goal: { id, objective } }) }
    h.setSayResult(queued); await ask('a', '/goal the harbours'); tells('a', 'the harbours')
    // It may have arrived: its number is known no more by then, so nobody finds its words in the log later either.
    expect(await waits(unsent, 'b', '/goal edit the ferries')).toEqual(unsent); tells(); await ask('c', '/goal edit the trains'); tells('c', 'the trains')
    // One waits, and the next may have arrived behind it: with the first taken back it is still that.
    await waits(queued, 'd', '/goal edit the trams'); await waits(unsent, 'e', '/goal edit the buses'); tells(); g.recalled(CODEX_ID, 'd'); tells(); expect(g.of(CODEX_ID)).toHaveProperty('goal.state', 'active'); await ask('f', '/goal edit the planes'); tells('f', 'the planes')
    // Its words are typed, and then looking at the window fails, or this program is ended.
    h.say.mockRejectedValueOnce(new Error('the window is gone')); await expect(ask('g', '/goal edit the canals')).rejects.toThrow('the window is gone'); tells(); await ask('h', '/goal edit the barges'); tells('h', 'the barges')
    h.say.mockImplementationOnce(() => new Promise(() => {})); void ask('i', '/goal edit the oars'); tells(); expect(await waits({ replayed: true }, 'i', '/goal edit the oars')).toMatchObject({ delivered: 'command' }); tells(); stands('i', 600); tells('i', 'the oars')
    // One that was changed since is not set again by a number that comes once more, whatever became of that.
    await ask('j', '/goal edit the sails'); await ask('k', '/goal edit the masts'); tells('k', 'the masts'); const { goal } = g.of(CODEX_ID)
    expect(await waits({ ...queued, replayed: true }, 'j', '/goal edit the sails')).toEqual({ ...(await ask('now', '/goal') as object), replayed: true }); tells('k', 'the masts'); expect(await waits({ ...unsent, replayed: true }, 'b', '/goal edit the ferries')).toEqual(unsent); tells('k', 'the masts'); expect(g.of(CODEX_ID)).toEqual({ goal })
    // Surely nothing of it was typed.
    for (const why of ['draft', 'closed']) { expect(await waits({ code: 'window', why }, `l-${why}`, '/goal edit the anchors')).toEqual({ code: 'window', why }); tells('k', 'the masts') }
    // Nobody can tell whether it was taken back, unless its words stand in the log.
    h.places.delete('k'); for (const said of ['z', 'k']) g.doubted(CODEX_ID, said); g.doubted(AGY_ID, 'k'); tells('k', 'the masts'); await waits(queued, 'm', '/goal edit the oars'); expect(g.words(CODEX_ID)).toEqual({ goal: { id: 'm', objective: 'the oars' } })
    g.doubted(CODEX_ID, 'm'); tells(); stands('m', 700); tells('m', 'the oars')
    // Stopped while a change is on its way: it stays so when that is taken back.
    h.say.mockImplementationOnce(async () => { g.pause(CODEX_ID); return queued }); await ask('n', '/goal edit the lamps'); g.recalled(CODEX_ID, 'n'); expect(g.of(CODEX_ID)).toMatchObject({ goal: { state: 'stopped', why: 'paused' } }); tells('m', 'the oars')
    // Asked for once more, it was taken back after all.
    await waits(queued, 'o', '/goal edit the reeds'); g.doubted(CODEX_ID, 'o'); tells(); g.recalled(CODEX_ID, 'o'); tells('m', 'the oars')
    // What may have arrived before a change no longer matters, unless that is taken back; what may have arrived after it does, whatever becomes of the change: its words stand in the log, or its own answer comes last.
    await waits(unsent, 'p', '/goal edit the rushes'); await waits(queued, 'q', '/goal edit the reeds'); expect(g.words(CODEX_ID)).toEqual({ goal: { id: 'q', objective: 'the reeds' } }); g.recalled(CODEX_ID, 'q'); tells()
    await waits(queued, 'r', '/goal edit the reeds'); await waits(unsent, 's', '/goal edit the rushes'); tells(); stands('r', 800); tells()
    h.say.mockImplementationOnce(async () => { await waits(unsent, 't', '/goal edit the rushes'); return queued }); await ask('u', '/goal edit the reeds'); tells(); await ask('v', '/goal edit the sedges'); tells('v', 'the sedges')
    // The same number once more while it is still on its way is one change: taken back, the goal is what it was before.
    const comes = (): { done: (answer: object) => void } => { const one = Promise.withResolvers<object>(); h.say.mockImplementationOnce(() => one.promise as never); return { done: one.resolve } }
    const first = Promise.withResolvers<object>(); h.say.mockImplementationOnce(() => first.promise as never); h.say.mockImplementationOnce(async () => ({ ...await first.promise, replayed: true }) as never)
    const twice = [ask('w', '/goal edit the quays'), ask('w', '/goal edit the quays')]; tells(); first.resolve(queued); expect(await Promise.all(twice)).toEqual([expect.not.objectContaining({ replayed: true }), expect.objectContaining({ replayed: true })])
    expect(g.words(CODEX_ID)).toEqual({ goal: { id: 'w', objective: 'the quays' } }); expect(h.rawGoals().match(/"request": "w"/g)).toHaveLength(1); g.recalled(CODEX_ID, 'w'); tells('v', 'the sedges')
    // Read already when somebody wants it back, only that nobody has looked since.
    await waits(queued, 'x', '/goal edit the moors'); stands('x', 900); g.doubted(CODEX_ID, 'x'); expect(g.words(CODEX_ID)).toEqual({ goal: { id: 'x', objective: 'the moors' } })
    // Not typed, and said once more under its number after another one: it is the last now.
    await waits({ code: 'window', why: 'draft' }, 'y', '/goal edit the heaths'); await waits(queued, 'z', '/goal edit the fens'); await waits(queued, 'y', '/goal edit the heaths'); expect(g.words(CODEX_ID)).toEqual({ goal: { id: 'y', objective: 'the heaths' } })
    // Two are on their way at once: to a session without a goal, to one whose goal is cleared meanwhile, or beside one that stays. What the goal is cannot be told before it is known what became of the second.
    let at = 1_000
    for (const [n, start] of [[1, '/goal '], [2, '/goal edit '], [3, '/goal edit ']] as const) for (const [answer, is] of [[unsent, undefined], [queued, 'the wells'], [{ code: 'window', why: 'closed' }, 'the springs']] as const) {
      const id = `${String(n)}-${String(is)}`; await ask(`${id}-a`, '/goal clear'); if (n > 1) await ask(`${id}-b`, '/goal the brooks')
      // The first comes once more before the second has its answer, and that once more when the first is the goal.
      const one = comes(), other = comes(), again = comes(), both = [ask(`${id}-c`, `${start}the springs`), ask(`${id}-d`, `${start}the wells`), ask(`${id}-c`, `${start}the springs`)]; if (n === 2) await ask(`${id}-e`, '/goal clear')
      comes(); void g.command({ session: AGY_ID, text: '/goal the brooks', browser: BROWSER_MARK, speaker: OWNER, request_id: `${id}-f` })
      one.done(queued); again.done({ ...queued, replayed: true }); await both[0]; expect(await both[2]).toMatchObject({ delivered: 'command', replayed: true }); stands(`${id}-c`, at += 100); tells()
      const once = comes(), more = ask(`${id}-d`, `${start}the wells`); other.done(answer); once.done({ ...answer, replayed: true }); const came = is === 'the wells' ? { delivered: 'command', result: { kind: 'success' } } : answer; expect(await both[1]).toMatchObject(came); expect(await more).toMatchObject(came); if (is === 'the wells') { expect(g.words(CODEX_ID)).toHaveProperty('goal.id', `${id}-d`); stands(`${id}-d`, at += 100) }
      tells(is && `${id}-${is === 'the wells' ? 'd' : 'c'}`, is)
    }
  })

  it('waits where what stands in the box of a Claude Code window cannot be put aside, or while somebody writes there, and goes on beside half a line that stands still', async () => {
    const desk = deskWith({ harness: 'claude-code', by: 'tmux', screen: SCREENS['claude-code']('/compact and') }), box = SCREENS['claude-code']
    const folder = join(desk.home, 'cli')
    vi.stubEnv('PATH', desk.path); vi.stubEnv('SystemRoot', desk.windows); vi.resetModules(); mkdirSync(folder)
    writeFileSync(join(folder, 'browsers.json'), JSON.stringify({ [MARK]: { name: BROWSER_MARK.name, allowed: true, at: 1 } }))
    const { browserGate, sayer } = await import('../../cli/say.mjs')
    const letIn = browserGate(folder, () => {})
    let stands = (): void => undefined; const say = sayer(desk.home, folder, () => {}, { letIn, says: true, stillMs: { valueOf: () => { stands(); return 100 } } as never })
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
    // Half a command there, or its session begins to work, or somebody goes on writing while the box is looked at: ZERO keys typed, rounds stay at 1, and it is tried again soon
    for (const [screen, meanwhile] of [['/compact and', () => undefined], ['unsent', () => { desk.session({ status: 'busy', statusUpdatedAt: Date.now() }) }], ['unsent', () => { desk.set({ screen: box('unsent owner words') }) }]] as const) {
      desk.session(); desk.set({ screen: box(screen) }); stands = meanwhile; now += 15_000; const from = now
      gLive.look([{ id: desk.id, state: 'idle', goals: true, mtimeMs: now - 600_000 }])
      await vi.waitFor(() => { expect(JSON.parse(readFileSync(join(folder, 'goals.json'), 'utf8'))[desk.id].next).toBe(from + 10_000) }, { timeout: 5_000 })
      expect(desk.typed()).toEqual([])
      expect(gLive.of(desk.id)).toEqual({ goal: { state: 'active', rounds: 1, maxRounds: 20 } })
    }
    // Nor does anything go in once typing is switched off there or the browser is taken back meanwhile
    const kept = readFileSync(join(folder, 'browsers.json'), 'utf8')
    for (const [meanwhile, back] of [[() => { writeFileSync(join(folder, 'no-typing'), '') }, () => { rmSync(join(folder, 'no-typing')) }], [() => { writeFileSync(join(folder, 'browsers.json'), '{}') }, () => { writeFileSync(join(folder, 'browsers.json'), kept) }]] as const) {
      stands = meanwhile; now += 3_600_000; const from = now
      gLive.look([{ id: desk.id, state: 'idle', goals: true, mtimeMs: now - 600_000 }])
      await vi.waitFor(() => { expect(JSON.parse(readFileSync(join(folder, 'goals.json'), 'utf8'))[desk.id].next).toBeGreaterThan(from) }, { timeout: 5_000 }); back()
      expect(desk.typed()).toEqual([]); expect(gLive.of(desk.id)).toEqual({ goal: { state: 'active', rounds: 1, maxRounds: 20 } })
    }

    // What is half typed has not moved -> next check puts it aside and types round 2 with via: a2a-net-goal
    stands = () => undefined
    now += 3_600_000
    gLive.look([{ id: desk.id, state: 'idle', goals: true, mtimeMs: now - 600_000 }])
    await vi.waitFor(() => { expect(desk.typed()).toHaveLength(1) }, { timeout: 5_000 })
    expect(desk.typed()[0]!.startsWith('\u0013\u001b[200~')).toBe(true)
    expect(gLive.of(desk.id)).toEqual({ goal: { state: 'active', rounds: 2, maxRounds: 20 } })
    expect(g).toBeDefined()

    // Its owner stops the session while the box is looked at: the goal rests, and round 3 was none
    desk.session(); desk.set({ screen: box('unsent') }); let looked = false; stands = () => { looked = true; gLive.pause(desk.id) }
    await vi.waitFor(() => { now += 3_600_000; gLive.look([{ id: desk.id, state: 'idle', goals: true, mtimeMs: now - 600_000 }]); expect(looked).toBe(true) }, { timeout: 10_000, interval: 200 })
    await vi.waitFor(() => { expect(gLive.of(desk.id)).toEqual({ goal: { state: 'stopped', why: 'paused', rounds: 2, maxRounds: 20 } }) }, { timeout: 5_000 }); expect(desk.typed()).toHaveLength(1)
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
    await vi.waitFor(() => { expect(desk.typed()).toHaveLength(1) }, { timeout: 5_000 })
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
