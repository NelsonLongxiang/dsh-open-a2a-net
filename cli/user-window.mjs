/**
 * #64 S1: `a2a user window [--all] [--expect <file>] [--json]` — the read-only evidence pack for closing the OriginClaim
 * unbound window (docs/design/64-origin-claim-window-close.md §2).
 *
 * It reads each saved node's `/__dsh_a2a/state` once (GET only) and judges both `originClaimWindow` and `originClaimSources`
 * against the closing criteria: the last 7 whole UTC days all have a valid, persisted bucket with legacy = unbound = boundMiss = 0,
 * today's bucket has no non-zero hits, `originClaimSources` is present with 0 `uncountable`, 0 `dropped`, and 0 in-window sources
 * sending `unbound` or `noEnvelope`, and `boundMissRecent` has 0 in-window entries. Every node is one row; a node that cannot
 * answer stays a row of its own. UNKNOWN is never counted as zero: a node that did not answer, has no measure (older than #727),
 * has no per-source meter (`originClaimSources`), is not persisted, has a missing/invalid bucket, has `uncountable` hosts or
 * `dropped` sources, or whose own streak does not match its buckets can never reach ZERO.
 *
 * The fleet verdict is READY only when an owner-supplied host list (`--expect`) is given and every listed host is ZERO. This
 * command cannot prove that it has read the whole fleet, so without a list the best it says is UNVERIFIED. It flips nothing and
 * writes nothing; rows hold whitelisted hosts, versions, day buckets, source summaries, bound-miss hints and verdicts only, never
 * credentials.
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
const MAX_BOUND_MISS_RECENT = 16
const utcDay = ms => new Date(ms).toISOString().slice(0, 10)
const count = n => Number.isSafeInteger(n) && n >= 0
const clip = s => String(s).slice(0, 200)
const isoMs = value => {
  if (typeof value !== 'string' || value.trim() === '') return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}
const COUNTERS = ['legacy', 'unbound', 'boundMiss']
export const normalizeHome = home => String(home).trim().replace(/\/+$/, '')

function extractBoundMissRecent(raw, windowStartMs) {
  if (raw === undefined) return { ok: true, items: [] }
  if (!Array.isArray(raw)) return { ok: false, reason: 'bad-bound-miss-shape: boundMissRecent is not an array', items: [] }
  const items = []
  for (const entry of raw.slice(0, MAX_BOUND_MISS_RECENT)) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, reason: 'bad-bound-miss-shape: boundMissRecent contains a non-object entry', items: [] }
    }
    if (typeof entry.caller !== 'string' || typeof entry.audience !== 'string' || !count(entry.count) || typeof entry.lastAt !== 'number' || !Number.isFinite(entry.lastAt)) {
      return { ok: false, reason: 'bad-bound-miss-shape: boundMissRecent entry is not { caller, audience, count, lastAt }', items: [] }
    }
    items.push({
      caller: clip(entry.caller),
      audience: clip(entry.audience),
      count: entry.count,
      lastAt: new Date(entry.lastAt).toISOString(),
      inWindow: entry.lastAt >= windowStartMs,
    })
  }
  return { ok: true, items }
}

function extractOriginClaimSources(raw, windowStartMs) {
  if (raw === undefined) {
    return { ok: false, reason: 'no-sources: no originClaimSources in the state (a build older than per-source metering)', value: null }
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'bad-sources-shape: originClaimSources is not an object', value: null }
  }
  if (isoMs(raw.since) === null || !Array.isArray(raw.sources) || !Array.isArray(raw.uncountable) || !count(raw.dropped)) {
    return { ok: false, reason: 'bad-sources-shape: originClaimSources is not { since, sources[], uncountable[], dropped }', value: null }
  }
  const offending = []
  for (const entry of raw.sources) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, reason: 'bad-sources-shape: originClaimSources.sources contains a non-object row', value: null }
    }
    if (typeof entry.source !== 'string' || typeof entry.team !== 'string' || typeof entry.verified !== 'boolean'
      || !count(entry.bound) || !count(entry.unbound) || !count(entry.noEnvelope) || isoMs(entry.lastAt) === null) {
      return { ok: false, reason: 'bad-sources-shape: an originClaimSources row has invalid fields', value: null }
    }
    const lastUnboundMs = entry.lastUnboundAt === undefined ? null : isoMs(entry.lastUnboundAt)
    if (entry.lastUnboundAt !== undefined && lastUnboundMs === null) {
      return { ok: false, reason: 'bad-sources-shape: an originClaimSources row has invalid lastUnboundAt', value: null }
    }
    const lastNoEnvelopeMs = entry.lastNoEnvelopeAt === undefined ? null : isoMs(entry.lastNoEnvelopeAt)
    if (entry.lastNoEnvelopeAt !== undefined && lastNoEnvelopeMs === null) {
      return { ok: false, reason: 'bad-sources-shape: an originClaimSources row has invalid lastNoEnvelopeAt', value: null }
    }
    if (entry.unbound > 0 || entry.noEnvelope > 0) {
      // Fail closed when a pre-timestamp build reports unbound/noEnvelope without per-form timestamps.
      const unboundInWindow = entry.unbound > 0 && (lastUnboundMs === null || lastUnboundMs >= windowStartMs)
      const noEnvelopeInWindow = entry.noEnvelope > 0 && (lastNoEnvelopeMs === null || lastNoEnvelopeMs >= windowStartMs)
      offending.push({
        source: clip(entry.source),
        team: clip(entry.team),
        verified: entry.verified,
        ...(entry.cli === true ? { cli: true } : {}),
        bound: entry.bound,
        unbound: entry.unbound,
        noEnvelope: entry.noEnvelope,
        lastAt: entry.lastAt,
        ...(entry.lastUnboundAt !== undefined ? { lastUnboundAt: entry.lastUnboundAt } : {}),
        ...(entry.lastNoEnvelopeAt !== undefined ? { lastNoEnvelopeAt: entry.lastNoEnvelopeAt } : {}),
        inWindow: unboundInWindow || noEnvelopeInWindow,
      })
    }
  }
  const uncountable = []
  for (const entry of raw.uncountable) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.source !== 'string' || typeof entry.team !== 'string') {
      return { ok: false, reason: 'bad-sources-shape: originClaimSources.uncountable contains an invalid row', value: null }
    }
    if (entry.noEnvelope !== undefined && !count(entry.noEnvelope)) {
      return { ok: false, reason: 'bad-sources-shape: originClaimSources.uncountable has an invalid noEnvelope count', value: null }
    }
    uncountable.push({
      source: clip(entry.source),
      team: clip(entry.team),
      ...(entry.noEnvelope !== undefined ? { noEnvelope: entry.noEnvelope } : {}),
    })
  }
  return {
    ok: true,
    value: {
      since: raw.since,
      totalSources: raw.sources.length,
      offending,
      uncountable,
      dropped: raw.dropped,
    },
  }
}

function hostWindowNext(row, readOk) {
  if (row.verdict === 'ZERO') return undefined
  if (!readOk) return `Check that ${row.home} is running and your owner delegate has read access (run 'a2a-net user state --home ${row.home}'), then re-run 'a2a-net user window'.`
  if (row.verdict === 'DRAINING') return `Fix or drain the offending/bound-miss traffic on ${row.home} and wait for 7 clean UTC days without restarting, then re-run 'a2a-net user window'.`
  if (row.reasons.some(r => r.startsWith('no-window:') || r.startsWith('no-sources:'))) {
    return `Upgrade ${row.home} to a build that reports originClaimWindow and originClaimSources, then re-run 'a2a-net user window'.`
  }
  if (row.reasons.some(r => r.startsWith('not-read:'))) {
    return `Pair or include ${row.home} with 'a2a-net user pair --home ${row.home}' and re-run 'a2a-net user window --all --expect <file>'.`
  }
  return `Inspect the UNKNOWN reason(s) above on ${row.home} (check host state and persistence) and re-run 'a2a-net user window'.`
}

function fleetWindowNext(verdict) {
  if (verdict === 'READY') return undefined
  if (verdict === 'UNVERIFIED') return 'Pass --expect <host-list-file> listing every host in the fleet and re-run \'a2a-net user window --all --expect <file>\'.'
  return 'Resolve every DRAINING or UNKNOWN host above, then re-run \'a2a-net user window --all --expect <file>\' inside the change window.'
}

/**
 * One node's verdict.
 * @param {Record<string, any>} read the CLI's per-node read: { ok: false, home, code, error } or { ok: true, home, body }
 * @param {number} nowMs the moment of the reading (the 7 days judged are the 7 whole UTC days before it, plus today's live traffic)
 */
