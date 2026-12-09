/**
 * #931 R3a (design docs/design/931-team-assistant-remaining-design.md §2.3 A): when a team assistant is told something. This file
 * is the decision core only: given what the team looks like now and what was told before, which events are new. It reads no
 * host state, sets no timer and sends nothing; the host feeds it a snapshot once a beat and delivers what it returns.
 *
 * Edge-triggered: an event is told when a condition begins to hold (after its own hold time), and its recovery is told once when
 * it stops. A condition that keeps holding says nothing more. What was told is part of the state the host keeps, so a restart does
 * not tell it again; a state that is missing or unreadable is a fresh start, which adopts what is already true without telling it.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/assistant-events
 */

/** What can be told, in the order a message lists them. */
export const ASSISTANT_EVENT_CODES = ['IDLE', 'FREE', 'HALT', 'QUIET', 'PILE', 'JAM', 'CARD'] as const
export type AssistantEventCode = typeof ASSISTANT_EVENT_CODES[number]
/** BACK: a seat that was stuck is moving again; MOVE: the team that was still is moving again. */
export type RecoveryCode = 'BACK' | 'MOVE'

const MINUTE = 60_000
/** Which recovery each event has; CARD has none. */
const RECOVERY: Readonly<Record<AssistantEventCode, RecoveryCode | undefined>> = { IDLE: 'BACK', FREE: 'MOVE', HALT: 'MOVE', QUIET: 'MOVE', PILE: 'BACK', JAM: 'BACK', CARD: undefined }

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
}

export const DEFAULT_EVENT_CONFIG: EventConfig = { on: ASSISTANT_EVENT_CODES, idleMin: 10, freeMin: 5, haltMin: 5, quietMin: 15, pile: 3, cardWaitMin: 15 }
const MINUTES_MAX = 24 * 60
const PILE_MAX = 100
const NUMBER_KEYS = ['idleMin', 'freeMin', 'haltMin', 'quietMin', 'cardWaitMin'] as const

/**
 * @param raw - the owner's thresholds (an object, possibly with only some of them), or undefined for the defaults.
 * @returns the thresholds with defaults filled in, or the reason one is refused.
 */
