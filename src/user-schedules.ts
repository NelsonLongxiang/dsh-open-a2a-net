/**
 * Read-only owner projection of host schedules (`GET /__dsh_a2a/user/schedules`).
 * Rebuilds each row strictly from recognized metadata fields — never `prompt`, `deliveryHistory`,
 * `involvedSessionIds`, or `target.create` paths. Rows that cannot be recognized return `undefined`
 * so the route skips them and reports their count in `unread` (omitted when zero).
 * @module @nelsonlongxiang/dsh-open-a2a-net/user-schedules
 */

/** Maximum schedules returned per read; `total` reports the full recognized count. */
export const USER_SCHEDULES_MAX = 200

export type ScheduleStatus = 'active' | 'paused' | 'ended'
export type ScheduleKind = 'after' | 'at' | 'every' | 'daily' | 'weekly' | 'cron' | 'rrule'
export type ScheduleTargetKind = 'session' | 'new_once' | 'new'

export interface OwnerScheduleRow {
  readonly id: string
  readonly title: string
  readonly status: ScheduleStatus
  readonly running?: true
  readonly kind: ScheduleKind
  readonly everySeconds?: number
  readonly time?: string
  readonly timeZone?: string
  readonly weekdays?: readonly number[]
  readonly expression?: string
  readonly rrule?: string
  readonly nextAt?: string
  readonly lastAt?: string
  readonly lastDue?: string
  readonly updatedAt?: string
  readonly target: ScheduleTargetKind
  readonly session?: string
  readonly sessionName?: string
  readonly archived?: true
}

export interface ScheduleSessionLookup {
  name(id: string): string | undefined
  archived(id: string): boolean
}

const STATUSES = new Set<string>(['active', 'paused', 'ended'])
const KINDS = new Set<string>(['after', 'at', 'every', 'daily', 'weekly', 'cron', 'rrule'])
const TARGETS = new Set<string>(['session', 'new_once', 'new'])
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v !== ''

/** Convert one host `ScheduleCatalogEntry` to an owner-safe row, or `undefined` when unrecognized. */
export function scheduleRow(raw: unknown, lookup: ScheduleSessionLookup): OwnerScheduleRow | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const r = raw as Record<string, unknown>
  if (!nonEmpty(r.id) || !nonEmpty(r.title) || typeof r.status !== 'string' || !STATUSES.has(r.status)) return undefined
  if (typeof r.kind !== 'string' || !KINDS.has(r.kind)) return undefined
  if (r.target === null || typeof r.target !== 'object' || Array.isArray(r.target)) return undefined
  const t = r.target as Record<string, unknown>
  if (typeof t.kind !== 'string' || !TARGETS.has(t.kind)) return undefined
  const target = t.kind as ScheduleTargetKind
  const session = target !== 'new' && nonEmpty(t.sessionId) ? t.sessionId : undefined
  if (target === 'session' && session === undefined) return undefined
  const sessionName = session === undefined ? undefined : lookup.name(session)
  const last = r.lastDelivery !== null && typeof r.lastDelivery === 'object' && !Array.isArray(r.lastDelivery)
    ? r.lastDelivery as Record<string, unknown> : undefined
  const status = r.status as ScheduleStatus
  return {
    id: r.id,
    title: r.title,
    status,
    ...(r.executionActive === true ? { running: true as const } : {}),
    kind: r.kind as ScheduleKind,
    ...(typeof r.everySeconds === 'number' && Number.isFinite(r.everySeconds) ? { everySeconds: r.everySeconds } : {}),
    ...(nonEmpty(r.time) ? { time: r.time } : {}),
    ...(nonEmpty(r.timeZone) ? { timeZone: r.timeZone } : {}),
    ...(Array.isArray(r.weekdays) && r.weekdays.every(n => typeof n === 'number' && Number.isSafeInteger(n)) ? { weekdays: [...r.weekdays] } : {}),
    ...(nonEmpty(r.expression) ? { expression: r.expression } : {}),
    ...(nonEmpty(r.rrule) ? { rrule: r.rrule } : {}),
    ...(status === 'active' && nonEmpty(r.scheduledAt) ? { nextAt: r.scheduledAt } : {}),
    ...(last !== undefined && nonEmpty(last.deliveredAt) ? { lastAt: last.deliveredAt } : {}),
    ...(last !== undefined && nonEmpty(last.scheduledAt) ? { lastDue: last.scheduledAt } : {}),
    ...(nonEmpty(r.updatedAt) ? { updatedAt: r.updatedAt } : {}),
    target,
    ...(session !== undefined ? { session } : {}),
    ...(nonEmpty(sessionName) ? { sessionName } : {}),
    ...(session !== undefined && lookup.archived(session) ? { archived: true as const } : {}),
  }
}
