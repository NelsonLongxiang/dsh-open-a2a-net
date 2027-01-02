/**
 * Unified request/response shapes and ordered, deduplicated executor for A2A-NET managed ACP sessions (local or remote).
 * @module @nelsonlongxiang/dsh-open-a2a-net/harness-sessions
 */
import { posix, win32 } from 'node:path'
import { AcpRefusal, type AcpSession, type AcpSessions, type AsksSince } from './acp-sessions.ts'
import { letIn, REPORTED_ID_SHAPE, type LetIn } from './machine-reports.ts'
import type { BrowserMark } from './machine-say.ts'
import type { Answered } from './owner-asks.ts'
import { agentIn, OWNER_REQUEST_ID, readSpeaker, type OnBehalfOf, type Speaker } from './superagent/host/owner-delegate-scope.ts'
import { cleanSessionName } from './session-name.ts'
import { readModelNow, readModels, type ModelNow, type ModelRow } from './user-session-model.ts'

/**
 * What can be asked of a session that A2A-NET opened itself (`open`, `stop`, `answer` with an `option`), and of one in a window or of another program there
 * (`stop`, `answer` with `answers` to what it asks its user); speaking goes through `sayInWindow` / `sayer`.
 */
export type HarnessDoes =
  | { readonly do: 'open'; readonly harness: string; readonly session?: string; readonly folder?: string; readonly asksFirst: boolean; readonly by?: string; readonly name?: string; readonly model?: string; readonly effort?: string }
  | { readonly do: 'stop'; readonly session: string }
  /** Whether the owner is asked before each step of a session that A2A-NET opened, from now on. */
  | { readonly do: 'asks'; readonly session: string; readonly asksFirst: boolean; readonly speaker: Speaker }
  | { readonly do: 'answer'; readonly session: string; readonly key: string; readonly option: string; readonly answers?: undefined }
  | { readonly do: 'answer'; readonly session: string; readonly key: string; readonly answers: readonly Answered[] }
  | { readonly do: 'rename'; readonly session: string; readonly name: string; readonly speaker: Speaker }
  | { readonly do: 'recall'; readonly session: string; readonly said: string; readonly speaker: Speaker; readonly by?: string }
  /** What it can run on, and what it runs on now. */
  | { readonly do: 'models'; readonly session: string }
  | { readonly do: 'model'; readonly session: string; readonly model: string; readonly effort?: string; readonly speaker: Speaker }
  /** Opens it to an agent of the owner's, whose words go in there from then on with the same delegate (`by`); `browser`, the one that was done from, stands beside the question. Or closes it, whoever opened it. */
  | { readonly do: 'lets'; readonly session: string; readonly agent: OnBehalfOf; readonly on: true; readonly by: string; readonly speaker: Speaker; readonly browser?: BrowserMark }
  | { readonly do: 'lets'; readonly session: string; readonly agent: Pick<OnBehalfOf, 'id'>; readonly on: false }

export type HarnessDid =
  | { readonly ok: false; readonly code: string; readonly confirm?: string; readonly why?: string; readonly models?: readonly ModelRow[] }
  | { readonly ok: true
      readonly id?: string
      readonly folder?: string
      /** The name stored by the target program, and whether open windows show it immediately or only after reopening. */
      readonly name?: string; readonly shows?: 'now' | 'reopen'
      /** What holds now, since when, and by whom. */
      readonly asksFirst?: boolean; readonly at?: number; readonly by?: string
      /** Whether its turn was seen to end. It had none when this is false: with `why: 'helpers'` it only waits for what it began beside the talk. */
      readonly stopped?: boolean; readonly why?: 'helpers' | 'read' | 'gone'
      /** What became of the command that ran, when one did; and whether words that waited were taken up at once. */
      readonly command?: 'ended' | 'goes-on'; readonly resumed?: true
      /** Not taken: it stands in the session's line, and is seen when the step at hand or the turn is over, where that is known. */
      readonly taken?: boolean; readonly until?: 'step' | 'turn'
      /** Whether the queued owner message was recalled before the session read it, and whether it was already recalled earlier. */
      readonly recalled?: boolean; readonly replayed?: true
      /** The model it had and the one it has, and those it can have; and where it is at work, from when on what was chosen counts: a model from its next step on, a level with the next words at the latest. */
      readonly was?: ModelNow; readonly current?: ModelNow; readonly models?: readonly ModelRow[]; readonly from?: typeof FROM
      /** The agents it is open to now; and of what one said that it is closed to, the numbers of what came `back`, and of what was on its way in already, or nobody can tell of. */
      readonly opened?: readonly LetIn[]; readonly back?: readonly string[]; readonly going?: readonly string[] }

