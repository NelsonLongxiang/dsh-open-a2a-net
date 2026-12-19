/**
 * #903 S2: owner-delegate requests, follow-up answers, and thread reads for a node's team builder sessions.
 *
 * Pure of HTTP and DSH runtime internals: stores request threads atomically on disk, builds the host-marked
 * `owner-delegate` message delivered into the builder session (never counting as owner consent under TB4/D10),
 * and reads the builder's replies and drafted blueprints back for synchronous inspection.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/builder-requests
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { MessageId, type UserMessage } from '@deepseek-ai/dsh-llm'
import { NEUTRAL_SOURCES } from '../../node-self.ts'
import type { IndexedEvents } from '../../session-events.ts'
import { blueprintDiff, type DiffContext, type DiffTeamState } from './builder-tools.ts'
import type { StaffingEntry } from './staffing.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /**
     * #903 S2: a request or answer delivered to a team builder session on behalf of the owner's delegate (or browser
     * owner via the builder route). Host-set only; never counts as the owner's own typed consent under TB4/D10.
     */
    'owner-delegate': {
      kind: 'owner-delegate'
      delegateId?: string
      delegateName: string
      requestId: string
      scene: string
      plan?: string
      turn: 'request' | 'answer'
    }
  }
}

export const BUILDER_SCENE_MAX = 200
export const BUILDER_TEXT_MAX = 8000
export const BUILDER_THREADS_MAX = 200
export const BUILDER_REVIEWS_MAX = 400
export const BUILDER_BLUEPRINT_BINDINGS_MAX = 800
export const BUILDER_REVIEW_NOTES_MAX = 2000
export const BUILDER_WITHDRAW_REASON_MAX = 500
/** #903 B3: default blueprint validity window (72 hours). */
export const BLUEPRINT_REVIEW_TTL_MS = 72 * 3600 * 1000
const PLAN_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/
const SHA256_RE = /^[a-f0-9]{64}$/
const BLUEPRINT_ID_RE = /\bbp-[0-9a-f]{4,16}\b/g

export type BlueprintReviewVerdict = 'pass' | 'changes' | 'reject'

export interface BlueprintReviewRecord {
  readonly blueprint: string
  readonly sha256: string
  readonly verdict: BlueprintReviewVerdict
  readonly notes: string
  readonly reviewer: BuilderRequester
  readonly at: string
}

export interface BlueprintValidity {
  readonly valid: boolean
  readonly expired: boolean
  readonly staleRules: readonly string[]
  readonly reasons: readonly string[]
}

export interface BuilderBlueprintView {
  readonly id: string
  readonly state: string
  readonly source: string
  readonly summary: string
  readonly sha256: string
  readonly at: string
  readonly expiresAt: string | null
  readonly ops: StaffingEntry['ops']
  readonly diff: readonly string[]
  readonly by: StaffingEntry['by']
  readonly review: BlueprintReviewRecord | null
  readonly reviewStale: boolean
  readonly validity: BlueprintValidity
  readonly threadId: string | null
  readonly plan: string | null
  readonly reason?: string
}

export interface BuilderRequester {
  readonly id: string | null
  readonly name: string
}

export interface BuilderRequestMessage {
  readonly id: string
  readonly at: string
  readonly kind: 'request' | 'answer'
  readonly text: string
  readonly by: BuilderRequester
}

export interface BuilderRequestThread {
  readonly id: string
  readonly builder: string
  readonly scene: string
  readonly plan?: string
  readonly requester: BuilderRequester
  readonly createdAt: string
  readonly updatedAt: string
  readonly messages: readonly BuilderRequestMessage[]
}

export interface BuilderThreadReply {
  readonly afterMessageId: string
  readonly at: string | null
  readonly text: string
}

export interface BuilderThreadBlueprint {
  readonly id: string
  readonly state: string
  readonly summary: string
  readonly at: string
  readonly opsCount: number
}

export interface BuilderThreadView {
  readonly id: string
  readonly builder: string
  readonly scene: string
  readonly plan?: string
  readonly requester: BuilderRequester
  readonly createdAt: string
  readonly updatedAt: string
  readonly status: 'running' | 'idle' | 'offline'
  readonly messages: readonly BuilderRequestMessage[]
  readonly replies: readonly BuilderThreadReply[]
  readonly blueprints: readonly BuilderThreadBlueprint[]
}

