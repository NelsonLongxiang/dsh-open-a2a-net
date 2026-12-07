/**
 * #909 Slice 2 (S2) — `ticket` pilot domain progressive-disclosure adapter.
 *
 * Enrolls the six `s2-ticket` canonical actions (`ticket/read`, `report`, `ack`, `handback`, `request`, `note`) onto
 * `A2aToolDispatcher`. Each canonical action runs the very `execute` of the legacy tool that is already registered under the
 * same capability id, so the ticket ownership, trigger, approver and observer checks live in one place and the two entries
 * cannot drift apart. Who sees what comes from the dispatcher's role policy (the same `roleToolRefusal` the legacy tools
 * obey): a member sees the first five, `note` stays the observer's, and the router — whose ticket reads and notes are the
 * separate `team/read` and `team/note` — sees none, so it gets no empty `a2a` entry (ADR §2.2).
 *
 * Nothing calls `enrollTicketPilot` by default; like S1 it is opt-in until the owner picks the switch-over version.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/ticket-dispatch
 */
import type { ActionHelpSpec, A2aToolDispatcher, DispatchCallerContext, EnrolledHandlerResult } from './tool-dispatch.ts'
import { resolveCanonicalAction } from './tool-manifest.ts'

export const TICKET_PILOT_ACTIONS = ['read', 'report', 'ack', 'handback', 'request', 'note'] as const
export type TicketPilotAction = typeof TICKET_PILOT_ACTIONS[number]

/** A legacy tool as the tool registry holds it: only its execute is used. */
export interface RegisteredLegacyTool {
  readonly execute: (args: Record<string, unknown>, exec: { readonly agent?: { readonly id: unknown } }) => Promise<unknown> | unknown
}

const str = { type: 'string' } as const

/** L2/L3 help per action: params mirror the legacy tools' parameters; no business text is copied into help. */
export const TICKET_ACTION_HELP: Readonly<Record<TicketPilotAction, ActionHelpSpec>> = Object.freeze({
  read: Object.freeze({
    summary: 'Read where your work stands: your tickets, one ticket, a card, or (observer) the team view.',
    requiredParams: ['kind'],
    paramsSchema: { type: 'object', required: ['kind'], properties: { kind: str, ticket_id: str, card_id: str, task_id: str, session_id: str, since: str, source: str, limit: { type: 'number' } } },
    sideEffects: 'none',
    roleNotes: { member: 'kind mine | ticket | card | outbound_result.', observer: 'Also kind team | decisions | health | library | templates | interventions.' },
    example: { kind: 'mine' },
  }),
  report: Object.freeze({
    summary: 'Report on the ticket you hold: progress, waiting, ready, blocked, failed or dropped.',
    requiredParams: ['ticket_id', 'state', 'summary'],
    paramsSchema: { type: 'object', required: ['ticket_id', 'state', 'summary'], properties: { ticket_id: str, state: str, summary: str, question: str, options: { type: 'array' }, recommended: str, level: str, pull_request: str, answers: str, ygl: { type: 'array' } } },
    preconditions: ['You hold the ticket.'],
    sideEffects: 'Records the report on the ticket; ready may hand it to a person.',
    example: { ticket_id: '<id>', state: 'progress', summary: '...' },
  }),
  ack: Object.freeze({
    summary: 'Acknowledge a person\'s message on your ticket before acting on it.',
    requiredParams: ['trigger_id', 'text'],
    paramsSchema: { type: 'object', required: ['trigger_id', 'text'], properties: { trigger_id: str, text: str } },
    preconditions: ['The trigger reached a ticket you hold.'],
    sideEffects: 'Posts or records the acknowledgement; the message becomes yours.',
  }),
  handback: Object.freeze({
    summary: 'Hand back a message that asks for work beyond your ticket, so the router assesses it.',
    requiredParams: ['trigger_id', 'reason'],
    paramsSchema: { type: 'object', required: ['trigger_id', 'reason'], properties: { trigger_id: str, reason: str } },
    preconditions: ['The trigger reached a ticket you hold; once per message.'],
    sideEffects: 'Returns the message to the router.',
  }),
  request: Object.freeze({
    summary: 'Propose work nobody asked for yet; the router decides whether and who.',
    requiredParams: ['text'],
    paramsSchema: { type: 'object', required: ['text'], properties: { text: str } },
    sideEffects: 'Files an agent request; does not assign it to you.',
  }),
  note: Object.freeze({
    summary: 'Observer only: leave a factual note on one of the team\'s open tickets.',
    requiredParams: ['ticket_id', 'text'],
    paramsSchema: { type: 'object', required: ['ticket_id', 'text'], properties: { ticket_id: str, text: str } },
    sideEffects: 'The note reaches the member holding the ticket as a fact.',
  }),
})

/** The capability id each pilot action resolves to on the closed manifest (never a hand-written tool name). */
export function ticketCapabilityId(action: TicketPilotAction): string {
  const entry = resolveCanonicalAction('ticket', action)
  if (entry === undefined || entry.wave !== 's2-ticket') throw new Error(`ticket/${action} is not an s2-ticket manifest entry`)
  return entry.capabilityId
}

function callerExec(ctx: DispatchCallerContext): { readonly agent?: { readonly id: unknown } } {
  // Forward the real agent object; only when the caller gave none, the executor session stands in (as S1 does).
  const agent = ctx.agent !== undefined && typeof ctx.agent === 'object' && ctx.agent !== null
    ? ctx.agent as { readonly id: unknown }
    : (ctx.executorSession !== undefined ? { id: ctx.executorSession } : undefined)
  return agent !== undefined ? { agent } : {}
}

function wrap(action: TicketPilotAction, raw: unknown, outboundBody: boolean): EnrolledHandlerResult {
  const value = (raw !== null && typeof raw === 'object' ? raw : { ok: false, code: 'bad-result', error: 'the ticket tool returned no object' }) as Record<string, unknown>
  const ok = value.ok === true
  const errorCode = !ok && typeof value.code === 'string' ? value.code : undefined
  return {
    ok,
    value,
    presentationMeta: { card: 'generic', title: `ticket (${action})`, kind: action === 'read' ? 'read' : 'other', rawInput: {} },
    peerContent: false,
    outboundBody,
    ...(errorCode !== undefined ? { errorCode } : {}),
  }
}

/**
 * Enroll the six `ticket` actions. `lookup` returns the registered legacy tool for a capability id; an action whose
 * legacy tool is not registered on this host is not enrolled at all (no empty action, no fallback).
 */
export function enrollTicketPilot(dispatcher: A2aToolDispatcher, lookup: (capabilityId: string) => RegisteredLegacyTool | undefined): readonly TicketPilotAction[] {
  const enrolled: TicketPilotAction[] = []
  for (const action of TICKET_PILOT_ACTIONS) {
    const capabilityId = ticketCapabilityId(action)
    const tool = lookup(capabilityId)
    if (tool === undefined) continue
    const outboundBody = resolveCanonicalAction('ticket', action)!.peerContent === 'outbound-body'
    dispatcher.enroll({
      capabilityId,
      help: TICKET_ACTION_HELP[action],
      execute: async (params, ctx) => wrap(action, await tool.execute({ ...params }, callerExec(ctx)), outboundBody),
    })
    enrolled.push(action)
  }
  return enrolled
}
