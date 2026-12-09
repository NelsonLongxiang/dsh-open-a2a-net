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

import { FRESH_STATE, parseEngineState, stepAssistantEvents, type AssistantEvent, type AssistantEventsRule, type EngineState, type TeamSnapshot } from './assistant-events.ts'

/** How often the host takes a beat. */
export const ASSISTANT_EVENTS_BEAT_MS = 60_000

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
  readonly kept: { readonly read: () => unknown; readonly write: (state: EngineState) => void; readonly clear: () => void }
  readonly now: () => string
  readonly logger: { readonly info: (format: string, ...args: unknown[]) => void; readonly warn: (format: string, ...args: unknown[]) => void }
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
  BACK: e => `${e.of ?? 'a seat'} is over: the seat is moving again`,
  MOVE: e => `${e.of ?? 'the team'} is over: the team is moving again`,
}

/** The one message of a beat. */
export function renderEvents(events: readonly AssistantEvent[], at: string): string {
  const lines = events.map(event => {
    const what = LINE[event.code]?.(event) ?? event.code
    const carried = event.detail.carriedOver === true ? ' (it was already so when the host started)' : ''
    return `- ${event.code}${event.subject !== undefined ? ` ${event.subject}` : ''}: ${what}${carried}`
  })
  return [`[助理事件] ${at} · ${String(events.length)} event(s)`, ...lines, 'These are observations, not requests: look with a2a_user state or a2a_ticket_read, and act within your own rules.'].join('\n')
}

export class AssistantEventRunner {
  private state: EngineState | undefined
  /** What the file holds now, to write only when it changes. */
  private written: string | undefined

  constructor(private readonly d: RunnerDeps) {}

  /** One beat. Never throws. */
  tick(): void {
    try { this.beat() } catch (error) { this.d.logger.warn('superagent: assistant events beat skipped: %s', String(error)) }
  }

  private beat(): void {
    const rule = this.d.rule()
    if (rule === undefined || !rule.enabled) {
      // Turning it off forgets what was kept, so turning it on again begins as a fresh listener.
      if (this.state !== undefined || this.written !== undefined) { this.state = undefined; this.written = undefined; this.d.kept.clear() }
      return
    }
    const observers = this.d.observers()
    if (observers.length === 0) return
    const snapshot = this.d.snapshot()
    if (snapshot === undefined) return
    this.state ??= parseEngineState(this.d.kept.read())
    const out = stepAssistantEvents(this.state, snapshot, rule)
    if (out.events.length > 0) {
      const text = renderEvents(out.events, this.d.now())
      const reached = observers.filter(session => { try { return this.d.deliver(session, text) } catch { return false } })
      // Nobody took it: what was told is not kept as told, so the next beat tells it again.
      if (reached.length === 0) { this.d.logger.warn('superagent: assistant events not delivered (%d event(s)): no observer took them', out.events.length); return }
      this.d.logger.info('superagent: assistant events told to %s: %s', reached.join(', '), out.events.map(e => e.code + (e.subject !== undefined ? `:${e.subject}` : '')).join(' '))
    }
    this.state = out.state
    const text = JSON.stringify(out.state)
    if (text !== this.written) { this.d.kept.write(out.state); this.written = text }
  }

  /** The state in memory (for the host's health view and tests). */
  current(): EngineState { return this.state ?? FRESH_STATE }
}
