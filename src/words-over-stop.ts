/**
 * Words that waited for a session when its host was stopped in the normal way. The host gives up every queue then (`cancel` with `disposed`), and a
 * new start finds it empty, though the log still has the words and the row by which they were taken out. What a person took back stands there in the
 * same way, so the numbers of those that waited are noted when the host is told to stop, before the first session ends.
 *
 * @module @nelsonlongxiang/dsh-open-a2a-net/words-over-stop
 */
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { IndexedEvents } from './session-events.ts'

type Target = 'next-step' | 'next-turn'
interface Row { readonly type?: unknown; readonly time?: unknown; readonly data?: { readonly target?: unknown; readonly start?: unknown; readonly removedCount?: unknown; readonly inserted?: unknown; readonly outcome?: unknown; readonly inherited?: unknown } }

/** What is kept of one session from a stop until its words are back in its queue. */
export interface WaitedAtStop {
  /** When the host was told to stop, in milliseconds; of several stops the last. */
  readonly at: number
  /** Whether the session was at work then. One at rest had its words waiting for a person. */
  readonly ran: boolean
  /** The number of each message that waited, and when it was noted. */
  readonly words: Readonly<Record<string, number>>
}

export function readWaitedAtStop(value: unknown): WaitedAtStop | undefined {
  const { at, ran, words } = (value ?? {}) as Partial<Record<keyof WaitedAtStop, unknown>>
  return typeof at === 'number' && typeof ran === 'boolean' && typeof words === 'object' && words !== null && Object.values(words).every(noted => typeof noted === 'number') ? { at, ran, words: words as Record<string, number> } : undefined
}

const kindOf = (message: UserMessage): unknown => (message.source as { kind?: unknown } | undefined)?.kind

/** Each splice and boundary of a log in turn. `claimed` has what was taken for a step that has not begun: it is the session's own only once it has. */
function replay(events: IndexedEvents, on: { removed?: (messages: readonly UserMessage[], target: Target, time: number) => void; came?: (messages: readonly UserMessage[], time: number) => void; unbegun?: (messages: readonly UserMessage[], target: Target) => void }): { queues: Record<Target, UserMessage[]>; claimed: readonly UserMessage[] } {
  const queues: Record<Target, UserMessage[]> = { 'next-step': [], 'next-turn': [] }
  let claimed: (readonly [UserMessage, Target])[] = []
  for (let i = 0; i < events.length; i += 1) {
    const row = events.at(i) as Row | undefined, time = typeof row?.time === 'number' ? row.time : 0
    if (row?.type === 'agent/inbox/spliced') {
      const { target, start, removedCount, inserted, outcome } = row.data ?? {}
      if (target !== 'next-step' && target !== 'next-turn') continue
      const comes = Array.isArray(inserted) ? inserted as UserMessage[] : [], goes = queues[target].splice(Number(start ?? 0), Number(removedCount ?? 0), ...comes)
      if (outcome === 'canceled') on.removed?.(goes, target, time); else claimed.push(...goes.map(message => [message, target] as const))
      if (comes.length > 0) { claimed = claimed.filter(([{ id }]) => !comes.some(one => one.id === id)); on.came?.(comes, time) }
    } else if (row?.type === 'step/start' || (row?.type === 'session/end-seed' && row.data?.inherited === true)) claimed = []
    else if (row?.type === 'turn/end') { for (const [message, target] of claimed) on.unbegun?.([message], target); claimed = [] }
  }
  return { queues, claimed: claimed.map(([message]) => message) }
}

/**
 * What to keep of a session when the host is told to stop: everything that waits for it, and what it has just taken. What an earlier stop noted and
 * nobody has put back yet stays noted.
 * @param ofRun - whether a message is what a ticket says to its member: a team gives the ticket out anew after a restart.
 */
export function noteAtStop(session: { readonly ran: boolean; readonly queued: readonly UserMessage[]; readonly events: IndexedEvents }, earlier: WaitedAtStop | undefined, at: number, ofRun: (id: string) => boolean): WaitedAtStop | undefined {
  const words = [...session.queued, ...(session.ran ? takenNotBegun(session.events) : [])].flatMap(({ id }) => ofRun(id) ? [] : [[String(id), at] as const])
  return words.length === 0 ? undefined : { at, ran: session.ran, words: { ...earlier?.words, ...Object.fromEntries(words) } }
}

/** What a session at work has taken for a step that has not begun. The log is read from its end: only when there is such a step is all of it gone through. */
export function takenNotBegun(events: IndexedEvents): readonly UserMessage[] {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const row = events.at(i) as Row | undefined
    if (row?.type === 'step/start' || row?.type === 'turn/start' || row?.type === 'turn/end') return []
    if (row?.type === 'agent/inbox/spliced' && Number(row.data?.removedCount ?? 0) > 0 && row.data?.outcome !== 'canceled') return replay(events, {}).claimed
  }
  return []
}

/**
 * @param events - the log of a session.
 * @param noted - the numbers of what waited when its host was told to stop, and when that was.
 * @returns those of them that the host gave up and that have not been put back since, in the order in which the session would have heard them, without
 *   what a goal says to itself; and whether one of them begins a turn: what the host itself lays beside the next step does not.
 */
export function givenUpAtStop(events: IndexedEvents, noted: Readonly<Record<string, number>>): { readonly words: readonly UserMessage[]; readonly begins: boolean } {
  const lost = new Map<string, readonly [order: number, message: UserMessage, target: Target]>(), settled = new Set<string>()
  const lose = (messages: readonly UserMessage[], order: number, target: Target): void => { for (const message of messages) if (Object.hasOwn(noted, message.id) && !settled.has(message.id) && kindOf(message) !== 'goal') lost.set(message.id, [order, message, target]) }
  replay(events, {
    removed: (messages, target, time) => { lose(messages.filter(({ id }) => time >= (noted[id] ?? Infinity)), target === 'next-step' ? 1 : 2, target) },
    // What waits again is not lost any more; when that was since the stop, it was put back, whatever became of it then.
    came: (messages, time) => { for (const { id } of messages) { lost.delete(id); if (time >= (noted[id] ?? Infinity)) settled.add(id) } },
    unbegun: (messages, target) => { lose(messages, 0, target) },
  })
  const given = [...lost.values()].sort(([a], [b]) => a - b)
  return { words: given.map(([, message]) => message), begins: given.some(([, message, target]) => target === 'next-turn' || ['user', 'a2a-owner-proxy', 'a2a-relay'].includes(String(kindOf(message)))) }
}
