/**
 * #903 plan: `a2a user builder plan <planId> [--all]` — a read-only roll-up, per node, of the blueprints and request threads
 * that belong to one plan (docs/design/903-sdk-user-builder.md §5: "计划只是相关性，不是权限").
 *
 * A plan id is a label the owner put on requests. It carries no consent and triggers nothing:
 * - On hosts that serve `GET ?view=plan&id=<planId>` (#903 Slice 5), one read returns every blueprint and request thread
 *   bound to that plan without the 20-item inventory cap, including threads whose builder has not drafted a blueprint yet.
 * - On older hosts that refuse `view=plan` with `code: 'view'`, this transparently falls back to reading `view=inventory`
 *   followed by `view=blueprint&id=<id>`, preserving the truncation warning (`truncated: true`, exit code 1) when the host
 *   holds more than its 20-item inventory window. Auth, scope, network, and server errors never fall back.
 *
 * Nothing is written, no consent is carried from one node to another, and every row holds whitelisted summary fields only:
 * no ops, diff text, request bodies, or credentials.
 */

/** What an older node's inventory view lists: its newest 20 blueprints. */
export const INVENTORY_VIEW_LIMIT = 20
/** Safety cap on blueprint views read per node during legacy inventory fallback. */
export const PLAN_BLUEPRINTS_PER_NODE_MAX = 100
export const PLAN_NOTICE = 'A plan id is a label, not a permission: this lists what each node reports about its own blueprints. It approves nothing and carries no consent between nodes.'

function sanitizeBlueprint(bp, fallbackId, fallbackState) {
  const review = bp.review !== null && typeof bp.review === 'object'
    ? { verdict: String(bp.review.verdict ?? '?'), stale: bp.review.stale === true || bp.reviewStale === true }
    : null
  const card = bp.card !== null && typeof bp.card === 'object' && typeof bp.card.card === 'string'
    ? { card: bp.card.card, state: String(bp.card.state ?? '?') }
    : undefined
  return {
    id: String(bp.id ?? fallbackId ?? ''),
    state: String(bp.state ?? fallbackState ?? '?'),
    sha256: typeof bp.sha256 === 'string' ? bp.sha256.slice(0, 12) : '',
    summary: typeof bp.summary === 'string' ? bp.summary.slice(0, 120) : '',
    at: typeof bp.at === 'string' ? bp.at : '',
    review,
    valid: typeof bp.valid === 'boolean' ? bp.valid : bp.validity?.valid !== false,
    thread: typeof bp.thread === 'string' ? bp.thread : (typeof bp.threadId === 'string' ? bp.threadId : null),
    ...(card !== undefined ? { card } : {}),
  }
}

function sanitizeThread(thread) {
  const blueprints = Array.isArray(thread.blueprints) ? thread.blueprints.filter(id => typeof id === 'string') : []
  return {
    id: String(thread.id ?? ''),
    builder: String(thread.builder ?? ''),
    scene: typeof thread.scene === 'string' ? thread.scene.slice(0, 120) : '',
    createdAt: typeof thread.createdAt === 'string' ? thread.createdAt : '',
    updatedAt: typeof thread.updatedAt === 'string' ? thread.updatedAt : '',
    turns: Number.isSafeInteger(thread.turns) && thread.turns >= 0 ? thread.turns : 0,
    blueprints,
    awaitingDraft: typeof thread.awaitingDraft === 'boolean' ? thread.awaitingDraft : blueprints.length === 0,
  }
}

function planReadNext(res, base) {
  if (typeof res?.next === 'string' && res.next.trim() !== '') return res.next.trim()
  return `Check that ${base} is running and your owner delegate has access (run 'a2a-net user state --home ${base}'), then re-run.`
}

async function collectNodeLegacy(base, wanted, path, read) {
  const inventory = await read(`${path}?view=inventory`, base)
  if (inventory.ok !== true) {
    return { home: base, ok: false, code: String(inventory.code ?? 'failed'), error: String(inventory.error ?? 'the node did not answer'), next: planReadNext(inventory, base) }
  }
  const listed = Array.isArray(inventory.staffing) ? inventory.staffing.filter(e => typeof e?.id === 'string') : []
  const scanned = listed.slice(0, PLAN_BLUEPRINTS_PER_NODE_MAX)
  const held = Number.isSafeInteger(inventory.staffingTotal) && inventory.staffingTotal >= 0 ? inventory.staffingTotal : null
  const viewCut = held !== null ? held > listed.length : listed.length >= INVENTORY_VIEW_LIMIT
  const blueprints = []
  const unreadable = []
  for (const entry of scanned) {
    const view = await read(`${path}?view=blueprint&id=${encodeURIComponent(entry.id)}`, base)
    if (view.ok !== true) {
      unreadable.push({ id: entry.id, code: String(view.code ?? 'failed'), error: String(view.error ?? 'the node did not answer'), next: planReadNext(view, base) })
      continue
    }
    const bp = view.blueprint ?? {}
    if (bp.plan !== wanted) continue
    blueprints.push(sanitizeBlueprint(bp, entry.id, entry.state))
  }
  return {
    home: base,
    ok: true,
    source: 'inventory-fallback',
    scanned: scanned.length,
    held,
    truncated: viewCut || listed.length > scanned.length,
    blueprints,
    threads: [],
    unreadable,
  }
}

