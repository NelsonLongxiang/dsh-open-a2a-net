import type { IncomingMessage } from 'node:http'

const ACTIONS = ['session.list', 'session.report', 'session.read', 'session.prompt', 'session.stop', 'session.queue', 'member.accept', 'team.read', 'decision.decide', 'deliverable.score', 'lesson.read', 'builder.read', 'builder.request', 'builder.review', 'builder.withdraw'] as const
export type OwnerAction = typeof ACTIONS[number]

// #903 (decision 903-1a): the team builder has four separate actions. 'builder.read' opens its read views (inventory, builders,
// thread, blueprint), 'builder.request' its request and answer posts, 'builder.review' a blueprint review and 'builder.withdraw'
// a withdrawal. None implies another, and an unscoped legacy delegate keeps its authority.
// 'lesson.read' (#951 S6) has no route here: dsh-prompt-templates serves /lessons/summary and asks the host's
// a2aOwnerDelegate service (owner-delegate-verifier.ts) to verify the delegate for that one action and seat.

const routes = new Map<string, OwnerAction>([
  ['GET /__dsh_a2a/user/sessions', 'session.list'],
  ['POST /__dsh_a2a/user/sessions', 'session.report'],
  ['GET /__dsh_a2a/user/sessions/asked', 'session.report'],
  ['POST /__dsh_a2a/user/sessions/asked', 'session.report'],
  ['GET /__dsh_a2a/user/session', 'session.read'],
  ['POST /__dsh_a2a/user/session/prompt', 'session.prompt'],
  ['POST /__dsh_a2a/user/session/stop', 'session.stop'],
  ['GET /__dsh_a2a/user/session/queue', 'session.queue'],
  ['POST /__dsh_a2a/user/session/queue', 'session.queue'],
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

/** The actions that open a route's door: one, or for the builder POST any of its write actions; none for an unmapped route. */
export function ownerRouteActions(req: Partial<Pick<IncomingMessage, 'method' | 'url'>>): readonly OwnerAction[] {
  if (req.method === 'POST' && req.url?.split('?')[0] === '/__dsh_a2a/superagent/builder') return BUILDER_POST_ACTIONS
  const action = ownerRouteAction(req)
  return action === undefined ? [] : [action]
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

/** Decode a delegate's declared attribution. This value has no authorization effect. */
export function readOnBehalfOf(raw: string | string[] | undefined): OnBehalfOf | undefined | null {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string') return null
  try {
    const value = JSON.parse(raw) as Partial<OnBehalfOf> | null
    if (typeof value?.id !== 'string' || typeof value.name !== 'string' || [...value.id].length > 64 || [...value.name].length > 32) return null
    const scrub = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\[\]]/gu, '').trim()
    const id = scrub(value.id)
    const name = scrub(value.name)
    return id !== '' && name !== '' ? { id, name } : null
  } catch { return null }
}
