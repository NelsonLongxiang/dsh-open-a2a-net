/** What `SuperagentHost.state()` can be asked to leave out (#1088); a leaf module, so the route can use it without the host. */

/** The top-level sections `SuperagentHost.state()` returns, in its order; `state({ only })` names these (#1088). `storeMeter` (#1164) and `originClaim` (#64) are returned only when named. */
export const STATE_SECTIONS = [
  'health', 'ygl', 'settings', 'canvasProblem', 'servesProblem', 'canvases', 'policyVersion', 'ruleChanges', 'a2a', 'refusals',
  'credentialAudit', 'mcp', 'memberTools', 'settingsHistory', 'casts', 'modelResults', 'pullRequestProblem', 'githubIssuesProblem',
  'replyRetries', 'deliverables', 'deliverablesReady', 'deliverableConflicts', 'reviews', 'outbound', 'executor', 'serves', 'error',
  'storeMeter', 'originClaim', 'originClaimUnboundWindow', 'hostPackage', 'sessionLogs', 'orphanSubprocess', 'threads', 'tickets',
] as const
/** `summaryMax` accepts whole numbers in this range. */
export const STATE_SUMMARY_MAX = { min: 20, max: 20_000 } as const
/**
 * What `SuperagentHost.state()` is asked for (#1088); no field means as before. `only`: just these sections, and the rest are not
 * built (`error`, set when the team history cannot be read, is returned whatever is named). `openOnly`: tickets that have not ended, and the threads somebody still waits on or those tickets follow.
 * `summaryMax`: each report's summary cut to this many characters, marked `summaryTruncated`.
 * `summary`: compact ticket summaries (omits bulky `mandate`, `inputs`, and full `assignments` history; keeps operational fields, counts, and `latestAssignment`).
 */
export interface StateQuery { only?: readonly string[]; openOnly?: boolean; summaryMax?: number; summary?: boolean }

/** The `only`, `open`, `summaryMax` and `summary` parameters of `GET /__dsh_a2a/superagent` as a `StateQuery`, or why they are refused (#1088). */
export function parseStateQuery(params: URLSearchParams): StateQuery | { error: string } {
  const query: StateQuery = {}
  if (params.has('only')) {
    const names = params.getAll('only').flatMap(value => value.split(',')).map(name => name.trim()).filter(name => name !== '')
    const unknown = names.filter(name => !(STATE_SECTIONS as readonly string[]).includes(name))
    if (names.length === 0) return { error: 'only: name at least one section' }
    if (unknown.length > 0) return { error: `only: unknown section ${unknown.join(', ')}` }
    query.only = [...new Set(names)]
  }
  const open = params.get('open')
  if (open !== null) {
    if (open === '1' || open === 'true') query.openOnly = true
    else if (open !== '0' && open !== 'false') return { error: 'open: use 1 or 0' }
  }
  const max = params.get('summaryMax')
  if (max !== null) {
    const value = /^\d+$/.test(max) ? Number(max) : Number.NaN
    if (!(value >= STATE_SUMMARY_MAX.min && value <= STATE_SUMMARY_MAX.max)) return { error: `summaryMax: a whole number from ${STATE_SUMMARY_MAX.min} to ${STATE_SUMMARY_MAX.max}` }
    query.summaryMax = value
  }
  const summary = params.get('summary')
  if (summary !== null) {
    if (summary === '1' || summary === 'true') query.summary = true
    else if (summary !== '0' && summary !== 'false') return { error: 'summary: use 1 or 0' }
  }
  return query
}
