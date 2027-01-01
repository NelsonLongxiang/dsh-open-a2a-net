// @vitest-environment node
/**
 * Reporter-held window queue for Claude Code & Antigravity (`TASK-172` Step 2):
 * - Private 0600 storage (`held-queue.json`), zero plaintext in `said.jsonl`
 * - FIFO flush once the turn is over, strictly before standing goals
 * - Recall while held (2 queued recall first), recall vs flush race (never `recalled: true` if sent)
 * - Restart while held + crash-safe `typing` begin marker (log hit -> dropped; log miss -> `lost: 'unsure'`, never double-typed); what stands in the log later on takes that back
 * - Window closed -> stays held -> reopened within 24h -> flushes
 * - Full re-checks at flush time: browser revoked (`access`), `no-typing` (`off`), draft (`draft`), dialog (`dialog`)
 * - Nonstop busy 24h expiry -> plaintext deleted, `{ said, at, lost: 'busy' }` kept 7 days or cleared on recall
 * - `lost: 'unsure'` cleared on recall returning `{ ok: true, recalled: false, why: 'gone' }`
 * - Adversarial wrong-delegate `by` cannot recall held or lost items
 */
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { standingGoals, turnAtRest } from '../../cli/goals.mjs'
import { HOLD_MS, LATE_LOOKS_MS, LOST_KEEP_MS, STUCK_MS } from '../../cli/held-queue.mjs'
import { readMachineReport, turnWays } from '../../src/machine-reports.ts'
import { formatWindowWithPictures, FROM_PAGE } from '../../src/session-pictures.ts'
import { browserGate, sayer } from '../../cli/say.mjs'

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

