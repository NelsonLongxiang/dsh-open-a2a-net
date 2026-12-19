/**
 * #931 R3a-2b: the beat of the assistant events. Once a minute the host asks this for a look at the team, hands it to the
 * decision core (assistant-events.ts), tells the observer what is new in one message, and keeps what was told in a file so a
 * restart tells nothing twice. It reads nothing itself: the host supplies the team's snapshot, the place to keep the state and
 * the way to reach the observer, so each can be driven by a test.
 *
 * Quiet by default: nothing runs unless the owner has turned `assistantEvents` on, and turning it off forgets what was kept, so
 * turning it on again begins as a fresh listener. A beat that cannot see the team (a source failed, the team is paused, the host
 * has just started) or has no observer to tell changes nothing. What was not delivered is not kept as told: the next beat says it.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/assistant-events-runner
 */

import { createHash } from 'node:crypto'
import { eventKey, FRESH_STATE, parseEngineState, stepAssistantEvents, type AssistantEvent, type AssistantEventsRule, type EngineState, type TeamSnapshot } from './assistant-events.ts'
import type { ScorecardFlowInput } from './assistant-scorecard.ts'

/** How often the host takes a beat. */
export const ASSISTANT_EVENTS_BEAT_MS = 60_000
/** How long an event may wait for the observer to settle it, and how long the limit looks back: an hour (the same quiet period as the health check). */
export const ASSISTANT_EVENTS_HOUR_MS = 3_600_000
/** Default timeout for an optional async ygl evidence probe so a slow ygl call never blocks a beat. */
export const YGL_PROBE_TIMEOUT_MS = 3_000

/** #931 R3c (design §2.3 D): result of an optional ygl evidence probe for `TeamSettings.goal.node`. */
export type YglEvidenceProbeResult =
  | { readonly ok: true; readonly latestEvidenceAt: number | null }
  | { readonly ok: false; readonly reason: string }

/** #931 R3c: optional injectable probe checking latest ygl evidence timestamp (ms) for `goal.node`. */
export type YglEvidenceProbe = (nodeId: string) => YglEvidenceProbeResult | Promise<YglEvidenceProbeResult>

/** The token an event carries, so the host can see the observer acted on it. */
export const eventToken = (id: string): string => `[助理事件 ${id}]`
const TOKEN = /\[助理事件 ([0-9a-f]{8})\]/g

/** Lightweight bounded flow counters kept by the runner for the R3e scorecard (`teamFlow` layer). */
export interface RunnerFlowCounters {
  readonly freeMinutes: number
  readonly haltMinutes: number
  readonly pileCount: number
  readonly jamCount: number
  readonly responseDelaysMs: readonly number[]
}
const EMPTY_FLOW: RunnerFlowCounters = { freeMinutes: 0, haltMinutes: 0, pileCount: 0, jamCount: 0, responseDelaysMs: [] }
const FLOW_DELAYS_MAX = 200

/** An event the observer was told and has not settled. */
export interface OpenEvent { readonly id: string; readonly key: string; /** The line it was told with, for the owner's card. */ readonly line: string; readonly toldAt: number; /** The sessions it was told to. */ readonly to: readonly string[] }
/** What the runner keeps besides the engine's state. */
interface RunnerKept { readonly open: readonly OpenEvent[]; /** When events were told, within the last hour. */ readonly toldAt: readonly number[]; /** Since when nobody could be told (events wait for it). */ readonly undeliveredSince?: number; readonly flow?: RunnerFlowCounters }