/** What the owner's list says of such a session beside what it says of every other. */
export interface HeldRow {
  readonly folder: string; readonly asksFirst: boolean; readonly asksSince?: AsksSince
  /** How many words wait for it. */
  readonly queued?: number
  readonly asks?: readonly RowAsk[]
}

/** An `AcpAsk` with its long texts cut. */
export interface RowAsk {
  readonly key: string; readonly at: number; readonly kind: string; readonly title: string
  readonly command?: string
  readonly changes?: readonly { readonly path: string; readonly before?: string; readonly after: string; readonly cut?: true }[]
  /** Something of it is left out: a longer command, more changes. */
  readonly cut?: true
  readonly options: readonly { readonly key: string; readonly kind: string; readonly name: string }[]
}

const FROM = { model: 'next', effort: 'turn' } as const
const HARNESS_SHAPE = /^[a-z0-9][a-z0-9-]{0,31}$/
const FOLDER_MAX = 1024
const SHORT_MAX = 200
const ASK_TEXT_MAX = 4_000
export const ASK_LIST_MAX = 8
export const ASK_CHANGES_CHARS_MAX = 8_000
const ASK_CHANGES_MAX = 10
const ASK_OPTIONS_MAX = 10
const SEEN_MAX = 200
/** An answer in the owner's own words, and the questions one ask can hold. */
const WORDS_MAX = 16_000, QUESTIONS_MAX = 16

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v))
const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const isShort = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && v.length <= SHORT_MAX
const isWords = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && v.length <= WORDS_MAX
const isFolder = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= FOLDER_MAX && !v.includes('\0') && (posix.isAbsolute(v) || win32.isAbsolute(v))
const isName = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= SHORT_MAX && !/[\r\n]/.test(v)
/** Undefined when it is none. */
const sinceIn = (v: unknown): AsksSince | undefined => isRecord(v) && isFiniteNum(v.at) ? { at: v.at, ...(isName(v.by) ? { by: v.by } : {}) } : undefined
const cutStr = (s: string, max: number): { readonly text: string; readonly cut: boolean } =>
  s.length > max ? { text: s.slice(0, max), cut: true } : { text: s, cut: false }

/** Does what is asked, in the order it is asked. The same `request` once more gets the first one's answer, also while that is under way. */
export class SessionsDoer {
  private readonly seen = new Map<string, { readonly fingerprint: string; readonly promise: Promise<HarnessDid> }>()

  /**
   * @param asked - hands over an answer to what a session in a window asks its user.
   * @param stops - ends the turn of a session that A2A-NET did not open.
   * @param models - says what a session can run on, or gives it the model that is `asked` for.
   * @param lets - opens a session to an agent, or without `opens` closes it to that one.
   */
  constructor(
    private readonly sessions: AcpSessions | undefined, private readonly log: { warn(format: string, ...args: unknown[]): void },
    private readonly asked?: (session: string, key: string, answers: readonly Answered[]) => Promise<HarnessDid>,
    private readonly stops?: (session: string, request?: string) => Promise<HarnessDid>,
    private readonly renames?: (session: string, name: string, speaker: Speaker, request?: string) => Promise<HarnessDid>,
    private readonly recalls?: (session: string, said: string, speaker: Speaker, by?: string, request?: string) => Promise<HarnessDid>,
    private readonly models?: (session: string, asked?: { readonly model: string; readonly effort?: string }, speaker?: Speaker, request?: string) => Promise<HarnessDid>,
    private readonly lets?: (session: string, agent: Pick<OnBehalfOf, 'id'>, opens?: { readonly by: string; readonly browser: BrowserMark | undefined }) => Promise<HarnessDid>,
  ) {}

