import { validOwnerScope, type OnBehalfOf, type OwnerAction } from '../superagent/host/owner-delegate-scope.ts'
import type { StateQuery } from '../superagent/host/state-query.ts'
import type { UserSessionRow } from '../user-sessions.ts'
import type { TranscriptPage } from '../session-transcript.ts'

export type { OnBehalfOf, OwnerAction, StateQuery }
export interface UserFailure { readonly ok: false; readonly status: number; readonly code: string; readonly error: string }
export type UserResult<T> = ({ readonly ok: true } & T) | UserFailure
const verified = Symbol('verified user delegate')
export interface ScopedUserDelegate {
  readonly [verified]: true
  readonly token: string
  readonly scope: readonly OwnerAction[]
}

type Plain = Record<string, unknown>
function object(raw: unknown): Plain | undefined { return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw as Plain : undefined }
function fail(status: number, code: string, error: string): UserFailure { return { ok: false, status, code, error } }

/** Check the exact requested action array, including order and length, on a pairing start or credential response. */
export function checkUserScopeEcho(requested: readonly OwnerAction[], echoed: unknown): UserResult<Record<never, never>> {
  return validOwnerScope(requested) && validOwnerScope(echoed) && requested.length === echoed.length && requested.every((action, index) => echoed[index] === action)
    ? { ok: true } : fail(400, 'scope-not-confirmed', 'the node did not echo the exact requested owner scope')
}

/** Accept a scoped issuance or approved pairing response only after verifying its echoed scope. */
export function acceptScopedUserDelegate(requested: readonly OwnerAction[], response: unknown): UserResult<{ delegate: ScopedUserDelegate }> {
  const fields = object(response)
  if (fields === undefined || (fields.ok !== true && fields.state !== 'approved') || typeof fields.token !== 'string' || fields.token === '') {
    return fail(400, 'delegate-not-issued', 'the node did not return an issued owner delegate')
  }
  const echoed = fields.state === 'approved' ? fields.scope : object(fields.delegate)?.scope
  const scope = checkUserScopeEcho(requested, echoed)
  if (!scope.ok) return scope
  return { ok: true, delegate: Object.freeze({ [verified]: true as const, token: fields.token, scope: Object.freeze([...requested]) }) }
}

interface UserTarget { baseUrl: string; onBehalfOf?: OnBehalfOf; fetch?: typeof globalThis.fetch }
export type UserClientOptions = UserTarget & ({ controlKey: string; delegate: string } | { controlKey?: never; delegate: ScopedUserDelegate })
export interface PageOptions { before?: number; limit?: number; chars?: number }
export interface PromptOptions { mode: 'steer' | 'queue'; text: string; requestId?: string }
export interface StopOptions { requestId?: string }
export interface DecisionOptions { id: string; teamId?: string; how: string; option?: string; note?: string }
/** #903 S1: a team builder request on one node: the builder session, a scene label, the request text and an optional plan id. */
export interface BuilderRequestOptions { builder: string; scene: string; text: string; plan?: string }
/** #903 S1: an answer to a builder's question on an existing request thread. */
export interface BuilderAnswerOptions { id: string; text: string }
/** #903: a review of one awaiting blueprint, bound to the full sha256 the reviewer read. A review is not an approval. */
export interface BuilderReviewOptions { blueprint: string; sha256: string; verdict: 'pass' | 'changes' | 'reject'; notes?: string }
/** #903: withdraw an awaiting blueprint. A delegate can only withdraw a blueprint its own request produced. */
export interface BuilderWithdrawOptions { blueprint: string; reason?: string }
export type BuilderReviewResult = { review: Record<string, unknown>; blueprint: { id: string; state: string; sha256: string }; p0Card?: Record<string, unknown> }
export type BuilderWithdrawResult = { id: string; state: string; reason?: string }
export type UserPromptResult = { id: string; mode: 'steer' | 'queue'; delivered: 'steered' | 'queued'; request_id?: string; replayed?: true }
export type UserStopResult = { id: string; stopped: boolean; replayed?: true }

