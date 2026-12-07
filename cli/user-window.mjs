/**
 * #64 S1: `a2a user window [--all] [--expect <file>] [--json]` — the read-only evidence pack for closing the OriginClaim
 * unbound window (docs/design/64-origin-claim-window-close.md §2).
 *
 * It reads each saved node's `/__dsh_a2a/state` once (GET only) and judges the node's `originClaimWindow` against the closing
 * criterion: the last 7 whole UTC days all have a valid, persisted bucket with legacy = unbound = boundMiss = 0. Every node is
 * one row; a node that cannot answer stays a row of its own. UNKNOWN is never counted as zero: a node that did not answer, has no
 * measure (a build older than #727), is not persisted, has a missing or invalid bucket, or whose own streak does not match its
 * buckets can never reach ZERO.
 *
 * The fleet verdict is READY only when an owner-supplied host list (`--expect`) is given and every listed host is ZERO. This
 * command cannot prove that it has read the whole fleet, so without a list the best it says is UNVERIFIED. It flips nothing and
 * writes nothing; rows hold hosts, versions, day buckets and verdicts only, never credentials.
 *
 * One reading proves only the days before the read: READY means "satisfied now". Read again inside the change window and make
 * sure no host restarted since, because a restart resets the streak (src/window-measure.ts).
 */

export const WINDOW_DAYS_REQUIRED = 7
export const WINDOW_STATE_PATH = '/__dsh_a2a/state'
/** The measure keeps 30 day buckets and the state face shows the newest 14 (src/window-measure.ts WINDOW_KEEP_DAYS, WINDOW_VIEW_DAYS; a unit test pins them). */
export const WINDOW_KEEP_DAYS = 30
export const WINDOW_VIEW_DAYS = 14
export const WINDOW_NOTICE = 'A reading proves only the days before it was taken: READY means satisfied now. This command flips nothing; read again inside the change window and make sure no host restarted since. UNKNOWN is never counted as zero.'

const DAY_MS = 86_400_000
const DAY_SHAPE = /^\d{4}-\d{2}-\d{2}$/
const utcDay = ms => new Date(ms).toISOString().slice(0, 10)
const count = n => Number.isSafeInteger(n) && n >= 0
const COUNTERS = ['legacy', 'unbound', 'boundMiss']
export const normalizeHome = home => String(home).trim().replace(/\/+$/, '')

/**
 * One node's verdict.
 * @param {Record<string, any>} read the CLI's per-node read: { ok: false, home, code, error } or { ok: true, home, body }
 * @param {number} nowMs the moment of the reading (the 7 days judged are the 7 whole UTC days before it)
 */
