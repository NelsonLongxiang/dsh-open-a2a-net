import {ACCEPTANCE_UNKNOWN_NOTE,ACCEPTANCE_INSERTED_NOTE} from './followup-admission.ts'
/**
 * In-process decentralized A2A client: the outbound peer surface — verified
 * agent-card fetches (discovery) and direct routes to a peer's
 * `/a2a/direct` endpoint. Timing and fetch seams are constructor-injected so
 * tests drive them without a network.
 * @module @nelsonlongxiang/dsh-open-a2a-net/a2a-client
 */

import { parseCapacityRefusal, parseCapacityCount, deliveryEvidence, capacityRefusalNote, type CapacityRefusal } from './task-delivery-capacity.ts'
import { ADMITTED_BOOKKEEPING_NOTE } from './admitted-bookkeeping.ts'
import { RECEIPT_RETRYABLE, RECEIPT_NOT_INSERTED, RECEIPT_CONFIRMED, RECEIPT_PRECONNECT_REFUSED } from './receipt-retry.ts'
import { verifyCard, type CardRejection } from './card.ts'
import { shutBy, type Shut } from './peer-door.ts'
import { MAX_ROUTE_BODY_BYTES, WIRE_ERROR_PAYLOAD_TOO_LARGE, withinRouteBodyCap } from './transport-caps.ts'
import type { A2aPeerCard, A2aRouteResult } from './types.ts'
import type { WireHandoffPayload } from './task-delegation.ts'

/** One-shot delayed callback returning its disposer. */
export type A2aSchedule = (callback: () => void, delayMs: number) => () => void

/** Minimal fetch face; the first HTTP-level failure rejects. */
export type A2aFetch = (url: string, init: {
  readonly method: 'GET' | 'POST'
  readonly headers: Record<string, string>
  /** Unused by the client itself: the host's peerFetch already refuses every redirect (review of #318 R4). */
  readonly redirect?: 'follow' | 'error' | 'manual'
  readonly body?: string
  readonly signal?: AbortSignal
}) => Promise<{ readonly ok: boolean; readonly status: number; readonly headers?: { get(name: string): string | null }; readonly text: () => Promise<string> }>

/** Constructor facts; every seam is explicit so tests inject doubles. */
/** #1477 3b-3b-ii-c: where a request for B goes instead: the relay's address and its pairing here, the sender grant, B's pairing here and B's key as pinned. */
export interface RelayRoute {
  readonly baseUrl: string
  readonly relayPairId: string
  readonly grantId: string
  readonly targetPairId: string
  readonly peerKey: string
}

/**
 * A relayed request's budget: the relay waits for B up to 15 s (`RELAY_FORWARD_TIMEOUT_MS` in faces/relay-forward.ts),
 * and its answer, B's or its own 502, should reach A before A gives up.
 */
export const RELAY_SEND_BUDGET_MS = 20_000

/** #1477 3b-3b-ii-d: where a final result for a task taken through a relay goes back: the relay's address and the grant. */
export interface RelayResultRoute {
  readonly baseUrl: string
  readonly grantId: string
}

export interface A2aClientOptions {
  /** `X-API-Key` value sent on peer requests; empty omits the header. */
  readonly apiKey: string
  /** #317: the key for one target URL (a link key), when it differs from `apiKey`. */
  readonly apiKeyFor?: (url: string) => string
  /** This node's caller label stamped on outbound routes. */
  readonly sessionId: string
  /**
   * Zone handle stamped as `X-A2A-Caller` on card GETs (gh#7 G1): peers
   * serve the FULL card only to named callers — anonymous fetchers get the
   * minimal discovery card without sessionTeams/lanIp.
   * Empty omits the header (anonymous posture).
   */
  readonly cardCaller: string
  /**
   * gh#9+gh#10 OriginClaim signer (docs/protocol/delivery-origin-auth.md):
   * produces the envelope headers with the NODE'S CARD KEY, bound to the
   * request's target URL and method. Present ⇒ every card GET and direct
   * POST carries a verifiable origin claim; absent ⇒ the caller stays at
   * the named-only posture (transition).
   */
  readonly originClaim?: (target: { readonly url: string; readonly method: string; readonly body?: string }) => Record<string, string>
  /**
   * #1477 3b-3b-ii-c: the relay a direct request to `baseUrl` goes through, under this host's sender grant; undefined to
   * send it straight (docs/design/1477-relay-send.md).
   */
  readonly relayFor?: (baseUrl: string) => RelayRoute | undefined
  /** Delayed-callback seam (HTTP timeouts). */
  readonly schedule: A2aSchedule
  /** HTTP seam. */
  readonly fetch: A2aFetch
  /** How long a request to a peer may take, in milliseconds. */
  readonly budgetMs?: number
}

