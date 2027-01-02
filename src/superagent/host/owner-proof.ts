/**
 * Browser-owner proof for superagent page operations (decision cards C5/C8, rules D10).
 *
 * A browser login is bound to its original authority. Replaying just its Cookie header to a loopback URL rejects valid
 * domain/forwarded-port logins. Let Host Connection admit the unchanged incoming request instead: it owns Host/Origin,
 * cookie lifetime and credential checks. Only its browser-owner Peer may perform these operations, never an API Peer:
 * the one Peer DSH 0.2.2 gives every browser login, or, since DSH 0.3.0 (#1450), one of the owner's in the host's device directory.
 * Missing/older Connection services fail closed; no HTTP probe, API-key or unauthenticated-host fallback is used.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/owner-proof
 */
import type { IncomingMessage } from 'node:http'
import { cameByPeerDoor } from '../../peer-door.ts'
import { OWNER_DELEGATE_CALLER_HEADER, OWNER_DELEGATE_HEADER, readOwnerDelegateCaller, type OwnerDelegates } from './owner-delegate.ts'
import type { OwnerRefusalAudit } from './owner-refusal-audit.ts'
import { isDeskOnlyScope, isDeskRoute, ON_BEHALF_OF_HEADER, ownerRouteAction, ownerRouteActions, readOnBehalfOf, scopeRefusal, type OnBehalfOf, type OwnerAction } from './owner-delegate-scope.ts'

// The host's owner-delegate book (owner-delegate.ts), set once at boot; none configured means no delegate is accepted.
let delegates: Pick<OwnerDelegates, 'check' | 'audit'> | undefined

/**
 * Install the host's owner-delegate book (the control API's "user" scope).
 * @param book - the book, or undefined to accept no delegate.
 */
export function configureOwnerDelegates(book: Pick<OwnerDelegates, 'check' | 'audit'> | undefined): void { delegates = book }

// #1213: where the owner surface's 401/403 refusals are kept (owner-refusal-audit.ts); none configured keeps nothing.
let refusals: Pick<OwnerRefusalAudit, 'record'> | undefined

/**
 * Install the host's refusal trace.
 * @param trace - the trace, or undefined to keep none.
 */
export function configureOwnerRefusalAudit(trace: Pick<OwnerRefusalAudit, 'record'> | undefined): void { refusals = trace }

/** The host's sign-in since DSH 0.3.0 (#1450). */
export interface OwnerHost {
  /** The host's Connection, as a caller has it who asked for its sign-in service: `admit` throws for any other. */
  readonly connection: unknown
  /** Whether this Peer is the owner's, as the host tells, and in its device directory: each browser login has one of its own there, an API client's is not. */
  readonly signedIn: (peer: { readonly id: string; readonly principal?: { readonly kind?: unknown } }) => boolean
}
let ownerHost: OwnerHost | undefined

/**
 * Install the host's sign-in.
 * @param host - what the host offers, or undefined where it has one Peer for every browser login (DSH 0.2.2).
 */
export function configureOwnerHost(host: OwnerHost | undefined): void { ownerHost = host }

/** Keep one refusal of the owner surface. 401 and 403 only; a failure to keep it never changes the refusal. */
function keepRefusal(request: Pick<IncomingMessage, 'headers'> & Partial<Pick<IncomingMessage, 'method' | 'url'>>, status: number, code: string, reason?: string): void {
  if (status !== 401 && status !== 403) return
  try { refusals?.record(request, { status, code, ...(reason === undefined ? {} : { reason }) }) } catch { /* the refusal stands */ }
}

/**
 * #1213: whether a request is on the owner-delegate surface: it presents an owner-delegate token, or its route is one the
 * delegate scopes name. A control route outside that surface is not this trace's business, nor are the reads the control's
 * trust opens by itself (`state.read`).
 */
export function onOwnerSurface(request: Pick<IncomingMessage, 'headers'> & Partial<Pick<IncomingMessage, 'method' | 'url'>>): boolean {
  return request.headers[OWNER_DELEGATE_HEADER] !== undefined || isDeskRoute(request) || !['state.read', undefined].includes(ownerRouteAction(request))
}

/**
 * #1213: keep a control-route refusal (a missing control key 401, an untrusted origin or an out-of-scope delegate 403) when it
 * is the owner surface that was refused.
 */
export function keepControlRefusal(request: Pick<IncomingMessage, 'headers'> & Partial<Pick<IncomingMessage, 'method' | 'url'>>, status: 401 | 403, code: string): void {
  if (onOwnerSurface(request)) keepRefusal(request, status, code)
}