export interface RunnerDeps {
  /** The owner's rule; undefined or `enabled: false` is off. */
  readonly rule: () => AssistantEventsRule | undefined
  /** The sessions to tell: the team's observers. */
  readonly observers: () => readonly string[]
  /** The team now, or undefined when it cannot be seen at this beat. */
  readonly snapshot: () => TeamSnapshot | undefined
  /** Whether the session took the message. */
  readonly deliver: (session: string, text: string) => boolean
  /** What was kept: what the file holds (undefined when there is none), a way to write it, and to forget it. */
  readonly kept: { readonly read: () => unknown; readonly write: (data: object) => void; readonly clear: () => void }
  /** Puts an event the observer did not settle in an hour (or that nobody could be told for an hour) in front of the owner; false when no card could be raised, and it is tried again. */
  readonly escalate: (item: { readonly token: string; readonly text: string; readonly why: 'unsettled' | 'undelivered' }) => boolean
  readonly now: () => string
  readonly logger: { readonly info: (format: string, ...args: unknown[]) => void; readonly warn: (format: string, ...args: unknown[]) => void }
  /** #931 R3c: optional ygl evidence probe for `FOCUS` when `TeamSettings.goal.node` is set. Absent or failing degrades to `ygl-skipped`. */
  readonly yglEvidenceProbe?: YglEvidenceProbe
  /** Optional timeout (ms) for async `yglEvidenceProbe`; defaults to `YGL_PROBE_TIMEOUT_MS`. */
  readonly yglProbeTimeoutMs?: number
}

const MINUTE = 60_000

/** Apply the outcome of an optional ygl evidence probe to `snap.goal`, always setting explicit `yglStatus` (never silently treating a missing/failed probe as no progress). */
export function applyYglProbeResult(snap: TeamSnapshot, result: YglEvidenceProbeResult | undefined): TeamSnapshot {
  if (snap.goal === undefined) return snap
  if (snap.goal.node === undefined || result === undefined) {
    return {
      ...snap,
      goal: {
        ...snap.goal,
        yglEvidenceAtMs: null,
        yglStatus: 'ygl-skipped',
        ...(snap.goal.node !== undefined && result === undefined ? { yglSkipReason: snap.goal.yglSkipReason ?? 'no-ygl-probe' } : {}),
      },
    }
  }
  if (!result.ok) {
    const reason = typeof result.reason === 'string' && result.reason.trim() !== '' ? result.reason.trim().slice(0, 120) : 'probe-failed'
    return { ...snap, goal: { ...snap.goal, yglEvidenceAtMs: null, yglStatus: 'ygl-skipped', yglSkipReason: reason } }
  }
  if (result.latestEvidenceAt === null) {
    return { ...snap, goal: { ...snap.goal, yglEvidenceAtMs: null, yglStatus: 'empty', yglSkipReason: undefined } }
  }
  if (typeof result.latestEvidenceAt !== 'number' || !Number.isFinite(result.latestEvidenceAt)) {
    return { ...snap, goal: { ...snap.goal, yglEvidenceAtMs: null, yglStatus: 'ygl-skipped', yglSkipReason: 'invalid-timestamp' } }
  }
  const fresh = snap.nowMs - result.latestEvidenceAt < snap.goal.everyMin * MINUTE
  return {
    ...snap,
    goal: {
      ...snap.goal,
      yglEvidenceAtMs: result.latestEvidenceAt,
      yglStatus: fresh ? 'fresh' : 'stale',
      yglSkipReason: undefined,
    },
  }
}