/** How long a request to a peer may take when nothing else is said. */
const HTTP_TIMEOUT_MS = 15_000

/**
 * Transport errors that mean a pooled keep-alive socket was already dead when it was reused (the peer restarted on the
 * same address, or a proxy recycled the connection). Only the read-only card GET retries on these (once, on a fresh
 * connection); writes never do.
 */
const STALE_SOCKET_CODES: ReadonlySet<string> = new Set(['UND_ERR_SOCKET', 'ECONNRESET', 'EPIPE'])

/**
 * Whether a failed request died on a stale reused connection: a transport error carrying one of the stale-socket codes
 * (on the error or its cause), not an HTTP status, and not our own timeout.
 * @param error - what the request threw.
 * @returns true only for a stale-socket transport failure.
 */
export function staleSocket(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const tagged = error as { statusCode?: unknown; ownBudgetExhausted?: unknown; code?: unknown; cause?: { code?: unknown } }
  if (tagged.statusCode !== undefined || tagged.ownBudgetExhausted === true || error.name === 'AbortError') return false
  const code = typeof tagged.cause?.code === 'string' ? tagged.cause.code : typeof tagged.code === 'string' ? tagged.code : undefined
  return code !== undefined && STALE_SOCKET_CODES.has(code)
}

/**
 * One card fetch with its failure stage kept: a peer that cannot be reached
 * (transport or HTTP error) is a different diagnosis from one that answers
 * with a card verification rejects — probes report the difference, plain
 * discovery collapses both to `undefined`.
 */
export type CardFetchOutcome =
  | { readonly ok: true; readonly card: A2aPeerCard }
  | { readonly ok: false; readonly stage: 'unreachable'; readonly detail: string; /** The HTTP answer, when there was one. */ readonly shut?: Shut }
  | { readonly ok: false; readonly stage: 'rejected'; readonly reason: CardRejection }

type WireRoute = {
  readonly acceptance?:unknown
  /** #713 A2: a receiving host's typed capacity refusal; decoded strictly, never trusted as an object. */
  readonly refusal?: unknown
  /** #747 review R1: a forwarded multi-candidate route's count-only capacity fact. */
  readonly capacityRefusals?: unknown
  readonly receiverBookkeeping?:unknown
  readonly routed?: unknown
  readonly delivered?: unknown
  readonly removed?: unknown
  readonly steered?: unknown
  readonly delivered_to?: unknown
  reply_final?: unknown
  readonly consumed?: unknown
  readonly error?: unknown
  readonly code?: unknown
  readonly handoff_code?: unknown
  readonly handoff_accepted?: unknown
  readonly task_id?: unknown
  readonly context_id?: unknown
  readonly task_status?: unknown
  readonly result?: unknown
  readonly bridge?: unknown
  readonly receipt?: unknown
  /** #139: the peer's enforce verdict on a receipt this delivery carried. */
  readonly settlement?: unknown
}

/** The native-teams bridge marker, from a peer that still runs the retired bridge (0.7.0 and older): its
 * rounds emit no A2A receipt in this slice, so the caller must not book the
 * task as receipt-owed. */
function wireBridge(value: unknown): 'native-teams' | undefined {
  return value === 'native-teams' ? 'native-teams' : undefined
}

/** Wire strings are absent-or-string; anything else degrades to ''. */
function wireText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * The A2A peer client. One instance serves the whole fiber's outbound
 * card fetches and direct routes; it owns no connection state.
 */
export class A2aClient {
  private readonly options: A2aClientOptions
  private readonly budgetMs: number

  /** @param options - resolved caller facts and injected seams. */
  constructor(options: A2aClientOptions) {
    this.options = options
    this.budgetMs = options.budgetMs ?? HTTP_TIMEOUT_MS
  }

