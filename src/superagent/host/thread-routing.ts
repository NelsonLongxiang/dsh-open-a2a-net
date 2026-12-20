/**
 * #1270: one Thread may carry several tickets. Upstream hands a person's message to every one of them, which resumes the
 * ended ones even while another is open, or while the message names a different ticket. The vendored engine is not edited:
 * for the length of one intake the tickets that should not get the message are left out of its Threads' subscriptions.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/thread-routing
 */
import { Engine, UserError, liveTicket, threadKey, type Decision, type EngineOptions, type Outcome, type ReceiveResult, type Strength, type Ticket, type Trigger } from '../upstream/dsh-superagent/src/core/index.ts'
import type { JsonRepositories } from './store.ts'

/** A ticket id, or the start of one long enough to mean that ticket (ids are 32 hex characters). */
const TICKET_REF = /(?<![0-9a-z])[0-9a-f]{8,32}(?![0-9a-z])/gi

/** The tickets that take messages from a Thread of this Trigger as their own: subscribed, not for context only. */
export function threadTickets(trigger: Pick<Trigger, 'threads'>, store: JsonRepositories): Ticket[] {
  const keys = new Set(trigger.threads.map(threadKey))
  const ids = new Set(store.threads.where(thread => keys.has(thread.key)).flatMap(thread => thread.subscriptions.filter(id => !thread.context?.includes(id))))
  return [...ids].flatMap(id => { const ticket = store.tickets.get(id); return ticket === undefined ? [] : [ticket] })
}

/** The one ticket among these that the message's first line names, or undefined when it names none or several. */
export function namedTicket(text: string, tickets: readonly Ticket[]): Ticket | undefined {
  const first = text.split('\n').find(line => line.trim() !== '') ?? ''
  const refs = (first.match(TICKET_REF) ?? []).map(ref => ref.toLowerCase())
  const named = tickets.filter(ticket => refs.some(ref => ticket.id.startsWith(ref)))
  return named.length === 1 ? named[0] : undefined
}

/**
 * The tickets a person's message skips on its Threads: all but the one it names; naming none, the ended ones when an open
 * one can take it. Only ended tickets left: upstream's rule decides whether they resume.
 */
export function skippedTickets(trigger: Pick<Trigger, 'human' | 'threads' | 'text'>, store: JsonRepositories): ReadonlySet<string> {
  if (!trigger.human) return new Set()
  const tickets = threadTickets(trigger, store)
  const named = namedTicket(trigger.text, tickets)
  if (named !== undefined) return new Set(tickets.filter(ticket => ticket.id !== named.id).map(ticket => ticket.id))
  if (!tickets.some(liveTicket)) return new Set()
  return new Set(tickets.filter(ticket => !liveTicket(ticket)).map(ticket => ticket.id))
}

/** Host routing rules for intake and for decisions that name a specific request. */
export class ThreadRoutedEngine extends Engine {
  constructor(private readonly routingOptions: EngineOptions, private readonly threadStore: JsonRepositories) { super(routingOptions) }

  override receive(trigger: Trigger): ReceiveResult {
    return this.threadStore.withoutSubscribers(skippedTickets(trigger, this.threadStore), () => super.receive(trigger))
  }

  /** Route each request under its own authority, even when its assessor saw several together. */
  requestStrength(triggerId: string): Strength | undefined {
    const trigger = this.threadStore.triggers.get(triggerId)
    const thread = trigger && this.threadStore.threads.get(threadKey(trigger.threads[0]!))
    if (!trigger || !thread) return undefined
    const gate = this.routingOptions.policy().gate(trigger, thread, threadTickets(trigger, this.threadStore))
    return gate.admissible ? gate.strength : undefined
  }

  /**
   * #1519: ignore one Trigger by itself. A shared Eval that holds it keeps only it, and the other Triggers go back on the
   * Thread in order to wait for an Eval of their own, as {@link decideRequest} does for an accept. An ignore needs no
   * strength or basis, so the gate is not asked for an Eval that holds the Trigger; one only queued is decided through the
   * gate, which may refuse it. An Eval under an older Policy is narrowed too, so the `unavailable` record `decide` makes for
   * it names only this Trigger: it goes back on the Thread ahead of the others, and the next call, after a pass, ignores it.
   * The decision's audit says the host made it (#1555): an inferred candidate's ignore without one reads as taken from its
   * card (`ignoredFromCard`).
   */
  ignoreRequest(triggerId: string, reason: string): Decision {
    return this.threadStore.atomic(() => {
      const trigger = this.threadStore.triggers.get(triggerId)
      const thread = trigger && this.threadStore.threads.get(threadKey(trigger.threads[0]!))
      const evaluation = thread?.evaluating
      if (trigger && thread && evaluation?.triggerIds.includes(triggerId) && evaluation.triggerIds.length > 1) {
        const remaining = evaluation.triggerIds.filter(id => id !== triggerId)
        thread.pending = [...remaining, ...thread.pending.filter(id => id !== triggerId && !remaining.includes(id))]
        thread.evaluating = { ...evaluation, triggerIds: [triggerId], primary: triggerId, actor: trigger.actor }
        this.threadStore.threads.save(thread)
      }
      return this.decide(triggerId, { kind: 'ignore', reason, audit: { by: 'host' } })
    })
  }

  /** Finish only the addressed Trigger of a shared Eval and put the other Triggers back in order. */
  decideRequest(triggerId: string, outcome: Outcome): Decision {
    return this.threadStore.atomic(() => {
      const trigger = this.threadStore.triggers.get(triggerId)
      const thread = trigger && this.threadStore.threads.get(threadKey(trigger.threads[0]!))
      const evaluation = thread?.evaluating
      const policy = this.routingOptions.policy()
      if (!trigger || !thread || !evaluation?.triggerIds.includes(triggerId) || evaluation.triggerIds.length === 1 ||
          policy.version !== evaluation.policyVersion || (outcome.evalId !== undefined && outcome.evalId !== evaluation.id)) {
        return this.decide(triggerId, outcome)
      }
      const gate = policy.gate(trigger, thread, threadTickets(trigger, this.threadStore))
      if (!gate.admissible) throw new UserError('notAdmissible', { reason: gate.reason })
      const remaining = evaluation.triggerIds.filter(id => id !== triggerId)
      thread.pending = [...remaining, ...thread.pending.filter(id => id !== triggerId && !remaining.includes(id))]
      thread.evaluating = { ...evaluation, triggerIds: [triggerId], primary: triggerId, actor: trigger.actor,
        strength: gate.strength, basis: gate.basis }
      this.threadStore.threads.save(thread)
      return this.decide(triggerId, outcome)
    })
  }
}

/** Why an ended ticket was resumed, as the note written on it. */
export function reopenedNote(ticketId: string, trigger: Trigger, store: JsonRepositories): string {
  const tickets = threadTickets(trigger, store)
  const why = namedTicket(trigger.text, tickets)?.id === ticketId ? '消息首行点名本单'
    : tickets.length > 1 ? `这条线程同时订阅 ${String(tickets.length)} 张单，没有别的在办单可接这条消息`
      : '这条线程上的消息由本单接'
  return `[superagent] 本单已结束后被重开。原因：${why}（触发 ${trigger.id}）。`
}
