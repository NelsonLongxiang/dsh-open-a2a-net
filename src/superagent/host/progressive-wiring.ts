/**
 * #909 S4w — wires the progressive-disclosure dispatcher into the host, behind `superagentProgressiveDisclosure` (default off).
 *
 * Switch off: nothing here runs, no `a2a` tool is registered and no description changes. Switch on: one dispatcher serves the
 * enrolled actions (`blueprint` through its own S1 option, `ticket` and `self`/`network` from the legacy tools already
 * registered), the root `a2a` tool is registered next to the legacy ones, and the legacy tools those actions replace carry
 * their ≤58-character alias
 * (except {@link KEEPS_FULL_TEXT}). Legacy names stay callable. A root call is judged by the role guard as the legacy tool it
 * resolves to, and its result is marked for peer content as that tool's would be, so the root cannot be a way round either.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/progressive-wiring
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import { peerContentOf } from '../../node-self.ts'
import { resolveActionIdentity } from './action-identity.ts'
import { BUILDER_READ_PILOT_ACTIONS, builderReadCapabilityId, enrollBuilderReadPilot } from './builder-read-dispatch.ts'
import { CORE_WRITE_PILOT_ACTIONS, coreWriteCapabilityId, enrollCoreWritePilot } from './core-write-dispatch.ts'
import { DECISION_OUTBOUND_PILOT_ACTIONS, decisionOutboundCapabilityId, enrollDecisionOutboundPilot } from './decision-outbound-dispatch.ts'
import { enrollFilePilot, FILE_PILOT_ACTIONS, fileCapabilityId } from './file-dispatch.ts'
import { enrollHighRiskSendPilot, HIGH_RISK_SEND_PILOT_ACTIONS, highRiskSendCapabilityId } from './high-risk-send-dispatch.ts'
import { enrollMemberCardPilot, MEMBER_CARD_PILOT_ACTIONS, memberCardCapabilityId } from './member-card-dispatch.ts'
import { enrollPeerMessagePilot, PEER_MESSAGE_PILOT_ACTIONS, peerMessageCapabilityId } from './peer-message-dispatch.ts'
import { enrollSelfNetworkPilot, SELF_NETWORK_PILOT_ACTIONS, selfNetworkCapabilityId } from './self-network-dispatch.ts'
import { enrollTeamToolPilot, TEAM_TOOL_PILOT_ACTIONS, teamToolCapabilityId } from './team-tool-dispatch.ts'
import { enrollTicketPilot, TICKET_PILOT_ACTIONS, ticketCapabilityId, type RegisteredLegacyTool } from './ticket-dispatch.ts'
import { A2aToolDispatcher, type DispatchCallerContext } from './tool-dispatch.ts'
import { A2A_ROOT_TOOL_DEFINITION, A2A_ROOT_TOOL_NAME, legacyAliasDescription, type DescriptionAlias } from './tool-manifest.ts'
import type { RoleTools, RoleToolsProgressive } from './role-tools.ts'
import { outboundBodyMeta } from './tools.ts'

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

/** A role that sees fewer enrolled actions than this gets no root tool: one action does not earn a second door (#909 §2.2, open for the owner). */
export const MIN_ROOT_ACTIONS = 2

/** The legacy tools carrying an alias while the switch is on, with the alias each carries. */
export const PILOT_ALIASES: ReadonlyMap<string, string> = new Map([
  ...TICKET_PILOT_ACTIONS.map(action => [ticketCapabilityId(action), legacyAliasDescription('ticket', action)] as const),
  ...SELF_NETWORK_PILOT_ACTIONS.map(([domain, action]) => [selfNetworkCapabilityId(domain, action), legacyAliasDescription(domain, action)] as const),
  ...BUILDER_READ_PILOT_ACTIONS.map(([domain, action]) => [builderReadCapabilityId(domain, action), legacyAliasDescription(domain, action)] as const),
  ...FILE_PILOT_ACTIONS.map(([domain, action]) => [fileCapabilityId(domain, action), legacyAliasDescription(domain, action)] as const),
  ...CORE_WRITE_PILOT_ACTIONS.map(([domain, action]) => [coreWriteCapabilityId(domain, action), legacyAliasDescription(domain, action)] as const),
  ...MEMBER_CARD_PILOT_ACTIONS.map(([domain, action]) => [memberCardCapabilityId(domain, action), legacyAliasDescription(domain, action)] as const),
  ...TEAM_TOOL_PILOT_ACTIONS.map(([domain, action]) => [teamToolCapabilityId(domain, action), legacyAliasDescription(domain, action)] as const),
  ...PEER_MESSAGE_PILOT_ACTIONS.map(([domain, action]) => [peerMessageCapabilityId(domain, action), legacyAliasDescription(domain, action)] as const),
  ...DECISION_OUTBOUND_PILOT_ACTIONS.map(([domain, action]) => [decisionOutboundCapabilityId(domain, action), legacyAliasDescription(domain, action)] as const),
  ...HIGH_RISK_SEND_PILOT_ACTIONS.map(([domain, action]) => [highRiskSendCapabilityId(domain, action), legacyAliasDescription(domain, action)] as const),
])

