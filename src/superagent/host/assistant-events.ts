/**
 * #931 R3a (design docs/design/931-team-assistant-remaining-design.md §2.3 A): when a team assistant is told something. This file
 * is the decision core only: given what the team looks like now and what was told before, which events are new. It reads no
 * host state, sets no timer and sends nothing; the host feeds it a snapshot once a beat and delivers what it returns.
 *
 * Edge-triggered: an event is told when a condition begins to hold (after its own hold time), and its recovery is told once when
 * it stops. A condition that keeps holding says nothing more. What was told is part of the state the host keeps, so a restart does
 * not tell it again. A state that is missing or unreadable is a fresh start: what is already true is adopted without telling it on
 * that first beat, and told once, as carried over, when it still holds a cooldown later, so a team that was already stuck when the
 * host came up is not left unannounced.
 *
 * A recovery needs evidence: the seat is loaded and known to be moving or to hold nothing, the team is seen moving. A seat that
 * is unloaded, has left the team or whose state is not known is not a recovery; what was told about it is kept as it was.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/assistant-events
 */

/** What can be told, in the order a message lists them. */
export const ASSISTANT_EVENT_CODES = ['IDLE', 'FREE', 'HALT', 'QUIET', 'PILE', 'JAM', 'CARD', 'FOCUS', 'BALANCE', 'SELF'] as const
export type AssistantEventCode = typeof ASSISTANT_EVENT_CODES[number]
/** BACK: a seat that was stuck is moving again; MOVE: the team that was still is moving again. */
export type RecoveryCode = 'BACK' | 'MOVE'

const MINUTE = 60_000
/** Which recovery each event has; CARD and SELF have none. */
const RECOVERY: Readonly<Record<AssistantEventCode, RecoveryCode | undefined>> = { IDLE: 'BACK', FREE: 'MOVE', HALT: 'MOVE', QUIET: 'MOVE', PILE: 'BACK', JAM: 'BACK', CARD: undefined, FOCUS: 'MOVE', BALANCE: 'BACK', SELF: undefined }

export interface EventConfig {
  readonly on: readonly AssistantEventCode[]
  /** A seat that holds open tickets stands idle, its last report not `ready`, this long. */
  readonly idleMin: number
  /** A member holds no ticket and stands idle this long. */
  readonly freeMin: number
  /** Every seat of the team stands idle and nothing waits for any of them, this long. */
  readonly haltMin: number
  /** Nothing on any ticket of the team changed this long. */
  readonly quietMin: number
  /** A seat has this many messages waiting for it. */
  readonly pile: number
  /** A card waits for the assistant this long. */
  readonly cardWaitMin: number
  /** What was already true when the listener began is told once, as carried over, if it still holds this long after. */
  readonly cooldownMin: number
  /** How many events the host tells the observer in an hour, at most: the rest wait for room and are told then. */
  readonly maxPerHour: number
}

export const DEFAULT_EVENT_CONFIG: EventConfig = { on: ASSISTANT_EVENT_CODES, idleMin: 10, freeMin: 5, haltMin: 5, quietMin: 15, pile: 3, cardWaitMin: 15, cooldownMin: 60, maxPerHour: 12 }
const MINUTES_MAX = 24 * 60
const PILE_MAX = 100
const PER_HOUR_MAX = 100
const NUMBER_KEYS = ['idleMin', 'freeMin', 'haltMin', 'quietMin', 'cardWaitMin', 'cooldownMin'] as const

/**
 * @param raw - the owner's thresholds (an object, possibly with only some of them), or undefined for the defaults.
 * @returns the thresholds with defaults filled in, or the reason one is refused.
 */