  private headers(json: boolean, url: string, method: string, body?: string, signedUrl = url): Record<string, string> {
    const headers: Record<string, string> = {}
    if (json) headers['Content-Type'] = 'application/json'
    const apiKey = this.options.apiKeyFor?.(url) ?? this.options.apiKey
    if (apiKey !== '') headers['X-API-Key'] = apiKey
    // GETs are card fetches: name ourselves so the peer serves the full
    // card (gh#7 G1). POSTs carry caller_session in the body already.
    if (!json && this.options.cardCaller !== '') headers['X-A2A-Caller'] = this.options.cardCaller
    // gh#9+gh#10: the OriginClaim envelope — a verifiable origin on every
    // peer request when the signer is wired (full-card reads and delivery
    // verification both ride it).
    if (this.options.originClaim !== undefined) {
      for (const [key, value] of Object.entries(this.options.originClaim({ url: signedUrl, method, ...(body !== undefined ? { body } : {}) }))) headers[key] = value
    }
    return headers
  }

  private async http(path: string, init: {
    readonly method: 'GET' | 'POST'
    readonly body?: string
    readonly signal?: AbortSignal
    readonly guard?: string
    /** Ask for a fresh connection that is closed after the response (the card GET's one stale-socket retry). */
    readonly connectionClose?: true
    /** The time budget for this request; defaults to the full HTTP budget. */
    readonly budgetMs?: number
    /** The address A's claim names, when the request goes to another (a relay); defaults to where it goes. */
    readonly signedUrl?: string
  }, baseUrl: string): Promise<unknown> {
    if (init.signal?.aborted) throw new Error('A2A request aborted before dispatch')
    const controller = new AbortController()
    let ownBudgetFired = false
    const timer = this.options.schedule(() => {
      ownBudgetFired = true
      controller.abort()
    }, init.budgetMs ?? this.budgetMs)
    const abort = (): void => {
      controller.abort()
    }
    init.signal?.addEventListener('abort', abort, { once: true })
    try {
      const url = `${baseUrl}${path}`
      const response = await this.options.fetch(url, {
        method: init.method,
        headers: { ...this.headers(init.body !== undefined, url, init.method, init.body, init.signedUrl), ...(init.guard !== undefined ? { 'X-A2A-Guard': init.guard } : {}), ...(init.connectionClose === true ? { Connection: 'close' } : {}) },
        ...(init.body !== undefined ? { body: init.body } : {}),
        signal: controller.signal,
      })
      const text = await response.text()
      if (!response.ok) {
        // Carry the status and raw body on the error so callers can read the
        // peer's structured wire code (idempotency verdicts) without parsing
        // the prose of the message.
        const error = new Error(`A2A HTTP ${String(response.status)}: ${text.slice(0, 200)}`)
        ;(error as { statusCode?: number }).statusCode = response.status
        ;(error as { shut?: Shut }).shut = shutBy(url, response.status, response.headers?.get('location'))
        ;(error as { bodyText?: string }).bodyText = text
        throw error
      }
      return JSON.parse(text) as unknown
    } catch (error) {
      // Tag the escapee so the caller can tell our budget firing from an
      // external signal — the abortElapsedMs telemetry needs the author.
      if (ownBudgetFired && error instanceof Error) {
        ;(error as { ownBudgetExhausted?: boolean }).ownBudgetExhausted = true
      }
      throw error
    } finally {
      timer()
      init.signal?.removeEventListener('abort', abort)
    }
  }

  /**
   * #1477 3b-3b-ii-d: a final result, signed for the host that sent the task, to the relay's result entry
   * (docs/design/1477-relay-back.md §3): the receipt text as it is, the three result headers and the relay's API key;
   * no claim of this host's own, since the result carries its signature. Budget as for a relayed request.
   * @param route the relay's address and the grant
   * @param text the receipt text
   * @param headers the three result headers
   * @returns the relay's status, or unreachable when no answer came within the budget
   */
  async relayResult(route: RelayResultRoute, text: string, headers: Readonly<Record<string, string>>): Promise<{ readonly status: number } | 'unreachable'> {
    const url = `${route.baseUrl.replace(/\/+$/, '')}/a2a/relay/${route.grantId}/result`
    const controller = new AbortController()
    const timer = this.options.schedule(() => { controller.abort() }, RELAY_SEND_BUDGET_MS)
    try {
      const apiKey = this.options.apiKeyFor?.(url) ?? this.options.apiKey
      const response = await this.options.fetch(url, { method: 'POST', headers: { 'Content-Type': 'text/plain; charset=utf-8', ...headers, ...(apiKey !== '' ? { 'X-API-Key': apiKey } : {}) }, body: text, signal: controller.signal })
      await response.text()
      return { status: response.status }
    } catch {
      return 'unreachable'
    } finally {
      timer()
    }
  }

