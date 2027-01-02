import { OWNER_DELEGATE_CALLER_HEADER, OWNER_DELEGATE_HEADER, readOwnerDelegateCaller } from "./owner-delegate.js";
import { ON_BEHALF_OF_HEADER, readOnBehalfOf, scopeRefusal } from "./owner-delegate-scope.js";
/** The audit principal of an attempt that no live delegate stands behind. */
const REFUSED_PRINCIPAL = { id: null, name: 'owner-delegate-refused' };
const TARGET_MAX = 80;
/** Actions this service answers for; the rest of the scope table belongs to the control routes. */
const SERVED_ACTIONS = new Set(['lesson.read']);
const unavailable = (error) => ({ ok: false, status: 503, code: 'owner-delegate-unavailable', error });
/** One message for every token failure: absent, unknown, revoked and expired must look the same to the requester. */
const tokenRefusal = { ok: false, status: 403, code: 'owner-delegate', error: '属主代理凭证无效，未执行操作。' };
/** A value for an audit field: no control or format characters, bounded, never empty-looking junk. */
const scrub = (value) => [...String(value ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\[\]]/gu, '').trim()].slice(0, TARGET_MAX).join('');
/**
 * Build the verifier over the host's delegate book.
 * @param book - the book `index.ts` configured for the control API.
 * @returns the service to register as `a2aOwnerDelegate`.
 */
export function createOwnerDelegateVerifier(book) {
    return {
        verify(request, context) {
            const fields = { action: scrub(context?.action), target: scrub(context?.sessionId) };
            const caller = readOwnerDelegateCaller(request.headers?.[OWNER_DELEGATE_CALLER_HEADER]);
            // One line per attempt. A failed write never turns a refusal into anything else, and never throws.
            const record = (who, extra) => {
                try {
                    return book.audit(who, { method: request.method, url: request.url }, {
                        ...(fields.action === '' ? {} : { action: fields.action }),
                        ...(fields.target === '' ? {} : { target: fields.target }),
                        ...(caller === undefined ? {} : { caller }),
                        ...extra,
                    });
                }
                catch {
                    return false;
                }
            };
            const refuse = (verdict, reason, who = REFUSED_PRINCIPAL) => {
                record(who, { outcome: 'refused', reason });
                return verdict;
            };
            try {
                if (!SERVED_ACTIONS.has(context.action))
                    return refuse(scopeRefusal, 'action');
                if (fields.target === '')
                    return refuse(scopeRefusal, 'session');
                const presented = request.headers[OWNER_DELEGATE_HEADER];
                const found = book.check(typeof presented === 'string' ? presented : '');
                if (!found.ok) {
                    if (found.reason === 'store')
                        return refuse(unavailable('属主代理凭证库读不出来，未执行操作。'), 'store');
                    return refuse(tokenRefusal, found.reason);
                }
                if (found.scope !== undefined && !found.scope.includes(context.action))
                    return refuse(scopeRefusal, 'scope', found);
                const onBehalfOf = readOnBehalfOf(request.headers[ON_BEHALF_OF_HEADER]);
                if (onBehalfOf === null)
                    return refuse({ ok: false, status: 400, code: 'on-behalf-of', error: '代办人请求头必须包含有效的 id 和 name。' }, 'on-behalf-of', found);
                if (!record(found, { outcome: 'accepted', ...(onBehalfOf === undefined ? {} : { onBehalfOf }) })) {
                    return unavailable('属主代理的审计记录写不进去，未执行操作。');
                }
                return { ok: true, delegate: { id: found.id, name: found.name } };
            }
            catch {
                return refuse(unavailable('属主代理校验服务出错，未执行操作。'), 'error');
            }
        },
    };
}