export function parseEventConfig(raw: unknown): EventConfig | string {
  if (raw === undefined) return DEFAULT_EVENT_CONFIG
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return 'thresholds must be an object'
  const given = raw as Record<string, unknown>
  const known = new Set<string>(['on', 'pile', 'maxPerHour', ...NUMBER_KEYS])
  const extra = Object.keys(given).find(key => !known.has(key))
  if (extra !== undefined) return `${extra} is not a threshold`
  const out: { -readonly [K in keyof EventConfig]: EventConfig[K] } = { ...DEFAULT_EVENT_CONFIG }
  for (const key of NUMBER_KEYS) {
    const value = given[key]
    if (value === undefined) continue
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MINUTES_MAX) return `${key} must be a whole number of minutes from 1 to ${String(MINUTES_MAX)}`
    out[key] = value
  }
  if (given.maxPerHour !== undefined) {
    if (typeof given.maxPerHour !== 'number' || !Number.isInteger(given.maxPerHour) || given.maxPerHour < 1 || given.maxPerHour > PER_HOUR_MAX) return `maxPerHour must be a whole number from 1 to ${String(PER_HOUR_MAX)}`
    out.maxPerHour = given.maxPerHour
  }
  if (given.pile !== undefined) {
    if (typeof given.pile !== 'number' || !Number.isInteger(given.pile) || given.pile < 1 || given.pile > PILE_MAX) return `pile must be a whole number from 1 to ${String(PILE_MAX)}`
    out.pile = given.pile
  }
  if (given.on !== undefined) {
    if (!Array.isArray(given.on) || given.on.some(code => !(ASSISTANT_EVENT_CODES as readonly unknown[]).includes(code))) return `on must list some of ${ASSISTANT_EVENT_CODES.join(', ')}`
    out.on = ASSISTANT_EVENT_CODES.filter(code => (given.on as unknown[]).includes(code))
  }
  return out
}

/** The team setting: whether the assistant is told these events at all (off unless the owner turns it on), and the thresholds. */
export interface AssistantEventsRule extends EventConfig { readonly enabled: boolean }

/**
 * @param raw - the settings value: an object with `enabled` and any of the thresholds, or null to clear it.
 * @returns the rule with defaults filled in, undefined for cleared, or the reason it is refused.
 */
export function parseAssistantEvents(raw: unknown): AssistantEventsRule | undefined | string {
  if (raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) return 'assistantEvents must be an object or null'
  const { enabled = false, ...thresholds } = raw as Record<string, unknown>
  if (typeof enabled !== 'boolean') return 'assistantEvents.enabled must be true or false'
  const config = parseEventConfig(thresholds)
  if (typeof config === 'string') return `assistantEvents: ${config}`
  return { enabled, ...config }
}

/** The rule as stored: one that cannot be read back is off, never half on. */
export function restoreAssistantEvents(raw: unknown): AssistantEventsRule | undefined {
  const rule = parseAssistantEvents(raw)
  return typeof rule === 'object' ? rule : undefined
}

/** #931 R3c: default cadence in minutes before `FOCUS` alerts on missing goal progress. */
export const TEAM_GOAL_DEFAULT_EVERY_MIN = 30
/** Maximum goal text length in Unicode code points. */
export const TEAM_GOAL_TEXT_MAX = 500
const TEAM_GOAL_NODE_RE = /^[A-Za-z0-9._:/-]{1,120}$/
const TEAM_GOAL_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/

/** #931 R3c: the team's static goal statement and cadence for `FOCUS`. Absent by default. */
export interface TeamGoalRule {
  readonly text: string
  /** Optional ygl-trees node id whose latest evidence timestamp is checked on each beat. */
  readonly node?: string
  /** Minutes without progress before `FOCUS` fires (integer 1..1440, default 30). */
  readonly everyMin: number
  /** Host-stamped ISO time when this goal took effect; never taken from a request. */
  readonly updatedAt?: string
}

/**
 * Parse a `TeamSettings.goal` update. `null` clears it; any `updatedAt` in the request is ignored (stamped by the host).
 */
export function parseTeamGoal(raw: unknown): TeamGoalRule | undefined | string {
  if (raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) return 'goal must be an object or null'
  const { text, node, everyMin, updatedAt: _stamp, ...unknown } = raw as Record<string, unknown>
  const extra = Object.keys(unknown)[0]
  if (extra !== undefined) return `goal.${extra} is not a setting`
  if (typeof text !== 'string') return 'goal.text must be a non-empty string'
  const trimmed = text.trim()
  if (trimmed === '' || [...trimmed].length > TEAM_GOAL_TEXT_MAX || TEAM_GOAL_CONTROL_RE.test(trimmed)) {
    return `goal.text must be 1 to ${String(TEAM_GOAL_TEXT_MAX)} plain characters`
  }
  let cleanNode: string | undefined
  if (node !== undefined && node !== null && node !== '') {
    if (typeof node !== 'string' || !TEAM_GOAL_NODE_RE.test(node.trim())) {
      return 'goal.node must be 1 to 120 plain identifier characters (letters, digits, . _ : / -)'
    }
    cleanNode = node.trim()
  }
  let cadence = TEAM_GOAL_DEFAULT_EVERY_MIN
  if (everyMin !== undefined) {
    if (typeof everyMin !== 'number' || !Number.isInteger(everyMin) || everyMin < 1 || everyMin > MINUTES_MAX) {
      return `goal.everyMin must be a whole number of minutes from 1 to ${String(MINUTES_MAX)}`
    }
    cadence = everyMin
  }
  return { text: trimmed, ...(cleanNode !== undefined ? { node: cleanNode } : {}), everyMin: cadence }
}

