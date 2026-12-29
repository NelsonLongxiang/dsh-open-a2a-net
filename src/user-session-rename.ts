/**
 * Renaming a session of this host (`POST /__dsh_a2a/user/session/rename`).
 * Calls DSH's `sessionTitle` service (`rename(agent.session, name)`), which records `source.kind: 'user'`
 * so automatic title generation never overwrites it, and returns the exact title DSH stored (truncated to 80 bytes).
 * Never puts the name text itself into audit records or logs — only its character length (`chars`).
 * @module @nelsonlongxiang/dsh-open-a2a-net/user-session-rename
 */
import { SESSION_ID_SHAPE } from './session-log-page.ts'
import { cleanSessionName, RENAME_NAME_MAX } from './session-name.ts'
import type { OnBehalfOf, OwnerAction, Speaker } from './superagent/host/owner-delegate-scope.ts'
import { ownerLiveSeat, ownerOnlySpeaker, type PromptIdempotency, type UserSessionsDeps } from './user-sessions.ts'

export { cleanSessionName, RENAME_NAME_MAX }

/** DSH's `sessionTitle` service, as far as renaming uses it. */
export interface HostSessionTitle {
  rename(session: unknown, title: string): { readonly title: string }
}

/** Read DSH's `sessionTitle` service when mounted and exposing `rename()`. */
export function hostSessionTitle(get: (name: string) => unknown): HostSessionTitle | undefined {
  const svc = get('sessionTitle') as { rename?: unknown } | undefined
  if (typeof svc?.rename !== 'function') return undefined
  const fn = svc.rename as (session: unknown, title: string) => { readonly title: string }
  return { rename: (session, title) => fn.call(svc, session, title) }
}

export interface RenameSeatDeps extends Pick<UserSessionsDeps, 'live' | 'joined' | 'archived'> {
  readonly sessionOf: (id: string) => unknown
  readonly titleService: () => HostSessionTitle | undefined
  /** Clear any manual owner `seatNames[id]` override after DSH renamed the session so list and card show the new title. */
  readonly clearSeatName?: (id: string) => void
  readonly warn?: (message: string) => void
}

export interface RenameOwnerInput {
  readonly id: unknown
  readonly name: unknown
  readonly speaker: unknown
  readonly requestId: string | undefined
  readonly auditRequestId: string
  readonly delegate: { readonly id: string | null; readonly name: string }
  readonly scope?: readonly OwnerAction[]
  readonly onBehalfOf?: OnBehalfOf
}

const refuse = (status: number, code: string, error: string): { readonly status: number; readonly response: Record<string, unknown> } =>
  ({ status, response: { ok: false, code, error } })

/** Validate, audit (length only, never name text), and rename a live, joined DSH session. */
export function renameOwnerSession(
  deps: RenameSeatDeps,
  idem: PromptIdempotency,
  input: RenameOwnerInput,
  commit: (fields: Readonly<Record<string, unknown>>) => boolean,
): { readonly status: number; readonly response: Record<string, unknown> } {
  const owned = ownerOnlySpeaker(input.speaker, { delegate: input.delegate, scope: input.scope, callerTaint: '' })
  if (!owned.ok) return refuse(owned.status, owned.code, owned.error)
  const speaker: Speaker = owned.speaker
  const cleaned = cleanSessionName(input.name)
  if (cleaned === undefined) return refuse(400, 'name', `name must be 1 to ${String(RENAME_NAME_MAX)} visible characters on one line`)
  if (typeof input.id !== 'string' || !SESSION_ID_SHAPE.test(input.id)) return refuse(400, 'id', 'id must be a session id (session-…)')
  const id = input.id
  const use = JSON.stringify([id, cleaned, input.delegate.id ?? null, input.onBehalfOf?.id, input.onBehalfOf?.name, speaker])
  if (input.requestId !== undefined) {
    const earlier = idem.lookup(input.requestId)
    if (earlier !== undefined) {
      if (earlier.key !== use) return refuse(409, 'request-id-conflict', 'this request_id was used for a different rename')
      return { status: 200, response: { ...earlier.response, replayed: true } }
    }
  }
  const seat = ownerLiveSeat(deps, id)
  if (!seat.ok) return { status: seat.status, response: { ...seat } }
  const titles = deps.titleService()
  if (titles === undefined) return refuse(501, 'no-rename-api', 'this host does not expose the session-title service')
  const session = deps.sessionOf(id)
  if (session === undefined) return refuse(409, 'not-live', 'the session is not loaded on this host')
  const audit = { action: 'rename', target: id, chars: [...cleaned].length, speaker, request_id: input.auditRequestId }
  if (!commit({ ...audit, phase: 'accepted', outcome: 'renamed' })) return refuse(503, 'audit', '审计记录写不进去，未执行操作。')
  let stored: string
  try {
    const result = titles.rename(session, cleaned)
    if (typeof result?.title !== 'string' || result.title === '') throw new Error('missing renamed title')
    stored = result.title
  } catch (error) {
    if (error instanceof Error && error.name === 'SessionTitleInvalidError') {
      commit({ ...audit, phase: 'delivery-failed', outcome: 'delivery-failed', code: 'name' })
      return refuse(400, 'name', `name must be 1 to ${String(RENAME_NAME_MAX)} visible characters on one line`)
    }
    deps.warn?.(`a2a: session ${id} could not be renamed: ${error instanceof Error ? error.message : String(error)}`)
    commit({ ...audit, phase: 'delivery-failed', outcome: 'delivery-failed', code: 'rename-failed' })
    return refuse(500, 'rename-failed', 'the host failed to rename the session')
  }
  deps.clearSeatName?.(id)
  const response: Record<string, unknown> = {
    ok: true, id, name: stored, shows: 'now',
    ...(input.requestId !== undefined ? { request_id: input.requestId } : {}),
  }
  if (input.requestId !== undefined) idem.register(input.requestId, use, response)
  return { status: 200, response }
}
