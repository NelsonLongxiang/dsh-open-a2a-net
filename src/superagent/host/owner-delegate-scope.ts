import type { IncomingMessage } from 'node:http'

const ACTIONS = ['state.read', 'session.list', 'session.report', 'session.read', 'session.files', 'session.handed', 'session.prompt', 'session.owner-voice', 'session.owner-deputy', 'session.stop', 'session.queue', 'session.reset', 'session.model', 'member.accept', 'team.read', 'decision.decide', 'deliverable.score', 'lesson.read', 'builder.read', 'builder.request', 'builder.review', 'builder.withdraw'] as const
export type OwnerAction = typeof ACTIONS[number]

// #903 (decision 903-1a): the team builder has four separate actions. 'builder.read' opens its read views (inventory, builders,
// thread, blueprint), 'builder.request' its request and answer posts, 'builder.review' a blueprint review and 'builder.withdraw'
// a withdrawal. None implies another, and an unscoped legacy delegate keeps its authority.
// 'session.owner-voice' lets a delegate bring the owner's own words and answer a session's questions for the owner, for a page the owner signs in to. It is never inherited: neither
// 'session.prompt' nor an unscoped delegate brings it. It opens the prompt's door as well, and the prompt then looks whose words come.
// 'session.handed' has no route either: where 'session.files' shows what lies in a session's folder, it adds the file the session itself handed over, wherever that lies.
// 'lesson.read' (#951 S6) has no route here: dsh-prompt-templates serves /lessons/summary and asks the host's
// a2aOwnerDelegate service (owner-delegate-verifier.ts) to verify the delegate for that one action and seat.

const routes = new Map<string, OwnerAction>([
  // These three are the control's: whoever has its trust reads them without a delegate, and the scope is one more way in.
  ['GET /__dsh_a2a/state', 'state.read'],
  ['GET /__dsh_a2a/net-doctor', 'state.read'],
  ['GET /__dsh_a2a/node-ops', 'state.read'],
  ['GET /__dsh_a2a/user/sessions', 'session.list'],
  ['POST /__dsh_a2a/user/sessions', 'session.report'],
  ['GET /__dsh_a2a/user/sessions/asked', 'session.report'],
  ['POST /__dsh_a2a/user/sessions/asked', 'session.report'],
  ['GET /__dsh_a2a/user/session', 'session.read'],
  ['GET /__dsh_a2a/user/session/templates', 'session.read'],
  ['GET /__dsh_a2a/user/session/files', 'session.files'],
  ['GET /__dsh_a2a/user/session/file', 'session.files'],
  ['POST /__dsh_a2a/user/session/prompt', 'session.prompt'],
  ['POST /__dsh_a2a/user/session/image', 'session.owner-voice'],
  ['POST /__dsh_a2a/user/session/answer', 'session.owner-voice'],
  ['GET /__dsh_a2a/user/session/open', 'session.owner-voice'],
  ['POST /__dsh_a2a/user/session/open', 'session.owner-voice'],
  ['POST /__dsh_a2a/user/session/rename', 'session.owner-voice'],
  ['POST /__dsh_a2a/user/session/recall', 'session.owner-voice'],
  ['GET /__dsh_a2a/user/schedules', 'session.owner-voice'],
  ['POST /__dsh_a2a/user/session/stop', 'session.stop'],
  ['GET /__dsh_a2a/user/session/queue', 'session.queue'],
  ['POST /__dsh_a2a/user/session/queue', 'session.queue'],
  ['GET /__dsh_a2a/user/session/reset', 'session.reset'],
  ['POST /__dsh_a2a/user/session/reset', 'session.reset'],
  ['GET /__dsh_a2a/user/session/model', 'session.model'],
  ['POST /__dsh_a2a/user/session/model', 'session.model'],
  ['POST /__dsh_a2a/user/member/accept', 'member.accept'],
  ['GET /__dsh_a2a/superagent', 'team.read'],
  ['GET /__dsh_a2a/superagent/members', 'team.read'],
  ['GET /__dsh_a2a/superagent/assistant-calls', 'team.read'],
  ['GET /__dsh_a2a/superagent/teams', 'team.read'],
  ['GET /__dsh_a2a/superagent/decisions', 'team.read'],
  ['POST /__dsh_a2a/superagent/decisions', 'decision.decide'],
  ['POST /__dsh_a2a/superagent/decisions/file', 'decision.decide'],
  ['GET /__dsh_a2a/superagent/builder', 'builder.read'],
  ['POST /__dsh_a2a/superagent/builder', 'builder.request'],
  ['GET /__dsh_a2a/superagent/deliverables', 'team.read'],
  ['POST /__dsh_a2a/superagent/deliverables', 'deliverable.score'],
])

