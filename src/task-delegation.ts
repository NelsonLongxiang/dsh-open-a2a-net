/**
 * `#125` P2a: Explicit canvas-task handoff chain (`TaskRecord.delegations`) and pure validation.
 *
 * Preserves `#139`'s single-holder settlement security boundary: once a canvas task records
 * `deliveredTo`, un-delegated canvas peers are still refused (`settler-off-chain`). Only the
 * current active holder (initially `deliveredTo`, or the tail of a validated `delegations` chain)
 * may explicitly hand off the task to a current member of the same canvas team, up to
 * {@link HANDOFF_MAX_HOPS} hops without cycles.
 * @module @nelsonlongxiang/dsh-open-a2a-net/task-delegation
 */

/** Maximum delegation chain length (hops from `deliveredTo` to active holder) permitted on a single task (#125 P2a). */
export const HANDOFF_MAX_HOPS = 4

/** Maximum total delegation entries persisted on a single task (#125 P2a). */
export const TASK_DELEGATIONS_CAP = HANDOFF_MAX_HOPS

/** Maximum length for any string field stored inside a persisted delegation entry. */
export const DELEGATION_FIELD_CAP = 256

/** How a delegation entry was authorized. */
export type DelegationBy = 'holder' | 'owner-override'

/** Proof tier carried when the delegation entry was recorded. */
export type DelegationProof = 'in-process' | 'origin-claim'

/** One immutable hop in a canvas task's explicit handoff chain. */
export interface TaskDelegation {
  /** Transferring holder (hop 0 MUST equal `row.deliveredTo`; hop k MUST equal hop k-1's `to`). */
  readonly from: string
  /** Receiving canvas member handle (current member of `canvas` at handoff time). */
  readonly to: string
  /** Canvas team address (`<zone>/canvas/<name>`) under which membership was verified. */
  readonly canvas: string
  /** Local receiver session id when handed off in-process on the same host. */
  readonly toSessionId?: string
  /** Cross-host receiver host card public key (reserved for P2b; only valid with `proof: 'origin-claim'`). */
  readonly toPeerKey?: string
  /** Cross-host receiver host process label (reserved for P2b; only valid with `proof: 'origin-claim'`). */
  readonly toPeerHost?: string
  /** Epoch milliseconds when the handoff was recorded. */
  readonly at: number
  /** Authentication proof of the handoff (`'in-process'` for P2a same-host handoffs). */
  readonly proof: DelegationProof
  /** Who authorized the handoff (`'holder'` for current holder; `'owner-override'` reserved for owner control). */
  readonly by: DelegationBy
}

/** Explicit refusal codes for invalid, unauthorized, cyclic, or over-limit handoffs. */
export type DelegationRefusalCode =
  | 'task-not-found'
  | 'task-not-pending'
  | 'already-answered'
  | 'not-canvas-task'
  | 'no-delivered-holder'
  | 'not-current-holder'
  | 'target-not-in-canvas'
  | 'handoff-cycle'
  | 'handoff-hop-limit'
  | 'cross-host-handoff-unsupported'
  | 'invalid-delegation'

export type DelegationResult =
  | {
    readonly ok: true
    readonly delegation: TaskDelegation
    readonly delegations: readonly TaskDelegation[]
    readonly holder: string
  }
  | {
    readonly ok: false
    readonly code: DelegationRefusalCode
    readonly error: string
  }

export interface ActiveDelegationHolder {
  /** The single currently authorized member handle (or `row.team` when no `deliveredTo`). */
  readonly holder: string
  /** Local session id bound to the active holder, if known. */
  readonly sessionId?: string
  /** True only when a non-empty, structurally valid delegation chain is active. */
  readonly delegated: boolean
  /** Tail hop of the validated delegation chain, when `delegated === true`. */
  readonly last?: TaskDelegation
}

const VALID_PROOFS: readonly string[] = ['in-process', 'origin-claim']
const VALID_BY: readonly string[] = ['holder', 'owner-override']

function boundedText(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && value.length <= DELEGATION_FIELD_CAP
}

/**
 * Validate a candidate `delegations` array structurally against `deliveredTo` and `expectedCanvas`.
 * Returns a frozen copy when every hop is valid, contiguous (`from` === previous holder), acyclic,
 * and within {@link HANDOFF_MAX_HOPS}; otherwise returns `undefined` (fail-closed: never truncates).
 */
