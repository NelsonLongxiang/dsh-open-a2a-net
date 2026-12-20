/**
 * superagent: the receipts a team host owes A2A requesters (acknowledged, ended, and other outcomes), moved out of
 * host/index.ts for the #570 line ratchet. Behaviour unchanged; one pass at a time each, retried on later passes.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/receipts
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { Engine, UserError, reasonText, ticketStage, type Assessor, type Candidate, type Outbox, type Reason, type Ticket, type Trigger, type ReceiveResult } from '../upstream/dsh-superagent/src/core/index.ts'
import { JsonRepositories, type StoredMessage } from './store.ts'
import { A2aSource } from './a2a-source.ts'
import type { ReceiptSeat } from '../a2a-watch.ts'
import { MemberExecutor, transientError, type MemberTurn, type PrepareRunner } from './executor.ts'
import { ReviewRequests } from './review-requests.ts'
import { RuleChanges, memberScope, type RuleScope } from './rule-changes.ts'
import { SettingsHistory } from './settings-history.ts'
import { HealthReminders, HEALTH_TICK_MS, type HealthProblem } from './health-reminders.ts'
import { DECISION_FILES_MAX, DecisionBook, oneClick, parseDecision, ticketCardId, type DecisionFile, type DecisionSpec, type StoredCard } from './decisions.ts'
import { parseFileRef } from '../../blob-store.ts'
import { GITHUB_SOURCE, PrFollower, defaultGh, parsePullRequest, type GhRun } from './pr-follow.ts'
import { IssueSource } from './github-issues.ts'
import type { ReportState } from '../upstream/dsh-superagent/src/core/index.ts'
import { MEMBER_PRESET, OBSERVER_PRESET, ROUTER_PRESET, type Role } from './role-tools.ts'
import { CLI_HANDLE_RE } from '../../cli-deposit.ts'
import { DEFAULT_SETTINGS, WORKBENCH_CLI, WORKBENCH_OWNER, OBSERVER_OPEN_MAX, PROMPT_MAX, observerActor, observerOfActor, parseSettings, parseStoredSettings, policyEffects, policyVersion, teamPolicy, teamScope, type RemoteMember, type TeamSettings } from './policy.ts'
import { searchTeam } from './search.ts'
import { agentLedEnd, clip, TEXT_CAP, presetRefusal, notTakenText, OTHER_TICKETS_SHOWN, ORIGIN_LINE_NOTE, OBSERVER_LINE, candidateCard, YGL_WRITE, YGL_CARD_LINES } from './cards.ts'
import type { SuperagentHostDeps, PersonMessage, WorkbenchVia } from './deps.ts'

/** How long an ended ticket's request waits for the router's own result before the host sends the ending receipt. */
export const END_RECEIPT_GRACE_MS = 5 * 60_000

export const COMPLETED_WITHOUT_TICKET = 'completedWithoutTicket'
/**
 * Tickets that ended longer ago than this get no ending receipt (the requester's acknowledged row is gone by then). Only a
 * fallback since 2026-11-18: when the task ledger has the request's row, the row decides (owner ruling, one book).
 */
export const END_RECEIPT_HORIZON_MS = 8 * 86_400_000

/**
 * What this host's task ledger says of an A2A request the team identity received (owner ruling 2026-11-18: the receipts the
 * team owes are read from the one ledger, not a second book). `owed`: no receipt yet; `acknowledged`: acknowledged, the
 * outcome still owed; `settled`: its formal receipt went out; undefined: the ledger has no row for it (then the in-process
 * memory and {@link END_RECEIPT_HORIZON_MS} decide, as before).
 */
export type LedgerOwed = 'owed' | 'acknowledged' | 'settled' | undefined
/**
 * A message the team could not judge (its Eval ended `unavailable` and nothing queued it again) waits this long before
 * its sender is told, so the owner can still ask for a fresh judgement first (once told, the sender has the outcome).
 */
export const UNAVAILABLE_RECEIPT_GRACE_MS = 30 * 60_000
/** Hard per-set cap for in-process receipt deduplication sets so long-running hosts never grow them without bound (#990). */
export const RECEIPT_CACHE_CAP = 4_096