  /**
   * Fetch one peer's agent card (discovery): team, session, capabilities.
   * The card is verified at parse — unsigned, badly signed, or expired cards
   * are rejected here, so a stale peer disappears from discovery without any
   * background cleanup.
   * @param baseUrl - the peer's base URL.
   * @returns the verified card, or `undefined` when unreachable, malformed, or rejected.
   */
  async fetchCard(baseUrl: string): Promise<A2aPeerCard | undefined> {
    const outcome = await this.fetchCardDetail(baseUrl)
    return outcome.ok ? outcome.card : undefined
  }

  /**
   * The diagnosing half of {@link fetchCard}: the same fetch and verification
   * with the failure stage preserved, so a probe can tell a down node from a
   * distrusted card.
   * @param baseUrl - the peer's base URL.
   * @returns the verified card, or the failure's stage and detail.
   */
  async fetchCardDetail(baseUrl: string): Promise<CardFetchOutcome> {
    try {
      const started = Date.now()
      let candidate: unknown
      try {
        candidate = await this.http('/.well-known/agent-card.json', { method: 'GET' }, baseUrl)
      } catch (error) {
        // A pooled socket the peer had already closed (a same-address restart, a recycled proxy connection) fails the
        // read-only GET at once: ask once more on a fresh connection, within what is left of the budget. An HTTP status,
        // a bad card or our own timeout is an answer, not a stale socket, and is never retried.
        const left = this.budgetMs - (Date.now() - started)
        if (!staleSocket(error) || left <= 0) throw error
        candidate = await this.http('/.well-known/agent-card.json', { method: 'GET', connectionClose: true, budgetMs: left }, baseUrl)
      }
      const verified = verifyCard(candidate, Date.now())
      if (!verified.ok) return { ok: false, stage: 'rejected', reason: verified.reason }
      return { ok: true, card: verified.card }
    } catch (error) {
      // An unreachable or malformed peer leaves discovery to the other peers;
      // the detail names what actually happened for the probe.
      const shut = (error as { shut?: Shut } | null)?.shut
      return { ok: false, stage: 'unreachable', detail: String(error).slice(0, 200), ...(shut !== undefined ? { shut } : {}) }
    }
  }

  /**
   * Extract the reply text from a route result member: the wire carries a
   * plain string, a `{text}` object, or anything else JSON-encoded.
   * @param inner - the raw `result` member of a route response.
   * @param fallback - what a nullish member encodes as.
   * @returns the reply text.
   */
  private replyText(inner: unknown, fallback: unknown): string {
    if (typeof inner === 'string') return inner
    if (inner !== null && typeof inner === 'object' && typeof (inner as { readonly text?: unknown }).text === 'string') {
      return (inner as { readonly text: string }).text
    }
    return JSON.stringify(inner ?? fallback)
  }

