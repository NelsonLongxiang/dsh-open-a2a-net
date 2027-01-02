/**
 * Reporter-held queue for window-based harnesses (Claude Code, Antigravity) when the owner selects `mode: 'queue'`.
 *
 * - Plaintext is kept in `<folder>/held-queue.json` (0600, atomic rename), never in `said.jsonl` or logs; owner page `queued` carries `text`, `request_id`, `said` (cut to `chars`) and `why` it still waits while held and `{ said, at, lost }` once expired/lost.
 * - Flushes FIFO once the turn is over (`turnMayBeOver`, then what the window shows) and the account has quota again (`until`), strictly before standing goals.
 * - What was said into the turn at hand while a box stood in the window (`soon`) waits here too: it goes in first, once that box is gone, also while the session works.
 * - Re-checks browser allowlist, typing-enabled, window/process, what stands in the input box, and no open dialog right before typing.
 * - Words of an agent that the owner lets speak to the session (`lets.mjs`) wait here as the owner's do, and come before an older version as ones from a browser that is not let in. They are gone as soon as the session is closed to it.
 *   Each who speaks has a line of their own there: the owner's words go first, and never wait because those of an agent may not go in, or are too many.
 * - Crash-safe: records `typing: { at, logFrom, words }` before sending keys; on restart looks for them in the session log after `logFrom` (`came`)
 *   and if not found deletes plaintext and marks `lost: 'unsure'` (never types a second time). By the number of its words such a one is looked for a while longer, also after a restart.
 * - Expires active entries after 24 h (deleting plaintext, keeping `{ said, at, lost }` for 7 days or until recalled).
 */
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const HOLD_MS = 24 * 60 * 60_000
export const LOST_KEEP_MS = 7 * 24 * 60 * 60_000
/** Two reports can lie this far apart: words are not kept for a moment that comes later than so long before their end. */
const LAST_LOOKS_MS = 20 * 60_000
const MAX_HELD = 50
const VALID_LOST = new Set(['busy', 'closed', 'draft', 'dialog', 'off', 'access', 'unsure'])

function normalizeLost(why) {
  if (typeof why === 'string' && VALID_LOST.has(why)) return why
  if (why === 'exited' || why === 'window') return 'closed'
  if (why === 'view') return 'dialog'
  return 'busy'
}

/** So long nothing comes of a session that is told as at work, before its window is looked at all the same: that shows whether its turn goes on. */
export const SILENT_MS = 10 * 60_000
/** So long words that were sent and not seen to arrive are looked for in the log, with each report: their session may have had to be loaded first. */
export const LATE_LOOKS_MS = 10 * 60_000
/** So long words wait at a session that does nothing itself before its row says so. */
export const STUCK_MS = 3 * 60_000
/** Whether words for the end of a turn may be brought to its window now, where no box stands. What the session has asked its user is no reason against that: they may be the answer. */
export const turnMayBeOver = (row, now) => !(row.queued > 0) && (row.state !== 'working' || now - row.mtimeMs >= SILENT_MS)

/**
 * @param folder - reporter private directory (`held-queue.json`, mode 0600).
 * @param log - reporter status logger.
 * @param deps - `{ letIn, opened, types, came, typeHeld, goesOn, note, changed, dropFiles, now, holdMs, lostKeepMs }`; `opened` gives what the owner opened for the agent of an entry, `came` tells whether what was sent stands in its session's log by now, `goesOn` whether the owner has just said that a session's goal goes on.
 */
