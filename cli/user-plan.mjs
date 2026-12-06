/**
 * #903 plan: `a2a user builder plan <planId> [--all]` — a read-only roll-up, per node, of the blueprints that belong to one plan
 * (docs/design/903-sdk-user-builder.md §5: "计划只是相关性，不是权限").
 *
 * A plan id is a label the owner put on requests. It carries no consent and triggers nothing: this reads each node's own
 * inventory and blueprint views (the same ones `inventory` and `show` read) and reports what each node says, node by node.
 * A node that cannot be reached or refuses, and a blueprint that cannot be read, stay as rows of their own; none of them is
 * counted as done and none is dropped. Nothing is written, no consent is carried from one node to another, and the rows hold
 * ids, states, short hashes and verdicts only: no ops, diff text, request text or credentials.
 *
 * Which blueprints belong to a plan is what the node's blueprint view says (the plan of the request thread the blueprint is
 * bound to). A request that has no blueprint yet is not visible here: the node offers no list of threads.
 *
 * The node's inventory lists only its newest 20 blueprints and now also says how many it holds (`staffingTotal`). When the node
 * holds more than it listed, or an older node lists a full 20 and says nothing more, that node's roll-up is marked incomplete (the
 * exit code says so): the older blueprints are not counted, and a plan's blueprint among them would be missing.
 */

/** What a node's inventory view lists: its newest 20 blueprints. An older node does not say how many more it holds. */
export const INVENTORY_VIEW_LIMIT = 20
/** A safety cap on the blueprint views read per node (the inventory view itself gives at most INVENTORY_VIEW_LIMIT). */
export const PLAN_BLUEPRINTS_PER_NODE_MAX = 100
export const PLAN_NOTICE = 'A plan id is a label, not a permission: this lists what each node reports about its own blueprints. It approves nothing and carries no consent between nodes.'

/**
 * @param {{ bases: readonly string[], plan: string, path: string, read: (path: string, base: string) => Promise<Record<string, any>> }} args
 *   `read` is the CLI's per-node read: it never throws and answers { ok: true, ... } or { ok: false, home, code, error }.
 */
export async function collectPlan({ bases, plan, path, read }) {
  const wanted = typeof plan === 'string' ? plan.trim() : ''
  if (wanted === '') throw new Error('plan id is required')
  const nodes = []
  for (const base of bases) {
    const inventory = await read(`${path}?view=inventory`, base)
    if (inventory.ok !== true) { nodes.push({ home: base, ok: false, code: String(inventory.code ?? 'failed'), error: String(inventory.error ?? 'the node did not answer') }); continue }
    const listed = Array.isArray(inventory.staffing) ? inventory.staffing.filter(e => typeof e?.id === 'string') : []
    const scanned = listed.slice(0, PLAN_BLUEPRINTS_PER_NODE_MAX)
    const held = Number.isSafeInteger(inventory.staffingTotal) && inventory.staffingTotal >= 0 ? inventory.staffingTotal : null
    const viewCut = held !== null ? held > listed.length : listed.length >= INVENTORY_VIEW_LIMIT
    const blueprints = []
    const unreadable = []
    for (const entry of scanned) {
      const view = await read(`${path}?view=blueprint&id=${encodeURIComponent(entry.id)}`, base)
      if (view.ok !== true) { unreadable.push({ id: entry.id, code: String(view.code ?? 'failed'), error: String(view.error ?? 'the node did not answer') }); continue }
      const bp = view.blueprint ?? {}
      if (bp.plan !== wanted) continue
      blueprints.push({
        id: String(bp.id ?? entry.id),
        state: String(bp.state ?? entry.state ?? '?'),
        sha256: typeof bp.sha256 === 'string' ? bp.sha256.slice(0, 12) : '',
        summary: typeof bp.summary === 'string' ? bp.summary.slice(0, 120) : '',
        at: typeof bp.at === 'string' ? bp.at : '',
        review: bp.review === null || bp.review === undefined ? null : { verdict: String(bp.review.verdict ?? '?'), stale: bp.reviewStale === true },
        valid: bp.validity?.valid !== false,
        thread: typeof bp.threadId === 'string' ? bp.threadId : null,
      })
    }
    nodes.push({ home: base, ok: true, scanned: scanned.length, held, truncated: viewCut || listed.length > scanned.length, blueprints, unreadable })
  }
  const answered = nodes.filter(n => n.ok)
  const complete = nodes.length > 0 && answered.length === nodes.length && answered.every(n => n.unreadable.length === 0 && !n.truncated)
  const byState = {}
  for (const n of answered) for (const b of n.blueprints) byState[b.state] = (byState[b.state] ?? 0) + 1
  return { ok: complete, plan: wanted, notice: PLAN_NOTICE, nodes, summary: { nodes: nodes.length, answered: answered.length, failed: nodes.length - answered.length, blueprints: answered.reduce((n, x) => n + x.blueprints.length, 0), byState } }
}

/** The human lines for a report. */
export function planLines(report) {
  const lines = [`plan ${report.plan}  (${PLAN_NOTICE})`]
  for (const n of report.nodes) {
    if (!n.ok) { lines.push(`${n.home}  FAILED ${n.code}: ${n.error}`); continue }
    lines.push(`== ${n.home}  ${String(n.blueprints.length)} in this plan, ${String(n.scanned)} blueprints read${n.truncated ? ' (INCOMPLETE: the node lists only its newest blueprints' + (n.held !== null ? ', ' + String(n.scanned) + ' of ' + String(n.held) : ' and may hold more') + '; older ones are not counted)' : ''}`)
    for (const b of n.blueprints) lines.push(`  ${b.id}  ${b.state}  sha256 ${b.sha256}  ${b.review === null ? 'not reviewed' : 'review ' + b.review.verdict + (b.review.stale ? ' (STALE)' : '')}${b.valid ? '' : '  INVALID'}${b.thread !== null ? '  thread ' + b.thread : ''}${b.summary !== '' ? '  ' + b.summary : ''}`)
    for (const u of n.unreadable) lines.push(`  ${u.id}  UNREADABLE ${u.code}: ${u.error}`)
  }
  const states = Object.entries(report.summary.byState).map(([k, v]) => `${k} ${String(v)}`).join(', ')
  lines.push(`${String(report.summary.blueprints)} blueprints on ${String(report.summary.answered)}/${String(report.summary.nodes)} nodes${states !== '' ? ' (' + states + ')' : ''}${report.ok ? '' : '; incomplete: a node, a blueprint or the older blueprints a node did not list are missing from this count'}`)
  return lines
}