/** Stamp `updatedAt` on the host when a goal is first set or changed; keep the existing stamp when unchanged. */
export function stampTeamGoal(previous: TeamGoalRule | undefined, next: TeamGoalRule | undefined, now: string): TeamGoalRule | undefined {
  if (next === undefined) return undefined
  const { updatedAt: _drop, ...plain } = next
  const same = previous !== undefined && previous.text === plain.text && previous.node === plain.node && previous.everyMin === plain.everyMin
  const validPrev = same && typeof previous.updatedAt === 'string' && Number.isFinite(Date.parse(previous.updatedAt))
  return { ...plain, updatedAt: validPrev ? previous.updatedAt : now }
}

/** Restore a stored `TeamGoalRule` from disk; a corrupt value restores as absent. */
export function restoreTeamGoal(raw: unknown): TeamGoalRule | undefined {
  const rule = parseTeamGoal(raw)
  if (typeof rule !== 'object') return undefined
  const stamp = raw !== null && typeof raw === 'object' ? (raw as { updatedAt?: unknown }).updatedAt : undefined
  return typeof stamp === 'string' && Number.isFinite(Date.parse(stamp)) ? { ...rule, updatedAt: stamp } : rule
}

/** One seat of the team as the host sees it at this beat. Observers and assistants are never listed. */
export interface SeatSnapshot {
  readonly session: string
  readonly role: 'router' | 'member'
  readonly loaded: boolean
  /** True or false when the host knows whether the seat stands idle; undefined when it does not (a source that failed is not idle). */
  readonly idle: boolean | undefined
  /** How many open tickets it holds. */
  readonly openTickets: number
  /** The state its latest report named, if it has made one. */
  readonly lastReport?: string
  /** Messages waiting for it that it has not taken. */
  readonly queued: number
}

/** A waiting card the assistant may handle. */
export interface CardSnapshot {
  readonly id: string
  /** When it was raised, in ms. */
  readonly atMs: number
  readonly stale: boolean
}

/** #931 R3d: the two independent G8 balance dimensions that can trigger `BALANCE`. */
export const BALANCE_DIMENSIONS = ['lessons', 'negation'] as const
export type BalanceDimension = typeof BALANCE_DIMENSIONS[number]

/** #931 R3d: one local seat's G8 balance inputs (router, member, or observer itself; never remote or personal-assistant). */
export interface BalanceSeatSnapshot {
  readonly session: string
  readonly lessonsStatus: 'ok' | 'unavailable'
  readonly lessonsImbalanced: boolean
  readonly right?: number
  readonly wrong?: number
  readonly negationSufficient: boolean
  readonly negationExceeded: boolean
  readonly negationPer100: number
  readonly sampleChars: number
}

/** Explicit status of the optional ygl evidence probe for `FOCUS` (design §2.3 D). */
export type YglProbeStatus = 'fresh' | 'stale' | 'empty' | 'ygl-skipped'

/** #931 R3c: team goal progress inputs for the `FOCUS` condition on this beat. */
export interface GoalSnapshot {
  readonly text: string
  readonly node?: string
  readonly everyMin: number
  /** When the goal took effect (ms); prevents firing immediately on a newly set goal. */
  readonly updatedAtMs?: number
  /** Latest `ready` report timestamp (ms) on this team, or null when none exists yet. */
  readonly lastReadyAtMs: number | null
  /** Latest ygl evidence timestamp (ms) when probed successfully; null if none or skipped. */
  readonly yglEvidenceAtMs?: number | null
  readonly yglStatus: YglProbeStatus
  /** Short reason when `yglStatus === 'ygl-skipped'`. */
  readonly yglSkipReason?: string
}

