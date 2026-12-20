/** Team-local delivery ledger. Ticket and upstream report schemas stay unchanged. */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { consumeScoreProof, type DeliverableDisposition } from './owner-proof.ts'

export interface DeliverableInput { result: string; to: string }
export interface DeliverableRow {
  deliverableId: string; ticketIds: string[]; team: string | null; memberSession: string; seatId: string | null
  window: { start: string; end: string }; at: string; result: string; to: string
  /** Lifecycle window is not a single member's token attribution interval. */
  windowScope?: 'delivery-lifecycle'
  memberWindow?: { start: string; end: string } | null
  metadata?: { team: 'canvas-address' | 'unknown'; seat: 'stable-seat' | 'unknown'; memberWindow: 'assignment' | 'unsupported'; lifecycleWindow?: 'root-assignment' | 'ticket-created-at' }
  ownerScore?: number; disposition?: DeliverableDisposition; ownerReason?: string; feedback?: string; rework: number; scoredAt?: string; scoredBy?: string; skippedAt?: string; skippedBy?: string
}
export interface ReadyDelivery {
  deliverableId: string; ticketIds: string[]; team: string | null; memberSession: string; seatId: string | null
  start: string; at: string; assignmentId: string; reportingTicket: string
  memberStart?: string | null
  lifecycleSource?: 'root-assignment' | 'ticket-created-at'
  input: DeliverableInput; reworkEvents: string[]
}
export interface PendingDelivery extends ReadyDelivery { intentId: string }
type Pending = PendingDelivery
/** A router submission is not an executor report or a member attribution contract. */
export interface DeliveryIntegration {
  intentId: string; root: string; children: string[]; declarations: PendingDelivery[]
  by: string; at: string; input: DeliverableInput; text: string; splitVersion: string
  /** The group has left the pending declarations: into the root's row, or, for parts of several members, into this record until R5 (#1550). */
  projected?: true
}
interface Declaration { reportingTicket: string; memberSession: string; result: string; to: string }
interface KeptRow { row: DeliverableRow; events: string[]; declaration?: Declaration }
interface Store { version: 1; rows: DeliverableRow[]; events: Record<string, string[]>; declarations?: Record<string, Declaration>; pending: Pending[]; integrations?: DeliveryIntegration[]; published?: string[] }
/**
 * `published`: the roots of projected integrations the host checked and saw delivered while the root was in the team state
 * (#1510 item 3). The witness is a note on the root, so nothing can check it again once retention archives the root.
 */
interface Memory { entries: KeptRow[]; pending: Pending[]; integrations: DeliveryIntegration[]; published: string[] }
/** At most this many final-delivery declarations wait in the ledger; `prepare` refuses the next one. */
export const PENDING_DELIVERY_LIMIT = 100
/** #1542: `prepare` refuses a declaration past PENDING_DELIVERY_LIMIT with this, so a full ledger is told from a broken one. */
export class DeliveryLedgerFull extends Error {}
/**
 * #1542: the same declaration from the same reporting ticket, as a split part that follows a pull request makes each time it
 * reports ready again after a review. The later copy stands for the earlier ones.
 */
const sameDeclaration = (a: Pending, b: Pending): boolean => a.deliverableId === b.deliverableId && a.reportingTicket === b.reportingTicket
  && a.memberSession === b.memberSession && a.input.result === b.input.result && a.input.to === b.input.to