const LINE: Record<string, (event: AssistantEvent) => string> = {
  IDLE: e => `a seat holding ${String(e.detail.openTickets)} open ticket(s) has stood idle without a ready report${e.detail.lastReport !== undefined ? ` (last report: ${String(e.detail.lastReport)})` : ''}`,
  FREE: () => 'a member has no ticket and has stood idle',
  HALT: e => `the whole team has stood idle with nothing waiting (${String(e.detail.seats)} seat(s))`,
  QUIET: e => `nothing on any ticket has changed for ${String(e.detail.quietMinutes)} minutes`,
  PILE: e => `${String(e.detail.queued)} messages are waiting for a seat`,
  JAM: e => `an idle seat still has ${String(e.detail.queued)} message(s) waiting`,
  CARD: e => e.detail.reason === 'new' ? 'a new card is waiting'
    : e.detail.reason === 'stale' ? 'a card is no longer current'
      : e.detail.reason === 'carried-over' ? `a card has been waiting ${String(e.detail.minutes)} minutes (it was already waiting when the host started)`
        : `a card has been waiting ${String(e.detail.minutes)} minutes`,
  FOCUS: e => {
    const ygl = e.detail.yglStatus === 'ygl-skipped'
      ? ` (ygl-skipped${typeof e.detail.yglSkipReason === 'string' && e.detail.yglSkipReason !== '' ? `: ${e.detail.yglSkipReason}` : ''})`
      : e.detail.yglStatus === 'empty' ? ' (ygl: no evidence)' : e.detail.yglStatus === 'stale' ? ' (ygl: stale)' : ''
    const mins = typeof e.detail.staleMinutes === 'number' ? ` for ${String(e.detail.staleMinutes)} minutes` : ''
    const goal = typeof e.detail.goal === 'string' && e.detail.goal !== '' ? ` — goal: ${e.detail.goal}` : ''
    return `no ready progress toward team goal${mins} (cadence ${String(e.detail.everyMin)}m)${ygl}${goal}`
  },
  BALANCE: e => {
    const parts: string[] = []
    if (e.detail.lessonsImbalanced === true) parts.push(`lessons imbalanced (right=${String(e.detail.right)}, wrong=${String(e.detail.wrong)})`)
    if (e.detail.negationExceeded === true) parts.push(`negation density ${String(e.detail.negationPer100)}/100 chars (${String(e.detail.sampleChars)} chars)`)
    return parts.length > 0 ? parts.join('; ') : 'seat feedback balance needs attention'
  },
  SELF: e => `self-scorecard below threshold (${String(e.detail.breaches)}): ${String(e.detail.summary)}`,
  BACK: e => `${e.of ?? 'a seat'} is over: the seat is moving again`,
  MOVE: e => `${e.of ?? 'the team'} is over: the team is moving again`,
}

/** One event as a line of the message, without its token. */
export function eventLine(event: AssistantEvent): string {
  const what = LINE[event.code]?.(event) ?? event.code
  const carried = event.detail.carriedOver === true ? ' (it was already so when the host started)' : ''
  return `${event.code}${event.subject !== undefined ? ` ${event.subject}` : ''}: ${what}${carried}`
}

/** The one message of a beat: each event with the token the observer quotes to settle it. */
export function renderEvents(events: readonly AssistantEvent[], at: string, ids: readonly string[]): string {
  const lines = events.map((event, i) => `- ${eventLine(event).replace(': ', ` ${eventToken(ids[i] ?? '--------')}: `)}`)
  return [`[助理事件] ${at} · ${String(events.length)} event(s)`, ...lines,
    'These are observations, not requests: look with a2a_user state or a2a_ticket_read, and act within your own rules.',
    'Settle an event by quoting its [助理事件 …] token in the text of what you do about it (a request, a note, a card, a decision reason, an a2a_user call). One not settled within an hour goes to the owner.'].join('\n')
}

const idOf = (at: number, index: number, key: string): string => createHash('sha256').update(`${String(at)}|${String(index)}|${key}`).digest('hex').slice(0, 8)

export class AssistantEventRunner {
  private state: EngineState | undefined
  private kept: RunnerKept = { open: [], toldAt: [] }
  /** What the file holds now, to write only when it changes. */
  private written: string | undefined
  /** Single-flight guard when an async ygl evidence probe is running so overlapping timer ticks never pile up. */
  private probing = false

  constructor(private readonly d: RunnerDeps) {}

  /** One beat. Never throws. Synchronous when no async ygl probe is needed; single-flight when an async probe is in flight. */
  tick(): void {
    try { this.beatSync() } catch (error) { this.d.logger.warn('superagent: assistant events beat skipped: %s', String(error)) }
  }

  /** One beat awaiting an optional async ygl evidence probe (with timeout and fail-safe `ygl-skipped` degradation). Never throws. */
  async tickAsync(): Promise<void> {
    try { await this.beatAsync() } catch (error) { this.d.logger.warn('superagent: assistant events beat skipped: %s', String(error)) }
  }