// observerCast (#764 review): letting the observer cast cards into sessions is the owner's call, not a shell's; so is
// observerCardDraft (#902 S2), letting it write its own cards for named members; castOff and observerTriggerRouter (#902 S4),
// which members it may not cast into and whether it may trigger the router.
// credentialAckMinutes (#823 review): how soon a credential-access card closes itself is the owner's call too; a session
// that touches credentials must not be able to shorten the card that watches it.
// autoApprove (#888 D5): letting the host take recommendations is the owner's call; a session must not turn it on or widen it.
const RULE_FIELDS = ['rules', 'dispatch', 'profiles', 'prepare', 'prompts', 'extraTools', 'approvers', 'blockedTools', 'mcp', 'assistantMcpServers', 'assistantCardPropose', 'observerCast', 'observerCardDraft', 'castOff', 'observerTriggerRouter', 'idleSweep', 'decisionPush', 'credentialAckMinutes', 'autoApprove', 'observerDecides', 'assistantScope', 'assistantEvents', 'goal'] as const

/**
 * Settings only the owner's own browser may write: what lets a session decide in the owner's place or act through the owner's
 * routes. A shell on this machine, and an owner delegate, are not enough.
 */
export function needsBrowserOwnerAlone(settings: unknown): boolean {
  return settings !== null && typeof settings === 'object' && (Object.hasOwn(settings, 'observerDecides') || Object.hasOwn(settings, 'assistantScope') || Object.hasOwn(settings, 'assistantEvents'))
}

/** Whether a settings write changes a rule, a role, the dispatch rules, or the command that runs on this host (reliability R4). */
export function touchesRules(settings: unknown): boolean {
  if (settings === null || typeof settings !== 'object') return false
  const fields = settings as Record<string, unknown>
  // Who may file work from GitHub (design github-issues G7): the source, its repositories, and its allowed logins.
  const nested = (key: string): boolean => fields[key] !== null && typeof fields[key] === 'object' && 'github' in (fields[key] as object)
  return RULE_FIELDS.some(field => field in fields) || 'github' in fields || nested('allowed') || nested('sources')
}

/** The public Host Connection contract needed here, structurally typed for older optional host dependencies. */
export interface BrowserOwnerConnection {
  readonly browserPeer: { readonly id: string }
  admit(request: Pick<IncomingMessage, 'headers'>): { readonly peer: { readonly id: string } } | { readonly rejection: 401 | 403 | 503 }
}

/** Request-bound, single-use delivery score/skip capabilities. Never accept an agent-supplied {ok:true}. */
export type DeliverableDisposition = 'skip'
export type ScoreTarget =
  | { team: string; id: string; score: number; disposition?: undefined; reason: string; feedback: string }
  | { team: string; id: string; score?: undefined; disposition: DeliverableDisposition; reason: string; feedback: string }
const scoreCapabilities = new WeakMap<object, { target: ScoreTarget; at: number; proof: DeferredOwnerProof; recheck: () => boolean }>()
export function deliverableScoreProof(connection: unknown, request: Pick<IncomingMessage, 'headers'> & Partial<Pick<IncomingMessage, 'method' | 'url'>>, target: ScoreTarget): { ok: true; capability: object } | Exclude<BrowserOwnerProof, { ok: true }> {
  if (request.method !== 'POST' || request.url?.split('?')[0] !== '/__dsh_a2a/superagent/deliverables') return scopeRefusal
  const proof = browserOwnerProof(connection, request, { deferAudit: true })
  if (!proof.ok) return proof
  const capability = Object.freeze({ ok: true })
  const method = request.method, url = request.url, token = request.headers[OWNER_DELEGATE_HEADER], behalf = request.headers[ON_BEHALF_OF_HEADER]
  scoreCapabilities.set(capability, { target: { ...target }, at: Date.now(), proof, recheck: () => {
    if (request.method !== method || request.url !== url || request.headers[OWNER_DELEGATE_HEADER] !== token || request.headers[ON_BEHALF_OF_HEADER] !== behalf) return false
    const fresh = browserOwnerProof(connection, request, { deferAudit: true })
    return fresh.ok && fresh.delegate?.id === proof.delegate?.id
  } })
  return { ok: true, capability }
}
/** Consume before writing: an audit intent can survive a failed ledger save, never a false score/skip-success receipt. */
export function consumeScoreProof(value: unknown, target: ScoreTarget): string | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const kept = scoreCapabilities.get(value)
  if (!kept) return undefined
  scoreCapabilities.delete(value)
  if (Date.now() - kept.at < 0 || Date.now() - kept.at > 30_000
    || target.team !== kept.target.team
    || target.id !== kept.target.id
    || target.score !== kept.target.score
    || target.disposition !== kept.target.disposition
    || target.reason !== kept.target.reason
    || target.feedback !== kept.target.feedback) return undefined
  if (!kept.recheck()) return undefined
  const audit = target.disposition === 'skip'
    ? { action: 'deliverable.score', phase: 'skip-intent', team: target.team, target: target.id, disposition: 'skip' }
    : { action: 'deliverable.score', phase: 'score-intent', team: target.team, target: target.id, score: target.score }
  if (!kept.proof.commit(audit)) return undefined
  return kept.proof.delegate === undefined ? 'browser-owner' : 'delegate:' + kept.proof.delegate.id
}

