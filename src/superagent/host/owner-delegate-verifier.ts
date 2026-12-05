/**
 * The `a2aOwnerDelegate` service (#951 S6): lets a plugin that serves its own read-only route (dsh-prompt-templates'
 * `/lessons/summary`, #95) accept an owner delegate without reading the delegate store or inventing its own audit.
 *
 * The plugin passes the incoming request plus the one action and seat it is about to serve. This service checks the
 * token against the same book the control API uses (a revoked or expired token stops at once), enforces the token's
 * scope for that action, and writes the audit line before the plugin answers. A line that cannot be written refuses
 * the read. A scope that omits `lesson.read` refuses; an unscoped (legacy) delegate keeps its existing authority.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/owner-delegate-verifier
 */
import type { IncomingMessage } from 'node:http'
import { OWNER_DELEGATE_CALLER_HEADER, OWNER_DELEGATE_HEADER, readOwnerDelegateCaller, type OwnerDelegates } from './owner-delegate.ts'
import { ON_BEHALF_OF_HEADER, readOnBehalfOf, scopeRefusal, type OwnerAction } from './owner-delegate-scope.ts'

/** What the plugin asks to have verified: a single action on a single seat, both fixed by the plugin, not by the caller. */
export interface OwnerDelegateCheckContext {
  readonly action: OwnerAction
  readonly sessionId: string
}

/** The answer. Shapes and codes match what the plugin accepts; anything else it reads as unavailable. */
export type OwnerDelegateVerdict =
  | { readonly ok: true; readonly delegate: { readonly id: string; readonly name: string } }
  | {
      readonly ok: false
      readonly status: 400 | 401 | 403 | 503
      readonly code: 'owner-delegate' | 'owner-delegate-scope' | 'owner-delegate-unavailable' | 'on-behalf-of'
      readonly error: string
    }

/** The service the host registers as `a2aOwnerDelegate`. */
export interface OwnerDelegateVerifier {
  verify(request: Pick<IncomingMessage, 'method' | 'url' | 'headers'>, context: OwnerDelegateCheckContext): OwnerDelegateVerdict
}

const SESSION_TARGET_RE = /^session-[A-Za-z0-9._-]{1,80}$/
/** Actions this service answers for; the rest of the scope table belongs to the control routes. */
const SERVED_ACTIONS: ReadonlySet<OwnerAction> = new Set<OwnerAction>(['lesson.read'])

const unavailable = (error: string): OwnerDelegateVerdict => ({ ok: false, status: 503, code: 'owner-delegate-unavailable', error })

/**
 * Build the verifier over the host's delegate book.
 * @param book - the book `index.ts` configured for the control API.
 * @returns the service to register as `a2aOwnerDelegate`.
 */
export function createOwnerDelegateVerifier(book: Pick<OwnerDelegates, 'check' | 'audit'>): OwnerDelegateVerifier {
  return {
    verify(request, context) {
      try {
        if (!SERVED_ACTIONS.has(context.action) || typeof context.sessionId !== 'string' || context.sessionId === '') return scopeRefusal
        const presented = request.headers[OWNER_DELEGATE_HEADER]
        const found = book.check(typeof presented === 'string' ? presented : '')
        if (!found.ok) {
          if (found.reason === 'store') return unavailable('属主代理凭证库读不出来，未执行操作。')
          return { ok: false, status: 403, code: 'owner-delegate', error: `属主代理凭证无效（${found.reason}），未执行操作。` }
        }
        if (found.scope !== undefined && !found.scope.includes(context.action)) return scopeRefusal
        const onBehalfOf = readOnBehalfOf(request.headers[ON_BEHALF_OF_HEADER])
        if (onBehalfOf === null) return { ok: false, status: 400, code: 'on-behalf-of', error: '代办人请求头必须包含有效的 id 和 name。' }
        const caller = readOwnerDelegateCaller(request.headers[OWNER_DELEGATE_CALLER_HEADER])
        const wrote = book.audit(found, { method: request.method, url: request.url }, {
          action: context.action,
          ...(SESSION_TARGET_RE.test(context.sessionId) ? { target: context.sessionId } : {}),
          ...(caller === undefined ? {} : { caller }),
          ...(onBehalfOf === undefined ? {} : { onBehalfOf }),
        })
        if (!wrote) return unavailable('属主代理的审计记录写不进去，未执行操作。')
        return { ok: true, delegate: { id: found.id, name: found.name } }
      } catch {
        return unavailable('属主代理校验服务出错，未执行操作。')
      }
    },
  }
}