  /**
   * The observer did something with this text (a request, a note, a card, a decision, an a2a_user call): every open event it was
   * told whose token the text carries is settled. Never throws.
   * @returns how many were settled.
   */
  settle(session: string, text: string): number {
    try {
      this.load()
      const named = new Set([...text.matchAll(TOKEN)].map(match => match[1]!))
      if (named.size === 0) return 0
      const settledEvents = this.kept.open.filter(event => named.has(event.id) && event.to.includes(session))
      const settled = settledEvents.length
      if (settled > 0) {
        const open = this.kept.open.filter(event => !(named.has(event.id) && event.to.includes(session)))
        const nowMs = Date.parse(this.d.now())
        const prevFlow = this.kept.flow ?? EMPTY_FLOW
        const addedDelays = Number.isFinite(nowMs)
          ? settledEvents.map(event => Math.max(0, nowMs - event.toldAt))
          : []
        const flow: RunnerFlowCounters = {
          ...prevFlow,
          responseDelaysMs: [...prevFlow.responseDelaysMs, ...addedDelays].slice(-FLOW_DELAYS_MAX),
        }
        this.kept = { ...this.kept, open, flow }
        this.persist()
      }
      return settled
    } catch { return 0 }
  }

  /** What is open now (for the host's views and tests). */
  openEvents(): readonly OpenEvent[] { this.load(); return this.kept.open }

  /** #931 R3e: accumulated team-flow counters derived from event beats and settlements. */
  flowMetrics(): ScorecardFlowInput {
    this.load()
    const flow = this.kept.flow ?? EMPTY_FLOW
    const enabled = this.d.rule()?.enabled === true
    return {
      available: enabled || flow.freeMinutes > 0 || flow.haltMinutes > 0 || flow.pileCount > 0 || flow.jamCount > 0 || flow.responseDelaysMs.length > 0 || this.kept.open.length > 0,
      freeMinutes: flow.freeMinutes,
      haltMinutes: flow.haltMinutes,
      pileCount: flow.pileCount,
      jamCount: flow.jamCount,
      openEventsCount: this.kept.open.length,
      responseDelaysMs: flow.responseDelaysMs,
    }
  }

  private load(): void {
    if (this.state !== undefined) return
    const raw = this.d.kept.read()
    this.state = parseEngineState(raw)
    const extra = raw !== null && typeof raw === 'object' ? (raw as { runner?: unknown }).runner : undefined
    this.kept = parseKept(extra)
  }

  private persist(): void {
    const data = { ...(this.state ?? FRESH_STATE), runner: this.kept }
    const text = JSON.stringify(data)
    if (text !== this.written) { this.d.kept.write(data); this.written = text }
  }

  private prepareBeat(): { readonly rule: AssistantEventsRule; readonly observers: readonly string[]; readonly snapshot: TeamSnapshot } | undefined {
    const rule = this.d.rule()
    if (rule === undefined || !rule.enabled) {
      // Turning it off forgets what was kept, so turning it on again begins as a fresh listener.
      if (this.state !== undefined || this.written !== undefined) { this.state = undefined; this.written = undefined; this.d.kept.clear() } // what is kept in memory is read again, from nothing
      return undefined
    }
    const observers = this.d.observers()
    if (observers.length === 0) return undefined
    const snapshot = this.d.snapshot()
    if (snapshot === undefined) return undefined
    return { rule, observers, snapshot }
  }

