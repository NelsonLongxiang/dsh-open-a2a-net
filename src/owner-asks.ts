/**
 * What the sessions this host has loaded ask of a person and nobody has answered yet. DSH puts every question of a session, every plan to look through and
 * every request for leave to whoever has its page open, by two events of its own, and the turn stands still until somebody answers or stops it.
 *
 * It is the owner's business: kept in memory only, and told on the owner's list alone, to whoever may read a session.
 * @module @nelsonlongxiang/dsh-open-a2a-net/owner-asks
 */
import { randomUUID } from 'node:crypto'
import type { AskedQuestion, OwnerMatter } from './machine-reports.ts'
import { sessionEventsView, type SessionEventSource } from './session-events.ts'

/** What DSH says with either event, as far as it is read here. */
export interface Asking {
  readonly agent?: { readonly id?: unknown; readonly session?: SessionEventSource }
  signal?: AbortSignal
  /** Questions, or a plan to look through, with the tool call they came by when DSH names it. */
  readonly questions?: ReadonlyArray<{
    readonly id?: unknown; readonly question?: unknown; readonly header?: unknown; readonly detail?: unknown
    readonly options?: ReadonlyArray<{ readonly label?: unknown; readonly description?: unknown }>
    readonly multiSelect?: unknown; readonly cut?: unknown; readonly intent?: { readonly kind?: unknown; readonly callId?: unknown }
  }>
  readonly wait?: { readonly callId?: unknown }
  /** Leave for a tool: which, by which call, and what for. */
  readonly toolName?: unknown
  readonly callId?: unknown
  readonly reason?: unknown
}
export interface Answered { readonly id: string; readonly selected: readonly string[]; readonly custom?: string }
export type PtcLimits = { readonly defaultMs: number; readonly maxMs: number }

const caps = { question: 2000, header: 200, detail: 8000, description: 500 } as const
const trim = (text: string, max: number) => { const chars = [...text]; return chars.length > max ? { text: chars.slice(0, max).join(''), cut: true } : { text, cut: false } }
const pos = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0
const obj = (v: unknown): Readonly<Record<string, unknown>> => v !== null && typeof v === 'object' ? v as Record<string, unknown> : {}

/** Format question texts onto one line of at most 500 Unicode code points. */
export function questionLine(questions: ReadonlyArray<{ readonly question?: unknown }>): string {
  const what = questions.map(asked => asked?.question).filter((part): part is string => typeof part === 'string' && part !== '').join(' / ')
  return [...what.replace(/\s+/g, ' ').trim()].slice(0, 500).join('')
}

/** Rebuild answerable questions field-by-field with per-field caps (option labels are never cut). */
export function questionsFrom(raw: Asking['questions']): readonly AskedQuestion[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const seen = new Set<string>(), out: AskedQuestion[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || item.intent?.kind === 'approval') return undefined
    if (typeof item.id !== 'string' || item.id === '' || seen.has(item.id) || typeof item.question !== 'string' || item.question === '') return undefined
    seen.add(item.id)
    const q = trim(item.question, caps.question), h = typeof item.header === 'string' ? trim(item.header, caps.header) : undefined, d = typeof item.detail === 'string' ? trim(item.detail, caps.detail) : undefined
    let wasCut = item.cut === true || q.cut || h?.cut === true || d?.cut === true, options: Array<{ readonly label: string; readonly description?: string }> | undefined
    if (Array.isArray(item.options)) {
      options = []
      for (const opt of item.options) {
        if (opt === null || typeof opt !== 'object' || typeof opt.label !== 'string' || opt.label === '') return undefined
        const desc = typeof opt.description === 'string' ? trim(opt.description, caps.description) : undefined
        if (desc?.cut === true) wasCut = true
        options.push({ label: opt.label, ...(desc !== undefined ? { description: desc.text } : {}) })
      }
    }
    out.push({ id: item.id, question: q.text, ...(h ? { header: h.text } : {}), ...(d ? { detail: d.text } : {}), ...(options ? { options } : {}), ...(typeof item.multiSelect === 'boolean' ? { multiSelect: item.multiSelect } : {}), ...(wasCut ? { cut: true } : {}) })
  }
  return out
}