function addBounded(set: Set<string>, key: string, cap: number): void {
  if (set.has(key)) return
  set.add(key)
  while (set.size > cap) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
}

export interface A2aReceiptsDeps {
  readonly store: JsonRepositories
  readonly a2a: A2aSource
  /** Whether the team's A2A Source is on: nothing is receipted while it is off. */
  readonly a2aOn: () => boolean
  readonly now: () => string
  /** market N1c: the seat an acknowledgement names as the one that took the ticket up. */
  readonly seatOf?: (ticketId: string) => ReceiptSeat | undefined
  /** superagent-split: a part's parent (a part gets no acknowledgement and no ending receipt of its own). */
  readonly parentOf?: (ticketId: string) => string | undefined
  /** superagent-split S4: a split parent's parts and its outcome, for its ending receipt. */
  readonly splitView?: (ticketId: string) => { tickets: readonly unknown[]; outcome?: 'completed' | 'failed' } | undefined
  /**
   * Design M12: a message refused only because its sender is not on the bot list may wait on the owner's `sender` card.
   * `hold` while it waits (the sender is told so once), `taken` once the owner took it (the engine judges it again),
   * `declined` when the owner said no; `listed`, `busy` or `full` when it gets no card for that reason (it is refused,
   * saying which); undefined when it is not held (it is refused as before).
   */
  readonly senderHold?: (triggerId: string) => 'hold' | 'taken' | 'declined' | 'listed' | 'busy' | 'full' | undefined
  /** The task ledger's state of a request the team identity received; see {@link LedgerOwed}. */
  readonly ledger?: (task: string) => LedgerOwed
  /** Optional FIFO cap for in-process deduplication sets (#990; defaults to {@link RECEIPT_CACHE_CAP}). */
  readonly cacheCap?: number
  readonly logger: { info(format: string, ...args: unknown[]): void; warn(format: string, ...args: unknown[]): void }
}

export class A2aReceipts {
  private readonly cacheCap: number
  constructor(private readonly d: A2aReceiptsDeps) {
    this.cacheCap = Math.max(1, Math.floor(d.cacheCap ?? RECEIPT_CACHE_CAP))
  }

  /** One pass of each receipt kind, as the host's pass makes it. */
  tick(): void {
    this.acknowledgeRequests()
    this.receiptEndedRequests()
    this.receiptOtherMessages()
  }

  /** Requester acknowledgements in flight, and the tasks acknowledged (or never acknowledgeable) in this process. */
  private acknowledging = false
  private readonly ackSettled = new Set<string>()
  private endReceipting = false
  private readonly endReceipted = new Set<string>()
  private outcomeReceipting = false
  private readonly outcomeReceipted = new Set<string>()
  private markAckSettled(task: string): void { addBounded(this.ackSettled, task, this.cacheCap) }
  private markEndReceipted(key: string): void { addBounded(this.endReceipted, key, this.cacheCap) }
  private markOutcomeReceipted(triggerId: string): void { addBounded(this.outcomeReceipted, triggerId, this.cacheCap) }
  /** Current sizes of the bounded in-process receipt deduplication sets (#990). */
  cacheSizes(): { readonly ackSettled: number; readonly endReceipted: number; readonly outcomeReceipted: number } {
    return { ackSettled: this.ackSettled.size, endReceipted: this.endReceipted.size, outcomeReceipted: this.outcomeReceipted.size }
  }
  /** The ledger's word on a task (undefined: it has no row, the in-process rules apply). */
  private ledgerOf(task: string): LedgerOwed { try { return this.d.ledger?.(task) } catch { return undefined } }
  /** Whether the ledger already holds an acknowledgement or the formal receipt for a task. */
  private acknowledgedInLedger(task: string): boolean { const state = this.ledgerOf(task); return state === 'acknowledged' || state === 'settled' }