export function parseEventConfig(raw: unknown): EventConfig | string {
  if (raw === undefined) return DEFAULT_EVENT_CONFIG
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return 'thresholds must be an object'
  const given = raw as Record<string, unknown>
  const known = new Set<string>(['on', 'pile', ...NUMBER_KEYS])
  const extra = Object.keys(given).find(key => !known.has(key))
  if (extra !== undefined) return `${extra} is not a threshold`
  const out: { -readonly [K in keyof EventConfig]: EventConfig[K] } = { ...DEFAULT_EVENT_CONFIG }
  for (const key of NUMBER_KEYS) {
    const value = given[key]
    if (value === undefined) continue
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MINUTES_MAX) return `${key} must be a whole number of minutes from 1 to ${String(MINUTES_MAX)}`
    out[key] = value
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

export interface TeamSnapshot {
  readonly nowMs: number
  readonly seats: readonly SeatSnapshot[]
  /** The latest time anything changed on a ticket of the team, in ms; undefined when the host does not know. */
  readonly lastActivityMs: number | undefined
  readonly cards: readonly CardSnapshot[]
}

/** What the host keeps between beats. */
export interface EngineState {
  readonly v: 1
  /** False until one beat has been taken: that beat adopts what is already true without telling it. */
  readonly baselined: boolean
  readonly conditions: Readonly<Record<string, { readonly since: number; readonly told: 'told' | 'adopted' | undefined }>>
  readonly cards: Readonly<Record<string, { readonly stale: boolean; readonly waitTold: boolean }>>
}

export const FRESH_STATE: EngineState = { v: 1, baselined: false, conditions: {}, cards: {} }

/**
 * @param raw - what the host read back from its file.
 * @returns the state, or a fresh one when the file is missing or not a state this code wrote.
 */
export function parseEngineState(raw: unknown): EngineState {
  if (raw === null || typeof raw !== 'object') return FRESH_STATE
  const r = raw as Record<string, unknown>
  if (r.v !== 1 || typeof r.baselined !== 'boolean' || r.conditions === null || typeof r.conditions !== 'object' || r.cards === null || typeof r.cards !== 'object') return FRESH_STATE
  const conditions: Record<string, { since: number; told: 'told' | 'adopted' | undefined }> = {}
  for (const [key, value] of Object.entries(r.conditions as Record<string, unknown>)) {
    const entry = value as { since?: unknown; told?: unknown } | null
    if (entry === null || typeof entry !== 'object' || typeof entry.since !== 'number' || !Number.isFinite(entry.since)) return FRESH_STATE
    if (entry.told !== undefined && entry.told !== 'told' && entry.told !== 'adopted') return FRESH_STATE
    conditions[key] = { since: entry.since, told: entry.told as 'told' | 'adopted' | undefined }
  }
  const cards: Record<string, { stale: boolean; waitTold: boolean }> = {}
  for (const [key, value] of Object.entries(r.cards as Record<string, unknown>)) {
    const entry = value as { stale?: unknown; waitTold?: unknown } | null
    if (entry === null || typeof entry !== 'object' || typeof entry.stale !== 'boolean' || typeof entry.waitTold !== 'boolean') return FRESH_STATE
    cards[key] = { stale: entry.stale, waitTold: entry.waitTold }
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

interface Condition { readonly code: AssistantEventCode; readonly subject?: string; readonly key: string; readonly holdMs: number; readonly detail: Record<string, string | number | boolean> }

const keyOf = (code: AssistantEventCode, subject?: string): string => subject === undefined ? code : `${code}:${subject}`

/** The conditions that hold at this beat. */
function conditionsOf(snap: TeamSnapshot, cfg: EventConfig): Condition[] {
  const out: Condition[] = []
  const on = new Set(cfg.on)
  const add = (code: AssistantEventCode, holdMs: number, detail: Record<string, string | number | boolean>, subject?: string): void => { if (on.has(code)) out.push({ code, subject, key: keyOf(code, subject), holdMs, detail }) }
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
  return out
}

const rank = (event: AssistantEvent): number => ASSISTANT_EVENT_CODES.indexOf((event.of ?? event.code) as AssistantEventCode) * 2 + (event.of === undefined ? 0 : 1)

/**
 * One beat.
 * @param prev - what the host kept from the last beat.
 * @param snap - the team now.
 * @param cfg - the thresholds and which events are on.
 * @returns the events to tell together in one message (none when nothing changed), and the state to keep.
 */
export function stepAssistantEvents(prev: EngineState, snap: TeamSnapshot, cfg: EventConfig): { events: AssistantEvent[]; state: EngineState } {
  const events: AssistantEvent[] = []
  const conditions: Record<string, { since: number; told: 'told' | 'adopted' | undefined }> = {}
  const active = conditionsOf(snap, cfg)
  for (const cond of active) {
    const before = prev.conditions[cond.key]
    const since = before?.since ?? snap.nowMs
    let told = before?.told
    if (told === undefined && snap.nowMs - since >= cond.holdMs) {
      // A condition that holds the moment it is first seen, on the first beat ever, was there before the assistant was listening.
      if (!prev.baselined && before === undefined && cond.holdMs === 0) told = 'adopted'
      else { told = 'told'; events.push({ code: cond.code, ...(cond.subject !== undefined ? { subject: cond.subject } : {}), detail: cond.detail }) }
    }
    conditions[cond.key] = { since, told }
  }
  const stillActive = new Set(active.map(cond => cond.key))
  for (const [key, entry] of Object.entries(prev.conditions)) {
    if (stillActive.has(key) || entry.told !== 'told') continue
    const code = key.split(':')[0] as AssistantEventCode
    const recovery = RECOVERY[code]
    if (recovery === undefined || !cfg.on.includes(code)) continue
    const subject = key.includes(':') ? key.slice(key.indexOf(':') + 1) : undefined
    events.push({ code: recovery, of: code, ...(subject !== undefined ? { subject } : {}), detail: {} })
  }
  const cards: Record<string, { stale: boolean; waitTold: boolean }> = {}
  if (cfg.on.includes('CARD')) {
    for (const card of snap.cards) {
      const before = prev.cards[card.id]
      const waited = snap.nowMs - card.atMs >= cfg.cardWaitMin * MINUTE
      const silent = !prev.baselined && before === undefined
      let waitTold = before?.waitTold ?? false
      if (before === undefined) {
        if (!silent) events.push({ code: 'CARD', subject: card.id, detail: { reason: 'new' } })
      } else if (card.stale && !before.stale) events.push({ code: 'CARD', subject: card.id, detail: { reason: 'stale' } })
      if (!waitTold && waited) { waitTold = true; if (!silent) events.push({ code: 'CARD', subject: card.id, detail: { reason: 'waiting', minutes: Math.floor((snap.nowMs - card.atMs) / MINUTE) } }) }
      cards[card.id] = { stale: card.stale, waitTold }
    }
  }
  events.sort((a, b) => rank(a) - rank(b) || (a.subject ?? '').localeCompare(b.subject ?? '') || String(a.detail.reason ?? '').localeCompare(String(b.detail.reason ?? '')))
  return { events, state: { v: 1, baselined: true, conditions, cards } }
}