/** Verified principal and deferred audit commit; false means the audit could not be written. */
export interface DeferredOwnerProof {
  readonly ok: true
  /** The verified delegate; undefined when the owner is logged in at the browser (the line then reads id null, name browser-owner). */
  readonly delegate: { readonly id: string; readonly name: string } | undefined
  readonly onBehalfOf?: OnBehalfOf
  /** #903: the explicit action scope of the delegate's token, absent for an unscoped legacy token and the browser owner. A route that serves several actions checks the exact one here. Kept out of `delegate`, which is what audit rows and callers read. */
  readonly scope?: readonly OwnerAction[]
  readonly commit: (extra: Readonly<Record<string, unknown>>) => boolean
}

export type BrowserOwnerProof = { readonly ok: true } | {
  readonly ok: false
  readonly status: 400 | 401 | 403 | 503
  readonly code: 'owner-proof' | 'owner-auth-unavailable' | 'owner-delegate' | 'owner-delegate-scope' | 'on-behalf-of'
  readonly error: string
}

const scopedControlRequests = new WeakSet<object>()
/** Requests whose accepted delegate has its audit line. */
const audited = new WeakSet<object>()

/** Return a scoped token's decision for an explicitly mapped control route, with no audit side effect. */
export function scopedOwnerControl(request: Pick<IncomingMessage, 'headers' | 'url' | 'method'>): boolean | undefined {
  const token = request.headers[OWNER_DELEGATE_HEADER]
  if (typeof token !== 'string') return undefined
  const found = delegates?.check(token)
  const scope = found?.ok === true ? found.scope : undefined
  const desk = isDeskRoute(request)
  if (found?.ok === true && isDeskOnlyScope(scope)) {
    if (!desk) return false
    scopedControlRequests.add(request)
    return true
  }
  if (desk) return found?.ok === true ? false : undefined
  const actions = ownerRouteActions(request)
  if (actions.length === 0) return undefined
  // A valid legacy credential can ask to be upgraded, but cannot learn whether a terminal or disk exists.
  if ((actions[0] === 'terminal.read' || actions[0] === 'disk.read') && found?.ok && scope === undefined) return false
  if (scope === undefined) return undefined
  const allowed = actions.some(action => scope.includes(action))
  if (allowed) scopedControlRequests.add(request)
  // Who may read the state without a delegate may do so with one that is for something else.
  return allowed || (actions[0] === 'state.read' ? undefined : false)
}

/** Whether a request presents an owner delegate, a good one or not. */
export const bringsDelegate = (request: Pick<IncomingMessage, 'headers'>): boolean => request.headers[OWNER_DELEGATE_HEADER] !== undefined

/**
 * The delegate as the one ground of a control request: at the own port for other hosts (src/peer-door.ts), where neither the
 * place a request comes from nor a browser's login counts. One without a scope acts as the owner; one with a scope opens the
 * routes its scope names and no other.
 * @returns the proof, its audit still to be written, or what the delegate lacks; undefined when the request brings none.
 */
export function delegateAlone(request: Pick<IncomingMessage, 'headers'> & Partial<Pick<IncomingMessage, 'method' | 'url'>>): DeferredOwnerProof | Extract<BrowserOwnerProof, { ok: false }> | undefined {
  return bringsDelegate(request) ? browserOwnerProof(undefined, request, { deferAudit: true }) : undefined
}

/** A face that keeps no line of a request says so: one of many of a kind whose first was kept, or a part of one that is. */
export function keepNoLine(request: object): void { audited.add(request) }

/** Keep what a delegate did by way of a face that asks for no proof itself. One that does wrote its line, with what was done. */
export function keepDelegateUse(request: object, proof: DeferredOwnerProof): void { if (!audited.has(request)) proof.commit({}) }

/** Scoped reads and reads with delegated attribution require and audit owner proof. */
export function needsTeamDelegateProof(request: IncomingMessage): boolean {
  return scopedControlRequests.has(request) || scopedOwnerControl(request) !== undefined
    || (request.headers[OWNER_DELEGATE_HEADER] !== undefined && request.headers[ON_BEHALF_OF_HEADER] !== undefined)
}