  /** Zero-clone pre-check for whether an ended ticket still has any target needing an ending receipt (#990). */
  private endedTicketNeedsCheck(ticket: Readonly<Ticket>, now: number): boolean {
    if (ticket.ended === undefined || this.d.parentOf?.(ticket.id) !== undefined) return false
    const since = now - Date.parse(ticket.ended.at)
    const targetNeedsCheck = (key: string, triggerId: string): boolean => {
      if (this.endReceipted.has(key)) return false
      const task = this.d.store.triggers.a2aTaskOf(triggerId)
      if (task === undefined) return false
      const ledger = this.ledgerOf(task)
      if (ledger === 'settled' || this.d.a2a.answered(task) || (ledger === undefined && since > END_RECEIPT_HORIZON_MS)) return false
      return true
    }
    if (targetNeedsCheck(ticket.id, ticket.origin.triggerId)) return true
    for (const input of ticket.inputs) {
      if (input.kind !== 'trigger' || input.deliveredTo === undefined || ticket.origin.triggerIds.includes(input.triggerId)) continue
      if (targetNeedsCheck(`${ticket.id}:${input.triggerId}`, input.triggerId)) return true
    }
    return false
  }

  /** Zero-clone pre-check for whether a decision trigger may still require an outcome or hold acknowledgement (#990). */
  private triggerNeedsOutcomeCheck(triggerId: string, now: number): boolean {
    if (this.outcomeReceipted.has(triggerId)) return false
    const task = this.d.store.triggers.a2aTaskOf(triggerId)
    if (task === undefined) return false
    const ledger = this.ledgerOf(task)
    if (ledger === 'settled' || this.d.a2a.answered(task)) return false
    if (ledger === undefined) {
      const at = this.d.store.triggers.atOf(triggerId)
      if (at !== undefined && now - Date.parse(at) > END_RECEIPT_HORIZON_MS) return false
    }
    return true
  }

  /**
   * superagent v4 (requester acknowledgement): the A2A request a live ticket was accepted from gets one `acknowledged`
   * receipt, so the requester's owed row waits for the result without counting against its host's queue or expiring at
   * 24 hours. A person's request already gets the engine's acknowledgement reply; an agent's gets none upstream, and its
   * first reply is its formal receipt, so this is the transport's own acknowledgement. One at a time; a failure is tried
   * again on a later pass; a request that can never be acknowledged is not tried again in this process.
   */
  /** Zero-clone pre-check for whether an open ticket still has any target needing an acknowledgement (#1164). */
  private openTicketNeedsAck(ticket: Readonly<Ticket>): boolean {
    if (ticket.ended !== undefined || this.d.parentOf?.(ticket.id) !== undefined) return false
    const originTask = this.d.store.triggers.a2aTaskOf(ticket.origin.triggerId)
    if (originTask !== undefined && !this.ackSettled.has(originTask) && !this.acknowledgedInLedger(originTask)) return true
    for (const input of ticket.inputs) {
      if (input.kind !== 'trigger' || input.deliveredTo === undefined || ticket.origin.triggerIds.includes(input.triggerId)) continue
      const followTask = this.d.store.triggers.a2aTaskOf(input.triggerId)
      if (followTask !== undefined && !this.ackSettled.has(followTask) && !this.acknowledgedInLedger(followTask) && !this.outcomeReceipted.has(input.triggerId) && !this.d.a2a.answered(followTask)) return true
    }
    return false
  }

  acknowledgeRequests(): void {
    if (this.acknowledging || !this.d.a2aOn()) return
    const due: Array<{ task: string; ticketId: string; address: Record<string, string>; text: string }> = []
    for (const ticket of this.d.store.tickets.where(row => this.openTicketNeedsAck(row))) {
      if (this.d.parentOf?.(ticket.id) !== undefined) continue
      const trigger = this.d.store.triggers.get(ticket.origin.triggerId)
      const address = trigger?.source === 'a2a' && trigger.human !== true ? trigger.channel?.address : undefined
      const task = address?.task
      if (address !== undefined && task !== undefined && !this.ackSettled.has(task) && !this.acknowledgedInLedger(task)) due.push({ task, ticketId: ticket.id, address, text: clip(`已接下，工单「${ticket.title}」完成后回执结果。Accepted as ticket «${ticket.title}»; the result follows.`, 400) })
      // A message delivered into this ticket as a follow-up is taken up, not finished: its formal outcome follows when the ticket ends.
      for (const followUp of this.followUpsOf(ticket)) {
        const followTask = followUp.channel.address.task
        if (followTask === undefined || this.ackSettled.has(followTask) || this.acknowledgedInLedger(followTask) || this.outcomeReceipted.has(followUp.triggerId) || this.d.a2a.answered(followTask)) continue
        due.push({ task: followTask, ticketId: ticket.id, address: followUp.channel.address, text: clip(`已转给工单「${ticket.title}」的成员，工单结束后回执结果。Passed to the member of ticket «${ticket.title}»; the result follows when it ends.`, 400) })
      }
    }
    if (due.length === 0) return
    this.acknowledging = true
    void (async () => {
      for (const item of due) {
        try {
          const result = await this.d.a2a.acknowledge(item.address, item.text, this.d.seatOf?.(item.ticketId))
          this.markAckSettled(item.task)
          if (result === 'sent') this.d.logger.info('superagent: acknowledged A2A task %s to %s', item.task, item.address.caller ?? '?')
          else if (result === 'gone') this.d.logger.warn('superagent: A2A task %s cannot be acknowledged', item.task)
        } catch (error) { this.d.logger.warn('superagent: acknowledging A2A task %s failed (retried later): %s', item.task, String(error)) }
      }
    })().finally(() => { this.acknowledging = false })
  }

