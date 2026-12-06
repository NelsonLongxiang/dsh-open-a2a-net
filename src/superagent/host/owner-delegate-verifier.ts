/**
 * The `a2aOwnerDelegate` service (#951 S6): lets a plugin that serves its own read-only route (dsh-prompt-templates'
 * `/lessons/summary`, #95) accept an owner delegate without reading the delegate store or inventing its own audit.
 *
 * The plugin passes the incoming request plus the one action and seat it is about to serve. This service checks the
 * token against the same book the control API uses (a revoked or expired token stops at once), enforces the token's
 * scope for that action, and writes the audit line before the plugin answers. A line that cannot be written refuses
 * the read. A scope that omits `lesson.read` refuses; an unscoped (legacy) delegate keeps its existing authority.
 *
 * Every attempt leaves one line, refusals included (`outcome: 'refused'` with an internal `reason`), so a replayed,
 * revoked or probing token is visible to the owner. The requester only ever sees a stable code and one fixed message
 * per code: the reason a token failed (absent, unknown, revoked, expired) goes to the audit and never to the caller.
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

/** The audit principal of an attempt that no live delegate stands behind. */
const REFUSED_PRINCIPAL = { id: null, name: 'owner-delegate-refused' } as const
const TARGET_MAX = 80
/** Actions this service answers for; the rest of the scope table belongs to the control routes. */
const SERVED_ACTIONS: ReadonlySet<OwnerAction> = new Set<OwnerAction>(['lesson.read'])

const unavailable = (error: string): OwnerDelegateVerdict => ({ ok: false, status: 503, code: 'owner-delegate-unavailable', error })
/** One message for every token failure: absent, unknown, revoked and expired must look the same to the requester. */
const tokenRefusal: OwnerDelegateVerdict = { ok: false, status: 403, code: 'owner-delegate', error: '属主代理凭证无效，未执行操作。' }

/** A value for an audit field: no control or format characters, bounded, never empty-looking junk. */
const scrub = (value: unknown): string => [...String(value ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\[\]]/gu, '').trim()].slice(0, TARGET_MAX).join('')

/**
 * Build the verifier over the host's delegate book.
 * @param book - the book `index.ts` configured for the control API.
 * @returns the service to register as `a2aOwnerDelegate`.
 */
export function createOwnerDelegateVerifier(book: Pick<OwnerDelegates, 'check' | 'audit'>): OwnerDelegateVerifier {
  return {
    verify(request, context) {
      const fields = { action: scrub(context?.action), target: scrub(context?.sessionId) }
      const caller = readOwnerDelegateCaller(request.headers?.[OWNER_DELEGATE_CALLER_HEADER])
      // One line per attempt. A failed write never turns a refusal into anything else, and never throws.
      const record = (who: { readonly id: string | null; readonly name: string }, extra: Readonly<Record<string, unknown>>): boolean => {
        try {
          return book.audit(who, { method: request.method, url: request.url }, {
            ...(fields.action === '' ? {} : { action: fields.action }),
            ...(fields.target === '' ? {} : { target: fields.target }),
            ...(caller === undefined ? {} : { caller }),
            ...extra,
          })
        } catch { return false }
      }
      const refuse = (verdict: OwnerDelegateVerdict, reason: string, who: { readonly id: string | null; readonly name: string } = REFUSED_PRINCIPAL): OwnerDelegateVerdict => {
        record(who, { outcome: 'refused', reason })
        return verdict
      }
      try {
        if (!SERVED_ACTIONS.has(context.action)) return refuse(scopeRefusal, 'action')
        if (fields.target === '') return refuse(scopeRefusal, 'session')
        const presented = request.headers[OWNER_DELEGATE_HEADER]
        const found = book.check(typeof presented === 'string' ? presented : '')
        if (!found.ok) {
          if (found.reason === 'store') return refuse(unavailable('属主代理凭证库读不出来，未执行操作。'), 'store')
          return refuse(tokenRefusal, found.reason)
        }
        if (found.scope !== undefined && !found.scope.includes(context.action)) return refuse(scopeRefusal, 'scope', found)
        const onBehalfOf = readOnBehalfOf(request.headers[ON_BEHALF_OF_HEADER])
        if (onBehalfOf === null) return refuse({ ok: false, status: 400, code: 'on-behalf-of', error: '代办人请求头必须包含有效的 id 和 name。' }, 'on-behalf-of', found)
        if (!record(found, { outcome: 'accepted', ...(onBehalfOf === undefined ? {} : { onBehalfOf }) })) {
          return unavailable('属主代理的审计记录写不进去，未执行操作。')
        }
        return { ok: true, delegate: { id: found.id, name: found.name } }
      } catch {
        return refuse(unavailable('属主代理校验服务出错，未执行操作。'), 'error')
      }
    },
  }
}