type StoredStaffingLike = {
  readonly id: string
  readonly state: string
  readonly summary?: string
  readonly at: string
  readonly ops?: readonly unknown[]
  readonly by?: { readonly session?: string }
}

const cleanHeader = (text: string): string => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\[\]]/gu, ' ').replace(/\s+/g, ' ').trim()

export function validateBuilderRequestInput(raw: {
  readonly builder?: unknown
  readonly scene?: unknown
  readonly text?: unknown
  readonly plan?: unknown
}): { ok: true; builder: string; scene: string; text: string; plan?: string } | { ok: false; code: string; error: string } {
  const builder = typeof raw.builder === 'string' ? raw.builder.trim() : ''
  if (builder === '') return { ok: false, code: 'builder', error: 'builder session id is required' }
  const scene = typeof raw.scene === 'string' ? raw.scene.trim() : ''
  if (scene === '' || [...scene].length > BUILDER_SCENE_MAX) return { ok: false, code: 'scene', error: `scene is required (1..${String(BUILDER_SCENE_MAX)} characters)` }
  const text = typeof raw.text === 'string' ? raw.text.trim() : ''
  if (text === '' || [...text].length > BUILDER_TEXT_MAX) return { ok: false, code: 'text', error: `text is required (1..${String(BUILDER_TEXT_MAX)} characters)` }
  if (raw.plan !== undefined && raw.plan !== null && raw.plan !== '') {
    if (typeof raw.plan !== 'string' || !PLAN_ID_RE.test(raw.plan.trim())) {
      return { ok: false, code: 'plan', error: 'plan must match /^[A-Za-z0-9._:-]{1,64}$/' }
    }
    return { ok: true, builder, scene, text, plan: raw.plan.trim() }
  }
  return { ok: true, builder, scene, text }
}

export function validateBuilderAnswerInput(raw: {
  readonly id?: unknown
  readonly text?: unknown
}): { ok: true; id: string; text: string } | { ok: false; code: string; error: string } {
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  if (id === '') return { ok: false, code: 'id', error: 'thread id is required' }
  const text = typeof raw.text === 'string' ? raw.text.trim() : ''
  if (text === '' || [...text].length > BUILDER_TEXT_MAX) return { ok: false, code: 'text', error: `text is required (1..${String(BUILDER_TEXT_MAX)} characters)` }
  return { ok: true, id, text }
}

export function validateBlueprintReviewInput(raw: {
  readonly blueprint?: unknown
  readonly sha256?: unknown
  readonly verdict?: unknown
  readonly notes?: unknown
}): { ok: true; blueprint: string; sha256: string; verdict: BlueprintReviewVerdict; notes: string } | { ok: false; code: string; error: string } {
  const blueprint = typeof raw.blueprint === 'string' ? raw.blueprint.trim() : ''
  if (blueprint === '') return { ok: false, code: 'blueprint', error: 'blueprint id is required' }
  const sha256 = typeof raw.sha256 === 'string' ? raw.sha256.trim().toLowerCase() : ''
  if (!SHA256_RE.test(sha256)) return { ok: false, code: 'sha256', error: 'sha256 must be a 64-character lowercase hex digest' }
  const verdict = raw.verdict
  if (verdict !== 'pass' && verdict !== 'changes' && verdict !== 'reject') {
    return { ok: false, code: 'verdict', error: 'verdict must be pass, changes, or reject' }
  }
  const notes = raw.notes === undefined || raw.notes === null ? '' : typeof raw.notes === 'string' ? raw.notes.trim() : null
  if (notes === null || [...notes].length > BUILDER_REVIEW_NOTES_MAX) {
    return { ok: false, code: 'notes', error: `notes must be a string up to ${String(BUILDER_REVIEW_NOTES_MAX)} characters` }
  }
  return { ok: true, blueprint, sha256, verdict, notes }
}

