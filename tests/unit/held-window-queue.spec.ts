// @vitest-environment node
/**
 * Reporter-held window queue for Claude Code & Antigravity (`TASK-172` Step 2):
 * - Private 0600 storage (`held-queue.json`), zero plaintext/hash in `queued` and `said.jsonl`
 * - FIFO flush once session comes to rest (`turnAtRest` shared with `cli/goals.mjs`), strictly before standing goals
 * - Recall while held (2 queued recall first), recall vs flush race (never `recalled: true` if sent)
 * - Restart while held + crash-safe `typing` begin marker (log hit -> dropped; log miss -> `lost: 'unsure'`, never double-typed)
 * - Window closed -> stays held -> reopened within 24h -> flushes
 * - Full re-checks at flush time: browser revoked (`access`), `no-typing` (`off`), draft (`draft`), dialog (`dialog`)
 * - Nonstop busy 24h expiry -> plaintext deleted, `{ said, at, lost: 'busy' }` kept 7 days or cleared on recall
 * - `lost: 'unsure'` cleared on recall returning `{ ok: true, recalled: false, why: 'gone' }`
 * - Adversarial wrong-delegate `by` cannot recall held or lost items
 */
import { createHash } from 'node:crypto'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { standingGoals, turnAtRest } from '../../cli/goals.mjs'
import { HOLD_MS, heldWindowQueue, LOST_KEEP_MS } from '../../cli/held-queue.mjs'
import { readMachineReport, turnWays } from '../../src/machine-reports.ts'
import { browserGate, sayer, since } from '../../cli/say.mjs'

const OWNER = { kind: 'owner', id: 'u-1', name: 'Owner' } as const
const MARK = 'a'.repeat(64)
const BROWSER = { name: 'Chrome', mark: MARK } as const
const CC = 'claude-code:sess-held-1'
const AGY = 'antigravity:conv-held-1'

const dirs: string[] = []
const tmp = (prefix: string): string => { const d = mkdtempSync(join(tmpdir(), prefix)); dirs.push(d); return d }

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function setupFolder(allowed = true) {
  const home = tmp('held-home-'), folder = tmp('held-cli-')
  const logDir = join(home, '.claude', 'projects', 'demo')
  mkdirSync(logDir, { recursive: true })
  const logPath = join(logDir, 'sess-held-1.jsonl')
  writeFileSync(logPath, '{"type":"user","message":{"role":"user","content":"init"}}\n')
  writeFileSync(join(folder, 'browsers.json'), JSON.stringify({
    [MARK]: { name: 'Chrome', allowed, at: Date.now() },
  }), { mode: 0o600 })
  return { home, folder, logPath }
}

