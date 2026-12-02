/** Team-local delivery ledger. Ticket and upstream report schemas stay unchanged. */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { consumeScoreProof } from './owner-proof.ts'

export interface DeliverableInput { result: string; to: string }
export interface DeliverableRow {
  deliverableId: string; ticketIds: string[]; team: string | null; memberSession: string; seatId: string | null
  window: { start: string; end: string }; at: string; result: string; to: string
  /** Lifecycle window is not a single member's token attribution interval. */
  windowScope?: 'delivery-lifecycle'
  memberWindow?: { start: string; end: string } | null
  metadata?: { team: 'canvas-address' | 'unknown'; seat: 'stable-seat' | 'unknown'; memberWindow: 'assignment' | 'unsupported'; lifecycleWindow?: 'root-assignment' | 'ticket-created-at' }
  ownerScore?: number; ownerReason?: string; feedback?: string; rework: number; scoredAt?: string; scoredBy?: string
}
export interface ReadyDelivery {
  deliverableId: string; ticketIds: string[]; team: string | null; memberSession: string; seatId: string | null
  start: string; at: string; assignmentId: string; reportingTicket: string
  memberStart?: string | null
  lifecycleSource?: 'root-assignment' | 'ticket-created-at'
  input: DeliverableInput; reworkEvents: string[]
}
interface Pending extends ReadyDelivery { intentId: string }
interface Declaration { reportingTicket: string; memberSession: string; result: string; to: string }
interface KeptRow { row: DeliverableRow; events: string[]; declaration?: Declaration }
interface Store { version: 1; rows: DeliverableRow[]; events: Record<string, string[]>; declarations?: Record<string, Declaration>; pending: Pending[] }
interface Memory { entries: KeptRow[]; pending: Pending[] }
const text = (x: unknown, limit: number): x is string => typeof x === 'string' && x.trim() !== '' && x.length <= limit
const time = (x: unknown): x is string => typeof x === 'string' && Number.isFinite(Date.parse(x))
export function parseDeliverable(value: unknown): DeliverableInput | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const x = value as Record<string, unknown>
  return text(x.result, 500) && text(x.to, 200) ? { result: x.result.trim(), to: x.to.trim() } : undefined
}
function validRow(r: DeliverableRow): boolean {
  return r !== null && typeof r === 'object' && text(r.deliverableId, 200) && Array.isArray(r.ticketIds)
    && r.ticketIds.includes(r.deliverableId) && r.ticketIds.every(x => text(x, 200))
    && (r.team === null || text(r.team, 500)) && text(r.memberSession, 500) && (r.seatId === null || text(r.seatId, 500))
    && (r.windowScope === undefined || r.windowScope === 'delivery-lifecycle')
    && (r.metadata === undefined || r.metadata !== null && ['canvas-address', 'unknown'].includes(r.metadata.team) && ['stable-seat', 'unknown'].includes(r.metadata.seat) && ['assignment', 'unsupported'].includes(r.metadata.memberWindow))
    && (r.memberWindow === undefined || r.memberWindow === null || time(r.memberWindow.start) && time(r.memberWindow.end) && Date.parse(r.memberWindow.start) <= Date.parse(r.memberWindow.end))
    && r.window !== null && typeof r.window === 'object' && time(r.window.start) && time(r.window.end)
    && Date.parse(r.window.start) <= Date.parse(r.window.end) && time(r.at) && parseDeliverable(r) !== undefined
    && Number.isInteger(r.rework) && r.rework >= 0
    && (r.ownerScore === undefined || Number.isInteger(r.ownerScore) && r.ownerScore >= 1 && r.ownerScore <= 5)
    && (r.ownerReason === undefined || typeof r.ownerReason === 'string' && r.ownerReason.length <= 2000)
    && (r.feedback === undefined || typeof r.feedback === 'string' && r.feedback.length <= 2000)
    && (r.ownerScore === undefined ? r.scoredAt === undefined && r.scoredBy === undefined : time(r.scoredAt) && text(r.scoredBy, 500))
}
function validReady(p: ReadyDelivery): boolean {
  return p !== null && typeof p === 'object' && validRow({ ...p, window: { start: p.start, end: p.at }, ...p.input, rework: 0 })
    && text(p.assignmentId, 200) && text(p.reportingTicket, 200) && (p.memberStart === undefined || p.memberStart === null || time(p.memberStart) && Date.parse(p.memberStart) <= Date.parse(p.at))
    && Array.isArray(p.reworkEvents) && p.reworkEvents.every(x => text(x, 500))
}
export class DeliverableBook {
  private data: Memory = { entries: [], pending: [] }
  private readable = true
  constructor(private readonly path: string, private readonly now = () => new Date().toISOString(), private readonly scope = 'primary') {
    if (!existsSync(path)) return
    try {
      const x = JSON.parse(readFileSync(path, 'utf8')) as Store
      if (x?.version !== 1 || !Array.isArray(x.rows) || !Array.isArray(x.pending) || !x.events || typeof x.events !== 'object' || Array.isArray(x.events)
        || x.rows.some(row => !validRow(row) || !Array.isArray(x.events[row.deliverableId]) || !x.events[row.deliverableId]!.every(e => text(e, 500)))
        || x.pending.some(p => !p || !validReady(p) || !text(p.intentId, 100))
        || (x.declarations !== undefined && (x.declarations === null || typeof x.declarations !== 'object' || Array.isArray(x.declarations) || Object.values(x.declarations).some(d => !d || !text(d.reportingTicket, 200) || !text(d.memberSession, 500) || parseDeliverable(d) === undefined)))
        || new Set(x.rows.map(row => row.deliverableId)).size !== x.rows.length) throw Error('invalid delivery ledger')
      this.data = { entries: x.rows.map(row => ({ row, events: x.events[row.deliverableId]!, declaration: x.declarations?.[row.deliverableId] })), pending: x.pending }
    } catch { this.readable = false }
  }
  get ready(): boolean { return this.readable }
  private persist(next: Memory): void {
    if (!this.readable) throw Error('delivery ledger unavailable')
    mkdirSync(dirname(this.path), { recursive: true })
    const tmp = this.path + '.tmp-' + randomUUID()
    try { writeFileSync(tmp, JSON.stringify({ version: 1, rows: next.entries.map(e => e.row), events: Object.fromEntries(next.entries.map(e => [e.row.deliverableId, e.events])), declarations: Object.fromEntries(next.entries.filter(e => e.declaration).map(e => [e.row.deliverableId, e.declaration!])), pending: next.pending } satisfies Store), { mode: 0o600, flag: 'wx', flush: true }); renameSync(tmp, this.path) }
    finally { try { rmSync(tmp, { force: true }) } catch { /* rename is the commit; cleanup cannot undo it */ } }
    this.data = next // rename succeeded; cleanup failure cannot leave memory on the old table
  }
  list(): DeliverableRow[] { return structuredClone(this.data.entries.filter(e => !this.declarationConflict(e.row.deliverableId)).map(e => e.row)).sort((a, b) => b.at.localeCompare(a.at)) }
  forSession(session: string): DeliverableRow[] { return this.list().filter(r => r.memberSession === session) }
  /** Diagnostics reveal conflicts without projecting any unconfirmed row as a scored delivery. */
  conflicts(): Array<{ deliverableId: string; code: 'declaration-conflict' }> {
    return [...new Set(this.data.pending.map(p => p.deliverableId))].filter(id => this.declarationConflict(id)).map(deliverableId => ({ deliverableId, code: 'declaration-conflict' }))
  }
  private declarationConflict(id: string): boolean {
    const group = this.data.pending.filter(p => p.deliverableId === id)
    if (group.some(p => p.reportingTicket === id)) return false // explicit final integration supersedes part declarations
    const old = this.data.entries.find(e => e.row.deliverableId === id)
    const includeOld = old && !group.every(p => p.reportingTicket === old.declaration?.reportingTicket)
    const declarations = [...group.map(p => ({ ...p.input, memberSession: p.memberSession })), ...(includeOld ? [{ result: old.row.result, to: old.row.to, memberSession: old.row.memberSession }] : [])]
    return new Set(declarations.map(d => JSON.stringify([d.result, d.to, d.memberSession]))).size > 1
  }
  hasPendingTicket(ticket: string): boolean { return this.data.pending.some(p => p.ticketIds.includes(ticket)) }
  forTicket(ticket: string): DeliverableRow[] { return this.list().filter(r => r.ticketIds.includes(ticket)) }
  resolve(id: string, label?: string): DeliverableRow | undefined {
    const exact = this.data.entries.find(e => e.row.deliverableId === id)
    if (exact) return this.declarationConflict(exact.row.deliverableId) ? undefined : structuredClone(exact.row)
    if (!label || !id.startsWith(label.replace(/\s/g, '') + '-')) return undefined
    const prefix = id.slice(label.replace(/\s/g, '').length + 1)
    if (!/^[a-f0-9]{8}$/i.test(prefix)) return undefined
    const rows = this.data.entries.filter(e => e.row.deliverableId.startsWith(prefix))
    return rows.length === 1 && !this.declarationConflict(rows[0]!.row.deliverableId) ? structuredClone(rows[0]!.row) : undefined
  }
  /** Persist intent before the engine report; rejected reports discard it. Recovery only uses retained matching reports. */
  prepare(input: ReadyDelivery): string {
    if (!validReady(input)) throw Error('invalid delivery metadata')
    if (this.data.pending.length >= 100) throw Error('delivery intents need reconciliation')
    const pending = { ...structuredClone(input), intentId: randomUUID() }
    this.persist({ ...this.data, pending: [...this.data.pending, pending] })
    return pending.intentId
  }
  discard(intentId: string): void { this.persist({ ...this.data, pending: this.data.pending.filter(p => p.intentId !== intentId) }) }
  complete(intentId: string): DeliverableRow {
    const initial = this.data.pending.find(p => p.intentId === intentId)
    if (!initial) throw Error('delivery intent unavailable')
    const group = this.data.pending.filter(p => p.deliverableId === initial.deliverableId)
    const p = group.find(p => p.reportingTicket === p.deliverableId) ?? initial
    if (this.declarationConflict(p.deliverableId)) throw Error('conflicting split declarations; final integration required')
    const events = [...new Set(p.reworkEvents)]
    // A returned delivery can acquire a new final ticket id. Only explicit ancestry/events join the old row.
    const candidates = this.data.entries.filter(e => e.row.ticketIds.includes(p.deliverableId)
      || events.length > 0 && e.row.ticketIds.some(id => p.ticketIds.includes(id)))
    if (candidates.length > 1) throw Error('ambiguous delivery lineage')
    const old = candidates[0]
    const oldDeclaration = old?.declaration
    const explicitIntegration = p.reportingTicket === p.deliverableId && oldDeclaration?.reportingTicket !== p.deliverableId
    if (old && !explicitIntegration && old.row.deliverableId === p.deliverableId && oldDeclaration?.reportingTicket !== p.reportingTicket
      && (old.row.result !== p.input.result || old.row.to !== p.input.to || old.row.memberSession !== p.memberSession)) throw Error('conflicting delivery declaration')
    const newEvents = events.filter(id => !old?.events.includes(id))
    let kept: KeptRow
    if (old && ((!explicitIntegration && newEvents.length === 0) || old.row.deliverableId !== p.deliverableId && old.row.ticketIds.includes(p.deliverableId))) kept = old // duplicate ready is a no-op, including the window and score
    else {
      const row: DeliverableRow = { ...(old?.row ?? {}), deliverableId: p.deliverableId,
        ticketIds: [...new Set([p.deliverableId, ...(old?.row.ticketIds ?? []), ...p.ticketIds])], team: p.team,
        memberSession: p.memberSession, seatId: p.seatId,
        window: { start: old?.row.window.start ?? p.start, end: p.at }, at: old?.row.at ?? p.at,
        windowScope: 'delivery-lifecycle', memberWindow: group.length === 1 && p.memberStart ? { start: p.memberStart, end: p.at } : null,
        metadata: { team: p.team === null ? 'unknown' : 'canvas-address', seat: p.seatId === null ? 'unknown' : 'stable-seat', memberWindow: group.length === 1 && p.memberStart ? 'assignment' : 'unsupported', lifecycleWindow: p.lifecycleSource ?? 'ticket-created-at' },
        ...p.input, rework: (old?.row.rework ?? 0) + newEvents.length }
      kept = { row, events: [...new Set([...(old?.events ?? []), ...events])], declaration: { reportingTicket: p.reportingTicket, memberSession: p.memberSession, ...p.input } }
    }
    this.persist({ entries: old ? this.data.entries.map(e => e === old ? kept : e) : [...this.data.entries, kept], pending: this.data.pending.filter(x => !group.some(g => g.intentId === x.intentId)) })
    return structuredClone(kept.row)
  }
  recover(accepted: (p: ReadyDelivery & { intentId: string }) => boolean | null): void {
    if (!this.readable) return
    const decisions = [...this.data.pending].map(p => ({ p, accepted: accepted(p) }))
    for (const d of decisions) if (d.accepted === null) this.discard(d.p.intentId)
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
    if (row.ownerScore === value && (row.ownerReason ?? '') === reason && (row.feedback ?? '') === feedback) return { ok: true, deliverable: row, duplicate: true }
    const updated = { ...row, ownerScore: value as number, ownerReason: reason, feedback, scoredAt: this.now(), scoredBy: who }
    try { this.persist({ ...this.data, entries: this.data.entries.map(e => e === old ? { ...e, row: updated } : e) }) }
    catch { return { ok: false, code: 'storage', error: 'score audit intent retained, but delivery ledger save failed; score unconfirmed' } }
    return { ok: true, deliverable: structuredClone(updated) }
  }
}
