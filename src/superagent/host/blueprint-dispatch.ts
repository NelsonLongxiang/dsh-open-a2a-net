/**
 * #909 Slice 1 (S1) — `blueprint` pilot domain progressive-disclosure adapter.
 *
 * Enrolls the three `s1-blueprint` canonical actions (`blueprint/propose`, `blueprint/apply`, `blueprint/withdraw`)
 * onto `A2aToolDispatcher` using the exact shared business handlers from `builder-tools.ts`, so legacy
 * `superagent_blueprint_*` tools and the canonical `a2a` root entry always run the same D10 / structured-consent /
 * targetHost / owner-message guards with zero duplicate logic or bypass paths.
 *
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/blueprint-dispatch
 */
import type { ActionHelpSpec, ActionOpHelp, A2aToolDispatcher, DispatchCallerContext } from './tool-dispatch.ts'

export interface BlueprintHandlerExec {
  readonly agent?: { readonly id: unknown }
  readonly signal?: AbortSignal
}

export interface BlueprintHandlers {
  readonly propose: (args: { summary?: string; ops?: unknown; targetHost?: unknown }, exec: BlueprintHandlerExec) => Promise<Record<string, unknown>>
  readonly apply: (args: { id?: string }, exec: BlueprintHandlerExec) => Promise<Record<string, unknown>>
  readonly withdraw: (args: { id?: string }, exec: BlueprintHandlerExec) => Promise<Record<string, unknown>>
}

const opHelp = (
  op: string,
  summary: string,
  paramsSchema: Record<string, unknown>,
  preconditions?: readonly string[],
  example?: Record<string, unknown>,
): ActionOpHelp => Object.freeze({
  op,
  summary,
  paramsSchema,
  ...(preconditions !== undefined ? { preconditions: Object.freeze([...preconditions]) } : {}),
  ...(example !== undefined ? { example } : {}),
})