  /**
   * Route directly to a peer node's `/a2a/direct` endpoint. The peer steers
   * the message into its live agent (or the named session team's agent) and
   * answers within its own final-reply budget.
   * @param baseUrl - the peer's base URL.
   * @param team - target team name (the peer's own or a session team).
   * @param message - request text.
   * @param contextId - context id from a prior reply, for multi-turn.
   * @param signal - caller cancellation.
   * @param callerSession - caller label overriding the node's label (the calling session's node label).
   * @returns the canonical route result (success or explicit failure).
   */
  async routeDirect(
    baseUrl: string,
    team: string,
    message: string,
    contextId?: string,
    signal?: AbortSignal,
    callerSession?: string,
    asyncMode = false,
    taskIdFromCaller?: string,
    callbackAddress?: string,
    guard?: string,
    cancelTaskId?: string,
    handoff?: WireHandoffPayload,
  ): Promise<A2aRouteResult> {
    // #1477 3b-3b-ii-c: under this host's sender grant for B, the request goes through the relay: asynchronous, signed for
    // B's own face, with no wait guard; B's final result comes back under the same grant.
    const relay = this.options.relayFor?.(baseUrl)
    if (relay !== undefined) { asyncMode = true; guard = undefined }
    const relayed = relay !== undefined ? { relay: { grantId: relay.grantId, targetPairId: relay.targetPairId, peerKey: relay.peerKey } } : {}
    const args: Record<string, unknown> = { team, message, caller_session: callerSession ?? this.options.sessionId }
    if (contextId !== undefined) args.context_id = contextId
    if (cancelTaskId !== undefined) args.cancel_task_id = cancelTaskId
    if (handoff !== undefined) args.handoff = handoff
    // wait:false asks the peer to steer and answer delivered immediately —
    // the async half of the receipt contract for cross-host long tasks.
    if (asyncMode) args.wait = false
    else if (guard !== undefined) args.wait = true
    // The caller-born task id rides the request (idempotency key): a peer
    // that echoes it keeps the receipt header correlated with this route's
    // own result; the fallback below stamps it when the peer generated its
    // own (pre-0.5.3 peers).
    if (taskIdFromCaller !== undefined) args.task_id = taskIdFromCaller
    // The callback address (P2): where the peer routes THIS caller's
    // receipt — distinct from the caller label when the submitting session
    // has its own node team (the transport face's callbackTarget mapping
    // rides this). Old peers ignore the extra body field harmlessly.
    if (callbackAddress !== undefined && callbackAddress !== '') args.callback = callbackAddress
    // Outbound half of the same B5 ruling: refuse to put an oversized
    // payload on the wire. Rejection is local and instant — a doomed upload
    // would burn the 15s HTTP budget and end in the peer's 413 anyway.
    const body = JSON.stringify(args)
    if (!withinRouteBodyCap(Buffer.byteLength(body, 'utf8'))) {
      return {
        ok: false,
        error: `payload exceeds the ${String(MAX_ROUTE_BODY_BYTES)}-byte direct-route transport cap`,
        code: WIRE_ERROR_PAYLOAD_TOO_LARGE,
      }
    }
    let raw: WireRoute
    const dispatchedAt = Date.now()
    try {
      raw = await this.http(relay !== undefined ? `/a2a/relay/${relay.grantId}/direct` : '/a2a/direct', {
        method: 'POST',
        body,
        ...(guard !== undefined ? { guard } : {}),
        ...(signal !== undefined ? { signal } : {}),
        ...(relay !== undefined ? { signedUrl: `${baseUrl}/a2a/direct`, budgetMs: RELAY_SEND_BUDGET_MS } : {}),
      }, relay?.baseUrl ?? baseUrl) as WireRoute
    } catch (error) {
      const ownBudgetExhausted = (error as { ownBudgetExhausted?: unknown }).ownBudgetExhausted === true
      // F1 half-transaction fix (t-mth5gmxy): the 15s budget firing on a SYNC
      // route does NOT mean the peer failed — the delivery landed and the
      // peer keeps executing. The structured -32005 code marks the
      // DELIVERED-UNSETTLED shape; the caller side (index.ts, which owns the
      // fingerprint and the peer candidates) runs the query compensation and
      // upgrades or confirms the honest result there. The budget gate checks
      // BOTH the flag and the error KIND: an immediate transport rejection
      // (ECONNREFUSED) racing a scheduled timer is a transport failure, not
      // a wait timeout — only a genuine abort-class error is the budget.
      const abortClass = error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError' || /abort/i.test(error.message))
      if (ownBudgetExhausted && abortClass && !asyncMode && !signal?.aborted) {
        return {
          ok: false,
          error: `route wait timed out after ${String(this.budgetMs)}ms but the delivery was dispatched and may still complete — reconcile via the task query (do NOT re-dispatch blindly)`,
          code: -32005,
          task_id: taskIdFromCaller,
          abortElapsedMs: Date.now() - dispatchedAt,
          ownBudgetExhausted: true,
        } as Extract<A2aRouteResult, { ok: false }>
      }
      // The peer's structured wire code rides the HTTP rejection body
      // (idempotency verdicts -32002/-32003 among others): surface it, so a
      // caller can tell a terminal verdict from an ordinary transport miss
      // without parsing prose.
      let code = -32000
      let refusal: CapacityRefusal | undefined
      let counted: number | undefined
      let accepted: { task_id: string } | undefined
      const bodyText = (error as { bodyText?: unknown }).bodyText
      if (typeof bodyText === 'string') {
        try {
          const parsed = JSON.parse(bodyText) as { code?: unknown; refusal?: unknown; capacityRefusals?: unknown; acceptance?: unknown; delivered?: unknown; routed?: unknown; task_id?: unknown }
          if (typeof parsed.code === 'number') code = parsed.code
          // #747 review R2: acceptance evidence in an error body outranks any capacity claim, and stops failover as unknown.
          if (parsed !== null && typeof parsed === 'object' && deliveryEvidence(parsed)) accepted = { task_id: wireText(parsed.task_id) || taskIdFromCaller || '' }
          else if (parsed !== null && typeof parsed === 'object') { refusal = parseCapacityRefusal(parsed.refusal); counted = refusal ? undefined : parseCapacityCount(parsed.capacityRefusals) }
        } catch {
          /* prose body — keep the generic code */
        }
      }
      let notInserted=false
      if(typeof bodyText==='string')try{const refusal=JSON.parse(bodyText);notInserted=refusal.receipt_delivery==='not-inserted'&&refusal.task_id===taskIdFromCaller&&refusal.delivered===false&&refusal.routed!==true&&refusal.task_status==='TASK_STATE_FAILED'&&refusal.acceptance!=='unknown'&&!deliveryEvidence(refusal)}catch{/* no structured proof */}
      // #747 review M1: acceptance evidence in the body is never a no-insertion or retry capability, whatever else it says.
      const status=(error as {statusCode?:unknown})?.statusCode
      const transient=accepted===undefined&&(status===503&&typeof bodyText==='string'&&bodyText.includes('task ledger write failed')||status===undefined)
      const networkCode=(error as {code?:unknown;cause?:{code?:unknown}})?.cause?.code??(error as {code?:unknown})?.code
      const preconnectRefusal=typeof networkCode==='string'&&['ECONNREFUSED','ENOTFOUND','EAI_AGAIN','ENETUNREACH','EHOSTUNREACH'].includes(networkCode)
      const uncertain=(status===undefined&&!preconnectRefusal)||(typeof status==='number'&&status>=500&&!notInserted)
      const failure: Extract<A2aRouteResult, { ok: false }> = {
        ...(transient?{[RECEIPT_RETRYABLE]:true as const}:{}),
        ...(notInserted&&status===503?{[RECEIPT_NOT_INSERTED]:true as const}:{}),
        ...(status===undefined&&preconnectRefusal?{[RECEIPT_PRECONNECT_REFUSED]:true as const}:{}),
        ...(uncertain&&taskIdFromCaller!==undefined?{acceptance:'unknown' as const,task_id:taskIdFromCaller}:{}),
        ok: false,
        error: `direct route to peer failed: ${String(error)}`,
        code,
        // Wait-window telemetry (envelope-v2 §4): measured patience plus
        // whose budget ended it. Pure observation, zero semantics.
        abortElapsedMs: Date.now() - dispatchedAt,
        ...(ownBudgetExhausted ? { ownBudgetExhausted: true } : {}),
        ...(refusal ? { refusal, error: capacityRefusalNote(refusal) } : {}),
        ...(counted !== undefined ? { capacityRefusals: counted } : {}),
        ...(accepted ? { acceptance: 'unknown' as const, error: ACCEPTANCE_UNKNOWN_NOTE, ...(accepted.task_id !== '' ? { task_id: accepted.task_id } : {}) } : {}),
      }
      return failure
    }
    if (raw.error !== undefined && raw.error !== null) {
      const failure: { ok: false; error: string; code?: number; handoffCode?: string; acceptance?:'unknown';task_id?:string;refusal?:CapacityRefusal;capacityRefusals?:number } = {
        ok: false,
        error: typeof raw.error === 'string' ? raw.error : JSON.stringify(raw.error),
      }
      // #747 review R2: any acceptance evidence (unknown, inserted, delivered, routed) outranks a capacity claim and reads unknown.
      if(deliveryEvidence(raw)){failure.acceptance='unknown';failure.error=ACCEPTANCE_UNKNOWN_NOTE;failure.task_id=wireText(raw.task_id)||taskIdFromCaller}
      // #713 A2: the refusal is rebuilt from a strict decode, its text local; a count-only result keeps its count (#747 R1).
      else{const refusal=parseCapacityRefusal(raw.refusal);if(refusal){failure.refusal=refusal;failure.error=capacityRefusalNote(refusal)}else{const counted=parseCapacityCount(raw.capacityRefusals);if(counted!==undefined)failure.capacityRefusals=counted}}
      if (typeof raw.code === 'number') failure.code = raw.code
      if (typeof raw.handoff_code === 'string' && raw.handoff_code !== '') failure.handoffCode = raw.handoff_code
      return failure
    }
    // The delivered shape (wait:false): no result member — the reply rides
    // the receipt contract back to the caller's team instead. A bridged
    // native round carries the peer's `bridge` marker and promises NO
    // receipt: the text must not claim one the slice will never send.
    // gh#141: the peer's enforce verdict on a receipt this message carried (#139).
    const settlementRefused = (raw.settlement as { status?: unknown } | null | undefined)?.status === 'refused'
    if (raw.routed === true && raw.delivered === true) {
      const taskId = wireText(raw.task_id) !== '' ? wireText(raw.task_id) : taskIdFromCaller ?? ''
      const bridge = wireBridge(raw.bridge)
      const receiptConfirmed=raw.task_id===taskIdFromCaller&&raw.acceptance!=='inserted'&&raw.acceptance!=='unknown'&&raw.task_status!=='TASK_STATE_FAILED'&&raw.receiverBookkeeping!=='failed'&&!settlementRefused&&bridge===undefined
      // F1 client half (async-stall §三): the peer's consumed probe rides
      // through — a delivered-but-unconsumed message is queued (busy turn)
      // or latched, and the caller should follow up, not assume arrival.
      const consumed = typeof raw.consumed === 'boolean' ? raw.consumed : undefined
      return {
        ok: true,
        team,
        ...(receiptConfirmed?{[RECEIPT_CONFIRMED]:true as const}:{}),
        ...(raw.receiverBookkeeping==='failed'?{receiverBookkeeping:'failed' as const}:{}),
        ...(raw.acceptance==='inserted'?{acceptance:'inserted' as const}:{}),
        reply: raw.acceptance==='inserted'?ACCEPTANCE_INSERTED_NOTE:raw.receiverBookkeeping==='failed'?ADMITTED_BOOKKEEPING_NOTE:!asyncMode&&bridge===undefined&&raw.reply_final!==true?'已送达、未得到最终答复，请按 task id 对账。Delivered without a final reply; reconcile task '+taskId+'.':bridge !== undefined
          ? `Delivered to ${team} (async native-teams round). It settles through the team's own routing chain and routes no A2A receipt in this slice — reconcile via context_id follow-ups.`
          : consumed === false
            ? `Delivered to ${team} (async), but the target had not started a turn on it yet — the message is queued behind the session's current turn. Watch a2a_status activity or follow up with the context id; do not resend.`
            : `Delivered to ${team} (async). The target routes a receipt — a message starting "[A2A receipt] task ${taskId} <outcome summary>" — back to your team when done; watch a2a_status activity or follow up with the context id.`,
        task_id: taskId,
        context_id: wireText(raw.context_id),
        task_status: wireText(raw.task_status) === '' ? 'TASK_STATE_DELIVERED' : wireText(raw.task_status),
        ...(raw.acceptance==='inserted'?{consumed:false}:consumed !== undefined ? { consumed } : {}),
        ...(wireText(raw.delivered_to) !== '' ? { deliveredTo: wireText(raw.delivered_to) } : {}),
        ...(bridge !== undefined ? { bridge } : {}),
        ...(raw.receipt === 'none' || raw.receipt === 'routed' || raw.receipt === 'mailbox' ? { receipt: raw.receipt } : {}),
        ...(raw.handoff_accepted === true ? { handoffAccepted: true as const } : {}),
        ...(typeof raw.removed === 'boolean' ? { removed: raw.removed } : {}),
        ...(typeof raw.steered === 'boolean' ? { steered: raw.steered } : {}),
        ...(settlementRefused ? { settlementRefused: true as const } : {}),
        ...relayed,
      }
    }
    const reply = this.replyText(raw.result, '')
    const bridge = wireBridge(raw.bridge)
    return {
      ok: true,
      team,
      ...(raw.acceptance==='inserted'?{acceptance:'inserted' as const,consumed:false}:{}),
      reply: raw.acceptance==='inserted'?ACCEPTANCE_INSERTED_NOTE:!asyncMode&&wireText(raw.task_status)==='TASK_STATE_DELIVERED'&&raw.reply_final!==true&&bridge===undefined?'已送达、未得到最终答复，请按 task id 对账。Delivered without a final reply; reconcile task '+String(taskIdFromCaller??wireText(raw.task_id))+'. '+reply:reply,
      ...(wireText(raw.delivered_to) !== '' ? { deliveredTo: wireText(raw.delivered_to) } : {}),
      ...(raw.reply_final === true ? { replyFinal: true as const } : {}),
      // Same echo-first rule as the delivered branch: the peer's echo wins,
      // else the caller-born id, else ''.
      task_id: wireText(raw.task_id) !== '' ? wireText(raw.task_id) : taskIdFromCaller ?? '',
      context_id: wireText(raw.context_id),
      task_status: wireText(raw.task_status),
      ...(bridge !== undefined ? { bridge } : {}),
      ...(raw.receipt === 'none' || raw.receipt === 'routed' || raw.receipt === 'mailbox' ? { receipt: raw.receipt } : {}),
      ...(settlementRefused ? { settlementRefused: true as const } : {}),
      ...relayed,
    }
  }

