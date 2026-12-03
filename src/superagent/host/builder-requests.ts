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
const PLAN_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/
const BLUEPRINT_ID_RE = /\bbp-[0-9a-f]{4,16}\b/g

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
  events: readonly unknown[],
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

/** Persistent store for `#903 S2` builder request threads. */
export class BuilderRequestStore {
  private readonly threads = new Map<string, BuilderRequestThread>()

  constructor(private readonly path: string, private readonly now: () => Date = () => new Date()) {
    this.load()
  }

  private load(): void {
    if (this.path === '' || !existsSync(this.path)) return
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as { threads?: unknown }
      if (!Array.isArray(parsed?.threads)) return
      for (const item of parsed.threads) {
        const row = item as Partial<BuilderRequestThread> | null
        if (typeof row?.id === 'string' && typeof row.builder === 'string' && typeof row.scene === 'string' && Array.isArray(row.messages)) {
          this.threads.set(row.id, row as BuilderRequestThread)
        }
      }
    } catch { /* unreadable store starts empty; next valid write repairs */ }
  }

  private persist(): void {
    if (this.path === '') return
    mkdirSync(dirname(this.path), { recursive: true })
    const all = [...this.threads.values()].slice(-BUILDER_THREADS_MAX)
    const tmp = `${this.path}.tmp-${randomUUID()}`
    try {
      writeFileSync(tmp, `${JSON.stringify({ v: 1, threads: all }, null, 2)}\n`, { mode: 0o600, flag: 'wx', flush: true })
      renameSync(tmp, this.path)
    } catch (error) {
      try { rmSync(tmp, { force: true }) } catch { /* preserve original error */ }
      throw error
    }
  }

  get(id: string): BuilderRequestThread | undefined { return this.threads.get(id) }

  list(): BuilderRequestThread[] { return [...this.threads.values()].reverse() }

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