/**
 * The Host's owner check could not run. `step` names where it stopped, as a fixed label: never the provider's own
 * words, which may carry request details. `admit 回了 503` is the host's own answer that an auth provider failed; the
 * host logs what the provider threw.
 */
const unavailable = (step: string): BrowserOwnerProof => ({ ok: false, status: 503, code: 'owner-auth-unavailable', error: `当前 DSH 的浏览器主人鉴权服务不可用（${step}），未执行操作；请升级或恢复宿主鉴权服务后重试。` })

const SESSION_TARGET_RE = /^session-[A-Za-z0-9._-]{1,80}$/

/** Derive structured S3 audit fields (`action`, `target`, `caller`) from the incoming request (#951). */
function requestAuditFields(
  request: Pick<IncomingMessage, 'headers'> & Partial<Pick<IncomingMessage, 'method' | 'url'>>,
  routeAction: OwnerAction | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (routeAction !== undefined) out.action = routeAction
  if (typeof request.url === 'string') {
    try {
      const params = new URL(request.url, 'http://x').searchParams
      const seat = params.get('id') ?? params.get('session')
      if (seat !== null && SESSION_TARGET_RE.test(seat)) out.target = seat
    } catch { /* ignore malformed url */ }
  }
  const caller = readOwnerDelegateCaller(request.headers[OWNER_DELEGATE_CALLER_HEADER])
  if (caller !== undefined) out.caller = caller
  return out
}

/**
 * `probe` (#1213) is for a caller that only asks who is calling and refuses nothing on the answer: it keeps no refusal.
 * Verify the original request as the Host's authenticated browser owner. Never rebuild its authority, trust proxy headers
 * independently, copy credentials to another request, or accept an API operator merely because it is authenticated.
 */