export function judgeHost(read, nowMs) {
  const home = normalizeHome(read?.home ?? '')
  const row = { home, verdict: 'UNKNOWN', reasons: [], version: null, readAt: new Date(nowMs).toISOString(), window: null, days: [], totals: null, nonZero: [] }
  const unknown = reason => { row.reasons.push(reason); row.verdict = 'UNKNOWN'; return row }
  if (read?.ok !== true) return unknown(`${String(read?.code ?? 'failed')}: ${String(read?.error ?? 'the node did not answer')}`)
  const body = read.body
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return unknown('bad-reply: the state face did not return an object')
  if (typeof body.version === 'string') row.version = body.version.slice(0, 40)
  const w = body.originClaimWindow
  if (w === null || typeof w !== 'object' || Array.isArray(w)) return unknown('no-window: no originClaimWindow in the state (a build older than #727)')
  if (!count(w.zeroStreakDays) || typeof w.persisted !== 'boolean' || !Array.isArray(w.days) || typeof w.since !== 'string' || !DAY_SHAPE.test(w.since)) return unknown('bad-window-shape: originClaimWindow is not { since, zeroStreakDays, persisted, days[] }')
  if (w.since > utcDay(nowMs)) return unknown('bad-window-shape: since is in the future')
  row.window = { since: w.since, zeroStreakDays: w.zeroStreakDays, persisted: w.persisted }
  if (w.persisted !== true) return unknown('not-persisted: a change of the measure is not on disk yet')
  const buckets = new Map()
  for (const d of w.days) {
    if (d === null || typeof d !== 'object' || typeof d.day !== 'string' || !DAY_SHAPE.test(d.day)) return unknown('bad-window-shape: a day bucket has no valid day')
    if (buckets.has(d.day)) return unknown(`bad-window-shape: duplicate bucket for ${d.day}`)
    buckets.set(d.day, d)
  }
  const bucketOf = k => buckets.get(utcDay(nowMs - k * DAY_MS))
  const countsOk = b => COUNTERS.every(c => count(b[c]))
  // The evidence rows: the last 7 whole days as the node reports them (whitelisted fields only) and the sum of the three counters.
  // A bucket marked invalid, or whose counts are not integers, is shown without counting toward the sum.
  const totals = { legacy: 0, unbound: 0, boundMiss: 0 }
  for (let k = 1; k <= WINDOW_DAYS_REQUIRED; k++) {
    const b = bucketOf(k)
    if (b === undefined) continue
    if (b.invalid === true || !countsOk(b)) { row.days.push({ day: b.day, invalid: true }); continue }
    row.days.push({ day: b.day, legacy: b.legacy, unbound: b.unbound, boundMiss: b.boundMiss })
    for (const c of COUNTERS) totals[c] += b[c]
  }
  row.totals = totals
  // The node's own streak must agree with its buckets, or the node says something its buckets do not show. The state face
  // shows only the newest WINDOW_VIEW_DAYS buckets (today included), so a node that has run longer shows fewer whole days
  // than it counts: then the node may say more than the buckets show, never less, and never more than it keeps.
  let own = 0, stopped = 'cap'
  for (let k = 1; k <= WINDOW_KEEP_DAYS; k++) {
    const b = bucketOf(k)
    if (b === undefined) { stopped = 'missing'; break }
    if (b.invalid === true || !countsOk(b) || COUNTERS.some(c => b[c] > 0)) { stopped = 'bad'; break }
    own++
  }
  const oldestShown = [...buckets.keys()].sort()[0]
  const viewCut = stopped === 'cap' || (stopped === 'missing' && buckets.size >= WINDOW_VIEW_DAYS && oldestShown !== undefined && utcDay(nowMs - (own + 1) * DAY_MS) < oldestShown)
  const agrees = viewCut ? w.zeroStreakDays >= own && w.zeroStreakDays <= WINDOW_KEEP_DAYS : w.zeroStreakDays === own
  if (!agrees) return unknown(`streak-mismatch: the node says ${String(w.zeroStreakDays)} zero days, its buckets show ${String(own)}${viewCut ? ' (the view is cut at ' + String(WINDOW_VIEW_DAYS) + ' buckets)' : ''}`)
  let before = 0
  for (let k = 1; k <= WINDOW_DAYS_REQUIRED; k++) {
    const day = utcDay(nowMs - k * DAY_MS)
    const b = buckets.get(day)
    if (b === undefined) {
      if (day < w.since) before++
      else row.reasons.push(`missing-bucket: no record for ${day}`)
      continue
    }
    if (b.invalid === true) { row.reasons.push(`invalid-bucket: ${day} is marked invalid (damaged record or an unclean run)`); continue }
    if (!countsOk(b)) { row.reasons.push(`bad-bucket: ${day} has counts that are not non-negative integers`); continue }
    const hit = COUNTERS.filter(c => b[c] > 0)
    if (hit.length > 0) row.nonZero.push({ day, ...Object.fromEntries(COUNTERS.map(c => [c, b[c]])) })
  }
  if (row.reasons.length > 0) return row
  if (row.nonZero.length > 0) { row.verdict = 'DRAINING'; return row }
  if (before > 0) { row.verdict = 'DRAINING'; row.reasons.push(`measuring since ${w.since}: ${String(WINDOW_DAYS_REQUIRED - before)} of ${String(WINDOW_DAYS_REQUIRED)} whole days so far`); return row }
  row.verdict = 'ZERO'
  return row
}