/** L3 per-op drilldown catalog for `blueprint/propose` (all 21 staffing ops). */
export const BLUEPRINT_PROPOSE_OPS_HELP: readonly ActionOpHelp[] = Object.freeze([
  opHelp(
    'team.create',
    'Create a new superagent team bound to a canvas and an existing router session.',
    { type: 'object', required: ['canvas', 'router'], properties: { canvas: { type: 'string' }, router: { type: 'string' } } },
    ['Router must be an existing session; new team is named by its canvas.'],
    { op: 'team.create', params: { canvas: 'team-alpha', router: 'session-r' } },
  ),
  opHelp(
    'member.add',
    'Add an existing local session (member or superagent-observer preset) to a team.',
    { type: 'object', required: ['team', 'session'], properties: { team: { type: 'string' }, session: { type: 'string' }, profile: { type: 'object', properties: { role: { type: 'string' }, rules: { type: 'array' }, repo: { type: 'string' } } } } },
    ['Use existing team id from builder/inventory and existing session id.'],
    { op: 'member.add', params: { team: 'team-id', session: 'session-m1', profile: { role: 'developer' } } },
  ),
  opHelp(
    'member.retire',
    'Retire a local non-router member seat from a team.',
    { type: 'object', required: ['team', 'seatId'], properties: { team: { type: 'string' }, seatId: { type: 'string' } } },
    ['Cannot retire the router or a member actively working on a ticket.'],
  ),
  opHelp(
    'team.rules.set',
    'Set team, dispatch, or member:<seatId> rules text.',
    { type: 'object', required: ['team', 'scope', 'value'], properties: { team: { type: 'string' }, scope: { type: 'string', description: 'team | dispatch | member:<seatId>' }, value: { type: 'string' } } },
  ),
  opHelp(
    'team.github.set',
    'Configure a team GitHub Source (omitted keys stay unchanged).',
    { type: 'object', required: ['team'], properties: { team: { type: 'string' }, enabled: { type: 'boolean' }, allowed: { type: 'array', items: { type: 'string' } }, repos: { type: 'array', items: { type: 'string' } }, intake: { type: 'string', enum: ['mention', 'all'] } } },
  ),
  opHelp(
    'canvas.create',
    'Create a plain (non-team) canvas on this host.',
    { type: 'object', required: ['canvas'], properties: { canvas: { type: 'string' } } },
  ),
  opHelp(
    'canvas.member.add',
    'Add a local session, zone-qualified remote session, or CLI handle to a plain canvas.',
    { type: 'object', required: ['canvas', 'member'], properties: { canvas: { type: 'string' }, member: { type: 'string' }, home: { type: 'string' } } },
    ['Plain canvas only; remote member records are read by cross-host admission.'],
  ),
  opHelp(
    'canvas.member.remove',
    'Remove a member from a plain canvas.',
    { type: 'object', required: ['canvas', 'member'], properties: { canvas: { type: 'string' }, member: { type: 'string' } } },
  ),
  opHelp(
    'canvas.requester.add',
    'Register an external CLI requester handle for wire-level admission on a superagent team canvas.',
    { type: 'object', required: ['canvas', 'handle'], properties: { canvas: { type: 'string' }, handle: { type: 'string', description: '<name>/<16 hex>' }, home: { type: 'string' } } },
    ['Superagent team canvas only; CLI handles only; never adds a team member or touches bots/rules.'],
  ),
  opHelp(
    'canvas.requester.remove',
    'Remove a registered external CLI requester handle from a superagent team canvas.',
    { type: 'object', required: ['canvas', 'handle'], properties: { canvas: { type: 'string' }, handle: { type: 'string' } } },
  ),
  opHelp(
    'network.set',
    'Update host network settings (announce, teamScope, originClaimUrl, originClaimAudiences).',
    { type: 'object', properties: { announce: { type: 'boolean' }, teamScope: { type: 'boolean' }, originClaimUrl: { type: 'string' }, originClaimAudiences: { type: 'array', items: { type: 'string' } } } },
    ['Never apiKey, linkKeys, or teamJoinAllowlist; prefer network.audience.add/remove over whole-list originClaimAudiences; set targetHost when editing network settings.'],
  ),
  opHelp(
    'network.peer.add',
    'Add a peer URL to this host peers list (hot-loaded immediately).',
    { type: 'object', required: ['url'], properties: { url: { type: 'string' } } },
    ['Name targetHost whenever changing host network settings.'],
    { op: 'network.peer.add', params: { url: 'http://127.0.0.1:8080' } },
  ),
  opHelp(
    'network.peer.remove',
    'Remove a peer URL from this host peers list (hot-loaded immediately).',
    { type: 'object', required: ['url'], properties: { url: { type: 'string' } } },
  ),
  opHelp(
    'network.originClaimByPeer.set',
    'Map or clear a per-peer OriginClaim URL override (empty url removes mapping).',
    { type: 'object', required: ['peer', 'url'], properties: { peer: { type: 'string' }, url: { type: 'string' } } },
    ['peer key must be written exactly as in peers.'],
  ),
  opHelp(
    'network.audience.add',
    'Add a single OriginClaim audience URL on this host (hot-loaded immediately).',
    { type: 'object', required: ['url'], properties: { url: { type: 'string' } } },
  ),
  opHelp(
    'network.audience.remove',
    'Remove a single OriginClaim audience URL from this host (hot-loaded immediately).',
    { type: 'object', required: ['url'], properties: { url: { type: 'string' } } },
  ),
  opHelp(
    'team.approvers.set',
    'Set or clear ([] clears) approver session ids for a team.',
    { type: 'object', required: ['team', 'approvers'], properties: { team: { type: 'string' }, approvers: { type: 'array', items: { type: 'string' } } } },
  ),
  opHelp(
    'session.join',
    'Join a live local session into the host A2A directory.',
    { type: 'object', required: ['session'], properties: { session: { type: 'string' } } },
  ),
  opHelp(
    'session.seatName.set',
    'Set or clear (empty name) the seat display name of a local session.',
    { type: 'object', required: ['session', 'name'], properties: { session: { type: 'string' }, name: { type: 'string' } } },
  ),
  opHelp(
    'session.title.set',
    'Pin a fixed display title on a live local session.',
    { type: 'object', required: ['session', 'title'], properties: { session: { type: 'string' }, title: { type: 'string' } } },
  ),
  opHelp(
    'team.settings.set',
    'Update A2A-only settings on an existing team (sources.a2a, progressOff, decisionPush, reviewer).',
    { type: 'object', required: ['team'], properties: { team: { type: 'string' }, sources: { type: 'object', properties: { a2a: { type: 'boolean' } } }, progressOff: { type: 'boolean' }, decisionPush: { type: 'boolean' }, reviewer: { type: ['string', 'null'] } } },
    ['A2A settings only; never allowed or bots.'],
  ),
])

