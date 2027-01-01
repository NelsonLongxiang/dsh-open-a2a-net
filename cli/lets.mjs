/**
 * Which agents the owner lets speak to which sessions of this machine. The owner opens that on their page for one session and one agent at a time, and it is kept here:
 * what the home says of it is not enough. An agent is let in by its number, its name only says who speaks, and it counts for the delegate it was opened with alone, and for
 * as long as the browser it was opened from may speak here itself. Each opening stands for itself, also one that follows upon another: what was said under that goes in no more.
 *
 * The file is read for every question, so that what was closed is closed at once. Whatever in it cannot be read, or is missing, is closed.
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { LET_UNSEEN_MS, LETS_MAX } from '../lib/machine-reports.js'
import { agentIn } from '../lib/superagent/host/owner-delegate-scope.js'

const DAY_MS = 24 * 3_600_000

/** @param folder - where this client keeps what is its own: `lets.json`. */
export function sessionLets(folder, now = Date.now) {
  const FILE = join(folder, 'lets.json')
  let last = 0
  const time = value => Number.isSafeInteger(value) && value > 0, word = value => typeof value === 'string' && value !== ''
  const counts = ({ session, id, name, at, by, browser, seen }) => {
    const who = agentIn({ id, name })
    return word(session) && who?.id === id && who.name === name && time(at) && word(by) && word(browser?.name) && /^[0-9a-f]{64}$/.test(browser.mark) && time(seen) && now() - seen < LET_UNSEEN_MS
  }
  const all = () => { try { return JSON.parse(readFileSync(FILE, 'utf8')).filter(one => one !== null && typeof one === 'object' && counts(one)) } catch { return [] } }
  const keep = list => { writeFileSync(`${FILE}.tmp`, `${JSON.stringify(list, null, 2)}\n`, { mode: 0o600 }); renameSync(`${FILE}.tmp`, FILE) }
  const told = ({ id, name, at, by }) => ({ id, name, at, by })
  return {
    /** All that is open, as the home is told of it. */
    list: () => all().map(one => ({ session: one.session, ...told(one) })),
    /** Who may speak to a session. */
    of: session => all().filter(one => one.session === session).map(told),
    /** What the owner opened for this agent there, with this delegate; for what was said before, `at` is when that was opened which let it in. */
    one: (session, id, by, at) => all().find(one => one.session === session && one.id === id && one.by === by && (at === undefined || one.at === at)),
    /** Opens a session to an agent, from a browser that may speak here, in place of what was open to it before, and later than any opening before, whatever the clock says. Where too many are open the oldest is closed. */
    open(session, { id, name }, by, { name: from, mark }) {
      const list = all(), before = list.find(one => one.session === session && one.id === id)
      last = Math.max(now(), last + 1, (before?.at ?? 0) + 1)
      keep([...list.filter(one => one !== before), { session, id, name, at: last, by, browser: { name: from, mark }, seen: now() }].slice(-LETS_MAX))
    },
    /** Closes it again, whoever opened it; one that was opened after `before` stays. @returns whether it stands open still. */
    close(session, id, before = Infinity) {
      const list = all(), left = list.filter(one => one.session !== session || one.id !== id || one.at > before)
      if (left.length < list.length) keep(left)
      return left.some(one => one.session === session && one.id === id)
    },
    /** These sessions are there: written down once a day. */
    seen(ids) {
      const list = all(), late = list.filter(one => ids.has(one.session) && now() - one.seen >= DAY_MS)
      if (late.length > 0) keep(list.map(one => late.includes(one) ? { ...one, seen: now() } : one))
    },
  }
}