/** #931 R3e: assistant self-scorecard breach summary for the `SELF` event (empty `breaches` when healthy). */
export interface SelfSnapshot {
  readonly breaches: readonly string[]
  readonly summary: string
}

export interface TeamSnapshot {
  readonly nowMs: number
  readonly seats: readonly SeatSnapshot[]
  /** The latest time anything changed on a ticket of the team, in ms; undefined when the host does not know. */
  readonly lastActivityMs: number | undefined
  readonly cards: readonly CardSnapshot[]
  /** Optional G8 balance snapshot per local seat (including observer); absent means BALANCE is not evaluated. */
  readonly balance?: readonly BalanceSeatSnapshot[]
  /** Present only when `TeamSettings.goal` is configured; absent means `FOCUS` never fires. */
  readonly goal?: GoalSnapshot
  /** Optional self-scorecard breach summary for the `SELF` event. */
  readonly self?: SelfSnapshot
}

/** What the host keeps between beats. */
export interface EngineState {
  readonly v: 1
  /** False until one beat has been taken: that beat adopts what is already true without telling it. */
  readonly baselined: boolean
  /** `since`: when it began to hold (for an adopted one, when it was adopted). `unknownSince`: when it last could not be judged. `balanceDims`: triggering dimension(s) awaiting recovery evidence for `BALANCE`. */
  readonly conditions: Readonly<Record<string, { readonly since: number; readonly told: 'told' | 'adopted' | undefined; readonly unknownSince?: number; readonly balanceDims?: readonly BalanceDimension[] }>>
  /** `adoptedAt`: the card was already there when the listener began, and has not been told yet. */
  readonly cards: Readonly<Record<string, { readonly stale: boolean; readonly waitTold: boolean; readonly adoptedAt?: number }>>
}
/** A condition whose seat or team cannot be judged for this long is dropped without a word. */
const UNKNOWN_FORGET_MS = 24 * 60 * MINUTE

export const FRESH_STATE: EngineState = { v: 1, baselined: false, conditions: {}, cards: {} }

/**
 * @param raw - what the host read back from its file.
 * @returns the state, or a fresh one when the file is missing or not a state this code wrote.
 */
export function parseEngineState(raw: unknown): EngineState {
  if (raw === null || typeof raw !== 'object') return FRESH_STATE
  const r = raw as Record<string, unknown>
  if (r.v !== 1 || typeof r.baselined !== 'boolean' || r.conditions === null || typeof r.conditions !== 'object' || r.cards === null || typeof r.cards !== 'object') return FRESH_STATE
  const conditions: Record<string, { since: number; told: 'told' | 'adopted' | undefined; unknownSince?: number; balanceDims?: readonly BalanceDimension[] }> = {}
  for (const [key, value] of Object.entries(r.conditions as Record<string, unknown>)) {
    const entry = value as { since?: unknown; told?: unknown; unknownSince?: unknown; balanceDims?: unknown } | null
    if (entry === null || typeof entry !== 'object' || typeof entry.since !== 'number' || !Number.isFinite(entry.since)) return FRESH_STATE
    if (entry.told !== undefined && entry.told !== 'told' && entry.told !== 'adopted') return FRESH_STATE
    if (entry.unknownSince !== undefined && (typeof entry.unknownSince !== 'number' || !Number.isFinite(entry.unknownSince))) return FRESH_STATE
    let balanceDims: readonly BalanceDimension[] | undefined
    if (entry.balanceDims !== undefined) {
      if (!Array.isArray(entry.balanceDims) || entry.balanceDims.length === 0 || entry.balanceDims.some(dim => !(BALANCE_DIMENSIONS as readonly unknown[]).includes(dim))) return FRESH_STATE
      balanceDims = BALANCE_DIMENSIONS.filter(dim => (entry.balanceDims as unknown[]).includes(dim))
    }
    conditions[key] = {
      since: entry.since,
      told: entry.told as 'told' | 'adopted' | undefined,
      ...(entry.unknownSince !== undefined ? { unknownSince: entry.unknownSince } : {}),
      ...(balanceDims !== undefined ? { balanceDims } : {}),
    }
  }
  const cards: Record<string, { stale: boolean; waitTold: boolean; adoptedAt?: number }> = {}
  for (const [key, value] of Object.entries(r.cards as Record<string, unknown>)) {
    const entry = value as { stale?: unknown; waitTold?: unknown; adoptedAt?: unknown } | null
    if (entry === null || typeof entry !== 'object' || typeof entry.stale !== 'boolean' || typeof entry.waitTold !== 'boolean') return FRESH_STATE
    if (entry.adoptedAt !== undefined && (typeof entry.adoptedAt !== 'number' || !Number.isFinite(entry.adoptedAt))) return FRESH_STATE
    cards[key] = { stale: entry.stale, waitTold: entry.waitTold, ...(entry.adoptedAt !== undefined ? { adoptedAt: entry.adoptedAt } : {}) }
  }
  return { v: 1, baselined: r.baselined, conditions, cards }
}