  /**
   * Acceptance run 3: the A2A request a ticket was accepted from gets its one formal receipt even when nobody sends the
   * ticket's result to it — upstream allows no result for a stopped or closed ticket, and the router may not relay one. A
   * ticket that ended with its request still unanswered gets the host's ending receipt (the outcome as a2a-watch maps it,
   * with the latest report's summary): at once when stopped or closed, else after {@link END_RECEIPT_GRACE_MS} so the
   * router's own result goes first. Without it an acknowledged request stays owed for 7 days. One at a time; a failure is
   * tried again on a later pass.
   */
  receiptEndedRequests(): void {
    if (this.endReceipting || !this.d.a2aOn()) return
    const now = Date.parse(this.d.now())
    const due: Array<{ ticket: Ticket; channel: NonNullable<Trigger['channel']>; key: string }> = []
    for (const ticket of this.d.store.tickets.where(row => this.endedTicketNeedsCheck(row, now))) {
      const trigger = this.d.store.triggers.get(ticket.origin.triggerId)
      const origin = trigger?.source === 'a2a' && trigger.human !== true ? trigger.channel : undefined
      const grace = ticket.ended!.outcome === 'stopped' || ticket.ended!.outcome === 'closed' ? 0 : END_RECEIPT_GRACE_MS
      const since = now - Date.parse(ticket.ended!.at)
      // The request the ticket came from, and the messages that reached it as follow-ups.
      const targets = [{ key: ticket.id, channel: origin }, ...this.followUpsOf(ticket).map(f => ({ key: `${ticket.id}:${f.triggerId}`, channel: f.channel as typeof origin }))]
      for (const { key, channel } of targets) {
        if (this.endReceipted.has(key)) continue
        const task = channel?.address.task
        const ledger = task === undefined ? undefined : this.ledgerOf(task)
        // The ledger decides when it has the row: settled is done; owed or acknowledged is still owed, however old.
        if (channel === undefined || task === undefined || ledger === 'settled' || this.d.a2a.answered(task) || (ledger === undefined && since > END_RECEIPT_HORIZON_MS)) { this.markEndReceipted(key); continue }
        if (since >= grace) due.push({ ticket, channel, key })
      }
    }
    if (due.length === 0) return
    this.endReceipting = true
    void (async () => {
      for (const { ticket, channel, key } of due) {
        const summary = [...ticket.assignments].reverse().find(a => a.report !== undefined)?.report?.summary
        // superagent-split S4: a split parent's receipt has the combined outcome and its parts.
        const split = key === ticket.id ? this.d.splitView?.(ticket.id) : undefined
        const ended = split?.outcome ?? ticket.ended!.outcome
        const text = clip(`工单「${ticket.title}」已结束（${ended}）${summary !== undefined ? `：${summary}` : '。'} Ticket «${ticket.title}» ended (${ended}).`, split !== undefined ? 3_500 : 1_000)
        try {
          const result = await this.d.a2a.send({ id: `a2a-end:${key}`, channel, text, kind: 'notice', ticketId: ticket.id }, { ...(split !== undefined ? { ...(split.outcome !== undefined ? { outcome: split.outcome } : {}), tickets: split.tickets } : {}) })
          this.markEndReceipted(key)
          this.d.logger.info('superagent: ticket %s ended; its A2A request %s got the ending receipt (%s)', ticket.id, channel.address.task ?? '?', result)
        } catch (error) { this.d.logger.warn('superagent: ending receipt for ticket %s failed (retried later): %s', ticket.id, String(error)) }
      }
    })().finally(() => { this.endReceipting = false })
  }