export function validateBlueprintWithdrawInput(raw: {
  readonly blueprint?: unknown
  readonly reason?: unknown
}): { ok: true; blueprint: string; reason?: string } | { ok: false; code: string; error: string } {
  const blueprint = typeof raw.blueprint === 'string' ? raw.blueprint.trim() : ''
  if (blueprint === '') return { ok: false, code: 'blueprint', error: 'blueprint id is required' }
  if (raw.reason === undefined || raw.reason === null || raw.reason === '') return { ok: true, blueprint }
  if (typeof raw.reason !== 'string' || [...raw.reason.trim()].length > BUILDER_WITHDRAW_REASON_MAX) {
    return { ok: false, code: 'reason', error: `reason must be a string up to ${String(BUILDER_WITHDRAW_REASON_MAX)} characters` }
  }
  return { ok: true, blueprint, reason: raw.reason.trim() }
}

/**
 * Evaluate `#903 B3` invalidation rules for a blueprint: 72-hour expiry window and rule-set revision drift.
 */
export function evaluateBlueprintValidity(
  entry: Pick<StaffingEntry, 'at' | 'bases'>,
  ruleRevision: (teamId: string, scope: string) => number | undefined,
  nowMs: number,
  ttlMs: number = BLUEPRINT_REVIEW_TTL_MS,
): BlueprintValidity {
  const reasons: string[] = []
  const atMs = Date.parse(entry.at)
  const expired = Number.isFinite(atMs) && nowMs - atMs > ttlMs
  if (expired) reasons.push(`blueprint expired after ${String(Math.round(ttlMs / 3600000))}h`)
  const staleRules: string[] = []
  for (const [key, base] of Object.entries(entry.bases ?? {})) {
    const sep = key.indexOf('|')
    if (sep <= 0) continue
    const teamId = key.slice(0, sep)
    const scope = key.slice(sep + 1)
    const current = ruleRevision(teamId, scope)
    if (current !== undefined && current !== base) {
      const label = `${teamId}|${scope} (r${String(base)} -> r${String(current)})`
      staleRules.push(label)
      reasons.push(`rule set changed: ${label}`)
    }
  }
  return { valid: !expired && staleRules.length === 0, expired, staleRules, reasons }
}

/** Build the read-only `#903 B1/B3` blueprint view with diff, hash, review binding, and validity status. */
export function buildBlueprintView(
  entry: StaffingEntry,
  deps: {
    readonly teamRules: (team: string) => DiffTeamState | undefined
    readonly diffContext?: DiffContext
    readonly ruleRevision: (teamId: string, scope: string) => number | undefined
    readonly review: BlueprintReviewRecord | undefined
    readonly thread: BuilderRequestThread | undefined
    readonly nowMs: number
  },
): BuilderBlueprintView {
  const atMs = Date.parse(entry.at)
  const expiresAt = Number.isFinite(atMs) ? new Date(atMs + BLUEPRINT_REVIEW_TTL_MS).toISOString() : null
  const review = deps.review ?? null
  const reviewStale = review !== null && review.sha256 !== entry.hash
  const validity = evaluateBlueprintValidity(entry, deps.ruleRevision, deps.nowMs)
  return {
    id: entry.id,
    state: entry.state,
    source: entry.source,
    summary: typeof entry.summary === 'string' ? entry.summary : '',
    sha256: entry.hash,
    at: entry.at,
    expiresAt,
    ops: entry.ops,
    diff: blueprintDiff(entry.ops, deps.teamRules, entry.targetHost !== undefined ? { ...deps.diffContext, targetHost: entry.targetHost } : deps.diffContext),
    by: entry.by,
    review,
    reviewStale,
    validity,
    threadId: deps.thread?.id ?? null,
    plan: deps.thread?.plan ?? null,
    ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
  }
}

/**
 * Construct the host-marked `UserMessage` delivered into a builder session for a request or follow-up answer (#903 B2).
 * `source.kind` is always `'owner-delegate'` (never `'user'`), so TB4's `personMessageFrom()` refuses consent.
 */