/** Enrolled but keeping their full text: a session that gets no root may still call them (router, assistant: `a2a_whoami`). */
export const KEEPS_FULL_TEXT: ReadonlySet<string> = new Set(['a2a_whoami'])

/**
 * What a root call resolves to, by the dispatcher's own parser: the legacy tool and params of an action, 'help', or nothing
 * (which the dispatcher refuses).
 */
export function rootTargetOf(args: unknown): { readonly legacy: string; readonly params: unknown } | 'help' | undefined {
  const { parsed, entry } = resolveActionIdentity({ transportName: A2A_ROOT_TOOL_NAME, rawInput: args })
  if (parsed === undefined || !parsed.ok) return undefined
  if (parsed.kind === 'help') return 'help'
  return entry === undefined ? undefined : { legacy: entry.legacyName, params: parsed.params }
}

/** The name the session taint and the log read for a call: a root call is the legacy tool it resolves to. */
export function effectiveToolName(name: string, args: unknown): string {
  if (name !== A2A_ROOT_TOOL_NAME) return name
  const target = rootTargetOf(args)
  return typeof target === 'object' ? target.legacy : name
}

export interface ProgressiveDisclosure {
  readonly dispatcher: A2aToolDispatcher
  /** For `registerSuperagentTools` and `createInfoTools`. */
  readonly alias: DescriptionAlias
  /** For `registerBuilderTools`: enrolls `blueprint/*` and shortens its legacy descriptions. */
  readonly builderOptions: { readonly progressiveDisclosure: true; readonly dispatcher: A2aToolDispatcher }
  /** For `RoleTools`. */
  readonly roleHooks: RoleToolsProgressive
  /**
   * Once every legacy tool is registered: enroll `ticket` and `self`/`network` from them, register the root tool when some role would
   * see it, and have the role rules look again.
   * @returns the capability ids enrolled and whether the root tool was registered.
   */
  finish(ctx: Context, roleTools: RoleTools, resync: () => void): { readonly enrolled: readonly string[]; readonly rootRegistered: boolean }
}

export function createProgressiveDisclosure(): ProgressiveDisclosure {
  const dispatcher = new A2aToolDispatcher()
  let registered = false
  const caller = (c: { readonly role: Parameters<RoleToolsProgressive['rootVisible']>[0]['role']; readonly session: string; readonly granted: readonly string[]; readonly blocked: readonly string[]; readonly allowedMcpServers: readonly string[]; readonly peerMessage?: boolean }): DispatchCallerContext => ({
    authenticated: true, role: c.role, executorSession: c.session, authoritySession: c.session, granted: c.granted, blocked: c.blocked, allowedMcpServers: c.allowedMcpServers, peerMessage: c.peerMessage === true,
  })
  const roleHooks: RoleToolsProgressive = {
    rootRegistered: () => registered,
    targetOf: rootTargetOf,
    rootVisible: c => dispatcher.visibleActionCount(caller(c)) >= MIN_ROOT_ACTIONS,
  }
  return {
    dispatcher,
    alias: (id, full) => (KEEPS_FULL_TEXT.has(id) ? full : PILOT_ALIASES.get(id) ?? full),
    builderOptions: { progressiveDisclosure: true, dispatcher },
    roleHooks,
    finish(ctx, roleTools, resync) {
      // Enrolling twice would throw; a second call changes nothing.
      if (registered) return { enrolled: dispatcher.enrolledCapabilityIds(), rootRegistered: true }
      const lookup = (id: string): RegisteredLegacyTool | undefined => {
        try { return ctx.tools.get(id) as unknown as RegisteredLegacyTool | undefined } catch { return undefined }
      }
      enrollTicketPilot(dispatcher, lookup)
      enrollSelfNetworkPilot(dispatcher, lookup)
      enrollBuilderReadPilot(dispatcher, lookup)
      enrollFilePilot(dispatcher, lookup)
      enrollCoreWritePilot(dispatcher, lookup)
      enrollMemberCardPilot(dispatcher, lookup)
      enrollTeamToolPilot(dispatcher, lookup)
      enrollPeerMessagePilot(dispatcher, lookup)
      enrollDecisionOutboundPilot(dispatcher, lookup)
      enrollHighRiskSendPilot(dispatcher, lookup)
      const enrolled = dispatcher.enrolledCapabilityIds()
      if (enrolled.length === 0) return { enrolled, rootRegistered: false }
      const routeDef = lookup('a2a_route') as (RegisteredLegacyTool & { readonly timeoutMs?: unknown }) | undefined
      const routeTimeoutMs = typeof routeDef?.timeoutMs === 'number' && Number.isFinite(routeDef.timeoutMs) && routeDef.timeoutMs > 0 ? routeDef.timeoutMs : undefined
      registerRootTool(ctx, dispatcher, roleTools, routeTimeoutMs)
      registered = true
      resync()
      return { enrolled, rootRegistered: true }
    },
  }
}