  do(what: HarnessDoes, request?: string): Promise<HarnessDid> {
    if (what.do === 'recall' || what.do === 'models' || (what.do === 'lets' && !what.on)) return this.exec(what, request)
    const fingerprint = request !== undefined ? JSON.stringify(what) : ''
    if (request !== undefined) {
      const hit = this.seen.get(request)
      if (hit !== undefined) {
        if (hit.fingerprint !== fingerprint) {
          return Promise.resolve({ ok: false, code: 'request-id-conflict' })
        }
        return hit.promise
      }
    }
    const pending = this.exec(what, request)
    if (request !== undefined) {
      this.seen.set(request, { fingerprint, promise: pending })
      if (this.seen.size > SEEN_MAX) {
        const oldest = this.seen.keys().next().value
        if (oldest !== undefined) this.seen.delete(oldest)
      }
      // Failed outcomes are not permanently cached so the caller can retry once the underlying condition clears. What was begun without its end being seen
      // is no such failure: a stop that is asked for twice might end the turn after.
      const dropIfFailed = (did?: HarnessDid) => {
        if (did?.ok !== true && did?.code.endsWith('-unconfirmed') !== true && this.seen.get(request)?.promise === pending) this.seen.delete(request)
      }
      pending.then(dropIfFailed, () => dropIfFailed(undefined))
    }
    return pending
  }

  private exec(what: HarnessDoes, request?: string): Promise<HarnessDid> {
    const fail = (err: unknown): HarnessDid => {
      if (err instanceof AcpRefusal) {
        this.log.warn('harness session %s refused (%s): %s', what.do, err.code, err.message)
        return { ok: false, code: err.code }
      }
      this.log.warn('harness session %s failed: %s', what.do, err instanceof Error ? err.message : String(err))
      return { ok: false, code: 'failed' }
    }
    const { sessions } = this
    try {
      if (what.do === 'answer' && what.answers !== undefined) return this.asked?.(what.session, what.key, what.answers).catch(fail) ?? Promise.resolve({ ok: false, code: 'gone' })
      if (what.do === 'rename') return this.renames?.(what.session, what.name, what.speaker, request).catch(fail) ?? Promise.resolve({ ok: false, code: 'older' })
      if (what.do === 'recall') return this.recalls?.(what.session, what.said, what.speaker, what.by, request).catch(fail) ?? Promise.resolve({ ok: false, code: 'no-recall', why: 'older' })
      if (what.do === 'models') return this.models?.(what.session).catch(fail) ?? Promise.resolve({ ok: false, code: 'older' })
      if (what.do === 'model') return this.models?.(what.session, { model: what.model, ...(what.effort !== undefined ? { effort: what.effort } : {}) }, what.speaker, request).catch(fail) ?? Promise.resolve({ ok: false, code: 'older' })
      if (what.do === 'lets') return this.lets?.(what.session, what.agent, what.on ? { by: what.by, browser: what.browser } : undefined).catch(fail) ?? Promise.resolve({ ok: false, code: 'older' })
      if (what.do === 'stop' && this.stops !== undefined && sessions?.list().some(({ id }) => id === what.session) !== true) return this.stops(what.session, request).catch(fail)
      if (sessions === undefined) return Promise.resolve({ ok: false, code: 'unknown-session' })
      switch (what.do) {
        case 'open':
          return sessions.open({
            harness: what.harness, asksFirst: what.asksFirst,
            ...(what.by !== undefined ? { by: what.by } : {}),
            ...(what.session !== undefined ? { session: what.session } : {}),
            ...(what.folder !== undefined ? { folder: what.folder } : {}),
            ...(what.name !== undefined ? { name: what.name } : {}),
            ...(what.model !== undefined ? { model: what.model } : {}),
            ...(what.effort !== undefined ? { effort: what.effort } : {}),
            ...(request !== undefined ? { request } : {}),
          }).then(id => {
            const folder = what.session !== undefined ? sessions.list().find(s => s.id === id)?.folder : undefined
            return { ok: true as const, id, ...(folder !== undefined ? { folder } : {}) }
          }, fail)
        case 'asks':
          return Promise.resolve({ ok: true, ...sessions.asks(what.session, what.asksFirst, what.speaker.name) })
        case 'stop':
          return sessions.stop(what.session).then(stopped => ({ ok: true as const, stopped }), fail)
        case 'answer':
          return Promise.resolve(sessions.answer(what.session, what.key, what.option) ? { ok: true, taken: true } : { ok: false, code: 'gone' })
      }
    } catch (err) {
      return Promise.resolve(fail(err))
    }
  }
}

