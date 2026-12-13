/**
 * #909 Slice 3e (S3e) — router `team/*` (11 actions) and `tool/request` (1 action) on the
 * progressive-disclosure dispatcher (12 `s4-team` actions total).
 *
 * Enrolls all eleven router `team/*` actions (`superagent_split`, `superagent_route`, `superagent_read`,
 * `superagent_reply`, `superagent_note`, `superagent_status`, `superagent_request`, `superagent_assign`,
 * `superagent_rules_propose`, `superagent_rules_apply`, `superagent_decision_propose`) plus `tool/request`
 * (`a2a_tool_request`), all registered in `registerSuperagentTools` (`src/superagent/host/tools.ts`, which
 * already receives `progressive?.alias`). This brings the `router` role onto the `a2a` root tool (`>= MIN_ROOT_ACTIONS`)
 * while leaving `assistant` rootless (`a2a_whoami` keeps full text).
 *
 * `team/peer-message` (`a2a_team_message`) is intentionally deferred because `RoleTools.guard` gates it on the
 * per-session `peerMessageOf` predicate rather than `roleToolRefusal` alone, so enrolling it requires threading
 * `peerMessage` into `DispatchCallerContext` and `canonicalCapabilityRefusal`.
 *
 * As in S2/S3a/S3b/S3d, each canonical action delegates directly to the registered legacy tool's `execute` under
 * the same capability id so legacy and root paths cannot drift apart; `peerContent` and `outboundBody` (notably
 * `superagent_read` `kind=outbound_result`) come from `A2A_TOOL_MANIFEST` and `progressive-wiring.ts`.
 *
 * Opt-in only behind `superagentProgressiveDisclosure` (default `false`).
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/team-tool-dispatch
 */
import type { ActionHelpSpec, A2aToolDispatcher, DispatchCallerContext, EnrolledHandlerResult } from './tool-dispatch.ts'
import { resolveCanonicalAction } from './tool-manifest.ts'
import type { RegisteredLegacyTool } from './ticket-dispatch.ts'
import { outboundBodyMeta } from './tools.ts'

export const TEAM_TOOL_PILOT_ACTIONS = [
  ['team', 'split'],
  ['team', 'route'],
  ['team', 'read'],
  ['team', 'reply'],
  ['team', 'note'],
  ['team', 'status'],
  ['team', 'request'],
  ['team', 'assign'],
  ['team', 'rules-propose'],
  ['team', 'rules-apply'],
  ['team', 'decision-propose'],
  ['tool', 'request'],
] as const
export type TeamToolPilotAction = typeof TEAM_TOOL_PILOT_ACTIONS[number]
export type TeamToolKey =
  | 'team/split'
  | 'team/route'
  | 'team/read'
  | 'team/reply'
  | 'team/note'
  | 'team/status'
  | 'team/request'
  | 'team/assign'
  | 'team/rules-propose'
  | 'team/rules-apply'
  | 'team/decision-propose'
  | 'tool/request'

const str = { type: 'string' } as const
const strArr = { type: 'array', items: str } as const
const obj = { type: 'object', additionalProperties: true } as const
const objArr = { type: 'array', items: obj } as const
const none = { type: 'object', properties: {} } as const

