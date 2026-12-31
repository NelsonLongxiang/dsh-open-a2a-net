/**
 * Reporter-held queue for window-based harnesses (Claude Code, Antigravity) when the owner selects `mode: 'queue'`.
 *
 * - Plaintext is kept in `<folder>/held-queue.json` (0600, atomic rename), never in `said.jsonl` or logs; owner page `queued` carries `text`, `request_id`, `said` (cut to `chars`) while held and `{ said, at, lost }` once expired/lost.
 * - Flushes FIFO once the turn is over (`turnMayBeOver`, then what the window shows) and the account has quota again (`until`), strictly before standing goals.
 * - What was said into the turn at hand while a box stood in the window (`soon`) waits here too: it goes in first, once that box is gone, also while the session works.
 * - Re-checks browser allowlist, typing-enabled, window/process, what stands in the input box, and no open dialog right before typing.
 * - Crash-safe: records `typing: { at, logFrom }` before sending keys; on restart checks the session log after `logFrom`
 *   and if not found deletes plaintext and marks `lost: 'unsure'` (never types a second time).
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
const contentText = v => typeof v === 'string' ? v : Array.isArray(v) ? v.map(p => typeof p === 'string' ? p : typeof p?.text === 'string' ? p.text : '').join('') : ''
const bare = text => contentText(text).replace(/\s+/g, '')

function normalizeLost(why) {
  if (typeof why === 'string' && VALID_LOST.has(why)) return why
  if (why === 'exited' || why === 'window') return 'closed'
  if (why === 'view') return 'dialog'
  return 'busy'
}

/** So long nothing comes of a session that is told as at work, before its window is looked at all the same: that shows whether its turn goes on. */
export const SILENT_MS = 10 * 60_000
/** Whether words for the end of a turn may be brought to its window now. What the session has asked its user is no reason against that: they may be the answer. */
export const turnMayBeOver = (row, now) => row.why !== 'dialog' && !(row.queued > 0) && (row.state !== 'working' || now - row.mtimeMs >= SILENT_MS)

/**
 * @param folder - reporter private directory (`held-queue.json`, mode 0600).
 * @param log - reporter status logger.
 * @param deps - `{ letIn, types, logOf, since, typeHeld, goesOn, note, changed, dropFiles, now, holdMs, lostKeepMs }`; `goesOn` tells whether the owner has just said that a session's goal goes on.
 */