/** Built anew from the known fields; undefined when it is not one. */
export function readDoes(value: unknown): HarnessDoes | undefined {
  if (!isRecord(value) || typeof value.do !== 'string') return undefined
  switch (value.do) {
    case 'open': {
      if (typeof value.harness !== 'string' || !HARNESS_SHAPE.test(value.harness)) return undefined
      if (typeof value.asksFirst !== 'boolean') return undefined
      const hasSession = value.session !== undefined
      if (hasSession && (typeof value.session !== 'string' || !REPORTED_ID_SHAPE.test(value.session) || !value.session.startsWith(`${value.harness}:`))) return undefined
      if (!hasSession && !isFolder(value.folder)) return undefined
      if (hasSession && value.folder !== undefined && !isFolder(value.folder)) return undefined
      if (value.name !== undefined && !isName(value.name)) return undefined
      if (value.model !== undefined && !isShort(value.model)) return undefined
      if (value.effort !== undefined && !isShort(value.effort)) return undefined
      return {
        do: 'open', harness: value.harness, asksFirst: value.asksFirst,
        ...(isName(value.by) ? { by: value.by } : {}),
        ...(hasSession ? { session: value.session as string } : {}),
        ...(value.folder !== undefined ? { folder: value.folder as string } : {}),
        ...(value.name !== undefined ? { name: value.name } : {}),
        ...(value.model !== undefined ? { model: value.model } : {}),
        ...(value.effort !== undefined ? { effort: value.effort } : {}),
      }
    }
    case 'stop':
    case 'models':
      if (typeof value.session !== 'string' || !REPORTED_ID_SHAPE.test(value.session)) return undefined
      return { do: value.do, session: value.session }
    case 'model': {
      const speaker = readSpeaker(value.speaker), { session, model, effort } = value
      if (typeof session !== 'string' || !REPORTED_ID_SHAPE.test(session) || !isName(model) || (effort !== undefined && !isName(effort)) || speaker?.kind !== 'owner' || speaker.via !== undefined) return undefined
      return { do: 'model', session, model, ...(effort !== undefined ? { effort } : {}), speaker }
    }
    case 'asks': {
      const { session, asksFirst } = value, speaker = readSpeaker(value.speaker)
      if (typeof session !== 'string' || !REPORTED_ID_SHAPE.test(session) || typeof asksFirst !== 'boolean' || speaker?.kind !== 'owner' || speaker.via !== undefined) return undefined
      return { do: 'asks', session, asksFirst, speaker }
    }
    case 'rename': {
      if (typeof value.session !== 'string' || !REPORTED_ID_SHAPE.test(value.session)) return undefined
      const name = cleanSessionName(value.name), speaker = readSpeaker(value.speaker)
      if (name === undefined || speaker?.kind !== 'owner' || speaker.via !== undefined) return undefined
      return { do: 'rename', session: value.session, name, speaker }
    }
    case 'recall': {
      if (typeof value.session !== 'string' || !REPORTED_ID_SHAPE.test(value.session)) return undefined
      const said = typeof value.said === 'string' && OWNER_REQUEST_ID.test(value.said) ? value.said : undefined
      const speaker = readSpeaker(value.speaker), one = speaker?.kind === 'owner' ? speaker.via === undefined : speaker?.kind === 'agent' && speaker.id !== undefined
      if (said === undefined || !speaker || !one) return undefined
      const by = typeof value.by === 'string' && value.by.length <= 128 ? value.by : undefined
      return { do: 'recall', session: value.session, said, speaker, ...(by !== undefined ? { by } : {}) }
    }
    case 'lets': {
      const { session, on, by } = value, asked = isRecord(value.agent) ? value.agent : {}, agent = agentIn(on === true ? asked : { id: asked.id, name: '-' }), speaker = readSpeaker(value.speaker)
      if (typeof session !== 'string' || !REPORTED_ID_SHAPE.test(session) || agent === null) return undefined
      if (on === false) return { do: 'lets', session, agent: { id: agent.id }, on }
      return on === true && isShort(by) && speaker?.kind === 'owner' && speaker.via === undefined ? { do: 'lets', session, agent, on, by, speaker } : undefined
    }
    case 'answer': {
      if (typeof value.session !== 'string' || !REPORTED_ID_SHAPE.test(value.session) || !isShort(value.key)) return undefined
      const { session, key } = value
      if (value.option !== undefined) return isShort(value.option) ? { do: 'answer', session, key, option: value.option } : undefined
      const rows = Array.isArray(value.answers) ? value.answers : [], answers = rows.flatMap(row => isRecord(row) && isShort(row.id) && Array.isArray(row.selected) && row.selected.every(isWords) &&
        (row.custom === undefined || isWords(row.custom)) ? [{ id: row.id, selected: [...row.selected], ...(row.custom !== undefined ? { custom: row.custom } : {}) }] : [])
      return rows.length === 0 || rows.length > QUESTIONS_MAX || answers.length !== rows.length ? undefined : { do: 'answer', session, key, answers }
    }
    default:
      return undefined
  }
}