const text = (x: unknown, limit: number): x is string => typeof x === 'string' && x.trim() !== '' && x.length <= limit
const time = (x: unknown): x is string => typeof x === 'string' && Number.isFinite(Date.parse(x))
export function parseDeliverable(value: unknown): DeliverableInput | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const x = value as Record<string, unknown>
  return text(x.result, 500) && text(x.to, 200) ? { result: x.result.trim(), to: x.to.trim() } : undefined
}
function validRow(r: DeliverableRow): boolean {
  if (r === null || typeof r !== 'object') return false
  const scored = r.ownerScore !== undefined
  const skipped = r.disposition === 'skip'
  return text(r.deliverableId, 200) && Array.isArray(r.ticketIds)
    && r.ticketIds.includes(r.deliverableId) && r.ticketIds.every(x => text(x, 200))
    && (r.team === null || text(r.team, 500)) && text(r.memberSession, 500) && (r.seatId === null || text(r.seatId, 500))
    && (r.windowScope === undefined || r.windowScope === 'delivery-lifecycle')
    && (r.metadata === undefined || r.metadata !== null && ['canvas-address', 'unknown'].includes(r.metadata.team) && ['stable-seat', 'unknown'].includes(r.metadata.seat) && ['assignment', 'unsupported'].includes(r.metadata.memberWindow))
    && (r.memberWindow === undefined || r.memberWindow === null || time(r.memberWindow.start) && time(r.memberWindow.end) && Date.parse(r.memberWindow.start) <= Date.parse(r.memberWindow.end))
    && r.window !== null && typeof r.window === 'object' && time(r.window.start) && time(r.window.end)
    && Date.parse(r.window.start) <= Date.parse(r.window.end) && time(r.at) && parseDeliverable(r) !== undefined
    && Number.isInteger(r.rework) && r.rework >= 0
    && (r.disposition === undefined || r.disposition === 'skip')
    && (!scored || !skipped)
    && (!scored || Number.isInteger(r.ownerScore) && r.ownerScore! >= 1 && r.ownerScore! <= 5)
    && (skipped ? text(r.ownerReason, 2000) : r.ownerReason === undefined || typeof r.ownerReason === 'string' && r.ownerReason.length <= 2000)
    && (r.feedback === undefined || typeof r.feedback === 'string' && r.feedback.length <= 2000)
    && (scored ? time(r.scoredAt) && text(r.scoredBy, 500) : r.scoredAt === undefined && r.scoredBy === undefined)
    && (skipped ? time(r.skippedAt) && text(r.skippedBy, 500) : r.skippedAt === undefined && r.skippedBy === undefined)
}
function clearSkipDisposition(row: DeliverableRow): Omit<DeliverableRow, 'disposition' | 'ownerReason' | 'feedback' | 'scoredAt' | 'scoredBy' | 'skippedAt' | 'skippedBy'> {
  const { disposition: _d, ownerReason: _r, feedback: _f, scoredAt: _sa, scoredBy: _sb, skippedAt: _ka, skippedBy: _kb, ...rest } = row
  return rest
}
/** A host without 'skip' that scores a skipped row (after a rollback) writes its score beside the old skip fields. The
 *  later score stands; any other mix of the two stays invalid. */