export function parseDelegations(
  raw: unknown,
  deliveredTo: string | undefined,
  expectedCanvas: string,
  warn: (message: string) => void = console.warn,
): readonly TaskDelegation[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    warn('a2a: task delegations is not an array; ignored')
    return undefined
  }
  if (raw.length === 0) return undefined
  if (!boundedText(deliveredTo) || !boundedText(expectedCanvas) || !expectedCanvas.includes('/canvas/')) {
    warn('a2a: task delegations without valid canvas deliveredTo; ignored')
    return undefined
  }
  if (raw.length > HANDOFF_MAX_HOPS || raw.length > TASK_DELEGATIONS_CAP) {
    warn(`a2a: task delegations exceeds HANDOFF_MAX_HOPS/TASK_DELEGATIONS_CAP (${String(Math.min(HANDOFF_MAX_HOPS, TASK_DELEGATIONS_CAP))}); ignored`)
    return undefined
  }

  const parsed: TaskDelegation[] = []
  const visited = new Set<string>([deliveredTo])
  let expectedFrom = deliveredTo

  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      warn(`a2a: invalid task delegation entry at index ${String(i)}; chain ignored`)
      return undefined
    }
    const r = item as Record<string, unknown>
    if (!boundedText(r.from) || !boundedText(r.to) || !boundedText(r.canvas)) {
      warn(`a2a: malformed task delegation fields at index ${String(i)}; chain ignored`)
      return undefined
    }
    if (r.from !== expectedFrom) {
      warn(`a2a: broken task delegation chain at index ${String(i)} (from mismatch); chain ignored`)
      return undefined
    }
    if (r.canvas !== expectedCanvas) {
      warn(`a2a: task delegation canvas mismatch at index ${String(i)}; chain ignored`)
      return undefined
    }
    if (visited.has(r.to)) {
      warn(`a2a: cyclic task delegation at index ${String(i)}; chain ignored`)
      return undefined
    }
    if (typeof r.at !== 'number' || !Number.isFinite(r.at) || r.at < 0) {
      warn(`a2a: invalid task delegation timestamp at index ${String(i)}; chain ignored`)
      return undefined
    }
    if (typeof r.proof !== 'string' || !VALID_PROOFS.includes(r.proof)) {
      warn(`a2a: invalid task delegation proof at index ${String(i)}; chain ignored`)
      return undefined
    }
    if (typeof r.by !== 'string' || !VALID_BY.includes(r.by)) {
      warn(`a2a: invalid task delegation actor at index ${String(i)}; chain ignored`)
      return undefined
    }
    if (r.toSessionId !== undefined && !boundedText(r.toSessionId)) {
      warn(`a2a: invalid task delegation toSessionId at index ${String(i)}; chain ignored`)
      return undefined
    }
    if (r.toPeerKey !== undefined && (!boundedText(r.toPeerKey) || r.proof !== 'origin-claim')) {
      warn(`a2a: invalid task delegation toPeerKey at index ${String(i)}; chain ignored`)
      return undefined
    }
    if (r.toPeerHost !== undefined && (!boundedText(r.toPeerHost) || r.proof !== 'origin-claim')) {
      warn(`a2a: invalid task delegation toPeerHost at index ${String(i)}; chain ignored`)
      return undefined
    }

    parsed.push(Object.freeze({
      from: r.from,
      to: r.to,
      canvas: r.canvas,
      ...(r.toSessionId !== undefined ? { toSessionId: r.toSessionId } : {}),
      ...(r.toPeerKey !== undefined ? { toPeerKey: r.toPeerKey } : {}),
      ...(r.toPeerHost !== undefined ? { toPeerHost: r.toPeerHost } : {}),
      at: r.at,
      proof: r.proof as DelegationProof,
      by: r.by as DelegationBy,
    }))
    visited.add(r.to)
    expectedFrom = r.to
  }

  return Object.freeze(parsed)
}

/**
 * Resolve the single currently active holder of a task row (fail-closed).
 * If `row.delegations` is absent or structurally invalid, falls back to `row.deliveredTo ?? row.team`.
 */
