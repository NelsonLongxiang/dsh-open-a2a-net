/**
 * A session whose window is closed stays on the owner's list, as `stopped` / `exited`: whoever looks for it would think it was lost. Told are those that a person had in a
 * window and that moved last, for two weeks; and when one was closed, as far as this program saw it open before.
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CLOSED_SESSIONS_MAX, DEFAULT_CLOSED_PROBE } from '../lib/closed-sessions.js'
import { closedRow, startedIn } from './report.mjs'

/** For so long after something last happened in it one is told of. */
const TOLD_MS = 14 * 24 * 60 * 60_000
/** They are looked for at once when a window is gone, or one the report told of, and after so long for those that nobody saw open. */
const AGAIN_MS = 5 * 60_000
/** What a program writes while its window is being closed may be later than the report that missed the window. */
const CLOSING_MS = 60_000

/**
 * @param home - the folder in which the harnesses keep their files.
 * @param folder - where this client keeps what is its own.
 * @param skip - names of folders: nothing is told of a session that was started in one of them, or below.
 */
export function closedWindows(home, folder, skip, { probe = DEFAULT_CLOSED_PROBE, now = Date.now } = {}) {
  const FILE = join(folder, 'closed-windows.json')
  /** When each was closed. By harness: what was open when that was last known, the rows of what is closed, and when they were looked for. */
  let when
  try { when = new Map(Object.entries(JSON.parse(readFileSync(FILE, 'utf8')))) } catch { when = new Map() }
  const before = new Map(), rows = new Map(), lookedAt = new Map()
  /** What the last report told of besides. */
  let told = new Set()
  /** When the window of a session was closed, for its row; not known any more when something has happened in it since. */
  const at = ({ id, why, mtimeMs = 0 }) => why === 'exited' && when.get(id) + CLOSING_MS >= mtimeMs ? { closedAt: when.get(id) } : {}
  return {
    at,
    /**
     * The rows of those that are closed, the latest first.
     * @param open - the open windows of each harness of which that is known. Of one that cannot tell it what was found before stands.
     * @param here - what the report tells of already.
     */
    look(open, here) {
      const time = now(), gone = [], isOpen = id => [...open.values()].some(ids => ids.has(id))
      for (const [harness, ids] of open) {
        gone.push(...[...before.get(harness) ?? []].filter(id => !ids.has(id))); before.set(harness, ids)
        // One that is open again is closed no longer, also when nobody can tell any more which are open.
        rows.set(harness, (rows.get(harness) ?? []).filter(({ id }) => !ids.has(id)))
      }
      const kept = new Map([...when, ...gone.map(id => [id, time])].filter(([id, closed]) => !isOpen(id) && time - closed < TOLD_MS))
      if (gone.length > 0 || kept.size < when.size) {
        when = kept
        try { writeFileSync(`${FILE}.tmp`, JSON.stringify(Object.fromEntries(when)), { mode: 0o600 }); renameSync(`${FILE}.tmp`, FILE) } catch { /* known until this program ends */ }
      }
      const missed = gone.length > 0 || [...told].some(id => !here.has(id)); told = here
      for (const [harness, ids] of open) {
        if (!missed && time - (lookedAt.get(harness) ?? 0) < AGAIN_MS) continue
        const found = probe.windows(home, harness, { open: new Set([...ids, ...here]), since: time - TOLD_MS, leaves: cwd => startedIn(cwd, skip) })
        if (found !== undefined) rows.set(harness, found.sessions.map(one => closedRow(home, one)))
        // What cannot be told now, or not all at once, is looked for again with the next report.
        if (found === undefined || found.more) lookedAt.delete(harness); else lookedAt.set(harness, time)
      }
      return [...rows.values()].flat().filter(({ id }) => !here.has(id)).sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, CLOSED_SESSIONS_MAX).map(row => ({ ...row, ...at(row) }))
    },
  }
}