export function readDid(what: HarnessDoes, value: unknown): HarnessDid | undefined {
  if (!isRecord(value) || typeof value.ok !== 'boolean') return undefined
  if (!value.ok) {
    if (typeof value.code !== 'string' || !value.code || value.code.length > 64) return undefined
    const confirm = typeof value.confirm === 'string' && /^[A-Z]{4}$/.test(value.confirm) ? value.confirm : undefined, why = isShort(value.why) ? value.why : undefined
    return { ok: false, code: value.code, ...(confirm !== undefined ? { confirm } : {}), ...(why !== undefined ? { why } : {}), ...(what.do === 'model' && Array.isArray(value.models) ? { models: readModels(value.models) } : {}) }
  }
  switch (what.do) {
    case 'open': {
      if (typeof value.id !== 'string' || !REPORTED_ID_SHAPE.test(value.id)) return undefined
      const folder = isFolder(value.folder) ? value.folder : undefined
      return { ok: true, id: value.id, ...(folder !== undefined ? { folder } : {}) }
    }
    case 'asks': {
      const since = sinceIn(value)
      return since === undefined || value.asksFirst !== what.asksFirst ? undefined : { ok: true, asksFirst: what.asksFirst, ...since }
    }
    case 'stop':
      if (typeof value.stopped !== 'boolean') return undefined
      if (!value.stopped) return { ok: true, stopped: false, ...(value.why === 'helpers' ? { why: value.why } : {}) }
      return { ok: true, stopped: true, ...(value.command === 'ended' || value.command === 'goes-on' ? { command: value.command } : {}), ...(value.resumed === true ? { resumed: true as const } : {}) }
    case 'answer':
      return typeof value.taken === 'boolean' ? { ok: true, taken: value.taken, ...(!value.taken && (value.until === 'step' || value.until === 'turn') ? { until: value.until } : {}) } : undefined
    case 'rename': {
      const name = cleanSessionName(value.name)
      if (name === undefined || (value.shows !== 'now' && value.shows !== 'reopen')) return undefined
      return { ok: true, name, shows: value.shows }
    }
    case 'recall': {
      if (typeof value.recalled !== 'boolean') return undefined
      if (value.recalled) return { ok: true, recalled: true, ...(value.replayed === true ? { replayed: true } : {}) }
      return value.why === 'read' || value.why === 'gone' ? { ok: true, recalled: false, why: value.why } : undefined
    }
    case 'models': {
      const current = readModelNow(value.current)
      return Array.isArray(value.models) ? { ok: true, ...(current !== undefined ? { current } : {}), models: readModels(value.models) } : undefined
    }
    case 'model': {
      const was = readModelNow(value.was), current = readModelNow(value.current)
      return current === undefined ? undefined : { ok: true, ...(was !== undefined ? { was } : {}), current, ...(isRecord(value.from) ? { from: FROM } : {}) }
    }
    case 'lets': {
      const words = (list: unknown): string[] => (Array.isArray(list) ? list : []).filter((one): one is string => typeof one === 'string' && OWNER_REQUEST_ID.test(one))
      return Array.isArray(value.opened) ? { ok: true, opened: value.opened.flatMap(one => letIn(one) ?? []), back: words(value.back), going: words(value.going) } : undefined
    }
  }
}