export function activeDelegationHolder(row: {
  readonly team: string
  readonly deliveredTo?: string
  readonly receiverSessionId?: string
  readonly delegations?: readonly TaskDelegation[]
}): ActiveDelegationHolder {
  if (row.delegations !== undefined && row.delegations.length > 0) {
    const valid = parseDelegations(row.delegations, row.deliveredTo, row.team, () => {})
    if (valid !== undefined && valid.length > 0) {
      const last = valid[valid.length - 1]!
      return {
        holder: last.to,
        ...(last.toSessionId !== undefined ? { sessionId: last.toSessionId } : {}),
        delegated: true,
        last,
      }
    }
  }
  return {
    holder: row.deliveredTo ?? row.team,
    ...(row.receiverSessionId !== undefined ? { sessionId: row.receiverSessionId } : {}),
    delegated: false,
  }
}

/** Input for an explicit same-host canvas task handoff (P2a). */
export interface LocalDelegationInput {
  readonly from: string
  readonly fromSessionId?: string
  readonly to: string
  readonly toSessionId?: string
}

/**
 * Validate a same-host explicit handoff from the current active holder to a current member
 * of the same canvas team, enforcing single-active-holder authority, canvas membership,
 * acyclicity, and {@link HANDOFF_MAX_HOPS}.
 */
export function validateLocalDelegation(
  row: {
    readonly team: string
    readonly peer: string
    readonly direction?: 'inbound' | 'outbound'
    readonly status: 'pending' | 'dead'
    readonly deliveredTo?: string
    readonly receiverSessionId?: string
    readonly answeredAt?: number
    readonly delegations?: readonly TaskDelegation[]
  } | undefined,
  input: LocalDelegationInput,
  canvasMembers: readonly string[],
  now: number,
): DelegationResult {
  if (row === undefined) {
    return { ok: false, code: 'task-not-found', error: 'task is not tracked in the active ledger' }
  }
  if (row.status !== 'pending') {
    return { ok: false, code: 'task-not-pending', error: `task status is "${row.status}"; only pending tasks can be handed off` }
  }
  if (row.answeredAt !== undefined) {
    return { ok: false, code: 'already-answered', error: 'task has already been answered and cannot be handed off' }
  }
  if (!(row.direction === 'inbound' || row.peer === 'local')) {
    return { ok: false, code: 'cross-host-handoff-unsupported', error: 'only local/inbound canvas tasks support same-host handoff in P2a' }
  }
  if (!row.team.includes('/canvas/')) {
    return { ok: false, code: 'not-canvas-task', error: `task target "${row.team}" is not a canvas team` }
  }
  if (!boundedText(row.deliveredTo)) {
    return { ok: false, code: 'no-delivered-holder', error: 'task has no recorded deliveredTo holder to hand off from' }
  }
  if (!boundedText(input.from) || !boundedText(input.to)) {
    return { ok: false, code: 'invalid-delegation', error: 'handoff from and to handles must be non-empty strings within the field cap' }
  }
  if (input.toSessionId !== undefined && !boundedText(input.toSessionId)) {
    return { ok: false, code: 'invalid-delegation', error: 'handoff toSessionId exceeds the field cap' }
  }
  if (!Number.isFinite(now) || now < 0) {
    return { ok: false, code: 'invalid-delegation', error: 'invalid handoff timestamp' }
  }

  const existing = row.delegations === undefined || row.delegations.length === 0
    ? []
    : parseDelegations(row.delegations, row.deliveredTo, row.team, () => {})
  if (existing === undefined) {
    return { ok: false, code: 'invalid-delegation', error: 'existing delegation chain on this task is corrupt' }
  }

  const current = activeDelegationHolder({ ...row, delegations: existing })
  if (input.from !== current.holder || (current.sessionId !== undefined && input.fromSessionId !== undefined && input.fromSessionId !== current.sessionId)) {
    return {
      ok: false,
      code: 'not-current-holder',
      error: `only the current active holder ("${current.holder}") may hand off this task`,
    }
  }

  if (existing.length >= HANDOFF_MAX_HOPS || existing.length >= TASK_DELEGATIONS_CAP) {
    return {
      ok: false,
      code: 'handoff-hop-limit',
      error: `task handoff chain reached the maximum of ${String(Math.min(HANDOFF_MAX_HOPS, TASK_DELEGATIONS_CAP))} hops`,
    }
  }

  const visited = new Set<string>([row.deliveredTo, ...existing.map(d => d.to)])
  if (visited.has(input.to)) {
    return {
      ok: false,
      code: 'handoff-cycle',
      error: `target "${input.to}" is already in this task's handoff chain; cyclic or self handoffs are refused`,
    }
  }

  if (!canvasMembers.includes(input.to)) {
    return {
      ok: false,
      code: 'target-not-in-canvas',
      error: `target "${input.to}" is not a current member of canvas team "${row.team}"`,
    }
  }

  const delegation: TaskDelegation = Object.freeze({
    from: current.holder,
    to: input.to,
    canvas: row.team,
    ...(input.toSessionId !== undefined ? { toSessionId: input.toSessionId } : {}),
    at: now,
    proof: 'in-process',
    by: 'holder',
  })

  return {
    ok: true,
    delegation,
    delegations: Object.freeze([...existing, delegation]),
    holder: input.to,
  }
}