/** Writes into the log of a session of Pi Web as that does: a tree, in which each row names the one before it. */
function piLog(path: string): (role: string, text: string, ...pictures: object[]) => void {
  let last: string | null = null
  return (role, text, ...pictures) => {
    const id = randomUUID().slice(0, 8); appendFileSync(path, `${JSON.stringify({ type: 'message', id, parentId: last, timestamp: '2026-01-05T08:00:00.000Z', message: { role, content: [{ type: 'text', text }, ...pictures] } })}\n`); last = id
  }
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
    expect(s.heldQueued(CC)).toEqual([{ text: secret2, at: now, request_id: 'r-2', said: 'r-2', why: 'busy' }])

    // Session comes to rest -> r-2 flushes, plaintext deleted from held-queue.json
    await Promise.all(s.flushHeld([{ id: CC, state: 'idle' }]))
    expect(typed).toEqual([secret2])
    expect(s.heldQueued(CC)).toEqual([])
    expect(readFileSync(storePath, 'utf8')).not.toContain(secret2)
  })

  it('flushes held owner words strictly before standing goals', async () => {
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
    const q = sayer(home, folder, () => undefined, {
      logOf: () => logPath,
      typeHeldOverride: async entry => { typed.push(entry.text); return { delivered: 'steered' } },
      now: () => 2000,
    })

    // r-crash-found dropped cleanly; r-crash-miss turned into lost: 'unsure' with plaintext DELETED; r-wait stays active!
    expect(q.heldQueued(CC)).toEqual([
      { text: 'still waiting after restart', at: 1000, request_id: 'r-wait', said: 'r-wait' },
      { said: 'r-crash-miss', at: 1003, lost: 'unsure' },
    ])
    const diskAfterRestart = readFileSync(join(folder, 'held-queue.json'), 'utf8')
    expect(diskAfterRestart).not.toContain('already landed in log')
    expect(diskAfterRestart).not.toContain('secret crashed unknown')

    // Flushing only sends r-wait, NEVER re-types r-crash-found or r-crash-miss
    await Promise.all(q.flushHeld([{ id: CC, state: 'idle' }]))
    expect(typed).toEqual(['still waiting after restart'])
    expect(q.heldQueued(CC)).toEqual([{ said: 'r-crash-miss', at: 1003, lost: 'unsure' }])

    // Recalling lost:'unsure' clears it and returns recalled:false, why:'gone'
    expect(await q.recallHeld(CC, 'r-crash-miss', 'del-A')).toEqual({ ok: true, recalled: false, why: 'gone' })
    expect(q.heldQueued(CC)).toEqual([])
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
    expect(s.heldQueued(AGY)).toEqual([{ text: 'wait for reopen', at: now, request_id: 'r-reopen', said: 'r-reopen', why: 'closed' }])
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
    expect(s1.heldQueued(CC)).toEqual([{ text: 'real-window-held-msg', at: expect.any(Number), request_id: 'r-real-1', said: 'r-real-1', why: 'draft' }])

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
    expect(s2.heldQueued(CC)).toEqual([{ text: 'real-window-held-msg', at: expect.any(Number), request_id: 'r-real-1', said: 'r-real-1', why: 'access' }])

    // 3) turnWays keeps recall:true even when mute:'off' (no-typing or --say off) if ways.recall === true
    expect(turnWays({
      id: CC, name: 'CC', harness: 'claude-code', state: 'idle', mute: 'off',
      ways: { recall: true }, machine: { id: 'm1', name: 'Mac', seenAt: Date.now() }, reporter: 'm1-h1',
    }, false, true)).toEqual({ steer: 'off', stop: 'off', recall: true, model: 'off', lets: 'off' })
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
    expect(s.heldQueued(PI)).toEqual([{ text: 'pi secret 2', at: now, request_id: 'pi-q2', said: 'pi-q2', why: 'closed' }])

    // 5. Pi Web server back, row says idle, but live piStands reports busy -> untouched, stays held, passes mode:'queue'!
    piUp = true
    piBusy = true
    await Promise.all(s.flushHeld([{ id: PI, state: 'idle' }]))
    expect(calls).toEqual([{ text: 'pi secret 2', mode: 'queue', ifIdle: true }])
    expect(s.heldQueued(PI)).toEqual([{ text: 'pi secret 2', at: now, request_id: 'pi-q2', said: 'pi-q2', why: 'busy' }])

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
    piLog(logPath)('user', 'pi crash array msg')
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

  it('takes it back that words did not arrive once their log has them, for ten minutes and also after a restart, and keeps them out of its file meanwhile', async () => {
    const { home, folder, logPath } = setupFolder(), PI = 'pi-web:11111111-2222-4333-8444-555555555555', rows = [{ id: PI, state: 'idle' }]
    let now = 1_700_000_000_000, told = 0
    const writes = piLog(logPath), arrives = (text: string): void => { writes('user', text) }
    const make = (more: object = {}) => sayer(home, folder, () => undefined, {
      says: false, now: () => now, logOf: () => logPath, onChanged: () => { told += 1 },
      // It loads the session first, and nobody hears its answer.
      native: () => async (_text: string, { begun }: { begun: (size: number, row: object) => void }) => { begun(statSync(logPath).size, rows[0]!); throw new Error('no answer in time') }, ...more,
    })
    const s = make(), file = (): string => readFileSync(join(folder, 'held-queue.json'), 'utf8')
    const ends = (id: string): object[] => readFileSync(join(folder, 'said.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as { do?: string; request_id?: string; said?: string; lost?: string; recovered?: boolean })
      .filter(one => (one.request_id ?? one.said) === id && ['held-lost', 'held-delivered', 'recall'].includes(one.do ?? '')).map(one => [one.do, one.lost ?? one.recovered])
    const sends = async (id: string, text: string, s: ReturnType<typeof make>): Promise<void> => {
      await s({ session: PI, text, mode: 'queue', request_id: id, browser: BROWSER, speaker: OWNER, by: 'del-A' }); await Promise.all(s.flushHeld(rows))
      expect(s.heldQueued(PI)).toEqual([{ said: id, at: now, lost: 'unsure' }]); expect(file()).not.toContain(text)
    }
    // Not there yet, and a moment later it is: also when somebody else says something in between.
    await sends('late-1', 'load yourself first', s); arrives('another thing'); told = 0
    s.flushHeld(rows); expect(s.heldQueued(PI)).toHaveLength(1); expect(told).toBe(0)
    arrives('load yourself first'); now += LATE_LOOKS_MS - 1; s.flushHeld([])
    expect(s.heldQueued(PI)).toEqual([]); expect(file()).toBe('[]\n'); expect(told).toBe(1); expect(ends('late-1')).toEqual([['held-lost', 'unsure'], ['held-delivered', true]])
    // Nobody looks for it for ever, and what was said before it was sent is not it.
    arrives('never arrives'); await sends('late-2', 'never arrives', s); now += LATE_LOOKS_MS; s.flushHeld(rows); arrives('never arrives'); s.flushHeld(rows)
    expect(s.heldQueued(PI)).toEqual([{ said: 'late-2', at: now - LATE_LOOKS_MS, lost: 'unsure' }]); expect(await s.recallHeld(PI, 'late-2', 'del-A')).toEqual({ ok: true, recalled: false, why: 'gone' })
    // Nor does one that never came take the row of what is said so much later.
    await sends('late-6', 'never at all', s); await s.recallHeld(PI, 'late-6', 'del-A'); now += LATE_LOOKS_MS; await sends('late-7', 'never at all', s); arrives('never at all'); s.flushHeld(rows); expect(s.heldQueued(PI)).toEqual([])
    // One that was put away is over.
    await sends('late-3', 'put away', s); await s.recallHeld(PI, 'late-3', 'del-A'); arrives('put away'); s.flushHeld(rows); expect(ends('late-3')).toEqual([['held-lost', 'unsure'], ['recall', undefined]])
    // The program ended while it sent, and its words are written down after it is back.
    writeFileSync(join(folder, 'held-queue.json'), JSON.stringify([{ session: PI, text: 'cut off', at: now, request_id: 'late-4', said: 'late-4', by: 'del-A', typing: { logFrom: statSync(logPath).size, at: now } }]), { mode: 0o600 })
    const back = make(); expect(back.heldQueued(PI)).toEqual([{ said: 'late-4', at: now, lost: 'unsure' }]); expect(file()).not.toContain('cut off')
    arrives('cut off'); back.flushHeld(rows); expect(back.heldQueued(PI)).toEqual([])
    // Its sending went wrong once it had begun.
    const wrong = make({ typeHeldOverride: async (_entry: object, { markTyping }: { markTyping: (from: number) => void }) => { markTyping(statSync(logPath).size); throw new Error('went wrong') } })
    await sends('late-5', 'all the same', wrong); arrives('all the same'); wrong.flushHeld(rows); expect(wrong.heldQueued(PI)).toEqual([])
  })
  it('takes for what was not seen to arrive only the very words, said by a person, and a row for each where they were said more than once', async () => {
    const { home, folder, logPath } = setupFolder(), PI = 'pi-web:11111111-2222-4333-8444-555555555555', rows = [{ id: PI, state: 'idle' }], now = 1_700_000_000_000
    const red = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(8)]), picture = { image: 'red', type: 'image/png', bytes: red.length, sha256: createHash('sha256').update(red).digest('hex') }
    const row = piLog(logPath); let hears = false, refuses = false, before = (): void => {}; const make = () => sayer(home, folder, () => undefined, {
      says: false, now: () => now, logOf: () => logPath, fetchImage: async () => ({ data: red }),
      native: () => Object.assign(async (text: string, { begun }: { begun: (size: number, row: object) => void }) => { before(); begun(statSync(logPath).size, rows[0]!); if (refuses) return { code: 'window', why: 'closed', untouched: true }; if (!hears) throw new Error('no answer in time'); row('user', text); return { delivered: 'steered' } }, { images: true }),
    })
    let s = make(); const lost = (...said: string[]): void => { expect(s.heldQueued(PI)).toEqual(said.map(one => ({ said: one, at: now, lost: 'unsure' }))) }
    const waits = async (id: string, text: string, images: object[] = [], mode = 'queue'): Promise<unknown> => await s({ session: PI, text, mode, request_id: id, browser: BROWSER, speaker: OWNER, by: 'del-A', images })
    const says = async (id: string, text: string, images: object[] = []): Promise<void> => { await waits(id, text, images); await Promise.all(s.flushHeld(rows)) }
    // Its own words, what a tool prints, and others around them.
    await says('r-1', 'go on'); for (const [role, text] of [['assistant', 'I go on'], ['assistant', 'go on'], ['toolResult', 'go on'], ['user', 'go on with the lids']] as const) row(role, text)
    s.flushHeld(rows); lost('r-1')
    // Said once more, and that arrives: it is not the first one.
    hears = true; await says('r-2', 'go on'); s.flushHeld(rows); lost('r-1')
    row('user', ' go on\n'); s.flushHeld(rows); lost()
    // Said by hand before it went out, and once more behind its own row: the page tells of the first since then that it is the one.
    hears = false; row('user', 'the old ones'); await says('o-1', 'the old ones'); s.flushHeld(rows); lost('o-1')
    const own = statSync(logPath).size; row('user', 'the old ones'); const byHand = statSync(logPath).size; row('user', 'the old ones'); s.flushHeld(rows); lost()
    expect(s.whose(PI, own)).toMatchObject({ request_id: 'o-1' }); expect(s.whose(PI, byHand)).toBeUndefined()
    // Two of which nobody knows: one row is that of either, and two are both; also for a program that is started anew.
    for (const [one, two, anew] of [['r-3', 'r-4', false], ['r-9', 'r-10', true]] as const) {
      await says(one, 'and the lids'); await says(two, 'and the lids'); if (anew) s = make(); row('user', 'and the lids'); s.flushHeld(rows); lost(one, two)
      row('user', 'and the lids'); s.flushHeld(rows); lost()
    }
    // The program was ended while it sent the first of two, and the other one has arrived: from its notes it knows after its start whose row that is.
    hears = true; const from = statSync(logPath).size; await says('r-6', 'the last one'); const { words } = readFileSync(join(folder, 'said.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as { request_id?: string; words?: string }).find(one => one.request_id === 'r-6')!
    writeFileSync(join(folder, 'held-queue.json'), JSON.stringify([{ said: 'r-5', session: PI, at: now, words, text: 'the last one', by: 'del-A', browser: BROWSER, speaker: OWNER, atConsole: false, typing: { at: now, logFrom: from } }]), { mode: 0o600 })
    s = make(); lost('r-5'); s.flushHeld(rows); lost('r-5'); row('user', 'the last one'); s.flushHeld(rows); lost()
    // The log has the words without the picture that they came with: the second one arrived, and not the first.
    hears = false; await says('p-1', 'look at this', [picture]); hears = true; await says('p-2', 'look at this'); s.flushHeld(rows); lost('p-1'); row('user', 'look at this'); s.flushHeld(rows); lost()
    // Said at once in between, it is known whose row that is, also after a restart.
    hears = false; await says('d-1', 'the red ones'); hears = true; await waits('d-2', 'the red ones', [], 'steer'); for (let n = 0; n < 2; n++) { s.flushHeld(rows); lost('d-1'); s = make() }
    row('user', 'the red ones'); s.flushHeld(rows); lost()
    // Its row is known then, and it does not take that of one that goes out later.
    hears = true; await waits('e-1', 'the next ones', [], 'steer'); s = make(); hears = false; await says('e-2', 'the next ones'); s.flushHeld(rows); lost('e-2'); row('user', 'the next ones'); s.flushHeld(rows); lost()
    // One said at once that nobody saw arrive has its own row too, which stood there before the next one went out. The log has four spaces for a tab.
    for (const [one, two, text, logged] of [['g-1', 'g-2', 'the right ones', 'the right ones'], ['h-1', 'h-2', 'the\tleft ones', 'the    left ones']] as const) {
      await waits(one, text, [], 'steer'); row('user', logged); await says(two, text); s.flushHeld(rows); lost(two); row('user', logged); s.flushHeld(rows); lost()
      await waits(`${one}b`, text, [], 'steer'); await says(`${two}b`, text); row('user', logged); s.flushHeld(rows); lost(`${two}b`); row('user', logged); s.flushHeld(rows); lost()
    }
    // What its user typed by hand before it went out is not it.
    await waits('b-1', 'the round ones', [], 'steer'); row('user', 'the round ones'); row('user', 'the round ones'); await says('b-2', 'the round ones'); s.flushHeld(rows); lost('b-2'); row('user', 'the round ones'); s.flushHeld(rows); lost()
    // Of three the second one was seen to arrive: one row more is that of the first or of the third.
    await says('m-1', 'the small ones'); s = make(); hears = true; await says('m-2', 'the small ones'); hears = false; await says('m-3', 'the small ones'); s.flushHeld(rows); lost('m-1', 'm-3'); row('user', 'the small ones'); s.flushHeld(rows); lost('m-1', 'm-3'); row('user', 'the small ones'); s.flushHeld(rows); lost()
    // Of a picture alone the log has no words to know it by.
    await says('q-1', '', [picture]); row('user', '', { type: 'image', data: red.toString('base64'), mimeType: 'image/png' }); s.flushHeld(rows); lost('q-1'); await s.recallHeld(PI, 'q-1', 'del-A')
    // What Pi Web would not have after all did not go out, also for a program that is started anew.
    for (const [one, two, anew] of [['k-1', 'k-2', false], ['k-3', 'k-4', true]] as const) {
      await says(one, 'the last ones'); refuses = true; await says(two, 'the last ones'); refuses = false; if (anew) s = make()
      row('user', 'the last ones'); s.flushHeld([{ id: PI, state: 'working', mtimeMs: now }]); expect(s.heldQueued(PI)).toMatchObject([{ said: two, text: 'the last ones' }]); await s.recallHeld(PI, two, 'del-A')
    }
    // What did not go out takes nobody's row: still waiting, or taken back before.
    hears = false; await says('n-1', 'the blue ones'); await waits('n-2', 'the blue ones'); row('user', 'the blue ones'); s.flushHeld([{ id: PI, state: 'working', mtimeMs: now }]); expect(s.heldQueued(PI)).toMatchObject([{ said: 'n-2', why: 'busy' }])
    await s.recallHeld(PI, 'n-2', 'del-A'); await says('n-3', 'the blue ones'); row('user', 'the blue ones'); s.flushHeld(rows); lost()
    // The first one's row stands there before the second goes out: that cannot be the second's.
    await says('t-1', 'the green ones'); before = () => { row('user', 'the green ones') }; await says('t-2', 'the green ones'); before = () => {}; s.flushHeld(rows); lost('t-2'); row('user', 'the green ones'); s.flushHeld(rows); lost()
    // A program that is started anew goes on looking, and has no words for that in its file.
    await says('s-1', 'after the start'); s = make(); lost('s-1'); expect(readFileSync(join(folder, 'held-queue.json'), 'utf8')).not.toContain('after the start'); row('user', 'after the start'); s.flushHeld(rows); lost()
    // Said again later on, only what has come since then counts: those of the same words that were found before do not take its row, also after a restart.
    hears = false; for (const id of ['r-7', 'r-8']) { await says(id, 'and the lids'); s.flushHeld(rows); lost(id); row('user', 'and the lids'); s.flushHeld(rows); lost(); s = make() }
  })
  it('does not take the row of the same words that went out a moment before for that of the later ones, which were lost', async () => {
    const { home, folder, logPath } = setupFolder(), PI = 'pi-web:11111111-2222-4333-8444-555555555555', rows = [{ id: PI, state: 'idle' }], row = piLog(logPath); let now = 1_700_000_000_000
    const s = sayer(home, folder, () => undefined, { says: false, now: () => now, logOf: () => logPath, native: () => async (_text: string, { begun }: { begun: (size: number, row: object) => void }) => { begun(statSync(logPath).size, rows[0]!); throw new Error('no answer in time') } })
    for (const id of ['r-1', 'r-2']) { now += 2_000; await s({ session: PI, text: 'go on', mode: 'queue', request_id: id, browser: BROWSER, speaker: OWNER, by: 'del-A' }); await Promise.all(s.flushHeld(rows)) }
    row('user', 'go on'); s.flushHeld(rows); expect(s.heldQueued(PI)).toMatchObject([{ said: 'r-1', lost: 'unsure' }, { said: 'r-2', lost: 'unsure' }])
    row('user', 'go on'); s.flushHeld(rows); expect(s.heldQueued(PI)).toEqual([])
  })
  it('looks for each in the log of its own session: one whose log is gone keeps no other from being found, nor do the same words said to somebody else', async () => {
    const { home, folder, logPath } = setupFolder(), [ONE, TWO] = ['1', '2'].map(n => `pi-web:${n.repeat(8)}-2222-4333-8444-555555555555`) as [string, string], rows = [ONE, TWO].map(id => ({ id, state: 'idle' })), now = 1_700_000_000_000
    const s = sayer(home, folder, () => undefined, {
      says: false, now: () => now, logOf: (id: string) => id === TWO ? logPath : undefined,
      native: (id: string) => async (_text: string, { begun }: { begun: (size: number, row: object) => void }) => { begun(statSync(logPath).size, { id, state: 'idle' }); throw new Error('no answer in time') },
    })
    for (const [id, session] of [['n-1', ONE], ['n-2', TWO]] as const) await s({ session, text: 'go on', mode: 'queue', request_id: id, browser: BROWSER, speaker: OWNER, by: 'del-A' })
    await Promise.all(s.flushHeld(rows)); piLog(logPath)('user', 'go on'); s.flushHeld(rows)
    expect(s.heldQueued(ONE)).toEqual([{ said: 'n-1', at: now, lost: 'unsure' }]); expect(s.heldQueued(TWO)).toEqual([])
  })
  it.each([['by an earlier version, cut off meanwhile', true], ['now', false]])('knows what went into a window by all that was typed there, with the note of its picture, and by who said it: %s', async (_when, cutOff) => {
    const { home, folder, logPath } = setupFolder(), at = 1_700_000_000_000, path = join(folder, 'pictures', 'red.png'), whole = formatWindowWithPictures('the\tred one', [path], FROM_PAGE)
    writeFileSync(join(folder, 'held-queue.json'), JSON.stringify([{ said: 'c-1', session: CC, at, words: 'w1', text: 'the\tred one', files: [{ path, type: 'image/png' }], browser: BROWSER, speaker: OWNER, atConsole: true, ...(cutOff ? { typing: { at, logFrom: statSync(logPath).size } } : {}) }]), { mode: 0o600 })
    writeFileSync(join(folder, 'browsers.json'), JSON.stringify({ [MARK]: { name: 'Chrome', allowed: true, destinations: ['window'], at } }), { mode: 0o600 })
    const s = sayer(home, folder, () => undefined, { says: true, now: () => at, logOf: () => logPath, typeHeldOverride: async (_entry: object, { markTyping }: { markTyping: (from: number) => void }) => { markTyping(statSync(logPath).size); return { touched: true } } }), row = (content: string, more: object = { promptSource: 'typed' }): void => { appendFileSync(logPath, `${JSON.stringify({ type: 'user', message: { role: 'user', content }, timestamp: '2026-01-05T08:00:00.000Z', ...more })}\n`) }
    // Without its picture, without the line that a console of Windows gets, and all of it from another session. A tab is written down as four spaces.
    await Promise.all(s.flushHeld([{ id: CC, state: 'idle' }])); const logged = whole.replaceAll('\t', '    '); row('the    red one'); row(formatWindowWithPictures('the    red one', [path])); row(logged, { origin: { kind: 'peer' } }); s.flushHeld([]); expect(s.heldQueued(CC)).toEqual([{ said: 'c-1', at, lost: 'unsure' }])
    row(logged); s.flushHeld([]); expect(s.heldQueued(CC)).toEqual([])
  })
  it('does not count for the same words what their window would not take after all: the row that comes then is that of those said before', async () => {
    const { home, folder, logPath } = setupFolder(), at = 1_700_000_000_000, row = { id: CC, state: 'idle' }
    writeFileSync(join(folder, 'held-queue.json'), JSON.stringify([{ said: 'w-1', session: CC, at, words: 'w1', text: 'go on', by: 'del-A', browser: BROWSER, speaker: OWNER, atConsole: false, typing: { at, logFrom: statSync(logPath).size } }]), { mode: 0o600 })
    const s = sayer(home, folder, () => undefined, {
      now: () => at, logOf: () => logPath, inWindowOverride: async (_session: string, does: (its: object) => Promise<unknown>) => does({
        harness: 'claude-code', own: 'one', program: { typed: (text: string) => text, aside: () => '' }, rows: () => row, row, works: false, look: async () => ({ text: '' }), length: () => statSync(logPath).size, written: () => [],
        window: { name: 'Terminal', screen: async () => '────────\n❯ \n────────\n', type: async () => 'draft', enter: async () => undefined },
      }),
    })
    await s({ session: CC, text: 'go on', mode: 'queue', request_id: 'w-2', browser: BROWSER, speaker: OWNER, by: 'del-A' }); await Promise.all(s.flushHeld([row]))
    expect(s.heldQueued(CC)).toMatchObject([{ said: 'w-1', lost: 'unsure' }, { said: 'w-2', why: 'draft' }]); expect(readFileSync(join(folder, 'said.jsonl'), 'utf8')).toContain('"do":"held-send","request_id":"w-2"')
    appendFileSync(logPath, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'go on' }, timestamp: '2026-01-05T08:00:00.000Z', promptSource: 'typed' })}\n`); await Promise.all(s.flushHeld([{ ...row, state: 'working' }])); expect(s.heldQueued(CC)).toMatchObject([{ said: 'w-2' }])
  })
  it('does not say a round of a goal to Codex once that was paused while other words went in before it', async () => {
    const { home, folder } = setupFolder(), CODEX = 'codex:11111111-2222-4333-8444-555555555555', sent: string[] = []; let on = true, goes = (): void => {}
    const s = sayer(home, folder, () => undefined, { says: false, logOf: () => undefined, native: () => async (text: string, { begun }: { begun: (size: number, row: object) => void }) => { sent.push(text); begun(0, { id: CODEX, state: 'working' }); if (on) await new Promise<void>(done => { goes = done }); return { delivered: 'steered' } } })
    const first = s({ session: CODEX, text: 'the lids', mode: 'steer', request_id: 'g-1', browser: BROWSER, speaker: OWNER }), round = s({ session: CODEX, text: 'go on', request_id: 'g-2', browser: BROWSER, speaker: { ...OWNER, via: { id: 'a2a-net-goal', name: 'A2A-NET' } }, byItself: () => on })
    await vi.waitFor(() => { expect(sent).toHaveLength(1) }); on = false; goes(); expect(await first).toEqual({ delivered: 'steered' }); expect(await round).toEqual({ code: 'window', why: 'busy' }); expect(sent).toEqual(['the lids'])
  })
  it('goes on with all the others after a saying whose picture is gone, and says that Pi Web is closed where it gives no answer', async () => {
    const { home, folder, logPath } = setupFolder(), [ONE, TWO] = ['1', '2'].map(n => `pi-web:${n.repeat(8)}-2222-4333-8444-555555555555`) as [string, string], rows = [ONE, TWO].map(id => ({ id, state: 'idle' }))
    const at = 1_700_000_000_000, sent: string[] = []; let now = at, silent = true
    // As it left them when it was last ended; somebody has deleted the picture since.
    writeFileSync(join(folder, 'held-queue.json'), JSON.stringify([
      { said: 'p-1', session: ONE, at, words: 'w1', text: 'the red one', files: [{ path: join(folder, 'gone.png'), type: 'image/png' }], browser: BROWSER, speaker: OWNER, atConsole: false },
      { said: 'p-2', session: TWO, at, words: 'w2', text: 'and the lids', browser: BROWSER, speaker: OWNER, atConsole: false },
    ]), { mode: 0o600 })
    const s = sayer(home, folder, () => undefined, { says: false, now: () => now, logOf: () => logPath, native: (id: string) => async (text: string, { begun }: { begun: (size: number, row: object) => void }) => {
      // It is asked first how the session stands.
      if (silent) throw new Error('no answer in time')
      begun(statSync(logPath).size, { id, state: 'idle' }); sent.push(text); return { delivered: 'steered' }
    } }), reports = async (): Promise<void> => { await Promise.all(s.flushHeld(rows)) }
    await reports(); expect(s.heldQueued(ONE)).toEqual([{ said: 'p-1', at, lost: 'unsure' }]); expect(s.heldQueued(TWO)).toEqual([{ text: 'and the lids', at, request_id: 'p-2', said: 'p-2', why: 'closed' }])
    now += STUCK_MS; await reports(); expect(s.heldStuck(TWO)).toEqual({ since: at, why: 'closed' })
    silent = false; await reports(); expect(sent).toEqual(['and the lids']); expect(s.heldQueued(TWO)).toEqual([])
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