/** The fleet verdict from the rows and the owner's host list (null when none was given). */
export function judgeFleet(rows, expected) {
  const list = expected === null || expected === undefined ? null : [...new Set(expected.map(normalizeHome).filter(h => h !== ''))]
  const byHome = new Map(rows.map(r => [r.home, r]))
  const hosts = [...rows]
  const missing = []
  if (list !== null) {
    for (const home of list) {
      if (byHome.has(home)) continue
      missing.push(home)
      hosts.push({ home, verdict: 'UNKNOWN', reasons: ['not-read: listed by the owner but not read by this command'], version: null, readAt: null, window: null, days: [], totals: null, nonZero: [] })
    }
  }
  const unlisted = list === null ? [] : rows.filter(r => !list.includes(r.home)).map(r => r.home)
  const judged = list === null ? hosts : hosts.filter(r => list.includes(r.home))
  const allZero = judged.length > 0 && judged.every(r => r.verdict === 'ZERO')
  const verdict = list === null ? (allZero ? 'UNVERIFIED' : 'NOT_READY') : allZero ? 'READY' : 'NOT_READY'
  return { verdict, hosts, expected: list, missing, unlisted }
}

/**
 * Read every base once (GET) and judge.
 * @param {{ bases: readonly string[], expected?: readonly string[] | null, read: (path: string, base: string) => Promise<Record<string, any>>, now?: () => number }} args
 */
export async function collectWindow({ bases, expected = null, read, now = Date.now }) {
  const rows = []
  for (const base of bases) {
    const at = now()
    const result = await read(WINDOW_STATE_PATH, base)
    rows.push(judgeHost({ ...result, home: result?.home ?? base }, at))
  }
  const fleet = judgeFleet(rows, expected)
  const counts = { ZERO: 0, DRAINING: 0, UNKNOWN: 0 }
  for (const r of fleet.hosts) counts[r.verdict] += 1
  return { ok: fleet.verdict === 'READY', notice: WINDOW_NOTICE, requiredDays: WINDOW_DAYS_REQUIRED, ...fleet, summary: { hosts: fleet.hosts.length, ...counts } }
}

/** The human lines for a report. */
export function windowLines(report) {
  const lines = [`window evidence  (${WINDOW_NOTICE})`]
  for (const r of report.hosts) {
    const w = r.window === null ? '' : `  zero-days ${String(r.window.zeroStreakDays)}  since ${r.window.since}  persisted ${String(r.window.persisted)}`
    lines.push(`${r.home}  ${r.verdict}${r.version === null ? '' : '  v' + r.version}${w}`)
    for (const reason of r.reasons) lines.push(`    ${reason}`)
    if (r.totals !== null) lines.push(`    last 7 whole days (${String(r.days.length)} buckets read): legacy ${String(r.totals.legacy)}, unbound ${String(r.totals.unbound)}, boundMiss ${String(r.totals.boundMiss)}`)
    for (const d of r.nonZero) lines.push(`    non-zero ${d.day}: legacy ${String(d.legacy)}, unbound ${String(d.unbound)}, boundMiss ${String(d.boundMiss)}`)
  }
  for (const home of report.unlisted) lines.push(`${home}  read but not on the owner's list (the list may be incomplete)`)
  const s = report.summary
  lines.push(`fleet ${report.verdict}: ${String(s.ZERO)} ZERO, ${String(s.DRAINING)} DRAINING, ${String(s.UNKNOWN)} UNKNOWN of ${String(s.hosts)} host(s)${report.expected === null ? '; no host list was given, so this cannot prove the whole fleet was read' : ''}`)
  return lines
}

/** An owner's host list: one base URL per line (blank lines and # comments ignored) or a JSON array of strings. */
export function parseExpected(text) {
  const t = String(text).trim()
  if (t.startsWith('[')) {
    const list = JSON.parse(t)
    if (!Array.isArray(list) || list.some(x => typeof x !== 'string')) throw new Error('the host list must be an array of strings')
    return list.map(normalizeHome).filter(h => h !== '')
  }
  return t.split(/\r?\n/).map(l => l.replace(/#.*$/, '').trim()).filter(l => l !== '').map(normalizeHome)
}