/** Deadline of an `ask_user_question` inside `run_code`: `tool/call.time + min(timeoutMs ?? defaultMs, maxMs)`. */
export function runCodeUntil(session: SessionEventSource | undefined, limits: PtcLimits | undefined): number | undefined {
  if (session === undefined || limits === undefined || !pos(limits.defaultMs) || !pos(limits.maxMs)) return undefined
  const events = sessionEventsView<Readonly<Record<string, unknown>>>(session)
  let rootCallId: string | undefined
  for (let i = events.length - 1; i >= 0; i--) {
    const event = obj(events.at(i)), data = obj(event.data)
    if (event.type === 'tool/ptc-dispatch-start' && rootCallId === undefined) { if (typeof data.rootCallId === 'string') rootCallId = data.rootCallId; else return undefined }
    else if (event.type === 'tool/call') {
      if (rootCallId === undefined) return undefined
      if (data.callId !== rootCallId) continue
      if (typeof event.time !== 'number' || !Number.isSafeInteger(event.time) || typeof data.arguments !== 'string') return undefined
      const raw = (JSON.parse(data.arguments) as { readonly timeoutMs?: unknown }).timeoutMs
      return raw === undefined || pos(raw) ? Math.round(event.time + Math.min(raw ?? limits.defaultMs, limits.maxMs)) : undefined
    }
  }
  return undefined
}

/** On one line, and no longer than what another machine may tell of its sessions; answerable questions also carry a `key`, `questions` and, inside `run_code`, `until`. */
function matterOf(asking: Asking, limits: () => PtcLimits | undefined): OwnerMatter {
  const { questions, wait, toolName, callId, reason } = asking
  const what = Array.isArray(questions) ? questionLine(questions) : [...[toolName, reason].filter(part => typeof part === 'string' && part !== '').join(': ').replace(/\s+/g, ' ').trim()].slice(0, 500).join('')
  const call = callId ?? wait?.callId ?? questions?.[0]?.intent?.callId, base: OwnerMatter = { what, since: Date.now(), ...(typeof call === 'string' ? { call } : {}) }
  if (typeof asking.agent?.id !== 'string' || asking.agent.id === '') return base
  try {
    const built = questionsFrom(questions)
    if (built === undefined) return base
    const until = runCodeUntil(asking.agent.session, limits())
    return { ...base, key: randomUUID(), questions: built, ...(until !== undefined ? { until } : {}) }
  } catch { return base }
}

interface Open { readonly id: unknown; readonly matter: OwnerMatter; take?(answers: readonly Answered[]): void }
export class OwnerAsks {
  private readonly open = new Set<Open>()
  constructor(private readonly limits: () => PtcLimits | undefined = () => undefined) {}
  /** What a session asks now, in the order it asked. */
  of(id: string): readonly OwnerMatter[] { return [...this.open].flatMap(asked => asked.id === id ? [asked.matter] : []) }
  /** Answers what waits under this key. False: it no longer does. */
  answer(id: string, key: string, answers: readonly Answered[]): boolean {
    const asked = [...this.open].find(one => one.id === id && one.matter.key === key)
    asked?.take?.(answers)
    return asked !== undefined
  }
  /** Stands before all who may answer: what is asked is kept until one of them or {@link answer} has answered it, or it is taken back. */
  async during<T>(asking: Asking, answer: () => Promise<T>): Promise<T> {
    const asked: Open = { id: asking.agent?.id, matter: matterOf(asking, this.limits) }, over = (): void => { this.open.delete(asked) }, theirs = asking.signal
    this.open.add(asked)
    theirs?.addEventListener('abort', over)
    try {
      if (asked.matter.key === undefined) return await answer()
      // Everyone who may answer after us gets this object: when it is answered here, the question is taken back from them, and the card on DSH's page closes.
      const ours = new AbortController()
      asking.signal = theirs === undefined ? ours.signal : AbortSignal.any([theirs, ours.signal])
      const here = new Promise<T>(resolve => { asked.take = answers => { over(); resolve({ answers } as T); ours.abort(Object.assign(new Error('ask_user_question was answered outside this page'), { name: 'UserQuestionError', code: 'ASK_ABORTED' })) } })
      const there = answer()
      there.catch(() => { /* It ends with an error when it was answered here. */ })
      return await Promise.race([here, there])
    } finally { over(); theirs?.removeEventListener('abort', over) }
  }
}