export function browserOwnerProof(connection: unknown, request: Pick<IncomingMessage, 'headers'> & Partial<Pick<IncomingMessage, 'method' | 'url'>>, options: { readonly delegate?: boolean; readonly deferAudit: true }): DeferredOwnerProof | Extract<BrowserOwnerProof, { ok: false }>
export function browserOwnerProof(connection: unknown, request: Pick<IncomingMessage, 'headers'> & Partial<Pick<IncomingMessage, 'method' | 'url'>>, options?: { readonly delegate?: boolean; readonly probe?: boolean }): BrowserOwnerProof
export function browserOwnerProof(connection: unknown, request: Pick<IncomingMessage, 'headers'> & Partial<Pick<IncomingMessage, 'method' | 'url'>>, options: { readonly delegate?: boolean; readonly deferAudit?: boolean; readonly probe?: boolean } = {}): BrowserOwnerProof | DeferredOwnerProof {
  const routeAction = ownerRouteAction(request)
  const baseAudit = requestAuditFields(request, routeAction)
  const caller = typeof baseAudit.caller === 'string' ? baseAudit.caller : undefined
  const deferred = (who: { readonly id: string | null; readonly name: string }, delegate: DeferredOwnerProof['delegate'], onBehalfOf?: OnBehalfOf): DeferredOwnerProof =>
    ({ ok: true, delegate, ...(onBehalfOf === undefined ? {} : { onBehalfOf }), commit: extra => {
      const kept = delegates?.audit(who, { method: request.method, url: request.url }, { ...baseAudit, ...extra, ...(caller === undefined ? {} : { caller }), ...(onBehalfOf === undefined ? {} : { onBehalfOf }) }) === true
      if (kept) audited.add(request)
      return kept
    } })
  // Only a scoped delegate opens an explicitly mapped control route. An unknown, revoked or
  // expired token refuses outright instead of falling back to the browser login it was meant to replace.
  const presented = request.headers[OWNER_DELEGATE_HEADER]
  if (options.delegate !== false && presented !== undefined) {
    const token = Array.isArray(presented) ? '' : presented
    const found = delegates?.check(token)
    if (found === undefined || !found.ok) { keepRefusal(request, 403, 'owner-delegate', found === undefined ? 'unconfigured' : found.reason); return { ok: false, status: 403, code: 'owner-delegate', error: `属主代理凭证无效（${found === undefined ? 'unconfigured' : found.reason}），未执行操作。` } }
    // A deferred proof writes nothing yet: the route validates first and commits the line only for what it accepted (#951).
    const action = routeAction
    // Scoring a delivery is the owner's judgement of the team's work, so it is never inherited: an unscoped (legacy) token
    // that is held by an agent must not be able to grade that agent's own team. Only an explicit 'deliverable.score' scope opens it.
    // Reading session files, shared disks or shared terminals also requires the explicit scope. Never widen an older token.
    // Reception-desk scopes (`desk.ask:<name>`) are completely isolated: they open only desk routes (checked by exact desk name in the face), and nothing else opens desk routes.
    if (isDeskRoute(request)) {
      if (!isDeskOnlyScope(found.scope)) { keepRefusal(request, 403, 'owner-delegate-scope', 'desk.ask'); return scopeRefusal }
    } else if (isDeskOnlyScope(found.scope)) {
      keepRefusal(request, 403, 'owner-delegate-scope', 'desk.ask')
      return scopeRefusal
    } else if (action === 'deliverable.score' || action === 'session.files' || action === 'terminal.read' || action === 'disk.read') { if (found.scope?.includes(action) !== true) { keepRefusal(request, 403, 'owner-delegate-scope', action); return scopeRefusal } }
    else if (found.scope !== undefined && !ownerRouteActions(request).some(each => found.scope?.includes(each) === true)) { keepRefusal(request, 403, 'owner-delegate-scope', action === undefined ? 'unmapped-route' : 'action-not-in-scope'); return scopeRefusal }
    const onBehalfOf = readOnBehalfOf(request.headers[ON_BEHALF_OF_HEADER])
    if (onBehalfOf === null) return { ok: false, status: 400, code: 'on-behalf-of', error: '代办人请求头必须包含有效的 id 和 name。' }
    if (options.deferAudit === true) return { ...deferred(found, { id: found.id, name: found.name }, onBehalfOf), ...(found.scope !== undefined ? { scope: found.scope } : {}) }
    const auditExtra = { ...baseAudit, ...(onBehalfOf === undefined ? {} : { onBehalfOf }) }
    if (delegates?.audit(found, { method: request.method, url: request.url }, Object.keys(auditExtra).length === 0 ? undefined : auditExtra) !== true) return { ok: false, status: 503, code: 'owner-delegate', error: '属主代理的审计记录写不进去，未执行操作。' }
    audited.add(request)
    return { ok: true }
  }
  // No page is served at the own port for other hosts (src/peer-door.ts), so no browser has business there, whatever else the request brings.
  if (cameByPeerDoor(request)) {
    if (options.probe !== true) keepRefusal(request, 403, 'owner-proof', 'peer-port')
    return { ok: false, status: 403, code: 'owner-proof', error: '这个端口不认浏览器登录，未执行操作；这件事请属主在本机 DSH 的页面里做。' }
  }
  try {
    const found = ownerHost?.connection ?? connection
    if (found === null || typeof found !== 'object') return unavailable('宿主没有 Connection 服务')
    const host = found as BrowserOwnerConnection
    if (typeof host.admit !== 'function' || typeof host.browserPeer?.id !== 'string' || host.browserPeer.id === '') return unavailable('Connection 缺 admit 或 browserPeer')
    const admission = host.admit(request)
    if (admission === null || typeof admission !== 'object') return unavailable('admit 没有给出结论')
    if ('rejection' in admission) {
      // Read once: an object the host hands back may answer differently on a later read.
      const rejection = admission.rejection
      if (rejection !== 401 && rejection !== 403) return unavailable(Number.isInteger(rejection) ? `admit 回了 ${String(rejection)}` : 'admit 回了非整数的码')
      if (options.probe !== true) keepRefusal(request, rejection, 'owner-proof', rejection === 401 ? 'no-login' : 'origin-check')
      return { ok: false, status: rejection, code: 'owner-proof', error: rejection === 401
        ? '此请求没有有效的 DSH 浏览器登录，请在当前访问地址重新登录后重试。'
        : '此请求未通过 DSH 的 Host/Origin 来源校验，未执行操作。' }
    }
    if (typeof admission.peer?.id !== 'string' || admission.peer.id === '') return unavailable('admit 没给出带 id 的 Peer')
    if (admission.peer.id !== host.browserPeer.id && ownerHost?.signedIn(admission.peer) !== true) { if (options.probe !== true) keepRefusal(request, 403, 'owner-proof', 'not-browser-peer'); return { ok: false, status: 403, code: 'owner-proof', error: '此操作只允许已登录的 DSH 浏览器主人；API 凭据不能代替浏览器主人确认。' } }
    return options.deferAudit === true ? deferred({ id: null, name: 'browser-owner' }, undefined) : { ok: true }
  } catch {
    // A disposed/unavailable provider must not authorize the write, and its error may contain sensitive request details.
    return unavailable('鉴权时抛错')
  }
}