  /** The agents' A2A messages that reached a ticket's member as follow-ups (delivered, and not handed back). */
  private followUpsOf(ticket: Ticket): Array<{ triggerId: string; channel: NonNullable<Trigger['channel']> }> {
    const out = new Map<string, NonNullable<Trigger['channel']>>()
    for (const input of ticket.inputs) {
      if (input.kind !== 'trigger' || input.deliveredTo === undefined || ticket.origin.triggerIds.includes(input.triggerId)) continue
      if (this.d.store.triggers.disposition(input.triggerId)?.handbacks?.some(item => item.ticketId === ticket.id)) continue
      const trigger = this.d.store.triggers.get(input.triggerId)
      if (trigger?.source === 'a2a' && trigger.human !== true && trigger.channel !== undefined) out.set(input.triggerId, trigger.channel)
    }
    return [...out].map(([triggerId, channel]) => ({ triggerId, channel }))
  }

  /**
   * Every A2A message to the team address gets a formal outcome, not only the ones that start a ticket (the ops team's
   * ledger: each dead letter was a message the team did not take, and nobody told its sender). A message delivered into
   * a ticket as a follow-up is acknowledged, and gets its outcome when the ticket ends; one the team decided not to take
   * (observe mode, a sender not on the list, a stop an agent may not give, the router's ignore) gets a `rejected` receipt
   * with the reason. A ticket's own request keeps its acknowledgement and result receipts. A split's part request is the
   * host's copy of a request, not a message to the team address: it gets no outcome and raises no sender card (#1515,
   * #1518). One at a time per pass; a failure is tried again on a later pass.
   */
  receiptOtherMessages(): void {
    if (this.outcomeReceipting || !this.d.a2aOn()) return
    const now = Date.parse(this.d.now())
    // Filter decisions before cloning so steady-state ticks never deep-clone historical threads, decisions, or tickets (#990).
    const candidates = this.d.store.decisions.where((decision) => {
      if (decision.kind === 'unavailable') {
        if (now - Date.parse(decision.at) < UNAVAILABLE_RECEIPT_GRACE_MS) return false
      } else if (decision.kind !== 'ignore') {
        return false
      }
      return decision.triggerIds.some(triggerId => this.triggerNeedsOutcomeCheck(triggerId, now))
    })
    if (candidates.length === 0) return

    const touchedThreads = new Set(candidates.map(decision => decision.threadKey))
    const isTicketOrigin = (triggerId: string): boolean => this.d.store.tickets.some(ticket => ticket.origin.triggerIds.includes(triggerId))
    // A message the engine fanned out into a ticket is that ticket's follow-up even when the router also judged it and
    // ignored it in its own words (a requester's answer to a member's question, 2026-11-11): its one formal receipt is the
    // ticket's ending receipt, so a rejected one here would contradict the "passed to the member" acknowledgement and use it
    // up. A refusal of what the message asked (an agent's stop, a sender not listed) is still told; one the member handed
    // back is the router's again, and a rejection stands.
    // A message fanned into a ticket, or delivered to a ticket's member (it keeps its input when the ticket lets go of it at
    // its end, superagent-market-progress-roster P2), and not handed back: its receipt is the ticket's ending receipt.
    const intoTicket = (triggerId: string): boolean => {
      const disposition = this.d.store.triggers.disposition(triggerId)
      const handedBack = (ticketId: string): boolean => (disposition?.handbacks ?? []).some(item => item.ticketId === ticketId)
      if ((disposition?.fanout ?? []).some(ticketId => !handedBack(ticketId))) return true
      return this.d.store.tickets.some(ticket => !handedBack(ticket.id) && ticket.inputs.some(input => input.kind === 'trigger' && input.triggerId === triggerId && input.deliveredTo !== undefined))
    }
    const due = new Map<string, { channel: NonNullable<Trigger['channel']>; text: string; outcome: 'completed' | 'rejected' | 'failed'; ticketId?: string }>()
    const consider = (triggerId: string, make: () => { text: string; outcome: 'completed' | 'rejected' | 'failed'; ticketId?: string }): void => {
      if (isTicketOrigin(triggerId) || due.has(triggerId) || this.outcomeReceipted.has(triggerId)) return
      // #1515: a part request of a split is the host's copy of the request (`splitOf`), not a message of the requester's: the
      // request's one formal answer is its ticket's ending receipt, so a part's ignore or failure is not told to the requester.
      if (this.d.store.triggers.isSplitPart(triggerId)) { this.markOutcomeReceipted(triggerId); return }
      const trigger = this.d.store.triggers.get(triggerId)
      const channel = trigger?.source === 'a2a' && trigger.human !== true ? trigger.channel : undefined
      const task = channel?.address.task
      const ledger = task === undefined ? undefined : this.ledgerOf(task)
      if (channel === undefined || task === undefined || ledger === 'settled' || this.d.a2a.answered(task) || (ledger === undefined && now - Date.parse(trigger!.at) > END_RECEIPT_HORIZON_MS)) { this.markOutcomeReceipted(triggerId); return }
      due.set(triggerId, { channel, ...make() })
    }
    const holding: string[] = []
    for (const threadKey of touchedThreads) {
      const thread = this.d.store.threads.get(threadKey)
      if (thread === undefined) continue
      const decisions = this.d.store.decisions.byThread(thread.key)
      // A message the team could not judge: the engine ends an Eval `unavailable` when the router never answered in time (or
      // the policy changed beneath it). When it queued the message again, a later Eval answers it; when it did not, the
      // message just stops, and without this its sender's row stays owed for days. Only the message's latest decision counts,
      // and only once nothing holds it; after {@link UNAVAILABLE_RECEIPT_GRACE_MS} the sender is told to send it again.
      const held = new Set([...thread.pending, ...(thread.evaluating?.triggerIds ?? [])])
      for (const decision of decisions) {
        if (decision.kind !== 'unavailable' || now - Date.parse(decision.at) < UNAVAILABLE_RECEIPT_GRACE_MS) continue
        for (const triggerId of decision.triggerIds) {
          if (held.has(triggerId) || decisions.some(other => other !== decision && other.triggerIds.includes(triggerId) && other.at >= decision.at)) continue
          const why = decision.reason.find(r => r.triggerId === triggerId) ?? decision.reason[0]
          const cause = why?.code === 'timeout' ? '总工没有在时限内作出判断' : why === undefined ? '没有记录原因' : reasonText(why)
          consider(triggerId, () => ({ outcome: 'failed', text: clip(`团队这次没能判断这条消息（${cause}），没有接下；需要的话请重新发送。The team could not judge this message (${why?.code ?? 'no reason recorded'}) and did not take it; send it again if it is still needed.`, 1_000) }))
        }
      }
      for (const decision of decisions) {
        if (decision.kind !== 'ignore') continue
        decision.triggerIds.forEach((triggerId, i) => {
          // #1518: nor does a part request reach the sender-card hold below. The owner's take of the request covers its parts
          // (#1519), but a part can still be refused `botNotListed`: for instance, its sender left the list after the request
          // was accepted, or it is a part of a nested split, which the take does not reach. A card would then ask the owner
          // about the host's own copy of a request already accepted.
          if (this.d.store.triggers.isSplitPart(triggerId)) { this.markOutcomeReceipted(triggerId); return }
          const reason = decision.reason.find(r => r.triggerId === triggerId)
            ?? decision.reason.find(r => r.triggerId === undefined && r.code === COMPLETED_WITHOUT_TICKET)
            ?? decision.reason[decision.reason.length === decision.triggerIds.length ? i : 0]
          // A message routed into a ticket is answered when its member has it (above); so is one fanned out into one and only
          // set aside by the router.
          if (reason?.code === 'routed' || (reason?.code === 'said' && intoTicket(triggerId))) return
          if (reason?.code === COMPLETED_WITHOUT_TICKET && reason.values?.text) {
            const explanation = reason.values.text
            if (!intoTicket(triggerId)) consider(triggerId, () => ({ outcome: 'completed', text: clip(explanation, 1_000) }))
            return
          }
          if (reason?.code === 'botNotListed' && this.d.senderHold !== undefined) {
            const held = this.d.senderHold(triggerId)
            if (held === 'hold') { holding.push(triggerId); return }
            if (held === 'taken') return
            if (held === 'declined') { consider(triggerId, () => ({ outcome: 'rejected', text: '团队主人没有接这一单。The team\'s owner declined this request.' })); return }
            // No card for a reason the sender can act on: say it was refused, why, and when sending it again can work.
            if (held === 'listed') { consider(triggerId, () => ({ outcome: 'rejected', text: '团队未接这条消息：它在发送方加进名单之前到达，已拒收；仍需要的话重新发。The team did not take this message: it arrived before the sender was put on the team\'s list; send it again if it is still needed.' })); return }
            if (held === 'busy') { consider(triggerId, () => ({ outcome: 'rejected', text: '团队未接这条消息：发送方不在团队的名单上，而且它已有一条需求在等团队主人决定，这条没有另出卡，已拒收；那一条决定后仍需要的话，重新发这一条。The team did not take this message: the sender is not on the team\'s list and already has a request waiting for the team\'s owner, so this one was refused and not put to the owner; once that one is decided, send this one again if it is still needed.' })); return }
            if (held === 'full') { consider(triggerId, () => ({ outcome: 'rejected', text: '团队未接这条消息：发送方不在团队的名单上，而等团队主人决定的名单外需求已到上限，这条没有出卡，已拒收；稍后仍需要的话重新发。The team did not take this message: the sender is not on the team\'s list and too many such requests are already waiting for the team\'s owner, so this one was refused; send it again later if it is still needed.' })); return }
          }
          consider(triggerId, () => ({ outcome: 'rejected', text: clip(`团队未接这条消息：${notTakenText(reason)}。The team did not take this message: ${reason === undefined ? 'no reason recorded' : reasonText(reason)}.`, 1_000) }))
        })
      }
    }
    this.acknowledgeHolds(holding)
    if (due.size === 0) return
    this.outcomeReceipting = true
    void (async () => {
      for (const [triggerId, item] of due) {
        try {
          const result = await this.d.a2a.send({ id: `a2a-outcome:${triggerId}`, channel: item.channel, text: item.text, kind: 'notice', ...(item.ticketId !== undefined ? { ticketId: item.ticketId } : {}) }, { outcome: item.outcome })
          this.markOutcomeReceipted(triggerId)
          this.d.logger.info('superagent: A2A message %s got its outcome receipt (%s, %s)', triggerId, item.outcome, result)
        } catch (error) { this.d.logger.warn('superagent: outcome receipt for %s failed (retried later): %s', triggerId, String(error)) }
      }
    })().finally(() => { this.outcomeReceipting = false })
  }