function buildRowAsk(ask: Record<string, unknown>): RowAsk | undefined {
  const key = ask.key, at = ask.at, kind = ask.kind, title = ask.title
  if (typeof key !== 'string' || !key || !isFiniteNum(at) || typeof kind !== 'string' || typeof title !== 'string') return undefined
  const head = cutStr(title, SHORT_MAX)
  let cut = ask.cut === true || head.cut
  let command: string | undefined
  if (ask.command !== undefined) {
    if (typeof ask.command !== 'string') return undefined
    const c = cutStr(ask.command, ASK_TEXT_MAX)
    command = c.text; if (c.cut) cut = true
  }
  let changes: { readonly path: string; readonly before?: string; readonly after: string; readonly cut?: true }[] | undefined
  if (ask.changes !== undefined) {
    if (!Array.isArray(ask.changes)) return undefined
    if (ask.changes.length > ASK_CHANGES_MAX) cut = true
    changes = []
    let budget = Math.max(0, ASK_CHANGES_CHARS_MAX - (command?.length ?? 0))
    for (const raw of ask.changes.slice(0, ASK_CHANGES_MAX)) {
      if (!isRecord(raw) || typeof raw.path !== 'string' || typeof raw.after !== 'string') return undefined
      if (raw.before !== undefined && typeof raw.before !== 'string') return undefined
      let cCut = raw.cut === true
      let before: string | undefined
      if (raw.before !== undefined) {
        const bLim = Math.min(ASK_TEXT_MAX, budget)
        const b = cutStr(raw.before, bLim)
        before = b.text; budget -= b.text.length
        if (b.cut) { cCut = true; cut = true }
      }
      const aLim = Math.min(ASK_TEXT_MAX, budget)
      const a = cutStr(raw.after, aLim)
      budget -= a.text.length
      if (a.cut) { cCut = true; cut = true }
      changes.push({ path: raw.path, ...(before !== undefined ? { before } : {}), after: a.text, ...(cCut ? { cut: true as const } : {}) })
    }
  }
  if (!Array.isArray(ask.options)) return undefined
  if (ask.options.length > ASK_OPTIONS_MAX) cut = true
  const options: { readonly key: string; readonly kind: string; readonly name: string }[] = []
  for (const raw of ask.options.slice(0, ASK_OPTIONS_MAX)) {
    if (!isRecord(raw) || !isShort(raw.key) || typeof raw.kind !== 'string' || typeof raw.name !== 'string') return undefined
    options.push({ key: raw.key, kind: cutStr(raw.kind, SHORT_MAX).text, name: cutStr(raw.name, SHORT_MAX).text })
  }
  return {
    key, at, kind, title: head.text,
    ...(command !== undefined ? { command } : {}),
    ...(changes !== undefined && changes.length > 0 ? { changes } : {}),
    ...(cut ? { cut: true as const } : {}),
    options,
  }
}

export function heldRow(session: AcpSession): HeldRow {
  const asks = session.asks.length > 0 ? session.asks.slice(0, ASK_LIST_MAX).map(a => buildRowAsk(a as unknown as Record<string, unknown>)!).filter(Boolean) : undefined
  return {
    folder: session.folder,
    asksFirst: session.asksFirst,
    ...(session.asksSince !== undefined ? { asksSince: session.asksSince } : {}),
    ...(session.waits.length > 0 ? { queued: session.waits.length } : {}),
    ...(asks && asks.length > 0 ? { asks } : {}),
  }
}

export function readHeldRow(value: unknown): HeldRow | undefined {
  if (!isRecord(value)) return undefined
  if (!isFolder(value.folder) || typeof value.asksFirst !== 'boolean') return undefined
  const asksSince = sinceIn(value.asksSince)
  let queued: number | undefined
  if (value.queued !== undefined) {
    if (typeof value.queued !== 'number' || !Number.isInteger(value.queued) || value.queued < 0) return undefined
    if (value.queued > 0) queued = value.queued
  }
  let asks: RowAsk[] | undefined
  if (value.asks !== undefined) {
    if (!Array.isArray(value.asks)) return undefined
    asks = []
    for (const raw of value.asks.slice(0, ASK_LIST_MAX)) {
      if (!isRecord(raw)) return undefined
      const built = buildRowAsk(raw)
      if (!built) return undefined
      asks.push(built)
    }
    if (asks.length === 0) asks = undefined
  }
  return {
    folder: value.folder,
    asksFirst: value.asksFirst,
    ...(asksSince !== undefined ? { asksSince } : {}),
    ...(queued !== undefined ? { queued } : {}),
    ...(asks !== undefined ? { asks } : {}),
  }
}