/** The result's marks, from the legacy tool the call resolved to (a help call or a refusal is the host's own text). */
function rootMeta(args: unknown, value: unknown): { a2aPeerContent: boolean; a2aOutboundBody: boolean } {
  const target = rootTargetOf(args)
  if (typeof target !== 'object') return { a2aPeerContent: false, a2aOutboundBody: false }
  const params = target.params
  return {
    a2aPeerContent: peerContentOf(target.legacy, value),
    a2aOutboundBody: (target.legacy === 'a2a_ticket_read' || target.legacy === 'superagent_read') ? outboundBodyMeta(params, value).a2aOutboundBody : false,
  }
}

const json = (value: unknown): Record<string, JsonValue> => {
  const out = JSON.parse(JSON.stringify(value ?? null)) as JsonValue
  return out !== null && typeof out === 'object' && !Array.isArray(out) ? out : { ok: true, value: out }
}

function registerRootTool(ctx: Context, dispatcher: A2aToolDispatcher, roleTools: RoleTools, timeoutMs?: number): void {
  const props = A2A_ROOT_TOOL_DEFINITION.parameters.properties
  ctx.tools.register(defineTool({
    name: A2A_ROOT_TOOL_NAME,
    description: A2A_ROOT_TOOL_DEFINITION.description,
    parameters: {
      domain: { type: 'string', description: props.domain.description },
      action: { type: 'string', required: true, description: props.action.description },
      params: { type: 'object', additionalProperties: true, description: props.params.description },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args: unknown, value: Record<string, unknown>) => [{ type: 'text' as const, text: `a2a: ${JSON.stringify(value)}` }], presentationMeta: rootMeta },
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    presentCall: (args: Record<string, unknown>) => ({ card: 'generic', title: `a2a ${String(args.domain ?? '')}/${String(args.action ?? '')}`, kind: 'other', rawInput: args }),
    execute: async (args: unknown, exec: { agent?: { id: unknown }; callId?: string; signal?: AbortSignal }): Promise<Record<string, JsonValue>> => {
      if (exec.agent === undefined) return { ok: false, code: 'unauthenticated', error: 'missing authenticated session identity' }
      const session = String(exec.agent.id)
      const held = roleTools.dispatchContextOf(exec.agent as never)
      const outcome = await dispatcher.dispatch({
        authenticated: true, executorSession: session, authoritySession: held.authoritySession ?? session,
        ...(held.role !== undefined ? { role: held.role } : {}),
        granted: held.granted, blocked: held.blocked, allowedMcpServers: held.allowedMcpServers, peerMessage: held.peerMessage,
        agent: exec.agent, ...(exec.signal !== undefined ? { signal: exec.signal } : {}), transportName: A2A_ROOT_TOOL_NAME, ...(typeof exec.callId === 'string' ? { callId: exec.callId } : {}),
      }, args)
      if (!outcome.ok) {
        if (outcome.kind === 'error' && outcome.value !== undefined) return { ...json(outcome.value), ok: false }
        return { ok: false, code: outcome.code, error: outcome.error }
      }
      return outcome.kind === 'help' ? { ok: true, ...json(outcome.value) } : json(outcome.value)
    },
  } as never))
}
