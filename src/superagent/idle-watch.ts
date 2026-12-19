/** #924: one idleSweep predicate and a read-only projection of its published health findings. */
import { cleanName } from './host/health-reminders.ts'

export interface SelfCheckRow { kind: string; conclusion: string | null; deadline: string | null; at: string }
export type IdleCode = 'session-no-selfcheck' | 'session-orphan-stop' | 'session-wait-overdue'
export interface IdleFinding { code: IdleCode; minutes?: number; detail?: string }

/** The host's existing criteria: rows belong to this assignment; diagnostic rows never hide a conclusion. */
export function selfCheckIdle(rows: readonly SelfCheckRow[], since: number, now: number, quietMinutes: number): IdleFinding | undefined {
  const current = rows.filter(row => Date.parse(row.at) >= since)
  if (current.length === 0) {
    const minutes = Math.floor((now - since) / 60_000)
    return minutes >= quietMinutes ? { code: 'session-no-selfcheck', minutes } : undefined
  }
  const last = current.filter(row => row.kind === 'orphan' || row.kind === 'concluded').at(-1)
  if (last === undefined) return undefined
  if (last.kind === 'orphan' || last.conclusion === 'orphan') return { code: 'session-orphan-stop' }
  if (last.conclusion === 'waiting' && last.deadline !== null) {
    const due = Date.parse(last.deadline)
    if (Number.isFinite(due) && now > due) return { code: 'session-wait-overdue', minutes: Math.floor((now - due) / 60_000), detail: last.deadline }
  }
  return undefined
}

export interface WatchEvent {
  type: 'IDLE' | 'FREE' | 'BACK'
  member: string
  name?: string
  ticket?: string
  title?: string
  minutes?: number
  reason?: IdleCode
  report?: { state: string; summary: string }
}
export type WatchNoteReason = 'idle-sweep-off' | 'idle-sweep-on' | 'idle-sweep-unreadable'
export interface WatchNoteEvent {
  type: 'NOTE'
  reason: WatchNoteReason
  detail: string
}
export type WatchOutputEvent = WatchEvent | WatchNoteEvent
interface WatchAlert { assignmentId: string; event: WatchEvent }
export interface WatchMember { kind: 'idle' | 'free' | 'busy'; name?: string; alerts: readonly WatchAlert[] }
export type WatchState = ReadonlyMap<string, WatchMember>
type Row = Record<string, unknown>
const object = (v: unknown): v is Row => v !== null && typeof v === 'object' && !Array.isArray(v)
const idleCodes = new Set<unknown>(['session-no-selfcheck', 'session-orphan-stop', 'session-wait-overdue'])
const safe = (v: unknown): string | undefined => cleanName(typeof v === 'string' ? v : undefined)
const bad = (): never => { throw Error('user watch: unsupported or incomplete team snapshot; no state transition inferred') }

/** Consume the actual host idleSweep output; never reconstruct its thresholds or read private self-checks in the CLI. */
export function watchState(snapshot: unknown, focus?: RegExp): WatchState {
  if (!object(snapshot) || snapshot.ok === false || snapshot.error !== undefined) return bad()
  const settings = snapshot.settings, executor = snapshot.executor
  if (!object(settings) || !object(executor) || !Array.isArray(settings.observers) || !Array.isArray(executor.members)
    || !Array.isArray(executor.bindings) || !Array.isArray(snapshot.tickets) || !Array.isArray(snapshot.health)) return bad()
  if (!settings.observers.every(v => typeof v === 'string') || !executor.members.every(v => typeof v === 'string')) return bad()
  const observers = new Set(settings.observers)
  const members = [...new Set(executor.members as string[])].filter(id => !observers.has(id) && id !== settings.router && !id.includes('@'))
  const tickets = new Map<string, Row>()
  for (const value of snapshot.tickets) {
    if (!object(value) || typeof value.id !== 'string' || !Array.isArray(value.assignments)) return bad()
    tickets.set(value.id, value)
  }
  const bindings = executor.bindings.map(value => {
    if (!object(value) || typeof value.member !== 'string' || typeof value.ticketId !== 'string' || typeof value.assignmentId !== 'string') return bad()
    if (!tickets.has(value.ticketId)) return bad()
    return { member: value.member, ticketId: value.ticketId, assignmentId: value.assignmentId }
  })
  const health: Row[] = []
  for (const value of snapshot.health) {
    if (!object(value) || typeof value.code !== 'string') return bad()
    health.push(value)
  }
  const names = new Map<string, string>()
  if (Array.isArray(snapshot.memberTools)) for (const row of snapshot.memberTools) {
    if (object(row) && typeof row.session === 'string') { const name = safe(row.name); if (name) names.set(row.session, name) }
  }
  const out = new Map<string, WatchMember>()
  for (const member of members) {
    const held = bindings.filter(b => b.member === member && !tickets.get(b.ticketId)!.ended)
    const name = names.get(member), alerts: WatchAlert[] = []
    // If idleSweep is off or its reader is absent, the host emits no findings: do not invent IDLE from idleAt/report.
    for (const problem of health) {
      if (!idleCodes.has(problem.code) || problem.session !== member || typeof problem.ticketId !== 'string') continue
      const binding = held.find(b => b.ticketId === problem.ticketId)
      if (!binding) continue
      const ticket = tickets.get(problem.ticketId)!, title = safe(ticket.title) ?? problem.ticketId
      if (focus) { focus.lastIndex = 0; if (!focus.test(String(ticket.title ?? ''))) continue }
      const assignment = (ticket.assignments as unknown[]).find(v => object(v) && v.id === binding.assignmentId)
      const report = object(assignment) && object(assignment.report) ? assignment.report : undefined
      const event: WatchEvent = { type: 'IDLE', member, ...(name ? { name } : {}), ticket: problem.ticketId, title,
        reason: problem.code as IdleCode,
        ...(typeof problem.minutes === 'number' && Number.isFinite(problem.minutes) ? { minutes: problem.minutes } : {}),
        ...(report && typeof report.state === 'string' && typeof report.summary === 'string'
          ? { report: { state: safe(report.state) ?? '', summary: safe(report.summary) ?? '' } } : {}) }
      alerts.push({ assignmentId: binding.assignmentId, event })
    }
    const compare = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0
    alerts.sort(({ event: a }, { event: b }) => compare(a.ticket ?? '', b.ticket ?? '') || compare(a.reason ?? '', b.reason ?? ''))
    out.set(member, { kind: alerts.length > 0 ? 'idle' : held.length === 0 ? 'free' : 'busy', ...(name ? { name } : {}), alerts })
  }
  return out
}
const fingerprint = ({ assignmentId, event }: WatchAlert): string =>
  JSON.stringify([assignmentId, event.ticket, event.title, event.reason, event.report])