function settleLaterScore(row: DeliverableRow): DeliverableRow {
  if (row?.disposition !== 'skip' || row.ownerScore === undefined || !time(row.scoredAt) || !time(row.skippedAt) || !text(row.skippedBy, 500)
    || Date.parse(row.scoredAt!) < Date.parse(row.skippedAt!)) return row
  const { disposition: _d, skippedAt: _a, skippedBy: _b, ...scored } = row
  return scored
}
function validReady(p: ReadyDelivery): boolean {
  return p !== null && typeof p === 'object' && validRow({ ...p, window: { start: p.start, end: p.at }, ...p.input, rework: 0 })
    && text(p.assignmentId, 200) && text(p.reportingTicket, 200) && (p.memberStart === undefined || p.memberStart === null || time(p.memberStart) && Date.parse(p.memberStart) <= Date.parse(p.at))
    && Array.isArray(p.reworkEvents) && p.reworkEvents.every(x => text(x, 500))
}
function validIntegration(i: DeliveryIntegration): boolean {
  return i !== null && typeof i === 'object' && text(i.intentId, 100) && text(i.root, 200) && text(i.by, 500) && time(i.at)
    && /^[a-f0-9]{64}$/.test(i.splitVersion)
    && typeof i.text === 'string' && i.text.trim() !== '' && i.text.length <= 12000 && parseDeliverable(i.input) !== undefined
    && Array.isArray(i.children) && i.children.length >= 2 && i.children.every(c => text(c, 200)) && new Set(i.children).size === i.children.length
    && Array.isArray(i.declarations) && i.declarations.length > 0 && i.declarations.every(p => validReady(p) && text(p.intentId, 100) && p.deliverableId === i.root)
    && (i.projected === undefined || i.projected === true)
}
export class DeliverableBook {
  private data: Memory = { entries: [], pending: [], integrations: [], published: [] }
  private readable = true
  private readonly blockedIntegrations = new Set<string>()
  private readonly unpublishedIntegrations = new Set<string>()
  constructor(private readonly path: string, private readonly now = () => new Date().toISOString(), private readonly scope = 'primary') {
    if (!existsSync(path)) return
    try {
      const x = JSON.parse(readFileSync(path, 'utf8')) as Store
      if (Array.isArray(x?.rows)) x.rows = x.rows.map(settleLaterScore)
      if (x?.version !== 1 || !Array.isArray(x.rows) || !Array.isArray(x.pending) || !x.events || typeof x.events !== 'object' || Array.isArray(x.events)
        || x.rows.some(row => !validRow(row) || !Array.isArray(x.events[row.deliverableId]) || !x.events[row.deliverableId]!.every(e => text(e, 500)))
        || x.pending.some(p => !p || !validReady(p) || !text(p.intentId, 100))
        || (x.declarations !== undefined && (x.declarations === null || typeof x.declarations !== 'object' || Array.isArray(x.declarations) || Object.values(x.declarations).some(d => !d || !text(d.reportingTicket, 200) || !text(d.memberSession, 500) || parseDeliverable(d) === undefined)))
        || (x.integrations !== undefined && (!Array.isArray(x.integrations) || x.integrations.some(i => !validIntegration(i))))
        || new Set((x.integrations ?? []).map(i => i.root)).size !== (x.integrations ?? []).length
        || (x.published !== undefined && (!Array.isArray(x.published) || x.published.some(root => !text(root, 200))))
        || new Set(x.rows.map(row => row.deliverableId)).size !== x.rows.length) throw Error('invalid delivery ledger')
      this.data = { entries: x.rows.map(row => ({ row, events: x.events[row.deliverableId]!, declaration: x.declarations?.[row.deliverableId] })), pending: x.pending, integrations: x.integrations ?? [],
        published: [...new Set(x.published ?? [])].filter(root => (x.integrations ?? []).some(i => i.root === root && i.projected === true)) }
      for (const i of this.data.integrations) this.unpublishedIntegrations.add(i.root)
    } catch { this.readable = false }
  }
  get ready(): boolean { return this.readable }
  private persist(next: Memory): void {
    if (!this.readable) throw Error('delivery ledger unavailable')
    mkdirSync(dirname(this.path), { recursive: true })
    const tmp = this.path + '.tmp-' + randomUUID()
    try { writeFileSync(tmp, JSON.stringify({ version: 1, rows: next.entries.map(e => e.row), events: Object.fromEntries(next.entries.map(e => [e.row.deliverableId, e.events])), declarations: Object.fromEntries(next.entries.filter(e => e.declaration).map(e => [e.row.deliverableId, e.declaration!])), pending: next.pending, integrations: next.integrations, published: next.published } satisfies Store), { mode: 0o600, flag: 'wx', flush: true }); renameSync(tmp, this.path) }
    finally { try { rmSync(tmp, { force: true }) } catch { /* rename is the commit; cleanup cannot undo it */ } }
    this.data = next // rename succeeded; cleanup failure cannot leave memory on the old table
  }
  private visible(id: string): boolean { return !this.blockedIntegrations.has(id) && !this.unpublishedIntegrations.has(id) && !this.declarationConflict(id) }
  list(): DeliverableRow[] { return structuredClone(this.data.entries.filter(e => this.visible(e.row.deliverableId)).map(e => e.row)).sort((a, b) => b.at.localeCompare(a.at)) }
  forSession(session: string): DeliverableRow[] { return this.list().filter(r => r.memberSession === session) }
  /** Diagnostics reveal conflicts without projecting any unconfirmed row as a scored delivery. */
  conflicts(): Array<{ deliverableId: string; code: 'declaration-conflict' }> {
    return [...new Set(this.data.pending.map(p => p.deliverableId))].filter(id => this.declarationConflict(id)).map(deliverableId => ({ deliverableId, code: 'declaration-conflict' }))
  }
  private declarationConflict(id: string): boolean {
    const group = this.data.pending.filter(p => p.deliverableId === id)
    const old = this.data.entries.find(e => e.row.deliverableId === id)
    const includeOld = old && !group.every(p => p.reportingTicket === old.declaration?.reportingTicket)
    const declarations = [...group.map(p => ({ ...p.input, memberSession: p.memberSession })), ...(includeOld ? [{ result: old.row.result, to: old.row.to, memberSession: old.row.memberSession }] : [])]
    return new Set(declarations.map(d => JSON.stringify([d.result, d.to, d.memberSession]))).size > 1
  }
  /** #1550: the record of parts of several members whose integrated result went out: it keeps their declarations until R5. */
  private held(root: string): boolean {
    return this.data.integrations.some(i => i.root === root && i.projected === true && new Set(i.declarations.map(p => p.memberSession)).size > 1)
  }
  hasPendingTicket(ticket: string): boolean { return this.data.pending.some(p => p.ticketIds.includes(ticket)) || this.data.integrations.some(i => this.blockedIntegrations.has(i.root) && [i.root, ...i.children].includes(ticket)) }
  forTicket(ticket: string): DeliverableRow[] { return this.list().filter(r => r.ticketIds.includes(ticket)) }
  resolve(id: string, label?: string): DeliverableRow | undefined {
    const exact = this.data.entries.find(e => e.row.deliverableId === id)
    if (exact) return this.visible(exact.row.deliverableId) ? structuredClone(exact.row) : undefined
    if (!label || !id.startsWith(label.replace(/\s/g, '') + '-')) return undefined
    const prefix = id.slice(label.replace(/\s/g, '').length + 1)
    if (!/^[a-f0-9]{8}$/i.test(prefix)) return undefined
    const rows = this.data.entries.filter(e => e.row.deliverableId.startsWith(prefix))
    return rows.length === 1 && this.visible(rows[0]!.row.deliverableId) ? structuredClone(rows[0]!.row) : undefined
  }
  pendingFor(root: string): PendingDelivery[] { return structuredClone(this.data.pending.filter(p => p.deliverableId === root)) }
  integrations(): DeliveryIntegration[] { return structuredClone(this.data.integrations) }
  /** Private projection for the host exact witnessed result-send path, never a public lookup. */
  integrationArtifact(root: string): DeliverableRow | undefined {
    if (this.blockedIntegrations.has(root) || !this.data.integrations.some(i => i.root === root && i.projected)) return undefined
    return structuredClone(this.data.entries.find(e => e.row.deliverableId === root)?.row)
  }
  integration(root: string): DeliveryIntegration | undefined { return structuredClone(this.data.integrations.find(i => i.root === root)) }
  prepareIntegration(value: Omit<DeliveryIntegration, 'intentId' | 'projected'>): DeliveryIntegration {
    if (this.data.integrations.some(i => i.root === value.root)) throw Error('integration already locked')
    const integration = { ...structuredClone(value), intentId: randomUUID() }
    if (!validIntegration(integration)) throw Error('invalid delivery integration')
    this.persist({ ...this.data, integrations: [...this.data.integrations, integration] })
    this.unpublishedIntegrations.add(integration.root)
    return structuredClone(integration)
  }
  /** #1510 item 3: whether the host checked this root's projected integration and saw it delivered while the root was there. */
  wasPublished(root: string): boolean { return this.data.published.includes(root) }
  discardIntegration(intentId: string): void {
    this.persist({ ...this.data, integrations: this.data.integrations.filter(i => i.intentId !== intentId || i.projected) })
  }
  /** Only the host's exact note/outbox witness authorizes integration, never reportingTicket=root. */
  recoverIntegrations(accepted: (i: DeliveryIntegration) => boolean | null, delivered: (i: DeliveryIntegration) => boolean = () => false): void {
    for (const recorded of [...this.data.integrations]) {
      let i = recorded
      let verdict = accepted(structuredClone(i))
      // #1550: parts of several members have no row before R5's attribution contract. Once the integrated result is delivered,
      // the declarations wait in this record, not in pending slots, and the record is projected; what is declared for the root
      // later goes at the next reconciliation (recover). Delivery alone decides: once an A2A integration reply goes out, its task
      // is answered, and the check of a record not projected yet cannot tell that from another settlement (review of #1576, N4).
      if (i.projected !== true && new Set(i.declarations.map(p => p.memberSession)).size > 1 && delivered(structuredClone(i))) {
        i = { ...i, projected: true }
        const done = i
        this.persist({ ...this.data, pending: this.data.pending.filter(p => !done.declarations.some(q => q.intentId === p.intentId)), integrations: this.data.integrations.map(x => x.intentId === done.intentId ? done : x) })
        verdict = accepted(structuredClone(i))
      }
      // #1510 item 3: a root that has left the team state (null) can be checked no more; an integration the host checked and saw
      // delivered while the root was there keeps its row as recorded.
      if (verdict === null && i.projected === true && this.data.published.includes(i.root)) {
        this.blockedIntegrations.delete(i.root)
        this.unpublishedIntegrations.delete(i.root)
        continue
      }
      if (verdict !== true) this.blockedIntegrations.add(i.root)
      else this.blockedIntegrations.delete(i.root)
      const shown = verdict === true && delivered(structuredClone(i))
      if (shown) this.unpublishedIntegrations.delete(i.root)
      else this.unpublishedIntegrations.add(i.root)
      if (shown && i.projected === true && !this.data.published.includes(i.root)) {
        try { this.persist({ ...this.data, published: [...this.data.published, i.root] }) } catch { /* the next check marks it; the row shows meanwhile */ }
      }
      if (verdict === null && !i.projected) { this.discardIntegration(i.intentId); continue }
      if (verdict !== true || i.projected) continue
      const group = this.pendingFor(i.root)
      if (JSON.stringify(group) !== JSON.stringify(i.declarations)) continue
      // R2 approval is not approval of a mixed-member attribution contract (R5).
      if (new Set(group.map(p => p.memberSession)).size !== 1) continue
      const first = group[0]!
      if (!group.every(p => p.team === first.team)) continue
      const old = this.data.entries.find(e => e.row.deliverableId === i.root)
      const events = [...new Set(group.flatMap(p => p.reworkEvents))]
      const start = old?.row.window.start ?? group.map(p => p.start).sort()[0]!
      const sameSeat = group.every(p => p.seatId === first.seatId)
      const baseOld = old ? (old.row.disposition === 'skip' ? clearSkipDisposition(old.row) : old.row) : {}
      const row: DeliverableRow = { ...baseOld, deliverableId: i.root,
        ticketIds: [...new Set([i.root, ...(old?.row.ticketIds ?? []), ...i.children, ...group.flatMap(p => p.ticketIds)])], team: first.team,
        memberSession: first.memberSession, seatId: sameSeat ? first.seatId : null,
        window: { start, end: i.at }, at: old?.row.at ?? i.at, ...i.input,
        windowScope: 'delivery-lifecycle', memberWindow: null,
        metadata: { team: first.team === null ? 'unknown' : 'canvas-address', seat: sameSeat && first.seatId !== null ? 'stable-seat' : 'unknown', memberWindow: 'unsupported', lifecycleWindow: old?.row.metadata?.lifecycleWindow ?? first.lifecycleSource ?? 'ticket-created-at' },
        rework: (old?.row.rework ?? 0) + events.filter(e => !old?.events.includes(e)).length }
      const kept: KeptRow = { row, events: [...new Set([...(old?.events ?? []), ...events])], declaration: { reportingTicket: i.root, memberSession: first.memberSession, ...i.input } }
      this.persist({ entries: old ? this.data.entries.map(e => e === old ? kept : e) : [...this.data.entries, kept],
        pending: this.data.pending.filter(p => p.deliverableId !== i.root), integrations: this.data.integrations.map(x => x.intentId === i.intentId ? { ...x, projected: true } : x),
        published: shown && !this.data.published.includes(i.root) ? [...this.data.published, i.root] : this.data.published })
    }
  }
  /** Persist intent before the engine report; rejected reports discard it. Recovery only uses retained matching reports. */
  prepare(input: ReadyDelivery): string {
    if (!validReady(input)) throw Error('invalid delivery metadata')
    if (this.data.pending.length >= PENDING_DELIVERY_LIMIT) throw new DeliveryLedgerFull('delivery intents need reconciliation')
    const pending = { ...structuredClone(input), intentId: randomUUID() }
    this.persist({ ...this.data, pending: [...this.data.pending, pending] })
    return pending.intentId
  }
  discard(intentId: string): void { this.persist({ ...this.data, pending: this.data.pending.filter(p => p.intentId !== intentId) }) }
  /**
   * #1542: a witnessed declaration replaces the copies of it its reporting ticket left pending before, so repeats hold one slot;
   * the kept copy carries their rework events. Only recovery calls it, newest first, on verdicts that prove a witness.
   */
  private settle(intentId: string): void {
    const kept = this.data.pending.find(p => p.intentId === intentId)
    if (kept === undefined || !this.data.pending.some(p => p !== kept && sameDeclaration(p, kept))) return
    const reworkEvents = [...new Set(this.data.pending.filter(p => sameDeclaration(p, kept)).flatMap(p => p.reworkEvents))]
    this.persist({ ...this.data, pending: this.data.pending.filter(p => p === kept || !sameDeclaration(p, kept)).map(p => p === kept ? { ...p, reworkEvents } : p) })
  }
  /** #1542: the root of each waiting declaration, one entry per declaration, for the full-ledger refusal. */
  pendingRoots(): string[] { return this.data.pending.map(p => p.deliverableId) }
  complete(intentId: string): DeliverableRow {
    const initial = this.data.pending.find(p => p.intentId === intentId)
    if (!initial) throw Error('delivery intent unavailable')
    const group = this.data.pending.filter(p => p.deliverableId === initial.deliverableId)
    const p = initial
    if (this.declarationConflict(p.deliverableId)) throw Error('conflicting split declarations; final integration required')
    const events = [...new Set(p.reworkEvents)]
    // A returned delivery can acquire a new final ticket id. Only explicit ancestry/events join the old row.
    const candidates = this.data.entries.filter(e => e.row.ticketIds.includes(p.deliverableId)
      || events.length > 0 && e.row.ticketIds.some(id => p.ticketIds.includes(id)))
    if (candidates.length > 1) throw Error('ambiguous delivery lineage')
    const old = candidates[0]
    const oldDeclaration = old?.declaration
    if (old && old.row.deliverableId === p.deliverableId && oldDeclaration?.reportingTicket !== p.reportingTicket
      && (old.row.result !== p.input.result || old.row.to !== p.input.to || old.row.memberSession !== p.memberSession)) throw Error('conflicting delivery declaration')
    const newEvents = events.filter(id => !old?.events.includes(id))
    let kept: KeptRow
    if (old && (newEvents.length === 0 || old.row.deliverableId !== p.deliverableId && old.row.ticketIds.includes(p.deliverableId))) kept = old // duplicate ready is a no-op, including the window and score
    else {
      const baseOld = old ? (old.row.disposition === 'skip' ? clearSkipDisposition(old.row) : old.row) : {}
      const row: DeliverableRow = { ...baseOld, deliverableId: p.deliverableId,
        ticketIds: [...new Set([p.deliverableId, ...(old?.row.ticketIds ?? []), ...p.ticketIds])], team: p.team,
        memberSession: p.memberSession, seatId: p.seatId,
        window: { start: old?.row.window.start ?? p.start, end: p.at }, at: old?.row.at ?? p.at,
        windowScope: 'delivery-lifecycle', memberWindow: group.length === 1 && p.memberStart ? { start: p.memberStart, end: p.at } : null,
        metadata: { team: p.team === null ? 'unknown' : 'canvas-address', seat: p.seatId === null ? 'unknown' : 'stable-seat', memberWindow: group.length === 1 && p.memberStart ? 'assignment' : 'unsupported', lifecycleWindow: p.lifecycleSource ?? 'ticket-created-at' },
        ...p.input, rework: (old?.row.rework ?? 0) + newEvents.length }
      kept = { row, events: [...new Set([...(old?.events ?? []), ...events])], declaration: { reportingTicket: p.reportingTicket, memberSession: p.memberSession, ...p.input } }
    }
    this.persist({ ...this.data, entries: old ? this.data.entries.map(e => e === old ? kept : e) : [...this.data.entries, kept], pending: this.data.pending.filter(x => !group.some(g => g.intentId === x.intentId)) })
    return structuredClone(kept.row)
  }
  /** `collapse` false: no verdict proves a witness (the team history cannot be read), so no copy may stand for another. */
  recover(accepted: (p: ReadyDelivery & { intentId: string }) => boolean | null, collapse = true): void {
    if (!this.readable) return
    // #1550: what is declared later for a root held for R5 (a part opened again) goes, as the root's declarations went once
    // its result was out: it can make no row before R5.
    if (this.data.pending.some(p => this.held(p.deliverableId))) this.persist({ ...this.data, pending: this.data.pending.filter(p => !this.held(p.deliverableId)) })
    const decisions = [...this.data.pending].map(p => ({ p, accepted: accepted(p) }))
    for (const d of decisions) if (d.accepted === null) this.discard(d.p.intentId)
    // #1542: the newest witnessed copy of a declaration stands for the older ones, which a host before the fix kept. A root the router
    // has integrated keeps its group as the integration names it until the integration is projected.
    if (collapse) for (const d of [...decisions].reverse()) if (d.accepted !== null && this.data.pending.some(p => p.intentId === d.p.intentId)
      && !this.data.integrations.some(i => i.root === d.p.deliverableId && i.projected !== true)) this.settle(d.p.intentId)
    for (const d of decisions) if (d.accepted === true && this.data.pending.some(p => p.intentId === d.p.intentId)) {
      const group = decisions.filter(x => x.p.deliverableId === d.p.deliverableId && x.accepted !== null)
      if (group.some(x => x.accepted !== true) || this.declarationConflict(d.p.deliverableId)) continue
      this.complete(d.p.intentId)
    }
    // Unmatched intents stay pending, never projected as delivery rows or replayed into the ticket engine.
  }
  score(proof: unknown, team: string, id: string, value: unknown, reason: unknown = '', feedback: unknown = '', label?: string): Record<string, unknown> {
    if (team !== this.scope) return { ok: false, code: 'team', error: 'score proof is for another team' }
    if (!this.ready) return { ok: false, code: 'storage', error: 'delivery ledger unavailable' }
    if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 5 || typeof reason !== 'string'
      || reason.length > 2000 || typeof feedback !== 'string' || feedback.length > 2000) return { ok: false, code: 'score', error: 'score must be 1..5; reason and feedback at most 2000 characters' }
    const row = this.resolve(id, label)
    if (!row) return { ok: false, code: 'deliverable', error: 'unknown or ambiguous delivery number in this team' }
    const who = consumeScoreProof(proof, { team, id, score: value as number, reason, feedback })
    if (!who) return { ok: false, code: 'owner-proof', error: 'a fresh request-bound owner proof and writable audit are required' }
    const old = this.data.entries.find(e => e.row.deliverableId === row.deliverableId)!
    if (row.disposition === undefined && row.ownerScore === value && (row.ownerReason ?? '') === reason && (row.feedback ?? '') === feedback) return { ok: true, deliverable: row, duplicate: true }
    const { disposition: _dropDisposition, skippedAt: _dropSkippedAt, skippedBy: _dropSkippedBy, ...base } = row
    const updated: DeliverableRow = { ...base, ownerScore: value as number, ownerReason: reason, feedback, scoredAt: this.now(), scoredBy: who }
    try { this.persist({ ...this.data, entries: this.data.entries.map(e => e === old ? { ...e, row: updated } : e) }) }
    catch { return { ok: false, code: 'storage', error: 'score audit intent retained, but delivery ledger save failed; score unconfirmed' } }
    return { ok: true, deliverable: structuredClone(updated) }
  }
  /** #1244 / dsh-prompt-templates#140: mark an intermediate or non-gradable delivery as unrated ('skip') with a mandatory reason. */
  skip(proof: unknown, team: string, id: string, reason: unknown, feedback: unknown = '', label?: string): Record<string, unknown> {
    if (team !== this.scope) return { ok: false, code: 'team', error: 'score proof is for another team' }
    if (!this.ready) return { ok: false, code: 'storage', error: 'delivery ledger unavailable' }
    if (typeof reason !== 'string' || reason.trim() === '' || reason.length > 2000 || typeof feedback !== 'string' || feedback.length > 2000) {
      return { ok: false, code: 'reason', error: 'skip disposition requires a nonblank reason at most 2000 characters; feedback at most 2000 characters' }
    }
    const cleanReason = reason.trim()
    const row = this.resolve(id, label)
    if (!row) return { ok: false, code: 'deliverable', error: 'unknown or ambiguous delivery number in this team' }
    const who = consumeScoreProof(proof, { team, id, disposition: 'skip', reason: cleanReason, feedback })
    if (!who) return { ok: false, code: 'owner-proof', error: 'a fresh request-bound owner proof and writable audit are required' }
    const old = this.data.entries.find(e => e.row.deliverableId === row.deliverableId)!
    if (row.disposition === 'skip' && row.ownerScore === undefined && row.ownerReason === cleanReason && (row.feedback ?? '') === feedback) return { ok: true, deliverable: row, duplicate: true }
    const { ownerScore: _dropScore, scoredAt: _dropScoredAt, scoredBy: _dropScoredBy, ...base } = row
    const updated: DeliverableRow = { ...base, disposition: 'skip', ownerReason: cleanReason, feedback, skippedAt: this.now(), skippedBy: who }
    try { this.persist({ ...this.data, entries: this.data.entries.map(e => e === old ? { ...e, row: updated } : e) }) }
    catch { return { ok: false, code: 'storage', error: 'skip audit intent retained, but delivery ledger save failed; disposition unconfirmed' } }
    return { ok: true, deliverable: structuredClone(updated) }
  }
}