export function heldWindowQueue(folder, log, deps) {
  const {
    letIn,
    types,
    canDeliver = types,
    logOf,
    since,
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
  const wantedBack = new WeakSet()
  const inFlight = new Map()
  /** Sessions that just had a held owner message flushed in the current tick (keeps goals from racing ahead). */
  const justFlushed = new Set()

  const persist = () => {
    writeFileSync(`${FILE}.tmp`, `${JSON.stringify(items, null, 2)}\n`, { mode: 0o600 })
    renameSync(`${FILE}.tmp`, FILE)
  }

  const foundInLog = (session, logFrom, text) => {
    const path = logOf?.(session)
    if (path === undefined || !existsSync(path)) return false
    const mark = bare(text).slice(0, 200)
    if (!mark) return false
    try {
      return since(path, Number.isSafeInteger(logFrom) && logFrom >= 0 ? logFrom : 0)
        .some(row => row.type !== 'queue-operation' && bare(row.message?.content ?? row.content ?? '').includes(mark))
    } catch { return false }
  }

  const toLost = (entry, reason) => {
    dropFiles(entry.files)
    const lost = normalizeLost(reason)
    note({ do: 'held-lost', session: entry.session, request_id: entry.said, lost })
    return {
      said: entry.said,
      session: entry.session,
      at: entry.at,
      ...(entry.by !== undefined ? { by: entry.by } : {}),
      lost,
      lostAt: clock(),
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
              lost: normalizeLost(entry.lost),
              lostAt: Number.isSafeInteger(entry.lostAt) ? entry.lostAt : clock(),
            })
            continue
          }
          if (entry.typing !== undefined) {
            dirty = true
            if (foundInLog(entry.session, entry.typing.logFrom, entry.text ?? '')) {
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
  const hold = ({ session, said, text, words, files, browser, speaker, by, atConsole, soon }) => {
    sweep()
    const existing = items.find(e => e.said === said && e.session === session)
    if (existing !== undefined) {
      if (existing.words === undefined || existing.words === words) return { delivered: 'queued', until: until(existing), replayed: true }
      return { code: 'request-id-conflict' }
    }
    const activeCount = items.filter(e => e.session === session && e.lost === undefined).length
    if (activeCount >= MAX_HELD) return { code: 'queue-full' }
    const entry = {
      said,
      session,
      at: clock(),
      words,
      text,
      ...(Array.isArray(files) && files.length > 0 ? { files } : {}),
      browser: { name: browser.name, mark: browser.mark },
      speaker,
      ...(typeof by === 'string' && by !== '' ? { by } : {}),
      atConsole: Boolean(atConsole),
      ...(soon ? { soon: true } : {}),
    }
    items.push(entry)
    persist()
    return { delivered: 'queued', until: until(entry) }
  }

  /** In the order they go in: `sort` leaves those of the same kind as they came. */
  const soonFirst = (a, b) => Number(b.soon === true) - Number(a.soon === true)
  /** The sessions at whose window words wait for a box to go. */
  const awaitBox = () => new Set(items.filter(e => e.soon && e.lost === undefined).map(e => e.session))

  /** Ordered queue list for `GET /__dsh_a2a/user/session`: active entries carry `text`, `at`, `request_id`, `said`; lost entries omit text (`{ said, at, lost }`). */
  const list = session => {
    sweep()
    return items
      .filter(e => e.session === session)
      .sort(soonFirst)
      .slice(0, MAX_HELD)
      .map(e => e.lost !== undefined
        ? { said: e.said, at: e.at, lost: e.lost }
        : { text: e.text, at: e.at, request_id: e.said, said: e.said })
  }

  /** Whether this session has any active held owner message waiting or just flushed (goals must yield). */
  const hasActive = session => {
    sweep()
    return flushing.has(session) || justFlushed.has(session) || items.some(e => e.session === session && e.lost === undefined)
  }

  /** Why these words still wait: noted each time that changes. @returns whether it did. */
  const waitsFor = (entry, why) => {
    const norm = normalizeLost(why)
    if (entry.lastWhy === norm) return false
    entry.lastWhy = norm
    note({ do: 'held-why', request_id: entry.said, session: entry.session, why: norm })
    return true
  }
  const setWhy = (entry, why) => { if (waitsFor(entry, why)) persist() }

  const removeAt = idx => {
    const [removed] = items.splice(idx, 1)
    persist()
    return removed
  }

  /** Recall one held or lost owner saying by `said`, verifying delegate `by` and never racing ahead of in-flight typing. */
  const recall = async (session, said, by) => {
    sweep()
    const findIdx = () => items.findIndex(e => e.session === session && e.said === said)
    let idx = findIdx()
    if (idx < 0) return undefined
    const entry = items[idx]
    if ((entry.by ?? '') !== (by ?? '')) return { ok: true, recalled: false, why: 'gone' }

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

  const browserOk = entry => letIn.knows(entry.browser, entry.atConsole === true ? true : { dest: entry.session.startsWith('pi-web:') ? 'pi-web' : 'window' })
  const flushOne = (session, head) => {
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
          markTyping: logFrom => {
            head.typing = { at: clock(), logFrom }
            persist()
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
          if (waitsFor(head, res?.hold ?? 'busy') || hadTyping) persist()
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
    justFlushed.clear()
    const byId = new Map((rows ?? []).map(r => [r.id, r]))
    const seen = new Set()
    const started = []
    for (const entry of [...items].sort(soonFirst)) {
      if (entry.lost !== undefined || seen.has(entry.session)) continue
      seen.add(entry.session)
      const session = entry.session
      if (flushing.has(session)) continue
      const row = byId.get(session)
      if (row === undefined || row.why === 'exited') { setWhy(entry, 'closed'); continue }
      if (row.why === 'dialog') { setWhy(entry, 'dialog'); continue }
      if (!entry.soon && !turnMayBeOver(row, clock())) { setWhy(entry, 'busy'); continue }
      // Its account gives nothing before then: typed now, the words would only be refused. Typed all the same are those whose 24 h end first, and any once the owner has told the goal to go on: it waits behind them.
      if (row.until > clock() && row.until < entry.at + holdMs - LAST_LOOKS_MS && !goesOn(session)) { setWhy(entry, 'busy'); continue }
      if (!canDeliver(session) || row.mute === 'off') { setWhy(entry, row.mute === 'off' ? 'off' : session.startsWith('pi-web:') ? 'closed' : 'off'); continue }
      if (!browserOk(entry)) { setWhy(entry, 'access'); continue }
      started.push(flushOne(session, entry))
    }
    return started
  }

  return { hold, list, hasActive, awaitBox, recall, look, sweep }
}