/** L2/L3 progressive-disclosure help specifications for the three `blueprint` actions. */
export const BLUEPRINT_ACTION_HELP: Readonly<{
  readonly propose: ActionHelpSpec
  readonly apply: ActionHelpSpec
  readonly withdraw: ActionHelpSpec
}> = Object.freeze({
  propose: Object.freeze({
    summary: 'Record a pending staffing or topology blueprint batch and return a diff for owner review. Nothing changes until applied.',
    requiredParams: Object.freeze(['summary', 'ops']),
    paramsSchema: {
      type: 'object',
      required: ['summary', 'ops'],
      properties: {
        summary: { type: 'string', description: 'What the blueprint does, in the owner language (max 500 chars).' },
        targetHost: { type: 'string', description: 'Optional host id `<team>@<fingerprint>`; required whenever editing network settings.' },
        ops: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'Ordered list of { op, params }. Query help with params.op for exact op schema.' },
      },
    },
    preconditions: Object.freeze([
      'Builder preset session only (holds no team role).',
      'Only existing sessions; show returned diff to owner and wait for fresh owner agreement before calling blueprint/apply.',
    ]),
    sideEffects: 'Records a pending blueprint entry (and optional content-hash structured consent record); applies zero host/team changes.',
    example: { domain: 'blueprint', action: 'propose', params: { summary: 'Add peer link', targetHost: 'team@01234567', ops: [{ op: 'network.peer.add', params: { url: 'http://127.0.0.1:8080' } }] } },
    ops: BLUEPRINT_PROPOSE_OPS_HELP,
  }),
  apply: Object.freeze({
    summary: 'Carry out your own pending blueprint after fresh owner agreement (owner message newer than proposal, or UI structured consent).',
    requiredParams: Object.freeze(['id']),
    paramsSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Pending blueprint id returned by blueprint/propose.' },
      },
    },
    preconditions: Object.freeze([
      'Builder preset session only; must own the blueprint id.',
      'D10: requires owner own typed agreement newer than proposal (or claimed UI structured consent matching content hash).',
    ]),
    sideEffects: 'Applies approved staffing/canvas/network ops or submits existing-team decision cards.',
    example: { domain: 'blueprint', action: 'apply', params: { id: 'bp-01234567' } },
  }),
  withdraw: Object.freeze({
    summary: 'Withdraw your own pending blueprint proposal before it is applied.',
    requiredParams: Object.freeze(['id']),
    paramsSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Pending blueprint id to withdraw.' },
      },
    },
    preconditions: Object.freeze(['Builder preset session only; must own the pending blueprint id.']),
    sideEffects: 'Marks the pending blueprint as withdrawn.',
    example: { domain: 'blueprint', action: 'withdraw', params: { id: 'bp-01234567' } },
  }),
})

function callerExec(ctx: DispatchCallerContext): BlueprintHandlerExec {
  // Never replace the real agent object with a parent session; only fall back to executorSession when caller omitted agent.
  const agent = ctx.agent !== undefined && typeof ctx.agent === 'object' && ctx.agent !== null
    ? ctx.agent as { readonly id: unknown }
    : (ctx.executorSession !== undefined ? { id: ctx.executorSession } : undefined)
  return agent !== undefined ? { agent } : {}
}

function wrapOutcome(title: string, value: Record<string, unknown>) {
  const ok = value.ok === true
  const errorCode = !ok && typeof value.code === 'string' ? value.code : undefined
  return {
    ok,
    value,
    presentationMeta: { card: 'generic', title, kind: 'other', rawInput: {} },
    peerContent: false,
    outboundBody: false,
    ...(errorCode !== undefined ? { errorCode } : {}),
  }
}

/**
 * Enroll all three #909 S1 `blueprint` canonical actions onto `A2aToolDispatcher` using the shared handlers.
 */
export function enrollBlueprintPilot(dispatcher: A2aToolDispatcher, handlers: BlueprintHandlers): void {
  dispatcher.enroll({
    capabilityId: 'superagent_blueprint_propose',
    help: BLUEPRINT_ACTION_HELP.propose,
    execute: async (params, ctx) => {
      const value = await handlers.propose(
        {
          ...(typeof params.summary === 'string' ? { summary: params.summary } : {}),
          ...(params.ops !== undefined ? { ops: params.ops } : {}),
          ...(params.targetHost !== undefined ? { targetHost: params.targetHost } : {}),
        },
        callerExec(ctx),
      )
      return wrapOutcome('blueprint (propose)', value)
    },
  })
  dispatcher.enroll({
    capabilityId: 'superagent_blueprint_apply',
    help: BLUEPRINT_ACTION_HELP.apply,
    execute: async (params, ctx) => {
      const value = await handlers.apply(
        { ...(typeof params.id === 'string' ? { id: params.id } : {}) },
        callerExec(ctx),
      )
      return wrapOutcome('blueprint (apply)', value)
    },
  })
  dispatcher.enroll({
    capabilityId: 'superagent_blueprint_withdraw',
    help: BLUEPRINT_ACTION_HELP.withdraw,
    execute: async (params, ctx) => {
      const value = await handlers.withdraw(
        { ...(typeof params.id === 'string' ? { id: params.id } : {}) },
        callerExec(ctx),
      )
      return wrapOutcome('blueprint (withdraw)', value)
    },
  })
}