/** Input for an explicit cross-host canvas task handoff (P2b). */
export interface CrossHostDelegationInput {
  readonly from: string
  readonly fromSessionId?: string
  readonly to: string
  /** Verified Ed25519 public key from the receiving host's signed peer card. */
  readonly toPeerKey: string
  /** Verified host process label (`card.session`) from the receiving host's signed peer card. */
  readonly toPeerHost?: string
}

/** Wire payload attached to `/a2a/direct` (body-bound OriginClaim Sig2) during a cross-host handoff (#125 P2b). */
export interface WireHandoffPayload {
  readonly task_id: string
  readonly canvas: string
  readonly delivered_to: string
  readonly receipt_target: string
  /** Origin URL where `receipt_target` lives (must match the authenticated sender's OriginClaim origin in 2-host P2b). */
  readonly receipt_origin?: string
  readonly delegations: readonly TaskDelegation[]
}

/** Host-side facts verified by `/a2a/direct` before accepting a cross-host handoff payload. */
export interface WireHandoffValidationContext {
  readonly taskId: string
  readonly caller: string
  readonly targetTeam: string
  readonly callback: string
  readonly claimOrigin: string
  readonly ownPublicKey: string
  readonly ownHostLabel: string
  /** Returns normalized member handles for `canvas` from local canvasStore or verified sender card `canvasOrg`. */
  canvasMembersOf(canvas: string): readonly string[] | undefined
}

export type WireHandoffResult =
  | {
    readonly ok: true
    readonly handoff: WireHandoffPayload
    readonly tail: TaskDelegation
  }
  | {
    readonly ok: false
    readonly code: DelegationRefusalCode
    readonly error: string
  }

/**
 * Validate a cross-host explicit handoff from the current active holder on this host to a current
 * remote member of the same canvas team, pinning the receiving host's verified `toPeerKey` and `toPeerHost`.
 */
export function validateCrossHostDelegation(
  row: {
    readonly team: string
    readonly peer: string
    readonly direction?: 'inbound' | 'outbound'
    readonly status: 'pending' | 'dead'
    readonly deliveredTo?: string
    readonly receiverSessionId?: string
    readonly answeredAt?: number
    readonly delegations?: readonly TaskDelegation[]
  } | undefined,
  input: CrossHostDelegationInput,
  canvasMembers: readonly string[],
  now: number,
): DelegationResult {
  if (!boundedText(input.toPeerKey)) {
    return { ok: false, code: 'invalid-delegation', error: 'cross-host handoff requires a verified non-empty toPeerKey' }
  }
  if (input.toPeerHost !== undefined && !boundedText(input.toPeerHost)) {
    return { ok: false, code: 'invalid-delegation', error: 'cross-host handoff toPeerHost exceeds the field cap' }
  }
  const base = validateLocalDelegation(
    row,
    { from: input.from, ...(input.fromSessionId !== undefined ? { fromSessionId: input.fromSessionId } : {}), to: input.to },
    canvasMembers,
    now,
  )
  if (!base.ok) return base
  const existing = base.delegations.slice(0, -1)
  const delegation: TaskDelegation = Object.freeze({
    from: base.delegation.from,
    to: base.delegation.to,
    canvas: base.delegation.canvas,
    toPeerKey: input.toPeerKey,
    ...(input.toPeerHost !== undefined ? { toPeerHost: input.toPeerHost } : {}),
    at: now,
    proof: 'origin-claim',
    by: 'holder',
  })
  return {
    ok: true,
    delegation,
    delegations: Object.freeze([...existing, delegation]),
    holder: input.to,
  }
}

function normalizeOrigin(url: string): string | undefined {
  try { return new URL(url).origin } catch { return undefined }
}