  private async awaitProbe(promise: Promise<YglEvidenceProbeResult>): Promise<YglEvidenceProbeResult> {
    const timeoutMs = this.d.yglProbeTimeoutMs ?? YGL_PROBE_TIMEOUT_MS
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const guarded = promise.then(
        value => value,
        () => ({ ok: false as const, reason: 'probe-error' }),
      )
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return await guarded
      const timeout = new Promise<YglEvidenceProbeResult>(resolve => {
        timer = setTimeout(() => resolve({ ok: false, reason: 'probe-timeout' }), timeoutMs)
        if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') timer.unref()
      })
      return await Promise.race([guarded, timeout])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  private beatSync(): void {
    const prepared = this.prepareBeat()
    if (prepared === undefined) return
    const { rule, observers, snapshot } = prepared
    const node = snapshot.goal?.node
    const probe = node !== undefined && rule.on.includes('FOCUS') ? this.d.yglEvidenceProbe : undefined
    if (probe === undefined) {
      this.finishBeat(rule, observers, applyYglProbeResult(snapshot, undefined))
      return
    }
    if (this.probing) return
    let raw: YglEvidenceProbeResult | Promise<YglEvidenceProbeResult>
    try { raw = probe(node!) } catch {
      this.finishBeat(rule, observers, applyYglProbeResult(snapshot, { ok: false, reason: 'probe-error' }))
      return
    }
    if (raw !== null && typeof raw === 'object' && 'then' in raw && typeof (raw as PromiseLike<unknown>).then === 'function') {
      this.probing = true
      void this.awaitProbe(raw as Promise<YglEvidenceProbeResult>).then(
        res => {
          this.probing = false
          try {
            const currentRule = this.d.rule()
            if (currentRule === undefined || !currentRule.enabled) return
            this.finishBeat(currentRule, observers, applyYglProbeResult(snapshot, res))
          } catch (error) { this.d.logger.warn('superagent: assistant events beat skipped: %s', String(error)) }
        },
        () => { this.probing = false },
      )
      return
    }
    this.finishBeat(rule, observers, applyYglProbeResult(snapshot, raw as YglEvidenceProbeResult))
  }

  private async beatAsync(): Promise<void> {
    const prepared = this.prepareBeat()
    if (prepared === undefined) return
    const { rule, observers, snapshot } = prepared
    const node = snapshot.goal?.node
    const probe = node !== undefined && rule.on.includes('FOCUS') ? this.d.yglEvidenceProbe : undefined
    if (probe === undefined) {
      this.finishBeat(rule, observers, applyYglProbeResult(snapshot, undefined))
      return
    }
    let result: YglEvidenceProbeResult
    try {
      const raw = probe(node!)
      result = raw !== null && typeof raw === 'object' && 'then' in raw && typeof (raw as PromiseLike<unknown>).then === 'function'
        ? await this.awaitProbe(raw as Promise<YglEvidenceProbeResult>)
        : raw as YglEvidenceProbeResult
    } catch {
      result = { ok: false, reason: 'probe-error' }
    }
    const currentRule = this.d.rule()
    if (currentRule === undefined || !currentRule.enabled) return
    this.finishBeat(currentRule, observers, applyYglProbeResult(snapshot, result))
  }

  private finishBeat(rule: AssistantEventsRule, observers: readonly string[], snapshot: TeamSnapshot): void {
    this.load()
    const now = snapshot.nowMs
    // What the observer did not settle in an hour goes to the owner.
    const waiting: OpenEvent[] = []
    for (const event of this.kept.open) {
      if (now - event.toldAt < ASSISTANT_EVENTS_HOUR_MS) { waiting.push(event); continue }
      let raised = false
      try { raised = this.d.escalate({ token: eventToken(event.id), text: event.line, why: 'unsettled' }) } catch { raised = false }
      if (!raised) waiting.push(event)
    }
    // The hourly limit: the events over it wait for room, in the order of the table, and are told then.
    const recent = this.kept.toldAt.filter(at => now - at < ASSISTANT_EVENTS_HOUR_MS)
    const room = Math.max(0, rule.maxPerHour - recent.length)
    let out = stepAssistantEvents(this.state!, snapshot, rule)
    if (out.events.length > room) {
      const keys = new Set(out.events.slice(0, room).map(eventKey))
      out = stepAssistantEvents(this.state!, snapshot, rule, key => keys.has(key))
    }
    let undeliveredSince = this.kept.undeliveredSince
    let toldAt = recent
    let open = waiting
    const prevFlow = this.kept.flow ?? EMPTY_FLOW
    const activeKeys = Object.keys(out.state.conditions)
    const freeBeats = activeKeys.filter(k => k.startsWith('FREE:')).length
    const haltBeat = activeKeys.includes('HALT') ? 1 : 0
    const pileAdded = out.events.filter(e => e.code === 'PILE').length
    const jamAdded = out.events.filter(e => e.code === 'JAM').length
    const nextFlow: RunnerFlowCounters = {
      freeMinutes: prevFlow.freeMinutes + freeBeats,
      haltMinutes: prevFlow.haltMinutes + haltBeat,
      pileCount: prevFlow.pileCount + pileAdded,
      jamCount: prevFlow.jamCount + jamAdded,
      responseDelaysMs: prevFlow.responseDelaysMs,
    }
    if (out.events.length > 0) {
      const ids = out.events.map((event, i) => idOf(now, i, eventKey(event)))
      const text = renderEvents(out.events, this.d.now(), ids)
      const reached = observers.filter(session => { try { return this.d.deliver(session, text) } catch { return false } })
      if (reached.length === 0) {
        // Nobody took it: what was told is not kept as told, so the next beat tells it again; after an hour of that the owner is told.
        undeliveredSince ??= now
        this.d.logger.warn('superagent: assistant events not delivered (%d event(s)): no observer took them', out.events.length)
        if (now - undeliveredSince >= ASSISTANT_EVENTS_HOUR_MS) {
          const summary = out.events.map(eventLine).join('; ')
          let raised = false
          try { raised = this.d.escalate({ token: eventToken(ids[0]!), text: summary, why: 'undelivered' }) } catch { raised = false }
          if (raised) undeliveredSince = now
        }
        this.kept = { open, toldAt, ...(undeliveredSince !== undefined ? { undeliveredSince } : {}), ...(this.kept.flow !== undefined ? { flow: this.kept.flow } : {}) }
        this.persist()
        return
      }
      this.d.logger.info('superagent: assistant events told to %s: %s', reached.join(', '), out.events.map(e => e.code + (e.subject !== undefined ? `:${e.subject}` : '')).join(' '))
      undeliveredSince = undefined
      toldAt = [...recent, ...out.events.map(() => now)]
      open = [...waiting, ...out.events.map((event, i): OpenEvent => ({ id: ids[i]!, key: eventKey(event), line: eventLine(event), toldAt: now, to: reached }))]
      this.state = out.state
    } else { this.state = out.state; undeliveredSince = undefined }
    const keepFlow = nextFlow.freeMinutes > 0 || nextFlow.haltMinutes > 0 || nextFlow.pileCount > 0 || nextFlow.jamCount > 0 || nextFlow.responseDelaysMs.length > 0
    this.kept = { open, toldAt, ...(undeliveredSince !== undefined ? { undeliveredSince } : {}), ...(keepFlow ? { flow: nextFlow } : {}) }
    this.persist()
  }

  /** The state in memory (for the host's health view and tests). */
  current(): EngineState { return this.state ?? FRESH_STATE }
}

function parseKept(raw: unknown): RunnerKept {
  if (raw === null || typeof raw !== 'object') return { open: [], toldAt: [] }
  const r = raw as { open?: unknown; toldAt?: unknown; undeliveredSince?: unknown; flow?: unknown }
  const open = Array.isArray(r.open) ? r.open.filter((event): event is OpenEvent => {
    const e = event as Partial<OpenEvent> | null
    return e !== null && typeof e === 'object' && typeof e.id === 'string' && /^[0-9a-f]{8}$/.test(e.id) && typeof e.key === 'string' && typeof e.line === 'string' && typeof e.toldAt === 'number' && Number.isFinite(e.toldAt) && Array.isArray(e.to) && e.to.every(item => typeof item === 'string')
  }) : []
  const toldAt = Array.isArray(r.toldAt) ? r.toldAt.filter((at): at is number => typeof at === 'number' && Number.isFinite(at)) : []
  let flow: RunnerFlowCounters | undefined
  if (r.flow !== null && typeof r.flow === 'object') {
    const f = r.flow as Partial<RunnerFlowCounters>
    const nonNeg = (v: unknown): number => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0
    const delays = Array.isArray(f.responseDelaysMs) ? f.responseDelaysMs.filter((d): d is number => typeof d === 'number' && Number.isFinite(d) && d >= 0).slice(-FLOW_DELAYS_MAX) : []
    flow = { freeMinutes: nonNeg(f.freeMinutes), haltMinutes: nonNeg(f.haltMinutes), pileCount: nonNeg(f.pileCount), jamCount: nonNeg(f.jamCount), responseDelaysMs: delays }
  }
  return { open, toldAt, ...(typeof r.undeliveredSince === 'number' && Number.isFinite(r.undeliveredSince) ? { undeliveredSince: r.undeliveredSince } : {}), ...(flow !== undefined ? { flow } : {}) }
}