  private holdAcking = false
  /**
   * Design M12: a message waiting on the owner's `sender` card tells its sender so, once, with an `acknowledged` receipt:
   * its row stays owed (the outcome follows the decision) but leaves the queue count. A failure is tried again later.
   */
  private acknowledgeHolds(triggerIds: readonly string[]): void {
    if (this.holdAcking) return
    const due = triggerIds.flatMap((triggerId) => {
      const trigger = this.d.store.triggers.get(triggerId)
      const address = trigger?.source === 'a2a' && trigger.human !== true ? trigger.channel?.address : undefined
      return address?.task !== undefined && !this.ackSettled.has(address.task) && !this.acknowledgedInLedger(address.task) ? [{ task: address.task, address }] : []
    })
    if (due.length === 0) return
    this.holdAcking = true
    void (async () => {
      for (const item of due) {
        try {
          const result = await this.d.a2a.acknowledge(item.address, '发送方不在团队名单上，这一单在等团队主人决定接不接。The sender is not on the team\'s list; the team\'s owner decides whether to take this request.')
          this.markAckSettled(item.task)
          if (result === 'sent') this.d.logger.info('superagent: A2A task %s waits on the owner (sender card)', item.task)
        } catch (error) { this.d.logger.warn('superagent: telling A2A task %s it waits failed (retried later): %s', item.task, String(error)) }
      }
    })().finally(() => { this.holdAcking = false })
  }
}