  /**
   * Query a peer's `/a2a/query` outcome surface (W7 slice 2): read-only
   * lookup of one claimed task's settled outcome. The fingerprint is the
   * authorization — the caller recomputes it from the exact submit fields
   * with the shared `peerPayloadFingerprint`. Every transport-level failure
   * (network miss, HTTP error, unparseable or malformed body, empty fields)
   * answers `undefined`: a query that cannot complete carries no increment
   * of information, never a verdict.
   */
  async queryOutcome(baseUrl: string, taskId: string, fingerprint: string, signal?: AbortSignal): Promise<A2aQueryAnswer | undefined> {
    if (taskId === '' || fingerprint === '') return undefined
    try {
      const raw = await this.http('/a2a/query', {
        method: 'POST',
        body: JSON.stringify({ task_id: taskId, fingerprint }),
        ...(signal !== undefined ? { signal } : {}),
      }, baseUrl) as Record<string, unknown>
      if(raw.task_id!==undefined&&raw.task_id!==taskId)return undefined
      if(raw.receipt_delivery!==undefined&&raw.task_id!==taskId)return undefined
      return parseQueryAnswer(raw)
    } catch {
      return undefined
    }
  }
}

/** The typed `/a2a/query` answer, 1:1 with the wire body's four states. */
export type A2aQueryAnswer =
  | { readonly found: false; readonly reason: 'unknown-task' | 'payload-mismatch' }
  | { readonly found: true; readonly status: 'pending' }
  | { readonly found: true; readonly status: 'completed'; readonly receiptDelivery?: 'delivered' | 'refused'; readonly reply: string; readonly settledAt: string; readonly truncated?: boolean }
  | { readonly found: true; readonly status: 'failed'; readonly error: string; readonly settledAt: string; readonly truncated?: boolean }