export interface AssistantEvent {
  /** The event, or the recovery of it. */
  readonly code: AssistantEventCode | RecoveryCode
  /** For a recovery: the event that ended. */
  readonly of?: AssistantEventCode
  /** The seat or the card it is about; absent for the whole team. */
  readonly subject?: string
  readonly detail: Readonly<Record<string, string | number | boolean>>
}

interface Condition { readonly code: AssistantEventCode; readonly subject?: string; readonly key: string; readonly holdMs: number; readonly detail: Record<string, string | number | boolean>; readonly balanceDims?: readonly BalanceDimension[] }

const keyOf = (code: AssistantEventCode, subject?: string): string => subject === undefined ? code : `${code}:${subject}`

function balanceDimRecovered(dim: BalanceDimension, row: BalanceSeatSnapshot | undefined): boolean {
  if (row === undefined) return false
  return dim === 'lessons'
    ? row.lessonsStatus === 'ok' && !row.lessonsImbalanced
    : row.negationSufficient && !row.negationExceeded
}

function mergeBalanceDims(
  prevDims: readonly BalanceDimension[] | undefined,
  activeDims: readonly BalanceDimension[],
  row: BalanceSeatSnapshot | undefined,
): readonly BalanceDimension[] {
  const keep = new Set<BalanceDimension>(activeDims)
  for (const dim of prevDims ?? []) {
    if (!balanceDimRecovered(dim, row)) keep.add(dim)
  }
  return BALANCE_DIMENSIONS.filter(dim => keep.has(dim))
}

function remainingBalanceDims(
  prevDims: readonly BalanceDimension[] | undefined,
  row: BalanceSeatSnapshot | undefined,
): readonly BalanceDimension[] {
  const target: readonly BalanceDimension[] = prevDims !== undefined && prevDims.length > 0 ? prevDims : BALANCE_DIMENSIONS
  return target.filter(dim => !balanceDimRecovered(dim, row))
}

function latestGoalProgressMs(goal: GoalSnapshot): number | undefined {
  const times: number[] = []
  if (typeof goal.lastReadyAtMs === 'number' && Number.isFinite(goal.lastReadyAtMs)) times.push(goal.lastReadyAtMs)
  if (goal.yglStatus !== 'ygl-skipped' && typeof goal.yglEvidenceAtMs === 'number' && Number.isFinite(goal.yglEvidenceAtMs)) times.push(goal.yglEvidenceAtMs)
  return times.length > 0 ? Math.max(...times) : undefined
}

const GOAL_DETAIL_MAX = 120
const shortGoal = (text: string): string => text.length <= GOAL_DETAIL_MAX ? text : `${text.slice(0, GOAL_DETAIL_MAX - 1)}…`