/** Minutes passing alone is not a new incident. Removed members disappear; missing data never implies BACK/FREE. */
export function watchChanges(previous: WatchState, current: WatchState): WatchEvent[] {
  const out: WatchEvent[] = []
  for (const [member, row] of current) {
    const before = previous.get(member), base = { member, ...(row.name ? { name: row.name } : {}) }
    if (row.kind === 'idle') {
      const known = new Set(before?.kind === 'idle' ? before.alerts.map(fingerprint) : [])
      for (const alert of row.alerts) {
        if (!known.has(fingerprint(alert))) out.push(alert.event)
      }
    } else if (row.kind === 'free') {
      if (before?.kind !== 'free') out.push({ type: 'FREE', ...base })
    } else if (before && before.kind !== 'busy') out.push({ type: 'BACK', ...base })
  }
  return out
}
/** The one way the owner turns the sweep on from a terminal: the existing settings action, which needs owner proof. */
const ENABLE_HOW = `a2a-net user api POST /__dsh_a2a/superagent --data '{"action":"settings","teamId":"<team-id>","settings":{"idleSweep":true}}'`
/**
 * #924 S2-a: surface settings.idleSweep off/on transitions once without changing its default (off), and say apart when
 * it is on but the host cannot read self-check records (`executor.idleSweepReader`; a host that does not send it says nothing).
 */
export function watchIdleSweepNote(
  snapshot: unknown,
  previousEnabled: boolean | undefined,
  previousUnreadable = false,
): { enabled: boolean; unreadable?: true; event?: WatchNoteEvent } {
  if (!object(snapshot) || !object(snapshot.settings)) return bad()
  const enabled = snapshot.settings.idleSweep === true
  const note = (reason: WatchNoteReason, detail: string): WatchNoteEvent => ({ type: 'NOTE', reason, detail })
  if (enabled) {
    if (object(snapshot.executor) && snapshot.executor.idleSweepReader === false) {
      return previousUnreadable ? { enabled: true, unreadable: true }
        : { enabled: true, unreadable: true, event: note('idle-sweep-unreadable', 'settings.idleSweep is on but the host cannot read self-check records (no prompt-templates service, or its self-check is off); no IDLE findings') }
    }
    return previousEnabled === false || previousUnreadable
      ? { enabled: true, event: note('idle-sweep-on', 'settings.idleSweep is on; host IDLE findings are active') }
      : { enabled: true }
  }
  return previousEnabled !== false
    ? { enabled: false, event: note('idle-sweep-off', `settings.idleSweep is off; host publishes no IDLE findings. To turn it on (owner): ${ENABLE_HOW}`) }
    : { enabled: false }
}

export function watchLine(event: WatchOutputEvent): string {
  // A NOTE's detail is one of this module's own fixed sentences, so the display-name cap would only cut the command off.
  if (event.type === 'NOTE') return 'NOTE ' + event.reason + ' ' + event.detail
  const member = safe(event.member) ?? '?', who = event.name ? (safe(event.name) ?? member) + ' (' + member + ')' : member
  if (event.type !== 'IDLE') return event.type + ' ' + who
  const report = event.report ? event.report.state + ': ' + event.report.summary : '-'
  return 'IDLE ' + who + ' ' + (event.title ?? event.ticket ?? '-') + ' ' + (event.minutes ?? '-') + ' ' + report
}
