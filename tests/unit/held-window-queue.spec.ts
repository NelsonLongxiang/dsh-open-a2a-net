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
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { standingGoals, turnAtRest } from '../../cli/goals.mjs'
import { HOLD_MS, heldWindowQueue, LOST_KEEP_MS } from '../../cli/held-queue.mjs'
import { turnWays } from '../../src/machine-reports.ts'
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
})