/** Create a request-only client. Credentials stay in memory and response content is returned directly to the caller. */
export function createUserClient(options: UserClientOptions) {
  let base: URL | undefined
  try {
    const parsed = new URL(options.baseUrl)
    if (['http:', 'https:'].includes(parsed.protocol) && parsed.username === '' && parsed.password === '' && parsed.search === '' && parsed.hash === '') base = parsed
  } catch { /* Invalid configuration is returned as a structured failure. */ }
  const { delegate, controlKey } = options
  const selected = typeof delegate === 'string'
    ? (typeof controlKey === 'string' && controlKey !== '' && delegate !== '' ? delegate : undefined)
    : delegate?.[verified] === true ? delegate.token : undefined
  const request = options.fetch ?? globalThis.fetch
  const attribution = options.onBehalfOf === undefined ? undefined : { id: options.onBehalfOf.id, name: options.onBehalfOf.name }

  async function send<T>(method: 'GET' | 'POST', path: string, query?: Readonly<Record<string, string>>, body?: object): Promise<UserResult<T>> {
    if (base === undefined) return fail(400, 'base-url', 'set a valid HTTP or HTTPS node URL')
    if (selected === undefined) return fail(400, 'scope-not-confirmed', 'use an echo-verified scoped delegate or the legacy control key and delegate')
    const url = new URL(base.href)
    url.pathname = url.pathname.replace(/\/+$/, '') + '/__dsh_a2a/' + path
    for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value)
    try {
      const headers: Record<string, string> = { 'x-dsh-owner-delegate': selected }
      if (typeof delegate === 'string' && controlKey !== undefined) headers['x-api-key'] = controlKey
      if (attribution !== undefined) headers['x-dsh-on-behalf-of'] = JSON.stringify(attribution).replace(/[^\x20-\x7e]/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'))
      if (body !== undefined) headers['content-type'] = 'application/json'
      const reply = await request(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store', redirect: 'error' })
      let fields: Plain | undefined
      try { fields = object(await reply.json()) } catch { /* The control gate may return a non-JSON refusal. */ }
      if (!reply.ok || fields?.ok === false) {
        return fail(reply.status, typeof fields?.code === 'string' ? fields.code : 'node-refused', typeof fields?.error === 'string' ? fields.error : 'the node refused the request')
      }
      if (fields === undefined) return fail(reply.status, 'node-response', 'the node returned an invalid user response')
      return { ...fields, ok: true } as UserResult<T>
    } catch { return fail(0, 'node-unavailable', 'the node request did not complete') }
  }

  /** A scoped delegate that lacks the action never leaves this process: the node would refuse it, and the refusal is the same. */
  function outOfScope(action: OwnerAction): UserFailure | undefined {
    if (typeof delegate === 'string' || delegate?.[verified] !== true || delegate.scope.includes(action)) return undefined
    return fail(403, 'owner-delegate-scope', 'the scoped delegate does not carry ' + action)
  }
  function blank(fields: Readonly<Record<string, string | undefined>>): UserFailure | undefined {
    const missing = Object.entries(fields).find(([, value]) => typeof value !== 'string' || value.trim() === '')
    return missing === undefined ? undefined : fail(400, 'invalid-argument', missing[0] + ' is required')
  }
  /**
   * A write that did not complete may or may not have reached the node. The client never resends: the caller reads the
   * thread (or the blueprint, or the inventory) back and decides.
   */
  function writeOutcome<T>(result: UserResult<T>, readBack = 'thread'): UserResult<T> {
    return !result.ok && result.status === 0 && result.code === 'node-unavailable'
      ? fail(0, 'outcome-unknown', 'the request did not complete and may or may not have reached the node: read the ' + readBack + ' back before sending again; this client never resends')
      : result
  }

  const builder = {
    inventory: async (): Promise<UserResult<Record<string, unknown>>> => outOfScope('builder.read') ?? await send<Record<string, unknown>>('GET', 'superagent/builder', { view: 'inventory' }),
    builders: async (): Promise<UserResult<{ builders: readonly Record<string, unknown>[] }>> => outOfScope('builder.read') ?? await send<{ builders: readonly Record<string, unknown>[] }>('GET', 'superagent/builder', { view: 'builders' }),
    thread: async (id: string): Promise<UserResult<{ thread: Record<string, unknown> }>> => outOfScope('builder.read') ?? blank({ id }) ?? await send<{ thread: Record<string, unknown> }>('GET', 'superagent/builder', { view: 'thread', id: id.trim() }),
    blueprint: async (id: string): Promise<UserResult<{ blueprint: Record<string, unknown> }>> => outOfScope('builder.read') ?? blank({ id }) ?? await send<{ blueprint: Record<string, unknown> }>('GET', 'superagent/builder', { view: 'blueprint', id: id.trim() }),
    request: async ({ builder: target, scene, text, plan }: BuilderRequestOptions): Promise<UserResult<{ id: string; builder: string; scene: string; plan?: string; delivered: true; at: string }>> => {
      const refused = outOfScope('builder.request') ?? blank({ builder: target, scene, text })
      if (refused !== undefined) return refused
      return writeOutcome(await send<{ id: string; builder: string; scene: string; plan?: string; delivered: true; at: string }>('POST', 'superagent/builder', undefined, { action: 'request', builder: target, scene, text, ...(plan !== undefined ? { plan } : {}) }))
    },
    answer: async ({ id, text }: BuilderAnswerOptions): Promise<UserResult<{ id: string; builder: string; delivered: true; at: string }>> => {
      const refused = outOfScope('builder.request') ?? blank({ id, text })
      if (refused !== undefined) return refused
      return writeOutcome(await send<{ id: string; builder: string; delivered: true; at: string }>('POST', 'superagent/builder', undefined, { action: 'answer', id: id.trim(), text }))
    },
    review: async ({ blueprint, sha256, verdict, notes }: BuilderReviewOptions): Promise<UserResult<BuilderReviewResult>> => {
      const refused = outOfScope('builder.review') ?? blank({ blueprint, sha256, verdict })
      if (refused !== undefined) return refused
      return writeOutcome(await send<BuilderReviewResult>('POST', 'superagent/builder', undefined, { action: 'review', blueprint: blueprint.trim(), sha256: sha256.trim(), verdict, ...(notes !== undefined ? { notes } : {}) }), 'blueprint')
    },
    withdraw: async ({ blueprint, reason }: BuilderWithdrawOptions): Promise<UserResult<BuilderWithdrawResult>> => {
      const refused = outOfScope('builder.withdraw') ?? blank({ blueprint })
      if (refused !== undefined) return refused
      return writeOutcome(await send<BuilderWithdrawResult>('POST', 'superagent/builder', undefined, { action: 'withdraw', blueprint: blueprint.trim(), ...(reason !== undefined ? { reason } : {}) }), 'blueprint')
    },
  }

  return {
    builder,
    sessions: ({ team }: { team?: string } = {}) => send<{ sessions: readonly UserSessionRow[]; count: number; truncated: boolean }>('GET', 'user/sessions', team === undefined ? undefined : { team }),
    read: (id: string, page: PageOptions = {}) => {
      const query: Record<string, string> = { id }
      if (page.before !== undefined) query.before = String(page.before)
      if (page.limit !== undefined) query.limit = String(page.limit)
      if (page.chars !== undefined) query.chars = String(page.chars)
      return send<TranscriptPage & { id: string }>('GET', 'user/session', query)
    },
    prompt: (id: string, { mode, text, requestId }: PromptOptions) => send<UserPromptResult>('POST', 'user/session/prompt', undefined, { id, mode, text, request_id: requestId }),
    stop: (id: string, { requestId }: StopOptions = {}) => send<UserStopResult>('POST', 'user/session/stop', undefined, { id, request_id: requestId }),
    team: (teamId?: string, query?: StateQuery) => {
      const params: Record<string, string> = {}
      if (teamId !== undefined) params.teamId = teamId
      if (query?.only !== undefined) params.only = query.only.join(',')
      if (query?.openOnly !== undefined) params.open = query.openOnly ? '1' : '0'
      if (query?.summaryMax !== undefined) params.summaryMax = String(query.summaryMax)
      if (query?.summary !== undefined) params.summary = query.summary ? '1' : '0'
      return send<Record<string, unknown>>('GET', 'superagent', Object.keys(params).length === 0 ? undefined : params)
    },
    teams: () => send<{ teams: readonly Record<string, unknown>[] }>('GET', 'superagent/teams'),
    decisions: () => send<{ decisions: readonly Record<string, unknown>[] }>('GET', 'superagent/decisions'),
    decide: (decision: DecisionOptions) => { const { id, teamId, how, option, note } = decision; return send<Record<string, unknown>>('POST', 'superagent/decisions', undefined, { id, teamId, how, option, note }) },
  }
}

export type UserClient = ReturnType<typeof createUserClient>
/** One node of a plan roll-up: the label you give it and the client made for it with that node's own delegate. */
export interface BuilderPlanSource { home: string; client: Pick<UserClient, 'builder'> }
export interface BuilderPlanBlueprint { id: string; state: string; sha256: string; summary: string; at: string; review: { verdict: string; stale: boolean } | null; valid: boolean; thread: string | null }
export type BuilderPlanNode =
  | { home: string; ok: false; code: string; error: string }
  | { home: string; ok: true; scanned: number; held: number | null; truncated: boolean; blueprints: BuilderPlanBlueprint[]; unreadable: { id: string; code: string; error: string }[] }
/** `ok` is true only when every node answered, every listed blueprint was read and no node held more than it listed. */
export interface BuilderPlanReport {
  ok: boolean
  plan: string
  notice: string
  nodes: BuilderPlanNode[]
  summary: { nodes: number; answered: number; failed: number; blueprints: number; byState: Record<string, number> }
}

// The same limits and wording as `a2a-net user builder plan` (cli/user-plan.mjs); tests/unit/sdk-user-builder-plan.spec.ts compares the two.
const INVENTORY_VIEW_LIMIT = 20
const PLAN_BLUEPRINTS_PER_NODE_MAX = 100
const PLAN_NOTICE = 'A plan id is a label, not a permission: this lists what each node reports about its own blueprints. It approves nothing and carries no consent between nodes.'

/**
 * #903: a read-only roll-up, per node, of the blueprints that belong to one plan. Each node is read through its own client
 * only; nothing is written and no credential or consent goes from one node to another. A node or a blueprint that cannot be
 * read stays as a row of its own. A request that has no blueprint yet is not visible here, and a node lists only its newest
 * blueprints, so a node that holds more marks its row `truncated`.
 */
export async function collectBuilderPlan(sources: readonly BuilderPlanSource[], planId: string): Promise<BuilderPlanReport | UserFailure> {
  const wanted = typeof planId === 'string' ? planId.trim() : ''
  if (wanted === '') return fail(400, 'invalid-argument', 'planId is required')
  if (new Set(sources.map(source => source.home)).size !== sources.length) return fail(400, 'invalid-argument', 'each node is listed once: home labels must differ')
  const nodes: BuilderPlanNode[] = []
  for (const { home, client } of sources) {
    const inventory = await client.builder.inventory()
    if (!inventory.ok) { nodes.push({ home, ok: false, code: inventory.code, error: inventory.error }); continue }
    const listed = Array.isArray(inventory.staffing) ? inventory.staffing.flatMap(row => { const entry = object(row); return typeof entry?.id === 'string' ? [{ id: entry.id, state: entry.state }] : [] }) : []
    const scanned = listed.slice(0, PLAN_BLUEPRINTS_PER_NODE_MAX)
    const total = inventory.staffingTotal
    const held = typeof total === 'number' && Number.isSafeInteger(total) && total >= 0 ? total : null
    const viewCut = held !== null ? held > listed.length : listed.length >= INVENTORY_VIEW_LIMIT
    const blueprints: BuilderPlanBlueprint[] = []
    const unreadable: { id: string; code: string; error: string }[] = []
    for (const entry of scanned) {
      const view = await client.builder.blueprint(entry.id)
      if (!view.ok) { unreadable.push({ id: entry.id, code: view.code, error: view.error }); continue }
      const bp = object(view.blueprint) ?? {}
      if (bp.plan !== wanted) continue
      const review = object(bp.review)
      blueprints.push({
        id: String(bp.id ?? entry.id),
        state: String(bp.state ?? entry.state ?? '?'),
        sha256: typeof bp.sha256 === 'string' ? bp.sha256.slice(0, 12) : '',
        summary: typeof bp.summary === 'string' ? bp.summary.slice(0, 120) : '',
        at: typeof bp.at === 'string' ? bp.at : '',
        review: bp.review === null || bp.review === undefined ? null : { verdict: String(review?.verdict ?? '?'), stale: bp.reviewStale === true },
        valid: object(bp.validity)?.valid !== false,
        thread: typeof bp.threadId === 'string' ? bp.threadId : null,
      })
    }
    nodes.push({ home, ok: true, scanned: scanned.length, held, truncated: viewCut || listed.length > scanned.length, blueprints, unreadable })
  }
  const answered = nodes.flatMap(node => node.ok ? [node] : [])
  const complete = nodes.length > 0 && answered.length === nodes.length && answered.every(node => node.unreadable.length === 0 && !node.truncated)
  const byState: Record<string, number> = {}
  for (const node of answered) for (const bp of node.blueprints) byState[bp.state] = (byState[bp.state] ?? 0) + 1
  return { ok: complete, plan: wanted, notice: PLAN_NOTICE, nodes, summary: { nodes: nodes.length, answered: answered.length, failed: nodes.length - answered.length, blueprints: answered.reduce((count, node) => count + node.blueprints.length, 0), byState } }
}