export function judgeHost(read, nowMs) {
  const home = normalizeHome(read?.home ?? '')
  const row = { home, verdict: 'UNKNOWN', reasons: [], version: null, readAt: new Date(nowMs).toISOString(), window: null, days: [], totals: null, nonZero: [], sources: null, boundMissRecent: [] }
  const finalize = () => {
    const next = hostWindowNext(row, read?.ok === true)
    if (next !== undefined) row.next = next
    return row
  }
  const unknown = reason => { row.reasons.push(reason); row.verdict = 'UNKNOWN'; return finalize() }
  if (read?.ok !== true) return unknown(`${String(read?.code ?? 'failed')}: ${String(read?.error ?? 'the node did not answer')}`)
  const body = read.body
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return unknown('bad-reply: the state face did not return an object')
  if (typeof body.version === 'string') row.version = body.version.slice(0, 40)

  const windowStartMs = Date.parse(`${utcDay(nowMs - WINDOW_DAYS_REQUIRED * DAY_MS)}T00:00:00Z`)
  const unknownReasons = []
  const drainingReasons = []

  const boundMiss = extractBoundMissRecent(body.boundMissRecent, windowStartMs)
  if (!boundMiss.ok) unknownReasons.push(boundMiss.reason)
  else row.boundMissRecent = boundMiss.items

  const sourcesParsed = extractOriginClaimSources(body.originClaimSources, windowStartMs)
  if (!sourcesParsed.ok) {
    unknownReasons.push(sourcesParsed.reason)
  } else {
    row.sources = sourcesParsed.value
    if (row.sources.uncountable.length > 0) {
      const names = row.sources.uncountable.slice(0, 5).map(u => `${u.source} (${u.team})`).join(', ')
      unknownReasons.push(`uncountable-sources: ${String(row.sources.uncountable.length)} host(s) outside ^[a-z0-9-]+$ cannot produce verifiable envelopes (${names})`)
    }
    if (row.sources.dropped > 0) {
      unknownReasons.push(`dropped-sources: ${String(row.sources.dropped)} request(s) exceeded originClaimSources cap`)
    }
    const activeOffenders = row.sources.offending.filter(s => s.inWindow)
    if (activeOffenders.length > 0) {
      const names = activeOffenders.slice(0, 5).map(s => `${s.source} (unbound=${String(s.unbound)}, noEnvelope=${String(s.noEnvelope)})`).join(', ')
      drainingReasons.push(`offending-sources: ${String(activeOffenders.length)} source(s) sent unbound/noEnvelope in window (${names})`)
    }
  }

  const activeBoundMiss = row.boundMissRecent.filter(m => m.inWindow)
  if (activeBoundMiss.length > 0) {
    const names = activeBoundMiss.slice(0, 5).map(m => `${m.caller} -> ${m.audience} (x${String(m.count)})`).join(', ')
    drainingReasons.push(`bound-miss-recent: ${names}`)
  }

  const w = body.originClaimWindow
  if (w === null || typeof w !== 'object' || Array.isArray(w)) {
    row.reasons.push('no-window: no originClaimWindow in the state (a build older than #727)', ...unknownReasons)
    return finalize()
  }
  if (!count(w.zeroStreakDays) || typeof w.persisted !== 'boolean' || !Array.isArray(w.days) || typeof w.since !== 'string' || !DAY_SHAPE.test(w.since)) {
    row.reasons.push('bad-window-shape: originClaimWindow is not { since, zeroStreakDays, persisted, days[] }', ...unknownReasons)
    return finalize()
  }
  if (w.since > utcDay(nowMs)) {
    row.reasons.push('bad-window-shape: since is in the future', ...unknownReasons)
    return finalize()
  }
  row.window = { since: w.since, zeroStreakDays: w.zeroStreakDays, persisted: w.persisted }
  if (w.persisted !== true) {
    row.reasons.push('not-persisted: a change of the measure is not on disk yet', ...unknownReasons)
    return finalize()
  }
  const buckets = new Map()
  for (const d of w.days) {
    if (d === null || typeof d !== 'object' || typeof d.day !== 'string' || !DAY_SHAPE.test(d.day)) {
      row.reasons.push('bad-window-shape: a day bucket has no valid day', ...unknownReasons)
      return finalize()
    }
    if (buckets.has(d.day)) {
      row.reasons.push(`bad-window-shape: duplicate bucket for ${d.day}`, ...unknownReasons)
      return finalize()
    }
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
  if (!agrees) {
    row.reasons.push(`streak-mismatch: the node says ${String(w.zeroStreakDays)} zero days, its buckets show ${String(own)}${viewCut ? ' (the view is cut at ' + String(WINDOW_VIEW_DAYS) + ' buckets)' : ''}`, ...unknownReasons)
    return finalize()
  }
  // Check today's bucket: a non-zero hit today must block ZERO (even if the 7 previous whole days were clean).
  const today = bucketOf(0)
  if (today !== undefined) {
    if (!countsOk(today)) {
      unknownReasons.push(`bad-bucket: ${today.day} has counts that are not non-negative integers`)
    } else if (COUNTERS.some(c => today[c] > 0)) {
      row.nonZero.push({ day: today.day, ...Object.fromEntries(COUNTERS.map(c => [c, today[c]])), today: true })
    }
  }
  let before = 0
  for (let k = 1; k <= WINDOW_DAYS_REQUIRED; k++) {
    const day = utcDay(nowMs - k * DAY_MS)
    const b = buckets.get(day)
    if (b === undefined) {
      if (day < w.since) before++
      else unknownReasons.push(`missing-bucket: no record for ${day}`)
      continue
    }
    if (b.invalid === true) { unknownReasons.push(`invalid-bucket: ${day} is marked invalid (damaged record or an unclean run)`); continue }
    if (!countsOk(b)) { unknownReasons.push(`bad-bucket: ${day} has counts that are not non-negative integers`); continue }
    const hit = COUNTERS.filter(c => b[c] > 0)
    if (hit.length > 0) row.nonZero.push({ day, ...Object.fromEntries(COUNTERS.map(c => [c, b[c]])) })
  }
  if (unknownReasons.length > 0) {
    row.reasons.push(...unknownReasons)
    return finalize()
  }
  if (before > 0) drainingReasons.push(`measuring since ${w.since}: ${String(WINDOW_DAYS_REQUIRED - before)} of ${String(WINDOW_DAYS_REQUIRED)} whole days so far`)
  if (row.nonZero.length > 0 || drainingReasons.length > 0) {
    row.verdict = 'DRAINING'
    row.reasons.push(...drainingReasons)
    return finalize()
  }
  row.verdict = 'ZERO'
  return finalize()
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
      const missingRow = { home, verdict: 'UNKNOWN', reasons: ['not-read: listed by the owner but not read by this command'], version: null, readAt: null, window: null, days: [], totals: null, nonZero: [], sources: null, boundMissRecent: [] }
      missingRow.next = hostWindowNext(missingRow, true)
      hosts.push(missingRow)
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
  const next = fleetWindowNext(fleet.verdict)
  return { ok: fleet.verdict === 'READY', notice: WINDOW_NOTICE, requiredDays: WINDOW_DAYS_REQUIRED, ...fleet, ...(next !== undefined ? { next } : {}), summary: { hosts: fleet.hosts.length, ...counts } }
}

/** The human lines for a report. */
export function windowLines(report) {
  const lines = [`window evidence  (${WINDOW_NOTICE})`]
  for (const r of report.hosts) {
    const w = r.window === null ? '' : `  zero-days ${String(r.window.zeroStreakDays)}  since ${r.window.since}  persisted ${String(r.window.persisted)}`
    lines.push(`${r.home}  ${r.verdict}${r.version === null ? '' : '  v' + r.version}${w}`)
    for (const reason of r.reasons) lines.push(`    ${reason}`)
    if (r.totals !== null) lines.push(`    last 7 whole days (${String(r.days.length)} buckets read): legacy ${String(r.totals.legacy)}, unbound ${String(r.totals.unbound)}, boundMiss ${String(r.totals.boundMiss)}`)
    for (const d of r.nonZero) lines.push(`    non-zero ${d.day}${d.today === true ? ' (today)' : ''}: legacy ${String(d.legacy)}, unbound ${String(d.unbound)}, boundMiss ${String(d.boundMiss)}`)
    if (r.sources !== null && r.sources !== undefined) {
      const inWin = r.sources.offending.filter(o => o.inWindow).length
      lines.push(`    sources since ${r.sources.since}: ${String(r.sources.totalSources)} source(s), ${String(inWin)} offending in-window (${String(r.sources.offending.length)} total), ${String(r.sources.uncountable.length)} uncountable, ${String(r.sources.dropped)} dropped`)
      for (const o of r.sources.offending) {
        const ts = [o.lastUnboundAt ? `lastUnboundAt=${o.lastUnboundAt}` : null, o.lastNoEnvelopeAt ? `lastNoEnvelopeAt=${o.lastNoEnvelopeAt}` : null].filter(Boolean).join(' ')
        lines.push(`    source ${o.inWindow ? 'offending' : 'historical'} ${o.source} (team=${o.team}): bound=${String(o.bound)}, unbound=${String(o.unbound)}, noEnvelope=${String(o.noEnvelope)}${ts ? ' ' + ts : ''}`)
      }
      for (const u of r.sources.uncountable) {
        lines.push(`    uncountable ${u.source} (team=${u.team}${u.noEnvelope !== undefined ? `, noEnvelope=${String(u.noEnvelope)}` : ''})`)
      }
    }
    if (Array.isArray(r.boundMissRecent)) {
      for (const m of r.boundMissRecent) {
        lines.push(`    boundMissRecent${m.inWindow ? '' : ' (historical)'} ${m.caller} -> ${m.audience} (x${String(m.count)}, lastAt=${m.lastAt})`)
      }
    }
    if (typeof r.next === 'string' && r.next !== '') lines.push(`    next: ${r.next}`)
  }
  for (const home of report.unlisted) lines.push(`${home}  read but not on the owner's list (the list may be incomplete)`)
  const s = report.summary
  lines.push(`fleet ${report.verdict}: ${String(s.ZERO)} ZERO, ${String(s.DRAINING)} DRAINING, ${String(s.UNKNOWN)} UNKNOWN of ${String(s.hosts)} host(s)${report.expected === null ? '; no host list was given, so this cannot prove the whole fleet was read' : ''}`)
  if (typeof report.next === 'string' && report.next !== '') lines.push(`next: ${report.next}`)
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