/**
 * Receiver-side fail-closed validation of a body-bound `OriginClaim` cross-host `handoff` payload (#125 P2b).
 * Rejects any forged, tampered, mismatched, cyclic, over-cap, non-member, or wrong-host handoff before delivery.
 */
export function validateWireHandoff(raw: unknown, ctx: WireHandoffValidationContext): WireHandoffResult {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'invalid-delegation', error: 'wire handoff payload must be a JSON object' }
  }
  const obj = raw as Record<string, unknown>
  if (!boundedText(obj.task_id) || obj.task_id !== ctx.taskId) {
    return { ok: false, code: 'invalid-delegation', error: 'wire handoff task_id does not match request task_id' }
  }
  if (!boundedText(obj.canvas) || !obj.canvas.includes('/canvas/')) {
    return { ok: false, code: 'not-canvas-task', error: 'wire handoff canvas must be a valid canvas team address' }
  }
  if (!boundedText(obj.delivered_to) || !boundedText(obj.receipt_target)) {
    return { ok: false, code: 'invalid-delegation', error: 'wire handoff delivered_to and receipt_target are required' }
  }
  if (ctx.callback !== '' && obj.receipt_target !== ctx.callback) {
    return { ok: false, code: 'invalid-delegation', error: 'wire handoff receipt_target does not match request callback' }
  }
  let receiptOrigin: string | undefined
  if (obj.receipt_origin !== undefined) {
    if (!boundedText(obj.receipt_origin)) {
      return { ok: false, code: 'invalid-delegation', error: 'wire handoff receipt_origin is malformed' }
    }
    const parsedOrigin = normalizeOrigin(obj.receipt_origin)
    if (parsedOrigin === undefined || parsedOrigin !== ctx.claimOrigin) {
      return { ok: false, code: 'invalid-delegation', error: 'wire handoff receipt_origin does not match authenticated sender origin' }
    }
    receiptOrigin = parsedOrigin
  }
  if (Array.isArray(obj.delegations) && (obj.delegations.length > HANDOFF_MAX_HOPS || obj.delegations.length > TASK_DELEGATIONS_CAP)) {
    return {
      ok: false,
      code: 'handoff-hop-limit',
      error: `wire handoff chain exceeds the maximum of ${String(Math.min(HANDOFF_MAX_HOPS, TASK_DELEGATIONS_CAP))} hops`,
    }
  }
  const parsedChain = parseDelegations(obj.delegations, obj.delivered_to, obj.canvas, () => {})
  if (parsedChain === undefined || parsedChain.length === 0) {
    return { ok: false, code: 'invalid-delegation', error: 'wire handoff delegation chain is invalid, broken, cyclic, or empty' }
  }
  const tail = parsedChain[parsedChain.length - 1]!
  if (tail.from !== ctx.caller) {
    return { ok: false, code: 'not-current-holder', error: `wire handoff tail.from ("${tail.from}") does not match authenticated caller ("${ctx.caller}")` }
  }
  if (tail.to !== ctx.targetTeam) {
    return { ok: false, code: 'invalid-delegation', error: `wire handoff tail.to ("${tail.to}") does not match delivery target ("${ctx.targetTeam}")` }
  }
  if (tail.proof !== 'origin-claim') {
    return { ok: false, code: 'invalid-delegation', error: 'wire handoff tail must carry proof="origin-claim"' }
  }
  if (tail.toPeerKey !== ctx.ownPublicKey) {
    return { ok: false, code: 'invalid-delegation', error: 'wire handoff tail.toPeerKey is not bound to this host' }
  }
  if (tail.toPeerHost !== undefined && tail.toPeerHost !== ctx.ownHostLabel) {
    return { ok: false, code: 'invalid-delegation', error: 'wire handoff tail.toPeerHost does not match this host' }
  }
  const members = ctx.canvasMembersOf(obj.canvas)
  if (members === undefined || !members.includes(tail.from) || !members.includes(tail.to)) {
    return { ok: false, code: 'target-not-in-canvas', error: `wire handoff members ("${tail.from}" -> "${tail.to}") are not verified in canvas "${obj.canvas}"` }
  }
  const handoff: WireHandoffPayload = Object.freeze({
    task_id: obj.task_id,
    canvas: obj.canvas,
    delivered_to: obj.delivered_to,
    receipt_target: obj.receipt_target,
    ...(receiptOrigin !== undefined ? { receipt_origin: receiptOrigin } : {}),
    delegations: parsedChain,
  })
  return { ok: true, handoff, tail }
}