/** The conditions that hold at this beat. */
function conditionsOf(snap: TeamSnapshot, cfg: EventConfig): Condition[] {
  const out: Condition[] = []
  const on = new Set(cfg.on)
  const add = (code: AssistantEventCode, holdMs: number, detail: Record<string, string | number | boolean>, subject?: string, balanceDims?: readonly BalanceDimension[]): void => {
    if (on.has(code)) out.push({ code, subject, key: keyOf(code, subject), holdMs, detail, ...(balanceDims !== undefined ? { balanceDims } : {}) })
  }
  for (const seat of snap.seats) {
    if (seat.loaded && seat.idle === true && seat.openTickets > 0 && seat.lastReport !== 'ready') add('IDLE', cfg.idleMin * MINUTE, { openTickets: seat.openTickets, ...(seat.lastReport !== undefined ? { lastReport: seat.lastReport } : {}) }, seat.session)
    if (seat.role === 'member' && seat.loaded && seat.idle === true && seat.openTickets === 0) add('FREE', cfg.freeMin * MINUTE, {}, seat.session)
    if (seat.queued >= cfg.pile) add('PILE', 0, { queued: seat.queued }, seat.session)
    // Seen on an earlier beat too: one beat of it is not a jam.
    if (seat.loaded && seat.idle === true && seat.queued > 0) add('JAM', 1, { queued: seat.queued }, seat.session)
  }
  const loaded = snap.seats.filter(seat => seat.loaded)
  if (loaded.length > 0 && loaded.every(seat => seat.idle === true) && snap.seats.every(seat => seat.queued === 0)) add('HALT', cfg.haltMin * MINUTE, { seats: loaded.length })
  if (snap.lastActivityMs !== undefined && snap.nowMs - snap.lastActivityMs >= cfg.quietMin * MINUTE) add('QUIET', 0, { quietMinutes: Math.floor((snap.nowMs - snap.lastActivityMs) / MINUTE) })
  if (snap.goal !== undefined) {
    const goal = snap.goal
    const everyMs = goal.everyMin * MINUTE
    const progressMs = latestGoalProgressMs(goal)
    const baselineMs = progressMs !== undefined
      ? (goal.updatedAtMs !== undefined && Number.isFinite(goal.updatedAtMs) ? Math.max(progressMs, goal.updatedAtMs) : progressMs)
      : (goal.updatedAtMs !== undefined && Number.isFinite(goal.updatedAtMs) ? goal.updatedAtMs : undefined)
    const overdue = baselineMs === undefined || snap.nowMs - baselineMs >= everyMs
    if (overdue) {
      const staleMinutes = baselineMs === undefined ? goal.everyMin : Math.floor((snap.nowMs - baselineMs) / MINUTE)
      add('FOCUS', 0, {
        everyMin: goal.everyMin,
        staleMinutes,
        goal: shortGoal(goal.text),
        yglStatus: goal.yglStatus,
        ...(goal.node !== undefined ? { node: goal.node } : {}),
        ...(goal.yglStatus === 'ygl-skipped' && goal.yglSkipReason !== undefined && goal.yglSkipReason !== '' ? { yglSkipReason: goal.yglSkipReason } : {}),
      })
    }
  }
  for (const row of snap.balance ?? []) {
    const lessonsBad = row.lessonsStatus === 'ok' && row.lessonsImbalanced
    const negationBad = row.negationSufficient && row.negationExceeded
    if (lessonsBad || negationBad) {
      const dims: BalanceDimension[] = [
        ...(lessonsBad ? ['lessons' as const] : []),
        ...(negationBad ? ['negation' as const] : []),
      ]
      add('BALANCE', 0, {
        lessonsStatus: row.lessonsStatus,
        lessonsImbalanced: lessonsBad,
        negationExceeded: negationBad,
        negationPer100: row.negationPer100,
        sampleChars: row.sampleChars,
        ...(row.lessonsStatus === 'ok' && row.right !== undefined && row.wrong !== undefined ? { right: row.right, wrong: row.wrong } : {}),
      }, row.session, dims)
    }
  }
  if (snap.self !== undefined && snap.self.breaches.length > 0) {
    add('SELF', 0, { breaches: snap.self.breaches.join(','), count: snap.self.breaches.length, summary: snap.self.summary })
  }
  return out
}

const rank = (event: AssistantEvent): number => ASSISTANT_EVENT_CODES.indexOf((event.of ?? event.code) as AssistantEventCode) * 2 + (event.of === undefined ? 0 : 1)

/**
 * Whether the snapshot shows that a condition that held has ended, or only that it can no longer be judged.
 * @returns true: evidence it ended (the seat is loaded and known to be moving or to hold nothing; the team is seen moving);
 * false: it cannot be told (the seat is unloaded, gone, or its state is not known; no activity time).
 */