/** L2/L3 help per action: params mirror `src/superagent/host/tools.ts`; nothing here grants anything. */
export const TEAM_TOOL_ACTION_HELP: Readonly<Record<TeamToolKey, ActionHelpSpec>> = Object.freeze({
  'team/split': Object.freeze({
    summary: 'Team router only: accept a request that explicitly asks for 2–6 separate parts as a parent ticket with child tickets.',
    requiredParams: ['trigger_id', 'title', 'scope', 'reason', 'asked', 'parts'],
    paramsSchema: {
      type: 'object',
      properties: { trigger_id: str, title: str, scope: str, reason: str, asked: str, rules: strArr, parts: objArr },
      required: ['trigger_id', 'title', 'scope', 'reason', 'asked', 'parts'],
    },
    preconditions: ['Team router session only.', 'asked must appear verbatim in the request text.'],
    sideEffects: 'Creates parent and child tickets and dispatches them to team members.',
    example: { trigger_id: 'tr-1', title: 'Two-part task', scope: 'Do A and B', reason: 'Explicit split', asked: 'Part A and Part B', parts: [{ title: 'A', scope: 'Do A' }, { title: 'B', scope: 'Do B' }] },
  }),
  'team/route': Object.freeze({
    summary: 'Team router only: decide candidate triggers independently (accept, attach, stop, complete, or ignore).',
    requiredParams: ['items'],
    paramsSchema: {
      type: 'object',
      properties: { items: objArr },
      required: ['items'],
    },
    preconditions: ['Team router session only.'],
    sideEffects: 'Opens, attaches, stops, completes, or ignores candidate triggers and updates team tickets.',
    example: { items: [{ trigger_id: 'tr-1', kind: 'ignore', reason: 'Out of team scope' }] },
  }),
  'team/read': Object.freeze({
    summary: 'Team router only: read a candidate, ticket, recent tickets, decision card, recent decisions, decision-receipts, or outbound_result.',
    requiredParams: ['kind'],
    paramsSchema: {
      type: 'object',
      properties: { kind: str, trigger_id: str, ticket_id: str, card_id: str, task_id: str },
      required: ['kind'],
    },
    preconditions: ['Team router session only.'],
    sideEffects: 'none',
    example: { kind: 'tickets' },
  }),
  'team/reply': Object.freeze({
    summary: 'Team router only: send an allowed reply to a conversation (purpose: answer, result, or attention; optional deliverable integration on split root).',
    requiredParams: ['purpose', 'text'],
    paramsSchema: {
      type: 'object',
      properties: { purpose: str, text: str, ticket_id: str, trigger_id: str, question: str, deliverable: obj },
      required: ['purpose', 'text'],
    },
    preconditions: ['Team router session only.'],
    sideEffects: 'Sends a reply to the allowed conversation or integrates a split-root deliverable.',
    example: { purpose: 'answer', trigger_id: 'tr-1', text: 'Done.' },
  }),
  'team/note': Object.freeze({
    summary: 'Team router only: deliver a factual "note from the router" to an open ticket\'s member (informs only, never stops or widens the ticket).',
    requiredParams: ['ticket_id', 'text'],
    paramsSchema: {
      type: 'object',
      properties: { ticket_id: str, text: str },
      required: ['ticket_id', 'text'],
    },
    preconditions: ['Team router session only.'],
    sideEffects: 'Appends and delivers a router note to the holding member.',
    example: { ticket_id: 'tk-1', text: 'Use release/2.0 as the target branch.' },
  }),
  'team/status': Object.freeze({
    summary: 'Team router only: ask the worker of an idle open ticket for a status report (wakes no other ticket).',
    requiredParams: ['ticket_id'],
    paramsSchema: {
      type: 'object',
      properties: { ticket_id: str },
      required: ['ticket_id'],
    },
    preconditions: ['Team router session only.'],
    sideEffects: 'Sends a status request prompt to the idle ticket holder.',
    example: { ticket_id: 'tk-1' },
  }),
  'team/request': Object.freeze({
    summary: 'Team router only: file the owner\'s own message in this session verbatim as a candidate request (takes no text).',
    requiredParams: [],
    paramsSchema: none,
    preconditions: ['Team router session only.', 'Must be called in a turn answering the owner\'s own message.'],
    sideEffects: 'Files a candidate request from the owner\'s latest message.',
    example: {},
  }),
  'team/assign': Object.freeze({
    summary: 'Team router only: assign or move a ticket to another member (optional existing #983 delivery_from).',
    requiredParams: ['ticket_id', 'member'],
    paramsSchema: {
      type: 'object',
      properties: { ticket_id: str, member: str, delivery_from: str },
      required: ['ticket_id', 'member'],
    },
    preconditions: ['Team router session only.'],
    sideEffects: 'Reassigns the ticket to the specified team member.',
    example: { ticket_id: 'tk-1', member: 'session-member-1' },
  }),
  'team/rules-propose': Object.freeze({
    summary: 'Team router only: propose the whole new text of team rules (scope team) or dispatch rules (scope dispatch) for owner approval.',
    requiredParams: ['scope', 'reason'],
    paramsSchema: {
      type: 'object',
      properties: { scope: str, rules: objArr, text: str, reason: str },
      required: ['scope', 'reason'],
    },
    preconditions: ['Team router session only.'],
    sideEffects: 'Records a pending team/dispatch rule proposal; changes nothing until owner agrees and team/rules-apply runs.',
    example: { scope: 'dispatch', text: 'Prefer idle members.', reason: 'Balance team load' },
  }),
  'team/rules-apply': Object.freeze({
    summary: 'Team router only: apply a pending team or dispatch rule proposal after the owner agreed in this session (D10).',
    requiredParams: ['scope'],
    paramsSchema: {
      type: 'object',
      properties: { scope: str },
      required: ['scope'],
    },
    preconditions: ['Team router session only.', 'Owner replied in this session after the proposal (D10) or approved via structured consent.'],
    sideEffects: 'Commits the approved team or dispatch rules.',
    example: { scope: 'dispatch' },
  }),
  'team/decision-propose': Object.freeze({
    summary: 'Team router only: raise a decision card to the owner with options, recommended choice, and reason.',
    requiredParams: ['question', 'options', 'recommended', 'reason'],
    paramsSchema: {
      type: 'object',
      properties: { question: str, options: strArr, recommended: str, level: str, reason: str, inputs: obj, files: strArr, supersedes: str, ticket_id: str },
      required: ['question', 'options', 'recommended', 'reason'],
    },
    preconditions: ['Team router session only.'],
    sideEffects: 'Creates a decision card waiting for the owner (and supersedes an older card if supersedes is set).',
    example: { question: 'Approve release?', options: ['Approve', 'Hold'], recommended: 'Approve', level: 'P1', reason: 'All checks passed.' },
  }),
  'tool/request': Object.freeze({
    summary: 'Team router only: ask the owner via a P0 decision card to grant a non-boundary tool to this team.',
    requiredParams: ['name', 'why'],
    paramsSchema: {
      type: 'object',
      properties: { name: str, why: str },
      required: ['name', 'why'],
    },
    preconditions: ['Team router session only.', 'Requested tool must be grantable (never routes, sessions, or subagents).'],
    sideEffects: 'Raises a P0 tool-grant decision card for the owner if the tool is not already granted.',
    example: { name: 'custom_plugin_tool', why: 'Needed to inspect deployment manifests.' },
  }),
})

