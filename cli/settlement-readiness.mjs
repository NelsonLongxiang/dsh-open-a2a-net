// #125: how far this one host is from `settlementAuth: enforce`, read from one /__dsh_a2a/state snapshot. Read-only: it
// computes and prints; it changes no mode, default or ledger row.
//
// One reading can show that a condition is NOT met. It cannot show that the multi-day conditions are met: the state face
// keeps a bounded archive (64 rows) and refusal ring (64 entries), and says nothing of how long the host has been up. So
// there is no "ready" verdict — only `blocked`, `unproven`, or `switched` (already enforcing).

const DAY_MS = 24 * 60 * 60_000
export const REFUSAL_WINDOW_MS = 7 * DAY_MS
export const LEGACY_WINDOW_MS = DAY_MS
/** The first release carrying all of the guards the switch depends on (#251, #274, #277, #278). */
export const GUARDS_SINCE = '0.6.38'

const parts = value => { const m = /^(\d+)\.(\d+)\.(\d+)/.exec(typeof value === 'string' ? value : ''); return m === null ? undefined : m.slice(1).map(Number) }
const older = (a, b) => { for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] < b[i]; return false }
const named = ids => ids.slice(0, 5).map(String).join(', ') + (ids.length > 5 ? `, and ${String(ids.length - 5)} more` : '')
const item = (id, name, status, detail) => ({ id, name, status, detail })

function buildItem(version) {
  const running = parts(version)
  if (running === undefined) return item('C2', 'loaded build', 'UNKNOWN', 'the host reports no version')
  if (older(running, parts(GUARDS_SINCE))) return item('C2', 'loaded build', 'FAIL', `the host reports ${version}, older than ${GUARDS_SINCE}: it lacks the guards the switch depends on`)
  return item('C2', 'loaded build', 'UNKNOWN', `the host reports ${version}; which build is loaded and since when needs the deployment receipt`)
}

function blockersItem(settlement) {
  const refused = settlement?.enforceRefused
  const blockers = settlement?.enforceBlockers
  if (refused !== undefined && refused !== null) {
    const now = Array.isArray(blockers) && blockers.length > 0 ? `still blocked by ${named(blockers)}` : 'no blocker is left, but the check runs at boot only: the host needs a restart'
    return item('C5', 'enforce blockers', 'FAIL', `enforce is configured and was refused at boot; ${now}`)
  }
  if (!Array.isArray(blockers)) return item('C5', 'enforce blockers', 'UNKNOWN', 'the host does not report enforceBlockers')
  if (blockers.length > 0) return item('C5', 'enforce blockers', 'FAIL', `${String(blockers.length)} forwarded canvas debt(s) lack receiver facts: ${named(blockers)}`)
  return item('C5', 'enforce blockers', 'PASS', 'none')
}

function modeItem(mode) {
  if (mode === 'observe') return item('mode', 'judging', 'PASS', 'observe: what enforce would refuse is being recorded')
  if (mode === 'enforce') return item('mode', 'judging', 'PASS', 'enforce is in effect')
  if (mode === 'off') return item('mode', 'judging', 'FAIL', 'off: nothing is judged, so the zero counts below show nothing')
  return item('mode', 'judging', 'UNKNOWN', 'the host does not report a settlement mode')
}

/** Archive rows of one chain role that settled inside the window. */
const settledAs = (archived, role, since) => archived.filter(row => row?.settledBy?.chain_role === role && typeof row.resolvedAt === 'number' && row.resolvedAt > since)

function offChainItem(state, mode, now) {
  const refusals = state.settlement?.refusals
  const archived = state.archived
  if (!Array.isArray(refusals) || !Array.isArray(archived)) return item('C3', 'off-chain, 7 days', 'UNKNOWN', 'the host does not report both the refusal ring and the archive')
  const since = now - REFUSAL_WINDOW_MS
  const observed = refusals.filter(r => r?.enforced === false && typeof r.at === 'number' && r.at > since)
  const settled = settledAs(archived, 'off-chain', since)
  if (observed.length > 0 || settled.length > 0) {
    const ids = [...new Set([...observed, ...settled].map(r => r.taskId))]
    return item('C3', 'off-chain, 7 days', 'FAIL', `${String(observed.length)} would-be refusal(s) and ${String(settled.length)} off-chain settlement(s) in the last 7 days: ${named(ids)}`)
  }
  if (mode === 'enforce') return item('C3', 'off-chain, 7 days', 'UNKNOWN', 'none seen, and under enforce these stay empty: they no longer show anything')
  return item('C3', 'off-chain, 7 days', 'UNKNOWN', 'none seen in what the host still holds; the 7-day run of the team verifier is what proves it')
}

function legacyItem(state, now) {
  if (!Array.isArray(state.archived)) return item('C4', 'legacy, 24 hours', 'UNKNOWN', 'the host does not report the archive')
  const settled = settledAs(state.archived, 'legacy', now - LEGACY_WINDOW_MS)
  if (settled.length > 0) return item('C4', 'legacy, 24 hours', 'FAIL', `${String(settled.length)} legacy settlement(s) in the last 24 hours: ${named(settled.map(r => r.taskId))}`)
  return item('C4', 'legacy, 24 hours', 'UNKNOWN', "none seen in what the host still holds; the team verifier's latest run is what proves it")
}

/**
 * @param {Record<string, any>} state the host's /__dsh_a2a/state body
 * @param {number} now epoch milliseconds
 */
export function settlementReadiness(state, now) {
  const settlement = state?.settlement
  const mode = typeof settlement?.mode === 'string' ? settlement.mode : undefined
  const items = [buildItem(state?.version), modeItem(mode), blockersItem(settlement), offChainItem(state ?? {}, mode, now), legacyItem(state ?? {}, now)]
  const switched = mode === 'enforce' && (settlement.enforceRefused === undefined || settlement.enforceRefused === null)
  const verdict = switched ? 'switched' : items.some(row => row.status === 'FAIL') ? 'blocked' : 'unproven'
  return {
    verdict,
    ...(typeof state?.version === 'string' ? { version: state.version } : {}),
    ...(mode === undefined ? {} : { mode }),
    ...(switched && Array.isArray(settlement.refusals) ? { enforcedRefusals7d: settlement.refusals.filter(r => r?.enforced === true && typeof r.at === 'number' && r.at > now - REFUSAL_WINDOW_MS).length } : {}),
    items,
  }
}

const VERDICT_TEXT = {
  blocked: 'blocked — at least one condition is not met',
  unproven: 'unproven — nothing here says no, and one reading cannot say yes',
  switched: 'switched — this host already enforces; watch refusals and rows that stay owed',
}

/** The text form of {@link settlementReadiness}. */
export function readinessLines(report, host) {
  return [
    `enforce readiness: ${VERDICT_TEXT[report.verdict]}`,
    `host ${host}  version=${report.version ?? '?'}  mode=${report.mode ?? '?'}`,
    ...report.items.map(row => `  ${row.status.padEnd(8)} ${row.id.padEnd(5)} ${row.name.padEnd(18)} ${row.detail}`),
    ...(report.enforcedRefusals7d === undefined ? [] : [`refused under enforce, last 7 days: ${String(report.enforcedRefusals7d)} entr(ies) in the ring`]),
    'This reads one host: run it on each. The fleet list (C2), the verifier runs (C3, C4), the review of the switching change (C6) and the docs (C7) are not read here.',
  ]
}
