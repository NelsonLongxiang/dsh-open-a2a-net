/**
 * #967: the `consent` lines of `a2a-net status`, from the host's `ownerConsentWaiting` (src/superagent/host/consent-waiting.ts).
 * A host that does not send it (older, or with structured consent off) gets no line. Nothing here can confirm anything.
 */

/** One host-supplied value on one terminal line: no control characters, cut. */
const word = value => String(value ?? '?').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '?').slice(0, 120)

export function waited(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '?'
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return '<1m'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  return hours < 24 ? `${hours}h ${minutes % 60}m` : `${Math.floor(hours / 24)}d ${hours % 24}h`
}

/**
 * @param {Record<string, any>} state the host's `/__dsh_a2a/state`
 * @param {string} home the address this CLI dialled, used when the host names none
 * @returns {string[]}
 */
export function consentWaitingLines(state, home) {
  const report = state?.ownerConsentWaiting
  if (report === null || typeof report !== 'object' || !Number.isSafeInteger(report.count) || report.count < 0) return []
  const items = (Array.isArray(report.items) ? report.items : []).filter(item => item !== null && typeof item === 'object')
  const out = [`consent     ${report.count} waiting for the owner's click${items.length > 0 ? `, oldest ${waited(items[0].waitingMs)}` : ''}`]
  if (report.recordsUnreadable === true) out.push('  !!!       saved consent records are unreadable: this lists only what was proposed since the host started')
  for (const item of items) out.push(`  waiting   ${word(item.kind)} ${word(item.proposalId)}  session ${word(item.session)}  ${waited(item.waitingMs)}`)
  if (report.count > items.length) out.push(`  waiting   … ${report.count - items.length} more`)
  if (report.count > 0) out.push(`  click     ${word(state.ownerHost || home)} — ${word(report.where)}`)
  return out
}