/** The capability id each action resolves to on the closed manifest (never a hand-written tool name). */
export function teamToolCapabilityId(domain: string, action: string): string {
  const entry = resolveCanonicalAction(domain, action)
  if (entry === undefined || !TEAM_TOOL_PILOT_ACTIONS.some(([d, a]) => d === domain && a === action)) {
    throw new Error(`${domain}/${action} is not an S3e team/tool action`)
  }
  return entry.capabilityId
}

function callerExec(ctx: DispatchCallerContext): { readonly agent?: { readonly id: unknown } } {
  const agent = ctx.agent !== undefined && typeof ctx.agent === 'object' && ctx.agent !== null
    ? ctx.agent as { readonly id: unknown }
    : (ctx.executorSession !== undefined ? { id: ctx.executorSession } : undefined)
  return agent !== undefined ? { agent } : {}
}

function wrap(key: TeamToolKey, params: Record<string, unknown>, raw: unknown): EnrolledHandlerResult {
  const value = (raw !== null && typeof raw === 'object' ? raw : { ok: false, code: 'bad-result', error: 'the tool returned no object' }) as Record<string, unknown>
  const ok = value.ok === true
  const errorCode = !ok && typeof value.code === 'string' ? value.code : undefined
  const outbound = key === 'team/read' && outboundBodyMeta(params, value).a2aOutboundBody
  return {
    ok,
    value,
    presentationMeta: { card: 'generic', title: key, kind: key === 'team/read' ? 'read' : 'other', rawInput: {} },
    // peerContent comes from A2A_TOOL_MANIFEST via the dispatcher (never overridden here);
    // outboundBody is forwarded when team/read returns an approved outbound_result body.
    ...(outbound ? { outboundBody: true } : {}),
    ...(errorCode !== undefined ? { errorCode } : {}),
  }
}

/** Enroll the twelve router `team/*` and `tool/request` actions from already-registered legacy tools. */
export function enrollTeamToolPilot(
  dispatcher: A2aToolDispatcher,
  lookup: (legacyName: string) => RegisteredLegacyTool | undefined,
): readonly string[] {
  const enrolled: string[] = []
  for (const [domain, action] of TEAM_TOOL_PILOT_ACTIONS) {
    const capabilityId = teamToolCapabilityId(domain, action)
    const tool = lookup(capabilityId)
    if (tool === undefined) continue
    const key = `${domain}/${action}` as TeamToolKey
    dispatcher.enroll({
      capabilityId,
      help: TEAM_TOOL_ACTION_HELP[key],
      execute: async (params, ctx) => wrap(key, params, await tool.execute({ ...params }, callerExec(ctx))),
    })
    enrolled.push(capabilityId)
  }
  return enrolled
}