export function buildBuilderDelegateMessage(thread: BuilderRequestThread, entry: BuilderRequestMessage): UserMessage {
  const who = cleanHeader(entry.by.name) || 'owner-delegate'
  const scene = cleanHeader(thread.scene)
  const header = entry.kind === 'request'
    ? `[属主代理需求 · ${who} · ${thread.id} · 场景：${scene}${thread.plan !== undefined ? ` · 计划：${thread.plan}` : ''}]`
    : `[属主代理回复 · ${who} · ${thread.id}]`
  return {
    id: MessageId(entry.id),
    role: 'user',
    content: [{ type: 'text', text: `${header}\n${entry.text}` }],
    source: {
      kind: 'owner-delegate',
      delegateName: entry.by.name,
      ...(entry.by.id !== null ? { delegateId: entry.by.id } : {}),
      requestId: thread.id,
      scene: thread.scene,
      ...(thread.plan !== undefined ? { plan: thread.plan } : {}),
      turn: entry.kind,
    },
  }
}

type TextBlock = { readonly type?: unknown; readonly text?: unknown }
const extractText = (blocks: unknown): string => {
  if (!Array.isArray(blocks)) return ''
  return (blocks as TextBlock[])
    .filter(b => b?.type === 'text' && typeof b.text === 'string')
    .map(b => b.text as string)
    .join('\n')
    .trim()
}

/**
 * Assemble a thread's synchronous read view from its stored turns, the builder session's event log, and the staffing ledger.
 * Only assistant turns immediately following a message belonging to this thread are included; unrelated turns are ignored.
 */
export function buildThreadView(
  thread: BuilderRequestThread,
  events: IndexedEvents,
  staffing: readonly StoredStaffingLike[],
  status: 'running' | 'idle' | 'offline',
): BuilderThreadView {
  const threadMessageIds = new Set(thread.messages.map(m => m.id))
  const replies: BuilderThreadReply[] = []
  const mentionedBlueprints = new Set<string>()
  let activeMessageId: string | undefined

  for (const raw of events) {
    const ev = raw as {
      type?: unknown
      time?: unknown
      data?: {
        id?: unknown
        source?: { kind?: unknown; requestId?: unknown }
        message?: { content?: unknown }
        content?: unknown
      }
    } | undefined
    if (ev?.type === 'user/message') {
      const id = typeof ev.data?.id === 'string' ? ev.data.id : undefined
      const src = ev.data?.source
      if ((id !== undefined && threadMessageIds.has(id)) || (src?.kind === 'owner-delegate' && src.requestId === thread.id)) {
        activeMessageId = id ?? thread.messages[0]?.id
      } else {
        activeMessageId = undefined
      }
      continue
    }
    if (activeMessageId !== undefined && ev?.type === 'assistant/message') {
      const text = extractText(ev.data?.message?.content ?? ev.data?.content)
      if (text !== '') {
        replies.push({
          afterMessageId: activeMessageId,
          at: typeof ev.time === 'number' && Number.isFinite(ev.time) ? new Date(ev.time).toISOString() : null,
          text,
        })
        for (const match of text.matchAll(BLUEPRINT_ID_RE)) mentionedBlueprints.add(match[0])
      }
    }
  }

  const createdMs = Date.parse(thread.createdAt)
  const blueprints: BuilderThreadBlueprint[] = staffing
    .filter(entry =>
      entry.by?.session === thread.builder
      && (mentionedBlueprints.has(entry.id) || (Number.isFinite(createdMs) && Date.parse(entry.at) >= createdMs)))
    .map(entry => ({
      id: entry.id,
      state: entry.state,
      summary: typeof entry.summary === 'string' ? entry.summary : '',
      at: entry.at,
      opsCount: Array.isArray(entry.ops) ? entry.ops.length : 0,
    }))

  return {
    id: thread.id,
    builder: thread.builder,
    scene: thread.scene,
    ...(thread.plan !== undefined ? { plan: thread.plan } : {}),
    requester: thread.requester,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    status,
    messages: thread.messages,
    replies,
    blueprints,
  }
}

/**
 * Host-set request thread id of the builder turn currently being answered, if and only if the latest non-neutral
 * `user/message` event in the builder session carries `source.kind === 'owner-delegate'`. A subsequent human turn,
 * schedule turn, or missing source returns `undefined` so owner-prompted blueprints are never attributed to a prior
 * delegate request thread.
 */