function recovered(key: string, snap: TeamSnapshot, cfg: EventConfig, balanceDims?: readonly BalanceDimension[]): boolean {
  const code = key.split(':')[0] as AssistantEventCode
  const subject = key.includes(':') ? key.slice(key.indexOf(':') + 1) : undefined
  const seat = subject === undefined ? undefined : snap.seats.find(item => item.session === subject)
  const known = seat !== undefined && seat.loaded && seat.idle !== undefined
  switch (code) {
    case 'IDLE': return known // it was told only while the seat stood idle with tickets and no ready report; it is loaded and known now and that no longer holds
    case 'FREE': return known
    case 'JAM': return known
    case 'PILE': return seat !== undefined && seat.loaded && seat.queued < cfg.pile
    // A message waiting for a seat is not the team moving: it would be a JAM a beat later. Only a loaded seat found at work is.
    case 'HALT': return snap.seats.some(item => item.loaded && item.idle === false)
    case 'QUIET': return snap.lastActivityMs !== undefined && snap.nowMs - snap.lastActivityMs < cfg.quietMin * MINUTE
    case 'CARD': return true
    case 'FOCUS': {
      if (snap.goal === undefined) return false
      const progressMs = latestGoalProgressMs(snap.goal)
      return progressMs !== undefined && snap.nowMs - progressMs < snap.goal.everyMin * MINUTE
    }
    case 'BALANCE': {
      const row = subject === undefined ? undefined : snap.balance?.find(item => item.session === subject)
      return remainingBalanceDims(balanceDims, row).length === 0
    }
    case 'SELF': return true
  }
}

/** What names one event for the host to count and to hold back: the code (or recovery), what it is about and, for a card, why. */
export function eventKey(event: Pick<AssistantEvent, 'code' | 'of' | 'subject' | 'detail'>): string {
  return `${event.code}${event.of !== undefined ? `(${event.of})` : ''}:${event.subject ?? ''}:${typeof event.detail.reason === 'string' ? event.detail.reason : ''}`
}

/**
 * One beat.
 * @param prev - what the host kept from the last beat.
 * @param snap - the team now.
 * @param cfg - the thresholds and which events are on.
 * @param allowed - whether an event may be told at this beat (the hourly limit): one that may not is left exactly as it was in the
 * state, so the next beat that has room tells it. Absent: every event.
 * @returns the events to tell together in one message (none when nothing changed), and the state to keep.
 */