/**
 * @param {{ bases: readonly string[], plan: string, path: string, read: (path: string, base: string) => Promise<Record<string, any>> }} args
 *   `read` is the CLI's per-node read: it never throws and answers { ok: true, ... } or { ok: false, home, code, error }.
 */
export async function collectPlan({ bases, plan, path, read }) {
  const wanted = typeof plan === 'string' ? plan.trim() : ''
  if (wanted === '') throw new Error('plan id is required')
  const nodes = []
  for (const base of bases) {
    const direct = await read(`${path}?view=plan&id=${encodeURIComponent(wanted)}`, base)
    if (direct.ok === true && direct.plan !== null && typeof direct.plan === 'object') {
      const rawBps = Array.isArray(direct.plan.blueprints) ? direct.plan.blueprints.filter(b => b !== null && typeof b === 'object') : []
      const rawThreads = Array.isArray(direct.plan.threads) ? direct.plan.threads.filter(t => t !== null && typeof t === 'object') : []
      const blueprints = rawBps.map(b => sanitizeBlueprint(b))
      const threads = rawThreads.map(sanitizeThread)
      const held = Number.isSafeInteger(direct.plan.totalEntries) && direct.plan.totalEntries >= 0 ? direct.plan.totalEntries : blueprints.length
      nodes.push({
        home: base,
        ok: true,
        source: 'plan-view',
        scanned: held,
        held,
        truncated: false,
        blueprints,
        threads,
        unreadable: [],
      })
      continue
    }
    if (direct.ok !== true && direct.code === 'view') {
      nodes.push(await collectNodeLegacy(base, wanted, path, read))
      continue
    }
    nodes.push({ home: base, ok: false, code: String(direct.code ?? 'failed'), error: String(direct.error ?? 'the node did not answer'), next: planReadNext(direct, base) })
  }
  const answered = nodes.filter(n => n.ok)
  const complete = nodes.length > 0 && answered.length === nodes.length && answered.every(n => n.unreadable.length === 0 && !n.truncated)
  const byState = {}
  for (const n of answered) for (const b of n.blueprints) byState[b.state] = (byState[b.state] ?? 0) + 1
  const totalThreads = answered.reduce((n, x) => n + x.threads.length, 0)
  const awaitingDraft = answered.reduce((n, x) => n + x.threads.filter(t => t.awaitingDraft).length, 0)
  return {
    ok: complete,
    plan: wanted,
    notice: PLAN_NOTICE,
    nodes,
    summary: {
      nodes: nodes.length,
      answered: answered.length,
      failed: nodes.length - answered.length,
      blueprints: answered.reduce((n, x) => n + x.blueprints.length, 0),
      threads: totalThreads,
      awaitingDraft,
      byState,
    },
  }
}

/** The human lines for a report. */
export function planLines(report) {
  const lines = [`plan ${report.plan}  (${PLAN_NOTICE})`]
  for (const n of report.nodes) {
    if (!n.ok) { lines.push(`${n.home}  FAILED ${n.code}: ${n.error}${typeof n.next === 'string' && n.next !== '' ? `  next: ${n.next}` : ''}`); continue }
    const pendingThreads = (n.threads ?? []).filter(t => t.awaitingDraft)
    const pendingLabel = pendingThreads.length > 0 ? `, ${String(pendingThreads.length)} awaiting draft` : ''
    lines.push(`== ${n.home}  ${String(n.blueprints.length)} in this plan${pendingLabel}, ${String(n.scanned)} blueprints read${n.truncated ? ' (INCOMPLETE: the node lists only its newest blueprints' + (n.held !== null ? ', ' + String(n.scanned) + ' of ' + String(n.held) : ' and may hold more') + '; older ones are not counted)' : ''}`)
    for (const b of n.blueprints) lines.push(`  ${b.id}  ${b.state}  sha256 ${b.sha256}  ${b.review === null ? 'not reviewed' : 'review ' + b.review.verdict + (b.review.stale ? ' (STALE)' : '')}${b.valid ? '' : '  INVALID'}${b.card !== undefined ? '  card ' + b.card.card + ' (' + b.card.state + ')' : ''}${b.thread !== null ? '  thread ' + b.thread : ''}${b.summary !== '' ? '  ' + b.summary : ''}`)
    for (const t of pendingThreads) lines.push(`  thread ${t.id}  awaiting-draft  builder ${t.builder}${t.scene !== '' ? '  ' + t.scene : ''}`)
    for (const u of n.unreadable) lines.push(`  ${u.id}  UNREADABLE ${u.code}: ${u.error}${typeof u.next === 'string' && u.next !== '' ? `  next: ${u.next}` : ''}`)
  }
  const states = Object.entries(report.summary.byState).map(([k, v]) => `${k} ${String(v)}`).join(', ')
  const awaitingSummary = (report.summary.awaitingDraft ?? 0) > 0 ? `, ${String(report.summary.awaitingDraft)} threads awaiting draft` : ''
  lines.push(`${String(report.summary.blueprints)} blueprints on ${String(report.summary.answered)}/${String(report.summary.nodes)} nodes${states !== '' ? ' (' + states + ')' : ''}${awaitingSummary}${report.ok ? '' : '; incomplete: a node, a blueprint or the older blueprints a node did not list are missing from this count'}`)
  return lines
}