export function delegateRequestIdFrom(events: IndexedEvents): string | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events.at(i) as { type?: unknown; data?: { source?: { kind?: unknown; requestId?: unknown } } } | undefined
    if (e?.type !== 'user/message') continue
    const kind = e.data?.source?.kind
    if (typeof kind === 'string' && NEUTRAL_SOURCES.has(kind)) continue
    if (kind !== 'owner-delegate') return undefined
    const requestId = e.data?.source?.requestId
    return typeof requestId === 'string' && requestId !== '' ? requestId : undefined
  }
  return undefined
}

/** Persistent store for `#903 S2 + S3` builder request threads, immutable blueprint bindings, and hash-bound reviews. */
export class BuilderRequestStore {
  private readonly threads = new Map<string, BuilderRequestThread>()
  private readonly reviews = new Map<string, BlueprintReviewRecord>()
  private readonly blueprintThreads = new Map<string, string>()

  constructor(private readonly path: string, private readonly now: () => Date = () => new Date()) {
    this.load()
  }

  private load(): void {
    if (this.path === '' || !existsSync(this.path)) return
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as { threads?: unknown; reviews?: unknown; blueprintThreads?: unknown }
      if (Array.isArray(parsed?.threads)) {
        for (const item of parsed.threads) {
          const row = item as Partial<BuilderRequestThread> | null
          if (typeof row?.id === 'string' && typeof row.builder === 'string' && typeof row.scene === 'string' && Array.isArray(row.messages)) {
            this.threads.set(row.id, row as BuilderRequestThread)
          }
        }
      }
      if (Array.isArray(parsed?.reviews)) {
        for (const item of parsed.reviews) {
          const row = item as Partial<BlueprintReviewRecord> | null
          if (
            typeof row?.blueprint === 'string'
            && typeof row.sha256 === 'string' && SHA256_RE.test(row.sha256)
            && (row.verdict === 'pass' || row.verdict === 'changes' || row.verdict === 'reject')
            && typeof row.at === 'string'
            && row.reviewer !== undefined && typeof row.reviewer.name === 'string'
          ) {
            this.reviews.set(row.blueprint, {
              blueprint: row.blueprint,
              sha256: row.sha256,
              verdict: row.verdict,
              notes: typeof row.notes === 'string' ? row.notes : '',
              reviewer: row.reviewer,
              at: row.at,
            })
          }
        }
      }
      if (parsed?.blueprintThreads !== null && typeof parsed?.blueprintThreads === 'object' && !Array.isArray(parsed.blueprintThreads)) {
        for (const [blueprintId, threadId] of Object.entries(parsed.blueprintThreads as Record<string, unknown>)) {
          if (blueprintId !== '' && typeof threadId === 'string' && threadId !== '') {
            this.blueprintThreads.set(blueprintId, threadId)
          }
        }
      }
    } catch { /* unreadable store starts empty; next valid write repairs */ }
  }

  private persist(): void {
    if (this.path === '') return
    mkdirSync(dirname(this.path), { recursive: true })
    const all = [...this.threads.values()].slice(-BUILDER_THREADS_MAX)
    const reviews = [...this.reviews.values()].slice(-BUILDER_REVIEWS_MAX)
    const blueprintThreads = Object.fromEntries([...this.blueprintThreads.entries()].slice(-BUILDER_BLUEPRINT_BINDINGS_MAX))
    const tmp = `${this.path}.tmp-${randomUUID()}`
    try {
      writeFileSync(tmp, `${JSON.stringify({ v: 1, threads: all, reviews, blueprintThreads }, null, 2)}\n`, { mode: 0o600, flag: 'wx', flush: true })
      renameSync(tmp, this.path)
    } catch (error) {
      try { rmSync(tmp, { force: true }) } catch { /* preserve original error */ }
      throw error
    }
  }

  get(id: string): BuilderRequestThread | undefined { return this.threads.get(id) }

  list(): BuilderRequestThread[] { return [...this.threads.values()].reverse() }

  reviewOf(blueprintId: string): BlueprintReviewRecord | undefined { return this.reviews.get(blueprintId) }

  recordReview(input: {
    readonly blueprint: string
    readonly sha256: string
    readonly verdict: BlueprintReviewVerdict
    readonly notes: string
    readonly reviewer: BuilderRequester
  }): BlueprintReviewRecord {
    const record: BlueprintReviewRecord = {
      blueprint: input.blueprint,
      sha256: input.sha256,
      verdict: input.verdict,
      notes: input.notes,
      reviewer: input.reviewer,
      at: this.now().toISOString(),
    }
    this.reviews.delete(record.blueprint)
    this.reviews.set(record.blueprint, record)
    while (this.reviews.size > BUILDER_REVIEWS_MAX) {
      const oldest = this.reviews.keys().next().value
      if (oldest === undefined) break
      this.reviews.delete(oldest)
    }
    this.persist()
    return record
  }

  /**
   * Record an exact, durable, write-once binding from a proposed blueprint id to the originating request thread id.
   * Refuses unknown threads, cross-builder mismatches, and attempts to overwrite an existing binding.
   */
  bindBlueprint(blueprintId: string, threadId: string, builderSession?: string): boolean {
    if (blueprintId === '' || threadId === '') return false
    const thread = this.threads.get(threadId)
    if (thread === undefined) return false
    if (builderSession !== undefined && thread.builder !== builderSession) return false
    const existing = this.blueprintThreads.get(blueprintId)
    if (existing !== undefined) return existing === threadId
    this.blueprintThreads.set(blueprintId, threadId)
    while (this.blueprintThreads.size > BUILDER_BLUEPRINT_BINDINGS_MAX) {
      const oldest = this.blueprintThreads.keys().next().value
      if (oldest === undefined) break
      this.blueprintThreads.delete(oldest)
    }
    this.persist()
    return true
  }

  /** Look up the exact, immutable request thread bound to a blueprint id. Never guesses from session or timestamps. */
  boundThreadForBlueprint(blueprintId: string, builderSession?: string): BuilderRequestThread | undefined {
    const threadId = this.blueprintThreads.get(blueprintId)
    if (threadId === undefined) return undefined
    const thread = this.threads.get(threadId)
    if (thread === undefined) return undefined
    if (builderSession !== undefined && thread.builder !== builderSession) return undefined
    return thread
  }

  /** Prepare a new thread and initial message without persisting yet (commit after delivery succeeds). */
  prepareRequest(input: {
    readonly builder: string
    readonly scene: string
    readonly text: string
    readonly plan?: string
    readonly requester: BuilderRequester
  }): { thread: BuilderRequestThread; entry: BuilderRequestMessage } {
    const at = this.now().toISOString()
    const id = `br-${randomBytes(4).toString('hex')}`
    const entry: BuilderRequestMessage = {
      id: `a2a-builder-req-${randomUUID()}`,
      at,
      kind: 'request',
      text: input.text,
      by: input.requester,
    }
    const thread: BuilderRequestThread = {
      id,
      builder: input.builder,
      scene: input.scene,
      ...(input.plan !== undefined ? { plan: input.plan } : {}),
      requester: input.requester,
      createdAt: at,
      updatedAt: at,
      messages: [entry],
    }
    return { thread, entry }
  }

  commitRequest(thread: BuilderRequestThread): void {
    this.threads.set(thread.id, thread)
    while (this.threads.size > BUILDER_THREADS_MAX) {
      const oldest = this.threads.keys().next().value
      if (oldest === undefined) break
      this.threads.delete(oldest)
    }
    this.persist()
  }

  /** Prepare an answer turn for an existing thread without persisting yet. */
  prepareAnswer(id: string, input: { readonly text: string; readonly requester: BuilderRequester }): { thread: BuilderRequestThread; entry: BuilderRequestMessage } | undefined {
    const existing = this.threads.get(id)
    if (existing === undefined) return undefined
    const at = this.now().toISOString()
    const entry: BuilderRequestMessage = {
      id: `a2a-builder-ans-${randomUUID()}`,
      at,
      kind: 'answer',
      text: input.text,
      by: input.requester,
    }
    const thread: BuilderRequestThread = {
      ...existing,
      updatedAt: at,
      messages: [...existing.messages, entry],
    }
    return { thread, entry }
  }

  commitAnswer(thread: BuilderRequestThread): void {
    this.threads.set(thread.id, thread)
    this.persist()
  }
}