export function stepAssistantEvents(prev: EngineState, snap: TeamSnapshot, cfg: EventConfig, allowed: (key: string) => boolean = () => true): { events: AssistantEvent[]; state: EngineState } {
  const events: AssistantEvent[] = []
  /** Tells an event if it may be told at this beat; false leaves whatever it would have changed as it was. */
  const tell = (event: AssistantEvent): boolean => { if (!allowed(eventKey(event))) return false; events.push(event); return true }
  const conditions: Record<string, { since: number; told: 'told' | 'adopted' | undefined; unknownSince?: number; balanceDims?: readonly BalanceDimension[] }> = {}
  const active = conditionsOf(snap, cfg)
  for (const cond of active) {
    const before = prev.conditions[cond.key]
    const since = before?.since ?? snap.nowMs
    let told = before?.told
    if (told === undefined && snap.nowMs - since >= cond.holdMs) {
      // A condition that holds the moment it is first seen, on the first beat ever, was there before the assistant was listening.
      if (!prev.baselined && before === undefined && cond.holdMs === 0) told = 'adopted'
      else if (tell({ code: cond.code, ...(cond.subject !== undefined ? { subject: cond.subject } : {}), detail: cond.detail })) told = 'told'
    } else if (told === 'adopted' && snap.nowMs - since >= cfg.cooldownMin * MINUTE) {
      // Still holding a cooldown after it was adopted: the team was already in this state when the host came up. Tell it once.
      if (tell({ code: cond.code, ...(cond.subject !== undefined ? { subject: cond.subject } : {}), detail: { ...cond.detail, carriedOver: true } })) told = 'told'
    }
    let balanceDims: readonly BalanceDimension[] | undefined
    if (cond.code === 'BALANCE') {
      const row = cond.subject === undefined ? undefined : snap.balance?.find(item => item.session === cond.subject)
      balanceDims = mergeBalanceDims(before?.balanceDims, cond.balanceDims ?? [], row)
    }
    conditions[cond.key] = { since, told, ...(balanceDims !== undefined ? { balanceDims } : {}) }
  }
  const stillActive = new Set(active.map(cond => cond.key))
  for (const [key, entry] of Object.entries(prev.conditions)) {
    if (stillActive.has(key)) continue
    const code = key.split(':')[0] as AssistantEventCode
    if (entry.told === undefined) continue // not yet told: it starts over if it comes back
    if (!cfg.on.includes(code)) continue
    // If the owner cleared or rewrote TeamSettings.goal so FOCUS is no longer configured (or has no progress yet), drop it without emitting a spurious MOVE.
    if (code === 'FOCUS' && (snap.goal === undefined || !recovered(key, snap, cfg))) continue
    if (code === 'BALANCE') {
      const subject = key.includes(':') ? key.slice(key.indexOf(':') + 1) : undefined
      const row = subject === undefined ? undefined : snap.balance?.find(item => item.session === subject)
      const remaining = remainingBalanceDims(entry.balanceDims, row)
      if (remaining.length > 0) {
        const unknownSince = entry.unknownSince ?? snap.nowMs
        if (snap.nowMs - unknownSince < UNKNOWN_FORGET_MS) conditions[key] = { since: entry.since, told: entry.told, unknownSince, balanceDims: remaining }
        continue
      }
    } else if (!recovered(key, snap, cfg, entry.balanceDims)) {
      // No evidence it ended: keep it as it was, so a seat that comes back stuck is not told again, and a flicker is not a recovery.
      const unknownSince = entry.unknownSince ?? snap.nowMs
      if (snap.nowMs - unknownSince < UNKNOWN_FORGET_MS) conditions[key] = { since: entry.since, told: entry.told, unknownSince }
      continue
    }
    const recovery = RECOVERY[code]
    if (recovery === undefined || entry.told !== 'told') continue
    const subject = key.includes(':') ? key.slice(key.indexOf(':') + 1) : undefined
    // A recovery that may not be told yet stays as it was, and is told on a beat that has room.
    if (!tell({ code: recovery, of: code, ...(subject !== undefined ? { subject } : {}), detail: {} })) {
      conditions[key] = {
        since: entry.since,
        told: entry.told,
        ...(entry.unknownSince !== undefined ? { unknownSince: entry.unknownSince } : {}),
        ...(entry.balanceDims !== undefined ? { balanceDims: entry.balanceDims } : {}),
      }
    }
  }
  const cards: Record<string, { stale: boolean; waitTold: boolean; adoptedAt?: number }> = {}
  if (cfg.on.includes('CARD')) {
    for (const card of snap.cards) {
      const before = prev.cards[card.id]
      const waited = snap.nowMs - card.atMs >= cfg.cardWaitMin * MINUTE
      const silent = !prev.baselined && before === undefined
      let waitTold = before?.waitTold ?? false
      let adoptedAt = before?.adoptedAt
      let stale = card.stale
      if (before === undefined) {
        if (silent) adoptedAt = snap.nowMs
        else if (!tell({ code: 'CARD', subject: card.id, detail: { reason: 'new' } })) continue // not recorded: it is new again on a beat with room
      } else if (card.stale && !before.stale) {
        if (!tell({ code: 'CARD', subject: card.id, detail: { reason: 'stale' } })) stale = before.stale
      }
      if (!waitTold && waited) {
        if (silent) waitTold = true
        else if (tell({ code: 'CARD', subject: card.id, detail: { reason: 'waiting', minutes: Math.floor((snap.nowMs - card.atMs) / MINUTE) } })) { waitTold = true; adoptedAt = undefined }
      }
      // A card that was already waiting when the listener began is told once, a cooldown later, if it is still there.
      if (adoptedAt !== undefined && !silent && snap.nowMs - adoptedAt >= cfg.cooldownMin * MINUTE) {
        if (tell({ code: 'CARD', subject: card.id, detail: { reason: 'carried-over', minutes: Math.floor((snap.nowMs - card.atMs) / MINUTE) } })) adoptedAt = undefined
      }
      cards[card.id] = { stale, waitTold, ...(adoptedAt !== undefined ? { adoptedAt } : {}) }
    }
  }
  const byCode = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0)
  events.sort((a, b) => rank(a) - rank(b) || byCode(a.subject ?? '', b.subject ?? '') || byCode(String(a.detail.reason ?? ''), String(b.detail.reason ?? '')))
  return { events, state: { v: 1, baselined: true, conditions, cards } }
}