describe('reporter-held window queue (TASK-172 Step 2)', () => {
  it('stores plaintext 0600, lists queued with text/request_id/said while keeping said.jsonl text-free, recalls first of two, and flushes second when at rest', async () => {
    const { home, folder, logPath } = setupFolder()
    const typed: string[] = []
    let now = 1_700_000_000_000
    const s = sayer(home, folder, () => undefined, {
      now: () => now,
      logOf: () => logPath,
      typeHeldOverride: async (entry, { markTyping }) => {
        markTyping(statSync(logPath).size)
        typed.push(entry.text)
        return { delivered: 'steered' }
      },
    })

    const secret1 = 'held-secret-first-line'
    const secret2 = 'held-secret-second-line'
    expect(await s({ session: CC, text: secret1, mode: 'queue', request_id: 'r-1', browser: BROWSER, speaker: OWNER, by: 'del-A' }))
      .toEqual({ delivered: 'queued', until: 'turn' })
    expect(await s({ session: CC, text: secret2, mode: 'queue', request_id: 'r-2', browser: BROWSER, speaker: OWNER, by: 'del-A' }))
      .toEqual({ delivered: 'queued', until: 'turn' })

    // 0600 private file holds plaintext; owner queued carries text/request_id/said, while said.jsonl contains ZERO plaintext
    const storePath = join(folder, 'held-queue.json')
    expect(statSync(storePath).mode & 0o777).toBe(0o600)
    const queued = s.heldQueued(CC)
    expect(queued).toEqual([
      { text: secret1, at: now, request_id: 'r-1', said: 'r-1' },
      { text: secret2, at: now, request_id: 'r-2', said: 'r-2' },
    ])
    const saidLog = readFileSync(join(folder, 'said.jsonl'), 'utf8')
    expect(saidLog).not.toContain(secret1)
    expect(saidLog).not.toContain(secret2)

    // Wrong delegate cannot recall r-1
    expect(await s.recallHeld(CC, 'r-1', 'del-B')).toEqual({ ok: true, recalled: false, why: 'gone' })
    expect(s.heldQueued(CC)).toHaveLength(2)

    // Right delegate recalls r-1 -> plaintext deleted immediately from held-queue.json
    expect(await s.recallHeld(CC, 'r-1', 'del-A')).toEqual({ ok: true, recalled: true })
    expect(s.heldQueued(CC)).toEqual([{ text: secret2, at: now, request_id: 'r-2', said: 'r-2' }])
    expect(readFileSync(storePath, 'utf8')).not.toContain(secret1)

    // Working session does not flush
    await Promise.all(s.flushHeld([{ id: CC, state: 'working' }]))
    expect(typed).toEqual([])
    expect(s.heldQueued(CC)).toEqual([{ text: secret2, at: now, request_id: 'r-2', said: 'r-2' }])

    // Session comes to rest -> r-2 flushes, plaintext deleted from held-queue.json
    await Promise.all(s.flushHeld([{ id: CC, state: 'idle' }]))
    expect(typed).toEqual([secret2])
    expect(s.heldQueued(CC)).toEqual([])
    expect(readFileSync(storePath, 'utf8')).not.toContain(secret2)
  })

  it('flushes held owner words strictly before standing goals on the same shared turnAtRest check', async () => {
    const { home, folder, logPath } = setupFolder()
    const order: string[] = []
    let now = 1_700_000_000_000
    const s = sayer(home, folder, () => undefined, {
      now: () => now,
      logOf: () => logPath,
      typeHeldOverride: async (entry, { markTyping }) => {
        markTyping(statSync(logPath).size)
        order.push(`held:${entry.text}`)
        return { delivered: 'steered' }
      },
    })
    const goalSaid: string[] = []
    const goals = standingGoals(folder, () => undefined, {
      say: async ({ text }) => { goalSaid.push(text); order.push('goal:next'); return { delivered: 'steered' } },
      letIn: browserGate(folder, () => undefined),
      placeOf: () => 0,
      after: () => ({ answer: 'progressing', person: false, stopped: false, errored: false }),
      canGoal: () => true,
      hasHeld: id => s.hasHeld(id),
      now: () => now,
    })

    // Seed an active standing goal
    expect(await goals.command({ session: CC, text: '/goal finish work', browser: BROWSER, speaker: OWNER, request_id: 'g-1' }))
      .toMatchObject({ delivered: 'command', result: { kind: 'success' } })
    order.length = 0

    // Queue a held owner message while working
    await s({ session: CC, text: 'owner priority note', mode: 'queue', request_id: 'r-prio', browser: BROWSER, speaker: OWNER, by: 'del-A' })
    expect(turnAtRest({ id: CC, state: 'working' })).toBe(false)
    expect(turnAtRest({ id: CC, state: 'idle' })).toBe(true)

    // Tick 1 at rest: heldQueue flushes FIRST; goals.look MUST yield in the same tick!
    const idleRow = { id: CC, state: 'idle', goals: true, mtimeMs: now - 10_000 }
    const flushPromises = s.flushHeld([idleRow])
    goals.look([idleRow])
    await Promise.all(flushPromises)
    expect(order).toEqual(['held:owner priority note'])

    // Tick 2 at rest (no held messages left): now standing goal takes its turn!
    now += 10_000
    await Promise.all(s.flushHeld([idleRow]))
    goals.look([idleRow])
    await new Promise(r => setTimeout(r, 20))
    expect(order).toEqual(['held:owner priority note', 'goal:next'])
  })

  it('handles recall vs flush race atomically: never returns recalled:true if sent, allows recall if untouched', async () => {
    const { home, folder, logPath } = setupFolder()
    let releaseSent!: () => void
    let startedSent!: () => void
    const sentStarted = new Promise<void>(go => { startedSent = go })
    const s = sayer(home, folder, () => undefined, {
      logOf: () => logPath,
      typeHeldOverride: async (entry, { markTyping }) => {
        if (entry.said === 'r-race-sent') {
          markTyping(statSync(logPath).size)
          startedSent()
          await new Promise<void>(go => { releaseSent = go })
          return { delivered: 'steered' }
        }
        // Draft found before keys: untouched
        startedSent()
        await new Promise<void>(go => { releaseSent = go })
        return { hold: 'draft', untouched: true }
      },
    })

    // Case 1: recall arrives while flush is actively typing and succeeds -> MUST return why: 'read', NEVER recalled: true
    await s({ session: CC, text: 'race-sent', mode: 'queue', request_id: 'r-race-sent', browser: BROWSER, speaker: OWNER, by: 'del-A' })
    const flushing = s.flushHeld([{ id: CC, state: 'idle' }])
    await sentStarted
    const recallPromise = s.recallHeld(CC, 'r-race-sent', 'del-A')
    releaseSent()
    const [recallRes] = await Promise.all([recallPromise, ...flushing])
    expect(recallRes).toEqual({ ok: true, recalled: false, why: 'read' })

    // Case 2: recall arrives while flush is pre-checking and returns untouched (draft) -> recall succeeds cleanly
    const sentStarted2 = new Promise<void>(go => { startedSent = go })
    await s({ session: CC, text: 'race-untouched', mode: 'queue', request_id: 'r-race-draft', browser: BROWSER, speaker: OWNER, by: 'del-A' })
    const flushing2 = s.flushHeld([{ id: CC, state: 'idle' }])
    await sentStarted2
    const recallPromise2 = s.recallHeld(CC, 'r-race-draft', 'del-A')
    releaseSent()
    const [recallRes2] = await Promise.all([recallPromise2, ...flushing2])
    expect(recallRes2).toEqual({ ok: true, recalled: true })
    expect(s.heldQueued(CC)).toEqual([])
  })

  it('survives reporter restart while held, and recovers crash-mid-typing without ever typing twice', async () => {
    const { home, folder, logPath } = setupFolder()
    const logSizeBefore = statSync(logPath).size

    // Write 3 entries directly to simulate reporter crash right after begin marker on 2 of them
    writeFileSync(join(folder, 'held-queue.json'), JSON.stringify([
      { said: 'r-wait', session: CC, at: 1000, words: 'w1', text: 'still waiting after restart', browser: BROWSER, speaker: OWNER, by: 'del-A', atConsole: false },
      { said: 'r-crash-found', session: CC, at: 1001, words: 'w2', text: 'already landed in log', browser: BROWSER, speaker: OWNER, by: 'del-A', atConsole: false, typing: { at: 1002, logFrom: logSizeBefore } },
      { said: 'r-crash-miss', session: CC, at: 1003, words: 'w3', text: 'secret crashed unknown', browser: BROWSER, speaker: OWNER, by: 'del-A', atConsole: false, typing: { at: 1004, logFrom: logSizeBefore } },
    ]), { mode: 0o600 })
    // Append only r-crash-found to the session log
    writeFileSync(logPath, `${readFileSync(logPath, 'utf8')}{"type":"user","message":{"role":"user","content":"already landed in log"}}\n`)

    const typed: string[] = []
    const q = heldWindowQueue(folder, () => undefined, {
      letIn: browserGate(folder, () => undefined),
      types: () => true,
      logOf: () => logPath,
      since,
      typeHeld: async entry => { typed.push(entry.text); return { delivered: 'steered' } },
      now: () => 2000,
    })

    // r-crash-found dropped cleanly; r-crash-miss turned into lost: 'unsure' with plaintext DELETED; r-wait stays active!
    expect(q.list(CC)).toEqual([
      { text: 'still waiting after restart', at: 1000, request_id: 'r-wait', said: 'r-wait' },
      { said: 'r-crash-miss', at: 1003, lost: 'unsure' },
    ])
    const diskAfterRestart = readFileSync(join(folder, 'held-queue.json'), 'utf8')
    expect(diskAfterRestart).not.toContain('already landed in log')
    expect(diskAfterRestart).not.toContain('secret crashed unknown')

    // Flushing only sends r-wait, NEVER re-types r-crash-found or r-crash-miss
    await Promise.all(q.look([{ id: CC, state: 'idle' }]))
    expect(typed).toEqual(['still waiting after restart'])
    expect(q.list(CC)).toEqual([{ said: 'r-crash-miss', at: 1003, lost: 'unsure' }])

    // Recalling lost:'unsure' clears it and returns recalled:false, why:'gone'
    expect(await q.recall(CC, 'r-crash-miss', 'del-A')).toEqual({ ok: true, recalled: false, why: 'gone' })
    expect(q.list(CC)).toEqual([])
  })

  it('re-checks window closed/reopen, browser revoked, no-typing, draft, dialog, and expires 24h busy -> lost kept 7d', async () => {
    const { home, folder, logPath } = setupFolder()
    let now = 1_700_000_000_000
    let blockWith: string | undefined = undefined
    const typed: string[] = []
    const s = sayer(home, folder, () => undefined, {
      now: () => now,
      logOf: () => logPath,
      typeHeldOverride: async entry => {
        if (blockWith !== undefined) return { hold: blockWith, untouched: true }
        typed.push(entry.text)
        return { delivered: 'steered' }
      },
    })

    // 1. Window closed -> stays held -> reopened within 24h -> flushes
    await s({ session: AGY, text: 'wait for reopen', mode: 'queue', request_id: 'r-reopen', browser: BROWSER, speaker: OWNER, by: 'del-A' })
    await Promise.all(s.flushHeld([])) // window closed (not in rows)
    expect(typed).toEqual([])
    expect(s.heldQueued(AGY)).toEqual([{ text: 'wait for reopen', at: now, request_id: 'r-reopen', said: 'r-reopen' }])
    now += 60_000
    await Promise.all(s.flushHeld([{ id: AGY, state: 'idle' }])) // reopened within 24h!
    expect(typed).toEqual(['wait for reopen'])
    expect(s.heldQueued(AGY)).toEqual([])

    // 2. Browser revoked -> never types; re-allowed + no-typing -> never types; draft/dialog -> never types
    await s({ session: CC, text: 'guarded msg', mode: 'queue', request_id: 'r-guard', browser: BROWSER, speaker: OWNER, by: 'del-A' })
    writeFileSync(join(folder, 'browsers.json'), JSON.stringify({ [MARK]: { name: 'Chrome', allowed: false, at: now } }), { mode: 0o600 })
    await Promise.all(s.flushHeld([{ id: CC, state: 'idle' }]))
    expect(typed).toEqual(['wait for reopen'])

    // Restore browser, create no-typing kill switch -> blocked
    writeFileSync(join(folder, 'browsers.json'), JSON.stringify({ [MARK]: { name: 'Chrome', allowed: true, at: now } }), { mode: 0o600 })
    writeFileSync(join(folder, 'no-typing'), 'stop\n')
    await Promise.all(s.flushHeld([{ id: CC, state: 'idle' }]))
    expect(typed).toEqual(['wait for reopen'])
    rmSync(join(folder, 'no-typing'))

    // Draft in box -> blocked
    blockWith = 'draft'
    await Promise.all(s.flushHeld([{ id: CC, state: 'idle' }]))
    expect(typed).toEqual(['wait for reopen'])

    // Dialog open -> blocked
    blockWith = undefined
    await Promise.all(s.flushHeld([{ id: CC, state: 'stopped', why: 'dialog' }]))
    expect(typed).toEqual(['wait for reopen'])

    // Clean recall removes guarded msg
    expect(await s.recallHeld(CC, 'r-guard', 'del-A')).toEqual({ ok: true, recalled: true })

    // 3. Nonstop busy for 24h -> plaintext deleted, stays in queued with lost:'busy' for 7 days, recall returns recalled:true & clears
    const tBusy = now
    await s({ session: CC, text: 'nonstop-busy-secret-1', mode: 'queue', request_id: 'r-busy-1', browser: BROWSER, speaker: OWNER, by: 'del-A' })
    await s({ session: CC, text: 'nonstop-busy-secret-2', mode: 'queue', request_id: 'r-busy-2', browser: BROWSER, speaker: OWNER, by: 'del-A' })
    await Promise.all(s.flushHeld([{ id: CC, state: 'working' }]))
    now = tBusy + HOLD_MS + 1000
    await Promise.all(s.flushHeld([{ id: CC, state: 'working' }]))

    expect(s.heldQueued(CC)).toEqual([
      { said: 'r-busy-1', at: tBusy, lost: 'busy' },
      { said: 'r-busy-2', at: tBusy, lost: 'busy' },
    ])
    const diskExpired = readFileSync(join(folder, 'held-queue.json'), 'utf8')
    expect(diskExpired).not.toContain('nonstop-busy-secret-1')
    expect(diskExpired).not.toContain('nonstop-busy-secret-2')

    // Recall r-busy-1 -> returns recalled: true and clears it
    expect(await s.recallHeld(CC, 'r-busy-1', 'del-A')).toEqual({ ok: true, recalled: true })
    expect(s.heldQueued(CC)).toEqual([{ said: 'r-busy-2', at: tBusy, lost: 'busy' }])

    // Still present at 6 days, auto-purged at 7 days
    now = tBusy + HOLD_MS + LOST_KEEP_MS - 60_000
    expect(s.heldQueued(CC)).toEqual([{ said: 'r-busy-2', at: tBusy, lost: 'busy' }])
    now = tBusy + HOLD_MS + LOST_KEEP_MS + 60_000
    expect(s.heldQueued(CC)).toEqual([])
  })

  it('waits for the moment the account has its quota back, as the row tells it; what would have run out by then is typed at once', async () => {
    const { home, folder, logPath } = setupFolder()
    const start = 1_700_000_000_000, HOUR = 3600_000, typed: string[] = []
    let now = start
    const s = sayer(home, folder, () => undefined, {
      now: () => now,
      logOf: () => logPath,
      typeHeldOverride: async entry => { typed.push(entry.text); return { delivered: 'steered' } },
    })
    const say = (session: string, text: string) => s({ session, text, mode: 'queue', request_id: `r-${text}`, browser: BROWSER, speaker: OWNER, by: 'del-A' })
    const look = (id: string, until: number, ...others: object[]) => Promise.all(s.flushHeld([{ id, state: 'stopped', why: 'limit', until }, ...others]))
    await say(CC, 'go on then'); await say(AGY, 'for another one')
    await look(CC, start + 5 * HOUR, { id: AGY, state: 'idle' })
    expect(typed.splice(0)).toEqual(['for another one'])
    now += 4 * HOUR
    await look(CC, start + 5 * HOUR)
    expect(typed).toEqual([])
    expect(s.heldQueued(CC)).toMatchObject([{ text: 'go on then', at: start }])
    now += HOUR
    await look(CC, start + 5 * HOUR)
    expect(typed).toEqual(['go on then'])
    // Their 24 hours end first, or before anybody may look again: held on, the words would be gone.
    for (const left of [-2 * HOUR, 15 * 60_000]) {
      const at = now
      await say(AGY, `said ${left} before`)
      now += 20 * HOUR
      await look(AGY, at + 24 * HOUR - left)
      expect(typed.at(-1)).toBe(`said ${left} before`)
    }
  })

  it('exercises real typeHeldIntoWindow: blocks on unsent draft, persists cleared typing after 2x same-reason untouched failure across restart, and keeps recall open under mute:off', async () => {
    const { home, folder, logPath } = setupFolder()
    const CC_DRAFT = '────────\n❯ user typing draft\n────────\n'
    const CC_EMPTY = '────────\n❯ \n────────\n'
    let screenText = CC_DRAFT
    let typeCalls = 0
    let typeResult: string = 'access'

    const makeSayer = () => sayer(home, folder, () => undefined, {
      logOf: () => logPath,
      inWindowOverride: async (_session: string, does: (env: Record<string, unknown>) => Promise<unknown>) => does({
        harness: 'claude-code',
        own: '11111111-1111-4111-8111-111111111111',
        // A program without a key that puts aside what is half typed.
        program: { typed: (s: string) => s, aside: () => '' },
        rows: () => ({ id: CC, state: 'idle' }),
        row: { id: CC, state: 'idle' },
        window: {
          name: 'Terminal',
          screen: async () => screenText,
          type: async () => { typeCalls++; return typeResult },
          enter: async () => undefined,
        },
        works: false,
        look: async () => ({ text: '' }),
        length: () => 0,
        written: () => [],
      }),
    })

    const s1 = makeSayer()
    await s1({ session: CC, text: 'real-window-held-msg', mode: 'queue', request_id: 'r-real-1', browser: BROWSER, speaker: OWNER, by: 'del-A' })

    // 1) Draft in box -> real typeHeldIntoWindow MUST NOT call window.type() (deleting `if (box.text !== '' || box.aside)` turns this RED!)
    await Promise.all(s1.flushHeld([{ id: CC, state: 'idle' }]))
    expect(typeCalls).toBe(0)
    expect(s1.heldQueued(CC)).toEqual([{ text: 'real-window-held-msg', at: expect.any(Number), request_id: 'r-real-1', said: 'r-real-1' }])

    // 2) Clear draft, fail TWICE in a row with the SAME reason ('access') AFTER markTyping -> typing marker MUST be persisted as cleared so restart keeps message held (not lost:'unsure')
    screenText = CC_EMPTY
    typeResult = 'access'
    await Promise.all(s1.flushHeld([{ id: CC, state: 'idle' }]))
    await Promise.all(s1.flushHeld([{ id: CC, state: 'idle' }]))
    expect(typeCalls).toBe(2)

    // Disk must NOT retain stale `typing` marker
    const disk = JSON.parse(readFileSync(join(folder, 'held-queue.json'), 'utf8')) as Array<Record<string, unknown>>
    expect(disk).toHaveLength(1)
    expect(disk[0]!.typing).toBeUndefined()
    expect(disk[0]!.lastWhy).toBe('access')

    // Restart reporter: message is STILL held with plaintext intact (NOT turned into lost:'unsure')
    const s2 = makeSayer()
    expect(s2.heldQueued(CC)).toEqual([{ text: 'real-window-held-msg', at: expect.any(Number), request_id: 'r-real-1', said: 'r-real-1' }])

    // 3) turnWays keeps recall:true even when mute:'off' (no-typing or --say off) if ways.recall === true
    expect(turnWays({
      id: CC, name: 'CC', harness: 'claude-code', state: 'idle', mute: 'off',
      ways: { recall: true }, machine: { id: 'm1', name: 'Mac', seenAt: Date.now() }, reporter: 'm1-h1',
    }, false, true)).toEqual({ steer: 'off', stop: 'off', recall: true })
  })

  it('holds Pi Web mode=queue in the same shared heldWindowQueue (even when says=false), recalls #1, flushes #2 with mode=queue & ifIdle=true, persists native across restart, and reconciles array message.content on crash', async () => {
    const { home, folder, logPath } = setupFolder()
    const PI = 'pi-web:11111111-2222-4333-8444-555555555555'
    let now = 1_700_000_000_000
    let piUp = true
    let piBusy = true
    const calls: Array<{ text: string; mode: string; ifIdle?: boolean }> = []
    const nativeSend = async (text: string, helpers: { mode?: string; ifIdle?: boolean; begun: (size: number, row: object) => void }) => {
      calls.push({ text, mode: helpers.mode ?? '', ifIdle: helpers.ifIdle })
      if (helpers.ifIdle && piBusy) return { code: 'busy', untouched: true }
      helpers.begun(statSync(logPath).size, { id: PI, state: piBusy ? 'working' : 'idle' })
      return { delivered: 'steered' }
    }
    const makeSayer = () => sayer(home, folder, () => undefined, {
      says: false, // Pi Web runs via --send-to pi-web without keyboard typing!
      now: () => now,
      logOf: () => logPath,
      native: id => (id === PI && piUp ? nativeSend : undefined),
    })
    const s = makeSayer()

    // 1. mode='steer' goes straight through to Pi Web immediately
    expect(await s({ session: PI, text: 'pi steer now', mode: 'steer', request_id: 'pi-s1', browser: BROWSER, speaker: OWNER, by: 'del-A' }))
      .toEqual({ delivered: 'steered' })
    expect(calls).toEqual([{ text: 'pi steer now', mode: 'steer', ifIdle: undefined }])
    calls.length = 0

    // 2. mode='queue' holds in shared held-queue.json (NOT sent to Pi Web followUp!)
    expect(await s({ session: PI, text: 'pi secret 1', mode: 'queue', request_id: 'pi-q1', browser: BROWSER, speaker: OWNER, by: 'del-A' }))
      .toEqual({ delivered: 'queued', until: 'turn' })
    expect(await s({ session: PI, text: 'pi secret 2', mode: 'queue', request_id: 'pi-q2', browser: BROWSER, speaker: OWNER, by: 'del-A' }))
      .toEqual({ delivered: 'queued', until: 'turn' })
    expect(calls).toEqual([])
    expect(s.heldQueued(PI)).toEqual([{ text: 'pi secret 1', at: now, request_id: 'pi-q1', said: 'pi-q1' }, { text: 'pi secret 2', at: now, request_id: 'pi-q2', said: 'pi-q2' }])

    // 3. Recall #1 while held (wrong delegate rejected, right delegate succeeds & removes plaintext)
    expect(await s.recallHeld(PI, 'pi-q1', 'del-B')).toEqual({ ok: true, recalled: false, why: 'gone' })
    expect(await s.recallHeld(PI, 'pi-q1', 'del-A')).toEqual({ ok: true, recalled: true })
    expect(s.heldQueued(PI)).toEqual([{ text: 'pi secret 2', at: now, request_id: 'pi-q2', said: 'pi-q2' }])
    expect(readFileSync(join(folder, 'held-queue.json'), 'utf8')).not.toContain('pi secret 1')

    // 4. While Pi Web server is down (native undefined), stays held (lastWhy='closed')
    piUp = false
    await Promise.all(s.flushHeld([{ id: PI, state: 'idle' }]))
    expect(calls).toEqual([])
    expect(s.heldQueued(PI)).toEqual([{ text: 'pi secret 2', at: now, request_id: 'pi-q2', said: 'pi-q2' }])

    // 5. Pi Web server back, row says idle, but live piStands reports busy -> untouched, stays held, passes mode:'queue'!
    piUp = true
    piBusy = true
    await Promise.all(s.flushHeld([{ id: PI, state: 'idle' }]))
    expect(calls).toEqual([{ text: 'pi secret 2', mode: 'queue', ifIdle: true }])
    expect(s.heldQueued(PI)).toEqual([{ text: 'pi secret 2', at: now, request_id: 'pi-q2', said: 'pi-q2' }])

    // 6. Pi Web truly at rest -> flushes #2 via nativeSend with mode:'queue', clears held-queue.json, and lookupQueued knows native=true even after restart!
    piBusy = false
    await Promise.all(s.flushHeld([{ id: PI, state: 'idle' }]))
    expect(s.heldQueued(PI)).toEqual([])
    expect(readFileSync(join(folder, 'held-queue.json'), 'utf8')).not.toContain('pi secret 2')
    expect(s.lookupQueued(PI, 'pi-q2', 'del-A')?.native).toBe(true)
    const sReload = makeSayer()
    expect(sReload.lookupQueued(PI, 'pi-q2', 'del-A')?.native).toBe(true)

    // 7. Crash recovery for Pi Web array-format message.content: entry stuck with typing marker is reconciled as sent (NOT lost:'unsure')
    const crashBefore = statSync(logPath).size
    writeFileSync(join(folder, 'held-queue.json'), JSON.stringify([{
      session: PI, text: 'pi crash array msg', at: now,
      request_id: 'pi-q3', said: 'pi-q3', by: 'del-A', typing: { logFrom: crashBefore, at: now },
    }]), { mode: 0o600 })
    writeFileSync(logPath, readFileSync(logPath, 'utf8') + JSON.stringify({
      type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'pi crash array msg' }] },
    }) + '\n')
    const sAfterCrash = makeSayer()
    expect(sAfterCrash.heldQueued(PI)).toEqual([])

    // 8. Recall vs flush race through real pi-web native flush path: never returns recalled:true once sendNative begins!
    let markStarted!: () => void, releaseSend!: () => void
    const sendStarted = new Promise<void>(resolve => { markStarted = resolve })
    const sRace = sayer(home, folder, () => undefined, {
      now: () => now,
      logOf: () => logPath,
      native: (id: string) => id !== PI ? undefined : (async (_text: string, helpers: { begun?: (size: number, row: object) => void }) => {
        helpers.begun?.(statSync(logPath).size, { id: PI, state: 'idle' })
        markStarted()
        await new Promise<void>(r => { releaseSend = r })
        return { delivered: 'steered' }
      }),
    })
    expect(await sRace({ session: PI, text: 'pi race msg', mode: 'queue', request_id: 'pi-race-1', browser: BROWSER, speaker: OWNER, by: 'del-A' })).toEqual({ delivered: 'queued', until: 'turn' })
    const flushPromise = Promise.all(sRace.flushHeld([{ id: PI, state: 'idle' }]))
    await sendStarted
    const recallPromise = sRace.recallHeld(PI, 'pi-race-1', 'del-A')
    releaseSend()
    const [recallOut] = await Promise.all([recallPromise, flushPromise])
    expect(recallOut).toEqual({ ok: true, recalled: false, why: 'read' })
  })

  it('requires explicit window grant in browsers.json when flushing Windows atConsole held-queue entries', async () => {
    const { home, folder, logPath } = setupFolder(true)
    const typed: string[] = []
    const now = 1_700_000_000_000
    // Seed a Windows console held-queue entry (atConsole: true)
    writeFileSync(join(folder, 'held-queue.json'), JSON.stringify([{
      session: CC, text: 'win console held', at: now, request_id: 'wc-1', said: 'wc-1',
      browser: BROWSER, speaker: OWNER, by: 'del-A', atConsole: true,
    }]), { mode: 0o600 })
    const make = () => sayer(home, folder, () => undefined, {
      now: () => now,
      logOf: () => logPath,
      consoles: id => id === CC ? { pid: process.pid, start: '133500000000000000' } : undefined,
      typeHeldOverride: async (entry, { markTyping }) => {
        markTyping(statSync(logPath).size)
        typed.push(entry.text)
        return { delivered: 'steered' }
      },
    })
    // 1. Legacy { allowed: true } without explicit 'window' destination MUST NOT flush atConsole entry!
    await Promise.all(make().flushHeld([{ id: CC, state: 'idle' }]))
    expect(typed).toEqual([])
    // 2. Native-only ['claude-code'] grant MUST NOT flush atConsole entry!
    writeFileSync(join(folder, 'browsers.json'), JSON.stringify({ [MARK]: { name: 'Chrome', allowed: true, destinations: ['claude-code'], at: now } }), { mode: 0o600 })
    await Promise.all(make().flushHeld([{ id: CC, state: 'idle' }]))
    expect(typed).toEqual([])
    // 3. Explicit ['window'] grant flushes atConsole entry cleanly!
    writeFileSync(join(folder, 'browsers.json'), JSON.stringify({ [MARK]: { name: 'Chrome', allowed: true, destinations: ['window'], at: now } }), { mode: 0o600 })
    await Promise.all(make().flushHeld([{ id: CC, state: 'idle' }]))
    expect(typed).toEqual(['win console held'])
  })

  it('Windows --send-to claude-code with no-typing still advertises recall:true and recalls already-held messages (both standalone and real inbox-fallback, including expired lost items)', async () => {
    const root = tmp('win-cc-notyping-recall-')
    const home = join(root, 'home'), folder = join(root, 'cli'), winSys = join(root, 'Windows')
    const psDir = join(winSys, 'System32', 'WindowsPowerShell', 'v1.0')
    mkdirSync(psDir, { recursive: true })
    const psHelper = join(root, 'fake-ps.cjs')
    writeFileSync(psHelper, `console.log(JSON.stringify([{ ProcessId: ${process.pid}, CreationDate: '20261230080000.000000+000' }]));`)
    writeFileSync(join(psDir, 'powershell.exe'), `#!/bin/sh\nNODE_OPTIONS= exec ${JSON.stringify(process.execPath)} ${JSON.stringify(psHelper)} "$@"\n`, { mode: 0o755 })
    chmodSync(join(psDir, 'powershell.exe'), 0o755)

    const idStandalone = '11111111-1111-4111-8111-111111111111'
    const idInbox = '22222222-2222-4222-8222-222222222222'
    const idNoHeld = '55555555-5555-4555-8555-555555555555'
    const sessStandalone = `claude-code:${idStandalone}`
    const sessInbox = `claude-code:${idInbox}`
    const sessNoHeld = `claude-code:${idNoHeld}`
    const ccSessions = join(home, '.claude', 'sessions'), ccProj = join(home, '.claude', 'projects', 'demo')
    mkdirSync(ccSessions, { recursive: true }); mkdirSync(ccProj, { recursive: true }); mkdirSync(folder, { recursive: true })
    const now = Date.now()
    // Standalone Claude Code session (no inbox pipe), real registered inbox-capable Claude Code session
    // (<pid>.json with kind:'interactive', 18-digit procStart, peerProtocol:1, messagingSocketPath, and <pid>.<64hex>.key),
    // plus a third standalone session with ZERO held messages (must keep mute:'window' and no recall:true!).
    writeFileSync(join(ccSessions, `${String(process.ppid)}.json`), JSON.stringify({
      pid: process.ppid, sessionId: idStandalone, name: 'Win Standalone', cwd: 'C:\\work\\a', status: 'idle', statusUpdatedAt: now,
    }))
    writeFileSync(join(ccSessions, `${String(process.pid)}.json`), JSON.stringify({
      pid: process.pid, sessionId: idInbox, name: 'Win Inbox', cwd: 'C:\\work\\b', status: 'idle', statusUpdatedAt: now,
      kind: 'interactive', procStart: '134115552000000000',
      peerProtocol: 1, messagingSocketPath: '\\\\.\\pipe\\LOCAL\\cc-msg-' + 'a'.repeat(32),
    }))
    writeFileSync(join(ccSessions, `${String(process.pid)}.${'b'.repeat(64)}.key`), 'secret-key')
    writeFileSync(join(ccSessions, '999998.json'), JSON.stringify({
      pid: process.ppid, sessionId: idNoHeld, name: 'Win No Held', cwd: 'C:\\work\\c', status: 'idle', statusUpdatedAt: now,
    }))
    writeFileSync(join(ccProj, `${idStandalone}.jsonl`), JSON.stringify({ type: 'assistant', timestamp: new Date(now).toISOString(), message: { content: [{ type: 'text', text: 'hi' }] } }) + '\n')
    writeFileSync(join(ccProj, `${idInbox}.jsonl`), JSON.stringify({ type: 'assistant', timestamp: new Date(now).toISOString(), message: { content: [{ type: 'text', text: 'hi' }] } }) + '\n')
    writeFileSync(join(ccProj, `${idNoHeld}.jsonl`), JSON.stringify({ type: 'assistant', timestamp: new Date(now).toISOString(), message: { content: [{ type: 'text', text: 'hi' }] } }) + '\n')

    // Put `no-typing` flag + already-held messages (including an EXPIRED `lost` item on sessInbox!) + browser grants
    const WRONG_DEST_BROWSER = { name: 'WrongDest', mark: 'd'.repeat(64) }
    const UNAPPROVED_BROWSER = { name: 'Unknown', mark: 'e'.repeat(64) }
    writeFileSync(join(folder, 'no-typing'), '')
    writeFileSync(join(folder, 'browsers.json'), JSON.stringify({
      [MARK]: { name: 'Chrome', allowed: true, destinations: ['claude-code'], at: now },
      [WRONG_DEST_BROWSER.mark]: { name: 'WrongDest', allowed: true, destinations: ['codex'], at: now },
    }), { mode: 0o600 })
    writeFileSync(join(folder, 'held-queue.json'), JSON.stringify([
      { session: sessStandalone, text: 'held standalone secret', at: now, request_id: 'r-stand-1', said: 'r-stand-1', browser: BROWSER, speaker: OWNER, by: 'del-A', atConsole: true },
      { session: sessInbox, text: 'held inbox secret', at: now, request_id: 'r-inbox-1', said: 'r-inbox-1', browser: BROWSER, speaker: OWNER, by: 'del-A', atConsole: true },
      { session: sessInbox, text: 'expired inbox secret', at: now - 3_600_000, request_id: 'r-inbox-lost', said: 'r-inbox-lost', browser: BROWSER, speaker: OWNER, by: 'del-A', atConsole: true, lost: 'expired' },
    ]), { mode: 0o600 })

    const origDesc = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    vi.stubEnv('SystemRoot', winSys)
    const payloads: Array<{ sessions: Array<Record<string, unknown>> }> = []
    const waiters = new Map<string, Array<(v: unknown) => void>>()
    const pending = new Map<string, Array<Record<string, unknown>>>()
    const replies = new Map<string, (v: Record<string, unknown>) => void>()
    const sendAsk = (kind: string, ask: Record<string, unknown>): Promise<Record<string, unknown>> => new Promise(resolve => {
      replies.set(String(ask.id), resolve)
      const w = waiters.get(kind)?.shift()
      if (w) w({ ok: true, ask })
      else { const q = pending.get(kind) ?? []; q.push(ask); pending.set(kind, q) }
    })
    const stopCtl = new AbortController()
    try {
      vi.resetModules()
      const { reporter } = await import('../../cli/reporter.mjs')
      const rep = reporter({
        call: async (method: string, path: string, body: unknown, _ms?: number, headers: Record<string, string> = {}, signal?: AbortSignal) => {
          if (method === 'POST' && path === '/__dsh_a2a/user/sessions') {
            const raw = Buffer.isBuffer(body) ? (headers['Content-Encoding'] === 'gzip' ? gunzipSync(body).toString('utf8') : body.toString('utf8')) : typeof body === 'string' ? body : JSON.stringify(body)
            payloads.push(JSON.parse(raw) as { sessions: Array<Record<string, unknown>> })
            return { ok: true }
          }
          if (method === 'GET' && path.startsWith('/__dsh_a2a/user/sessions/asked')) {
            const kind = path.includes('&for=say') ? 'say' : path.includes('&for=does') ? 'does' : 'page'
            const next = pending.get(kind)?.shift()
            if (next) return { ok: true, ask: next }
            return await new Promise(resolve => {
              const list = waiters.get(kind) ?? []; list.push(resolve); waiters.set(kind, list)
              const abort = () => { const i = list.indexOf(resolve); if (i >= 0) list.splice(i, 1); resolve({}) }
              signal?.addEventListener('abort', abort, { once: true })
              stopCtl.signal.addEventListener('abort', abort, { once: true })
            })
          }
          if (method === 'POST' && path === '/__dsh_a2a/user/sessions/asked') {
            const raw = Buffer.isBuffer(body) ? (headers['Content-Encoding'] === 'gzip' ? gunzipSync(body).toString('utf8') : body.toString('utf8')) : typeof body === 'string' ? body : JSON.stringify(body)
            const data = JSON.parse(raw) as Record<string, unknown>
            replies.get(String(data.ask))?.(data)
            return { ok: true, taken: true }
          }
          return { ok: true }
        },
        fails: (m: string) => { throw new Error(m) },
        homeName: 'test-home',
        machine: { id: '0123456789ab', name: 'win-box' },
        home: 'ba9876543210',
        files: home,
        folder,
        says: false,
        sources: ['claude-code'],
        sendTo: ['claude-code'],
        detectOs: async () => ({ os: 'win32', arch: 'x64' }),
        makeSampler: () => ({ triggerIfDue: () => {}, latest: () => undefined, sampleIfDue: async () => undefined, dispose: () => {} }),
      })

      const loop = rep.on(60)
      await vi.waitFor(() => { expect(payloads.length).toBeGreaterThanOrEqual(1); expect(waiters.get('does')?.length ?? 0).toBeGreaterThanOrEqual(1) }, { timeout: 5_000 })

      // Check reported rows through readMachineReport + turnWays:
      // - sessStandalone & sessInbox (real inbox route, say:true!) MUST advertise recall:true
      // - sessNoHeld (no held messages under no-typing) MUST stay mute:'window' without recall:true!
      const parsed = readMachineReport(payloads[0]!)
      expect(typeof parsed).toBe('object')
      if (typeof parsed !== 'string') {
        const byId = new Map(parsed.report.sessions.map(s => [s.id, { ...s, machine: { ...parsed.report.machine, seenAt: now }, reporter: 'r' }]))
        expect(byId.get(sessStandalone)?.mute).toBe('off')
        expect(turnWays(byId.get(sessStandalone)!, false, true).recall).toBe(true)
        // Real inbox route is active on sessInbox: say:true and delivery:'native' prove inbox() matched!
        expect(byId.get(sessInbox)?.say).toBe(true)
        expect(byId.get(sessInbox)?.delivery).toBe('native')
        expect(turnWays(byId.get(sessInbox)!, true, true).recall).toBe(true)
        // Session with 0 held messages stays mute:'window' without recall:true
        expect(byId.get(sessNoHeld)?.mute).toBe('window')
        expect(byId.get(sessNoHeld)?.ways?.recall).toBeUndefined()
      }

      // Unapproved browser and wrong-destination browser MUST be rejected on does recall!
      const recUnapproved = await sendAsk('does', { id: 'ask-rec-unapp', browser: UNAPPROVED_BROWSER, request: 'rc-unapp', does: { do: 'recall', session: sessInbox, said: 'r-inbox-1', speaker: OWNER, by: 'del-A' } })
      expect(recUnapproved.did).toMatchObject({ ok: false, code: 'browser-asks' })
      const recWrongDest = await sendAsk('does', { id: 'ask-rec-wdest', browser: WRONG_DEST_BROWSER, request: 'rc-wdest', does: { do: 'recall', session: sessInbox, said: 'r-inbox-1', speaker: OWNER, by: 'del-A' } })
      expect(recWrongDest.did).toMatchObject({ ok: false, code: 'browser-asks' })

      // Recall BOTH already-held messages AND the expired `lost` item on the real inbox route (where hasHeld becomes false once r-inbox-1 is gone!)
      const rec1 = await sendAsk('does', { id: 'ask-rec-1', browser: BROWSER, request: 'rc-1', does: { do: 'recall', session: sessStandalone, said: 'r-stand-1', speaker: OWNER, by: 'del-A' } })
      expect(rec1.did).toEqual({ ok: true, recalled: true })
      const rec1Again = await sendAsk('does', { id: 'ask-rec-1b', browser: BROWSER, request: 'rc-1b', does: { do: 'recall', session: sessStandalone, said: 'r-stand-1', speaker: OWNER, by: 'del-A' } })
      expect(rec1Again.did).toEqual({ ok: true, recalled: true, replayed: true })

      const rec2 = await sendAsk('does', { id: 'ask-rec-2', browser: BROWSER, request: 'rc-2', does: { do: 'recall', session: sessInbox, said: 'r-inbox-1', speaker: OWNER, by: 'del-A' } })
      expect(rec2.did).toEqual({ ok: true, recalled: true })
      const rec2Again = await sendAsk('does', { id: 'ask-rec-2b', browser: BROWSER, request: 'rc-2b', does: { do: 'recall', session: sessInbox, said: 'r-inbox-1', speaker: OWNER, by: 'del-A' } })
      expect(rec2Again.did).toEqual({ ok: true, recalled: true, replayed: true })

      // Now only the EXPIRED `lost` item remains on sessInbox (hasHeld === false, heldQueued.length === 1) -> recall MUST succeed (not no-recall/no-entry)!
      const recLost = await sendAsk('does', { id: 'ask-rec-lost', browser: BROWSER, request: 'rc-lost', does: { do: 'recall', session: sessInbox, said: 'r-inbox-lost', speaker: OWNER, by: 'del-A' } })
      expect(recLost.did).toEqual({ ok: true, recalled: true })
      const recLostAgain = await sendAsk('does', { id: 'ask-rec-lost-b', browser: BROWSER, request: 'rc-lost-b', does: { do: 'recall', session: sessInbox, said: 'r-inbox-lost', speaker: OWNER, by: 'del-A' } })
      expect(recLostAgain.did).toEqual({ ok: true, recalled: true, replayed: true })

      stopCtl.abort()
      void loop
    } finally {
      stopCtl.abort()
      Object.defineProperty(process, 'platform', origDesc)
      vi.unstubAllEnvs()
      vi.restoreAllMocks()
    }
  }, 15_000)

  it('Pi Web server temporarily offline still advertises ways.recall:true on rows with held messages (and omits it on rows without)', async () => {
    const root = tmp('pi-offline-recall-')
    const home = join(root, 'home'), folder = join(root, 'cli')
    const piRoot = join(home, '.pi', 'agent'), piSessDir = join(piRoot, 'sessions', 'proj-1')
    mkdirSync(piSessDir, { recursive: true }); mkdirSync(folder, { recursive: true })
    const now = Date.now()
    const idHeld = '33333333-3333-4333-8333-333333333333'
    const idEmpty = '44444444-4444-4444-8444-444444444444'
    const fileHeld = join(piSessDir, `2026-12-30_${idHeld}.jsonl`)
    const fileEmpty = join(piSessDir, `2026-12-30_${idEmpty}.jsonl`)
    const piSessionFile = (id: string) => [
      JSON.stringify({ type: 'session', version: 3, id, timestamp: new Date(now).toISOString(), cwd: '/work/pi-demo' }),
      JSON.stringify({ type: 'message', id: 'm1', parentId: null, timestamp: new Date(now).toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], stopReason: 'stop' } }),
    ].join('\n') + '\n'
    writeFileSync(fileHeld, piSessionFile(idHeld))
    writeFileSync(fileEmpty, piSessionFile(idEmpty))
    writeFileSync(join(piRoot, 'pi-web-session-index.json'), JSON.stringify({
      version: 1,
      entries: {
        [fileHeld]: { info: { id: idHeld, path: fileHeld, name: 'Pi With Held' } },
        [fileEmpty]: { info: { id: idEmpty, path: fileEmpty, name: 'Pi Without Held' } },
      },
    }))
    // No pi-web-run/*.json -> Pi Web server is temporarily offline!
    writeFileSync(join(folder, 'browsers.json'), JSON.stringify({ [MARK]: { name: 'Chrome', allowed: true, destinations: ['pi-web'], at: now } }), { mode: 0o600 })
    writeFileSync(join(folder, 'held-queue.json'), JSON.stringify([
      { session: `pi-web:${idHeld}`, text: 'pi offline held secret', at: now, request_id: 'r-pi-off-1', said: 'r-pi-off-1', browser: BROWSER, speaker: OWNER, by: 'del-A' },
    ]), { mode: 0o600 })

    const payloads: Array<{ sessions: Array<Record<string, unknown>> }> = []
    const waiters = new Map<string, Array<(v: unknown) => void>>()
    const pending = new Map<string, Array<Record<string, unknown>>>()
    const replies = new Map<string, (v: Record<string, unknown>) => void>()
    const sendAsk = (kind: string, ask: Record<string, unknown>): Promise<Record<string, unknown>> => new Promise(resolve => {
      replies.set(String(ask.id), resolve)
      const w = waiters.get(kind)?.shift()
      if (w) w({ ok: true, ask })
      else { const q = pending.get(kind) ?? []; q.push(ask); pending.set(kind, q) }
    })
    const stopCtl = new AbortController()
    try {
      vi.resetModules()
      const { reporter } = await import('../../cli/reporter.mjs')
      const rep = reporter({
        call: async (method: string, path: string, body: unknown, _ms?: number, headers: Record<string, string> = {}, signal?: AbortSignal) => {
          if (method === 'POST' && path === '/__dsh_a2a/user/sessions') {
            const raw = Buffer.isBuffer(body) ? (headers['Content-Encoding'] === 'gzip' ? gunzipSync(body).toString('utf8') : body.toString('utf8')) : typeof body === 'string' ? body : JSON.stringify(body)
            payloads.push(JSON.parse(raw) as { sessions: Array<Record<string, unknown>> })
            return { ok: true }
          }
          if (method === 'GET' && path.startsWith('/__dsh_a2a/user/sessions/asked')) {
            const kind = path.includes('&for=say') ? 'say' : path.includes('&for=does') ? 'does' : 'page'
            const next = pending.get(kind)?.shift()
            if (next) return { ok: true, ask: next }
            return await new Promise(resolve => {
              const list = waiters.get(kind) ?? []; list.push(resolve); waiters.set(kind, list)
              const abort = () => { const i = list.indexOf(resolve); if (i >= 0) list.splice(i, 1); resolve({}) }
              signal?.addEventListener('abort', abort, { once: true })
              stopCtl.signal.addEventListener('abort', abort, { once: true })
            })
          }
          if (method === 'POST' && path === '/__dsh_a2a/user/sessions/asked') {
            const raw = Buffer.isBuffer(body) ? (headers['Content-Encoding'] === 'gzip' ? gunzipSync(body).toString('utf8') : body.toString('utf8')) : typeof body === 'string' ? body : JSON.stringify(body)
            const data = JSON.parse(raw) as Record<string, unknown>
            replies.get(String(data.ask))?.(data)
            return { ok: true, taken: true }
          }
          return { ok: true }
        },
        fails: (m: string) => { throw new Error(m) },
        homeName: 'test-home',
        machine: { id: '0123456789ab', name: 'mac-box' },
        home: 'ba9876543210',
        files: home,
        folder,
        says: false,
        sources: ['pi-web'],
        sendTo: ['pi-web'],
        detectOs: async () => ({ os: process.platform, arch: process.arch }),
        makeSampler: () => ({ triggerIfDue: () => {}, latest: () => undefined, sampleIfDue: async () => undefined, dispose: () => {} }),
      })

      const loop = rep.on(60)
      await vi.waitFor(() => { expect(payloads.length).toBeGreaterThanOrEqual(1); expect(waiters.get('does')?.length ?? 0).toBeGreaterThanOrEqual(1) }, { timeout: 5_000 })
      const parsed = readMachineReport(payloads[0]!)
      expect(typeof parsed).toBe('object')
      if (typeof parsed !== 'string') {
        const byId = new Map(parsed.report.sessions.map(s => [s.id, { ...s, machine: { ...parsed.report.machine, seenAt: now }, reporter: 'r' }]))
        expect(byId.get(`pi-web:${idHeld}`)).toBeDefined()
        expect(byId.get(`pi-web:${idEmpty}`)).toBeDefined()
        expect(byId.get(`pi-web:${idHeld}`)?.ways?.recall).toBe(true)
        expect(turnWays(byId.get(`pi-web:${idHeld}`)!, false, true).recall).toBe(true)
        expect(byId.get(`pi-web:${idEmpty}`)?.ways?.recall).toBeUndefined()
        expect(turnWays(byId.get(`pi-web:${idEmpty}`)!, false, true).recall).toBe('off')
      }

      // Exercise real `does` recall while Pi Web server is offline!
      const recPi = await sendAsk('does', { id: 'ask-pi-1', browser: BROWSER, request: 'rc-pi-1', does: { do: 'recall', session: `pi-web:${idHeld}`, said: 'r-pi-off-1', speaker: OWNER, by: 'del-A' } })
      expect(recPi.did).toEqual({ ok: true, recalled: true })
      const recPiAgain = await sendAsk('does', { id: 'ask-pi-2', browser: BROWSER, request: 'rc-pi-2', does: { do: 'recall', session: `pi-web:${idHeld}`, said: 'r-pi-off-1', speaker: OWNER, by: 'del-A' } })
      expect(recPiAgain.did).toEqual({ ok: true, recalled: true, replayed: true })

      stopCtl.abort()
      void loop
    } finally {
      stopCtl.abort()
    }
  }, 15_000)
})