export function heldWindowQueue(folder, log, deps) {
  const {
    letIn,
    opened = () => undefined,
    types,
    canDeliver = types,
    came,
    typeHeld,
    goesOn = () => false,
    note = () => undefined,
    changed = () => undefined,
    dropFiles = files => { for (const f of files ?? []) try { unlinkSync(f.path) } catch { /* best-effort */ } },
    now: clock = () => Date.now(),
    holdMs = HOLD_MS,
    lostKeepMs = LOST_KEEP_MS,
  } = deps

  const FILE = join(folder, 'held-queue.json')
  /** Active and lost entries in FIFO order. */
  let items = []
  /** Sessions currently flushing their head item. */
  const flushing = new Set()
  /** In-flight flush promises keyed by `said`, resolving to `'sent' | 'held' | 'unsure'`. */
  const inFlight = new Map()
  /** Entries that somebody takes back while they are on their way. */
  const wantedBack = new WeakSet()
  /** Sessions that just had a held owner message flushed in the current tick (keeps goals from racing ahead). */
  const justFlushed = new Set()

  const persist = () => {
    writeFileSync(`${FILE}.tmp`, `${JSON.stringify(items, null, 2)}\n`, { mode: 0o600 })
    renameSync(`${FILE}.tmp`, FILE)
  }

  /** The agent whose words an entry holds; undefined for the owner's. */
  const agentOf = ({ speaker }) => speaker?.kind === 'agent' ? speaker.id : undefined
  /** Whether an agent said it under an opening that stands no more. */
  const isOver = entry => agentOf(entry) !== undefined && opened(entry) === undefined
  /** Of an entry that has no words any more: whose it was, when that is an agent. */
  const whose = entry => agentOf(entry) === undefined ? {} : { speaker: entry.speaker, opened: entry.opened }
  /** When it was sent, how long its session's log was then, and the number of its words there: that is enough to look for it, without the words. What never set out (a picture of it is gone) has none of it. */
  const sent = ({ typing }) => typing === undefined ? {} : { typing }
  /** Whether it stands in the log. One that cannot be read says nothing. */
  const found = entry => { try { return came(entry) } catch { return false } }

  const toLost = (entry, reason) => {
    dropFiles(entry.files)
    const lost = normalizeLost(reason)
    note({ do: 'held-lost', session: entry.session, request_id: entry.said, lost })
    return {
      said: entry.said,
      session: entry.session,
      at: entry.at,
      ...(entry.by !== undefined ? { by: entry.by } : {}),
      ...whose(entry),
      lost,
      lostAt: clock(),
      ...sent(entry),
    }
  }

  /** What was sent and not seen to arrive, and stands in the log by now, did arrive: then nothing is told of it any more. */
  const lookAgain = () => {
    for (const entry of items.filter(e => e.lost !== undefined && clock() - e.typing?.at < LATE_LOOKS_MS)) {
      if (!found(entry)) continue
      removeAt(items.indexOf(entry)); note({ do: 'held-delivered', session: entry.session, request_id: entry.said, recovered: true }); changed()
    }
  }

  const sweep = () => {
    const now = clock()
    let dirty = false
    const next = []
    for (const entry of items) {
      if (entry.lost !== undefined) {
        if (now - (entry.lostAt ?? entry.at) >= lostKeepMs) { dirty = true; continue }
        next.push(entry)
        continue
      }
      if (!inFlight.has(entry.said) && now - entry.at >= holdMs) {
        next.push(toLost(entry, entry.lastWhy ?? 'busy'))
        dirty = true
        continue
      }
      next.push(entry)
    }
    if (dirty) { items = next; persist() }
  }

  // Load persisted entries and recover any interrupted mid-typing entry without ever typing twice.
  if (existsSync(FILE)) {
    try {
      const raw = JSON.parse(readFileSync(FILE, 'utf8'))
      if (Array.isArray(raw)) {
        let dirty = false
        for (const entry of raw) {
          if (!entry || typeof entry.said !== 'string' || typeof entry.session !== 'string') { dirty = true; continue }
          if (entry.lost !== undefined) {
            items.push({
              said: entry.said,
              session: entry.session,
              at: Number.isSafeInteger(entry.at) ? entry.at : clock(),
              ...(typeof entry.by === 'string' && entry.by ? { by: entry.by } : {}),
              ...whose(entry),
              lost: normalizeLost(entry.lost),
              lostAt: Number.isSafeInteger(entry.lostAt) ? entry.lostAt : clock(),
              ...sent(entry),
            })
            continue
          }
          if (entry.typing !== undefined) {
            dirty = true
            if (found(entry)) {
              dropFiles(entry.files)
              note({ do: 'held-delivered', session: entry.session, request_id: entry.said, recovered: true })
            } else {
              items.push(toLost(entry, 'unsure'))
            }
            continue
          }
          items.push(entry)
        }
        if (dirty) persist()
      }
    } catch (error) {
      log?.(`held-queue could not be read: ${error instanceof Error ? error.message : String(error)}`)
    }
    sweep()
  }

  const until = ({ soon }) => soon ? 'step' : 'turn'
  /** In the order they go in: the owner's before those of agents, then those for the turn at hand, and otherwise as they came. */
  const inOrder = (a, b) => Number(agentOf(a) !== undefined) - Number(agentOf(b) !== undefined) || Number(b.soon === true) - Number(a.soon === true)
  /** What waits for a session of an agent's, or of the owner's: only the first of it is tried, and the others wait for that one. */
  const waiting = (session, agent) => items.filter(e => e.session === session && e.lost === undefined && agentOf(e) === agent).sort(inOrder)
  const firsts = session => [...new Set(items.filter(e => e.session === session).map(agentOf))].flatMap(agent => waiting(session, agent).slice(0, 1)).sort(inOrder)
  const hold = ({ session, said, text, words, files, browser, speaker, by, opened, atConsole, soon }) => {
    sweep()
    const existing = items.find(e => e.said === said && e.session === session)
    if (existing !== undefined) {
      if (existing.words === undefined || existing.words === words) return { delivered: 'queued', until: until(existing), replayed: true }
      return { code: 'request-id-conflict' }
    }
    if (waiting(session, agentOf({ speaker })).length >= MAX_HELD) return { code: 'queue-full' }
    const entry = {
      said,
      session,
      at: clock(),
      words,
      text,
      ...(Array.isArray(files) && files.length > 0 ? { files } : {}),
      ...(browser !== undefined ? { browser: { name: browser.name, mark: browser.mark } } : {}),
      speaker,
      ...(typeof by === 'string' && by !== '' ? { by } : {}),
      ...(opened !== undefined ? { opened } : {}),
      atConsole: Boolean(atConsole),
      ...(soon ? { soon: true } : {}),
    }
    items.push(entry)
    persist()
    return { delivered: 'queued', until: until(entry) }
  }

  /** The sessions at whose window words wait for a box to go: anybody's, or only the owner's. */
  const awaitBox = (anybody = true) => new Set(items.filter(e => e.soon && e.lost === undefined && (anybody || agentOf(e) === undefined)).map(e => e.session))

  /** Ordered queue list for `GET /__dsh_a2a/user/session`: active entries carry `text`, `at`, `request_id`, `said` and, once it was looked whether they can go in, `why` they wait; lost entries omit text (`{ said, at, lost }`); `from` says which agent one is from. */
  const list = session => {
    sweep()
    const whyOf = e => waiting(session, agentOf(e))[0]?.lastWhy
    return items
      .filter(e => e.session === session)
      .sort(inOrder)
      .slice(0, MAX_HELD)
      .map(e => ({
        ...(e.lost !== undefined ? { said: e.said, at: e.at, lost: e.lost } : { text: e.text, at: e.at, request_id: e.said, said: e.said, ...(whyOf(e) !== undefined ? { why: whyOf(e) } : {}) }),
        ...(agentOf(e) !== undefined ? { from: { kind: 'agent', name: e.speaker.name } } : {}),
      }))
  }
  /** Since when what waits for a session could have gone in, and what keeps it out: once that has gone on for a while. */
  const stuck = session => {
    const one = firsts(session).find(({ stuckAt }) => clock() - stuckAt >= STUCK_MS)
    return one && { since: one.stuckAt, why: one.lastWhy }
  }

  /** Whether this session has any active held owner message waiting, or anything that goes in just now or did a moment ago (goals must yield). */
  const hasActive = session => {
    sweep()
    return flushing.has(session) || justFlushed.has(session) || waiting(session, undefined).length > 0
  }

  /** Why these words still wait: noted each time that changes. While the session is at work, or its account gives nothing, they are not stuck. @returns whether it did. */
  const waitsFor = (entry, why) => {
    const norm = normalizeLost(why)
    // Also for one that an older version left, which knew why it waits and not since when.
    if (norm === 'busy') delete entry.stuckAt; else entry.stuckAt ??= clock()
    if (entry.lastWhy === norm) return false
    entry.lastWhy = norm
    note({ do: 'held-why', request_id: entry.said, session: entry.session, why: norm })
    return true
  }
  const setWhy = (entry, why) => { if (waitsFor(entry, why)) persist() }
  /** What kept one out of the window is in the way of each that could have gone in there instead. */
  const allWait = (head, others, why) => { for (const entry of [head, ...others]) if (items.includes(entry) && (entry === head || (browserOk(head) && browserOk(entry)))) setWhy(entry, why) }

  const removeAt = idx => {
    const [removed] = items.splice(idx, 1)
    persist()
    return removed
  }

  /** Recall one held or lost saying by `said`, the owner's or that of an `agent`, verifying delegate `by` and never racing ahead of in-flight typing. */
  const recall = async (session, said, by, agent) => {
    sweep()
    const findIdx = () => items.findIndex(e => e.session === session && e.said === said)
    let idx = findIdx()
    if (idx < 0) return undefined
    const entry = items[idx]
    if ((entry.by ?? '') !== (by ?? '') || agentOf(entry) !== agent) return { ok: true, recalled: false, why: 'gone' }

    if (entry.lost !== undefined) {
      const wasUnsure = entry.lost === 'unsure'
      removeAt(idx)
      note({ do: 'recall', session, said, ok: true, recalled: !wasUnsure, ...(wasUnsure ? { why: 'gone' } : {}) })
      changed()
      return wasUnsure ? { ok: true, recalled: false, why: 'gone' } : { ok: true, recalled: true }
    }

    const pending = inFlight.get(said)
    if (pending !== undefined) {
      // As long as no key was pressed for it none is any more.
      wantedBack.add(entry)
      const outcome = await pending
      if (outcome === 'sent') return { ok: true, recalled: false, why: 'read' }
      if (outcome === 'unsure') return { ok: true, recalled: false, why: 'gone' }
      // Untouched during flush attempt: now safe to remove atomically if still present and active.
      idx = findIdx()
      if (idx < 0) return { ok: true, recalled: false, why: 'gone' }
      const still = items[idx]
      if (still.lost !== undefined) return { ok: true, recalled: false, why: 'gone' }
      if (still.typing !== undefined) return { ok: true, recalled: false, why: 'read' }
      dropFiles(still.files)
      removeAt(idx)
      note({ do: 'recall', session, said, ok: true, recalled: true })
      changed()
      return { ok: true, recalled: true }
    }

    dropFiles(entry.files)
    removeAt(idx)
    note({ do: 'recall', session, said, ok: true, recalled: true })
    changed()
    return { ok: true, recalled: true }
  }

  const takeBack = entries => entries.flatMap(entry => {
    const { said, session, by, lost } = entry, done = recall(session, said, by, agentOf(entry)).then(out => out?.recalled === true, () => false)
    return lost === undefined ? [[said, done]] : []
  })
  /**
   * Takes back all that an agent said to a session before that was closed to it, or opened anew, and is not in there yet; what did not arrive is not told of any more.
   * @returns of each that waited its number, and whether it came back: not one that was on its way already.
   */
  const takeOut = (session, agent) => takeBack(items.filter(e => e.session === session && agentOf(e) === agent && isOver(e)))

  /** The browser that lets it in: the one it came from, or the one its session was opened to the agent from. */
  const browserOk = entry => letIn.knows((agentOf(entry) === undefined ? entry : opened(entry))?.browser, entry.atConsole === true ? true : { dest: entry.session.startsWith('pi-web:') ? 'pi-web' : 'window' })
  const flushOne = (session, [head, ...others]) => {
    flushing.add(session)
    let done
    const flight = new Promise(go => { done = go })
    inFlight.set(head.said, flight)
    const run = async () => {
      try {
        // Re-check still present & active right before entering the window/native delivery lock.
        if (!items.includes(head) || head.lost !== undefined) { done('held'); return }
        if (!canDeliver(session)) { setWhy(head, session.startsWith('pi-web:') ? 'closed' : 'off'); done('held'); return }
        if (!browserOk(head)) { setWhy(head, 'access'); done('held'); return }

        const res = await typeHeld(head, {
          stillActive: () => items.includes(head) && head.lost === undefined && !wantedBack.has(head),
          stillAllowed: () => canDeliver(session) && browserOk(head),
          markTyping: (logFrom, words) => {
            head.typing = { at: clock(), logFrom, words }
            persist()
            return head.typing
          },
        })

        const idx = items.indexOf(head)
        if (res?.delivered !== undefined) {
          if (idx >= 0) removeAt(idx)
          justFlushed.add(session)
          done('sent')
          changed()
          return
        }
        if (res?.touched === true) {
          if (idx >= 0) { items[idx] = toLost(head, 'unsure'); persist() }
          done('unsure')
          changed()
          return
        }
        // Pre-key refusal (untouched): always persist when clearing `typing` even if `lastWhy` did not change,
        // so a restart never mistakes an untouched pre-key refusal for a mid-typing crash.
        if (idx >= 0 && items[idx] === head) {
          const hadTyping = head.typing !== undefined
          delete head.typing
          if (hadTyping) persist()
          allWait(head, others, res?.hold ?? 'busy')
        }
        done('held')
      } catch (error) {
        log?.(`held flush for ${session} failed: ${error instanceof Error ? error.message : String(error)}`)
        const idx = items.indexOf(head)
        if (idx >= 0 && items[idx] === head) {
          if (head.typing !== undefined) {
            items[idx] = toLost(head, 'unsure')
            persist()
            done('unsure')
            changed()
          } else {
            // Its window could not be looked at.
            allWait(head, others, 'access')
            done('held')
          }
        } else {
          done('held')
        }
      } finally {
        inFlight.delete(head.said)
        flushing.delete(session)
      }
    }
    return run()
  }

  /** Inspect reported session rows, update block reasons, expire 24 h items, and flush FIFO head items at rest. */
  const look = rows => {
    sweep()
    lookAgain()
    takeBack(items.filter(isOver))
    justFlushed.clear()
    const byId = new Map((rows ?? []).map(r => [r.id, r]))
    /** Why words may not go to a session now, as its row stands. */
    const barred = (entry, row) => {
      const { session } = entry
      if (row === undefined || row.why === 'exited') return 'closed'
      if (row.why === 'dialog') return 'dialog'
      if (!entry.soon && !turnMayBeOver(row, clock())) return 'busy'
      // Its account gives nothing before then: typed now, the words would only be refused. Typed all the same are those whose 24 h end first, and any once the owner has told the goal to go on: it waits behind them.
      if (row.until > clock() && row.until < entry.at + holdMs - LAST_LOOKS_MS && !goesOn(session)) return 'busy'
      if (!canDeliver(session) || row.mute === 'off') return row.mute !== 'off' && session.startsWith('pi-web:') ? 'closed' : 'off'
      return browserOk(entry) ? undefined : 'access'
    }
    const started = []
    for (const session of new Set(items.filter(e => e.lost === undefined).map(e => e.session))) {
      if (flushing.has(session)) continue
      // One with each report: what keeps it out of the window at that moment lets none of the others pass it.
      const free = firsts(session).filter(entry => { const why = barred(entry, byId.get(session)); if (why !== undefined) setWhy(entry, why); return why === undefined })
      if (free.length > 0) started.push(flushOne(session, free))
    }
    return started
  }

  return { hold, list, stuck, hasActive, awaitBox, recall, takeOut, look, sweep }
}