/** Omission retains legacy authority. An invalid present scope must fail closed. */
export function validOwnerScope(value: unknown): value is readonly OwnerAction[] {
  return Array.isArray(value) && value.every(action => ACTIONS.some(allowed => allowed === action))
}

// One POST path carries all the builder's writes, named by the body's `action`, which a path table cannot see. The door therefore
// admits a delegate holding any of them, and the builder face then requires exactly the one its body names (builderBodyAction).
const BUILDER_POST_ACTIONS: readonly OwnerAction[] = ['builder.request', 'builder.review', 'builder.withdraw']
/** A prompt's body says likewise whose words it brings (prepareOwnerPrompt). */
const PROMPT_ACTIONS: readonly OwnerAction[] = ['session.prompt', 'session.owner-voice', 'session.owner-deputy']
const ANSWER_ACTIONS: readonly OwnerAction[] = ['session.prompt', 'session.owner-voice']

/** The actions that open a route's door: one, or any of those the body may ask for; none for an unmapped route. */
export function ownerRouteActions(req: Partial<Pick<IncomingMessage, 'method' | 'url'>>): readonly OwnerAction[] {
  if (req.method === 'POST' && req.url?.split('?')[0] === '/__dsh_a2a/superagent/builder') return BUILDER_POST_ACTIONS
  const action = ownerRouteAction(req)
  return action === undefined ? [] : action === 'session.prompt' ? PROMPT_ACTIONS : action === 'session.owner-voice' ? ANSWER_ACTIONS : [action]
}

/** The action a builder POST body asks for; undefined for an action the face does not serve (it answers 400). */
export function builderBodyAction(action: unknown): OwnerAction | undefined {
  if (action === 'request' || action === 'answer') return 'builder.request'
  if (action === 'review') return 'builder.review'
  if (action === 'withdraw') return 'builder.withdraw'
  return undefined
}

/** Match the literal HTTP method and path. A query cannot change the action. */
export function ownerRouteAction(req: Partial<Pick<IncomingMessage, 'method' | 'url'>>): OwnerAction | undefined {
  return routes.get(req.method + ' ' + req.url?.split('?')[0])
}

export const scopeRefusal = { ok: false, status: 403, code: 'owner-delegate-scope', error: '此操作不在属主委托的动作范围内。' } as const
export const ON_BEHALF_OF_HEADER = 'x-dsh-on-behalf-of'
export interface OnBehalfOf { readonly id: string; readonly name: string }

/** Somebody's number and name, without what would not show in them; null when one of them is missing or too long. */
function personIn(value: Partial<Record<keyof OnBehalfOf, unknown>> | null): OnBehalfOf | null {
  if (typeof value?.id !== 'string' || typeof value.name !== 'string' || [...value.id].length > 64 || [...value.name].length > 32) return null
  const scrub = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\[\]]/gu, '').trim()
  const id = scrub(value.id)
  const name = scrub(value.name)
  return id !== '' && name !== '' ? { id, name } : null
}

/** Decode a delegate's declared attribution. This value has no authorization effect. */
export function readOnBehalfOf(raw: string | string[] | undefined): OnBehalfOf | undefined | null {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string') return null
  try { return personIn(JSON.parse(raw) as Partial<OnBehalfOf> | null) } catch { return null }
}

/** The number a request brings, under which it is done once however often it is sent. */
export const OWNER_REQUEST_ID = /^[A-Za-z0-9._:-]{1,64}$/

/** Whose words a prompt brings: the owner's own (optionally via a named deputy), those of a colleague, or an agent's that speaks for somebody. */
export interface Speaker extends Partial<OnBehalfOf> { readonly kind: 'owner' | 'colleague' | 'agent'; readonly via?: OnBehalfOf }

/** Who speaks, as a request or a message's source says it. An agent may stay without a number and a name, a person may not; `via` stands only on `owner`. Undefined when nobody is named, null when it cannot be read. */
export function readSpeaker(raw: unknown): Speaker | undefined | null {
  if (raw === undefined) return undefined
  const { kind, id, name, via } = (raw ?? {}) as Partial<Record<keyof Speaker, unknown>>
  if (kind !== 'owner' && kind !== 'colleague' && kind !== 'agent') return null
  if (via !== undefined && kind !== 'owner') return null
  const deputy = via === undefined ? undefined : personIn(via !== null && typeof via === 'object' && !Array.isArray(via) ? via as Partial<Record<keyof OnBehalfOf, unknown>> : null)
  if (deputy === null) return null
  if (kind === 'agent' && id === undefined && name === undefined) return { kind }
  const who = personIn({ id, name })
  return who === null ? null : { kind, ...who, ...(deputy === undefined ? {} : { via: deputy }) }
}