/** Coerce one raw wire body into an {@link A2aQueryAnswer}; anything
 * malformed degrades to `undefined` (no verdict), never to a guess. */
function parseQueryAnswer(raw: Record<string, unknown>): A2aQueryAnswer | undefined {
  if (raw.found !== true && raw.found !== false) return undefined
  if (raw.found === false) {
    if (raw.reason !== 'unknown-task' && raw.reason !== 'payload-mismatch') return undefined
    return { found: false, reason: raw.reason }
  }
  if (raw.status === 'pending') return { found: true, status: 'pending' }
  const settledAt = typeof raw.settled_at === 'string' && raw.settled_at !== '' ? raw.settled_at : undefined
  if (settledAt === undefined) return undefined
  const truncated = raw.truncated === true ? { truncated: true } : {}
  if (raw.status === 'completed' && typeof raw.reply === 'string') {
    return { found: true, status: 'completed', reply: raw.reply, settledAt, ...(raw.receipt_delivery==='delivered'||raw.receipt_delivery==='refused'?{receiptDelivery:raw.receipt_delivery}:{}), ...truncated }
  }
  if (raw.status === 'failed' && typeof raw.error === 'string') {
    return { found: true, status: 'failed', error: raw.error, settledAt, ...truncated }
  }
  return undefined
}
