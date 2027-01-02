/**
 * The owner's hand on a seat's session (#951 S1): list the sessions, and put a line into a live one as a steer or a queued
 * follow-up. Pure of HTTP and of the audit file: the user routes (faces/user-sessions.ts) and #931's `a2a_user` both call
 * these, so there is one rule set. A caller first prepares (validation only, nothing written), then commits its audit
 * line, then delivers.
 *
 * What an agent brings is marked twice: the host sets `source.kind = 'a2a-owner-proxy'` (the request body cannot say it),
 * and the text opens with a marker line naming the delegate. The marker is for the eye; a seat must go by the source.
 * The kind joins none of node-self's source sets, so a session that holds one has its `node_update_self` queued for review
 * instead of applied (fail closed: someone with a delegate cannot make the seat rewrite its own node prompt unreviewed).
 * It is not a person's message either (personMessageFrom looks at kind user), so the latest-person-message read ends at it.
 *
 * The owner's own words (`speaker.kind` `owner`) go in as DSH's page would put them in: `source.kind = 'user'` and the text as it
 * was typed. They count wherever words typed in DSH count, for the host's goals and for this plugin, and nowhere else: a consent
 * that is asked for on a page is still given there (consent-gate.ts). Whoever brings them must be allowed to, and is not taken for
 * a proxy when they are not.
 * @module @nelsonlongxiang/dsh-open-a2a-net/user-sessions
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { MessageId, type UserMessage } from '@deepseek-ai/dsh-llm'
import { SESSION_ID_SHAPE } from './session-log-page.ts'
import { sessionEventsView, turnBegan, type IndexedEvents, type SessionEventSource } from './session-events.ts'
import { OWNER_REQUEST_ID, readSpeaker, scopeRefusal, type OnBehalfOf, type OwnerAction, type Speaker } from './superagent/host/owner-delegate-scope.ts'
import type { Machine } from './machine.ts'
import type { SessionMemory } from './machine-stats.ts'
import { isHeldSession, turnWays, type LetIn, type OwnerMatter, type ReportedSession, type SessionElsewhere } from './machine-reports.ts'
import type { BrokenOff } from './session-events-page.ts'
import { rests, type Pickup } from './goal-pickup.ts'
import { imageAuditFields, validateImagesField, type SessionImages } from './session-images.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** An owner's delegate (or the owner at the control API) putting a line into a seat; set by the host only (#951). */
    'a2a-owner-proxy': { kind: 'a2a-owner-proxy'; delegateId?: string; delegateName: string; requestId?: string; mode: OwnerPromptMode; onBehalfOf?: OnBehalfOf; speaker?: Speaker }
    /** What the owner said outside DSH, as if they had typed it there. Who brought it is for whoever shows it. */
    'a2a-owner-voice': { kind: 'user'; clientTimeZone?: string; speaker: Speaker; delegateId?: string; delegateName: string; requestId?: string }
  }
}

/** The longest prompt, in Unicode code points. */
export const OWNER_PROMPT_TEXT_MAX = 8000
/** The prompt route's body limit in bytes: 8000 code points written as \uXXXX escapes (a Python client's default) or as emoji still fit. */
export const OWNER_PROMPT_BODY_MAX_BYTES = 100_000
/** How long and how many request ids the host remembers; in memory only (a restart forgets them). */
export const OWNER_PROMPT_IDEM_TTL_MS = 10 * 60_000
export const OWNER_PROMPT_IDEM_MAX = 256

export { OWNER_REQUEST_ID }
/** Optional request-correlation header (#951 S3) for user-session read/prompt/stop routes. */
export const OWNER_REQUEST_ID_HEADER = 'x-dsh-request-id'
/** Generate a host-side audit correlation id when a caller omits request_id (#951 S3). */
export function newOwnerAuditRequestId(): string {
  return `req_${randomBytes(8).toString('hex')}`
}

export type OwnerPromptMode = 'steer' | 'queue' | 'trigger'

export type SeatRole = 'router' | 'observer' | 'member' | null

/** A refusal: one status and one code per case (the table in the #951 design, M3). */
export interface UserRefusal { readonly ok: false; readonly status: number; readonly code: string; readonly error: string; readonly why?: string; readonly images?: readonly string[] }
const refuse = (status: number, code: string, error: string, more?: { readonly why?: string; readonly images?: readonly string[] }): UserRefusal => ({ ok: false, status, code, error, ...more })

/** The request ids seen lately: the key a request id was first used with, and what answered it. Only the host's memory. */
export class PromptIdempotency {
  private readonly rows = new Map<string, { key: string; at: number; response: Record<string, unknown> }>()
  constructor(private readonly now: () => number = Date.now) {}

  /** @returns the earlier answer for this request id, or undefined; a row older than the ttl is gone. */
  lookup(requestId: string): { key: string; response: Record<string, unknown> } | undefined {
    const row = this.rows.get(requestId)
    if (row === undefined) return undefined
    if (this.now() - row.at > OWNER_PROMPT_IDEM_TTL_MS) { this.rows.delete(requestId); return undefined }
    this.rows.delete(requestId); this.rows.set(requestId, row)
    return row
  }

  /** Remember a request id (its key and answer) before the line is delivered. */
  register(requestId: string, key: string, response: Record<string, unknown>): void {
    this.rows.delete(requestId)
    this.rows.set(requestId, { key, at: this.now(), response })
    while (this.rows.size > OWNER_PROMPT_IDEM_MAX) this.rows.delete(this.rows.keys().next().value as string)
  }

  /** Forget it again (the delivery threw, so a retry has to be possible). */
  revoke(requestId: string): void { this.rows.delete(requestId) }
}

/** The host's store for what a prompt brings besides words (`ctx.get('attachments')`): a picture that went in is part of a message by its reference. */
export interface HostAttachments {
  readonly imageLimits?: { readonly maxImageBytes?: number }
  admitPromptContent(content: readonly unknown[]): Promise<readonly unknown[]>
}

/** What words with images need besides: the images that were brought here, the host's store, and those on their way by their session. */
export interface HostPromptImages {
  readonly images: Pick<SessionImages, 'pin' | 'dataOf'>
  readonly store: HostAttachments
  readonly lines: Map<string, Promise<unknown>>
}

/** What the prompt needs of a live session's agent. */
export interface PromptAgent { steer(message: UserMessage): void; followup(message: UserMessage): void }

/** What the session functions need of the host. */
export interface UserSessionsDeps {
  /** In the host's live session map. */
  live(id: string): boolean
  /** Registered as joined (live or cold). */
  joined(id: string): boolean
  archived(id: string): boolean
  agent(id: string): PromptAgent | undefined
  role(id: string): SeatRole
  /** Mark a live session as holding text from beyond this host (the relay lineage mark). */
  taint(id: string): void
  /** #1281: what the seat must know about the work it holds when a prompt reaches it from outside that work. */
  ticketNotice?(id: string, text: string): string | undefined
  /** #1281: such a prompt was delivered. */
  prompted?(id: string, text: string): void
  /** What the host itself does with a line the owner typed ({@link goalCommand}); undefined for words. */
  command?(id: string, text: string): (() => Promise<CommandResult>) | undefined
  /** Actions that still need the owner's own approval when a deputy speaks (`speaker.via`). */
  deputyConfirm?(): readonly string[]
  /** Left out where the host has no store for images. */
  readonly promptImages?: HostPromptImages
  readonly idem: PromptIdempotency
}

/** What the host says of a command it was given. */
export interface CommandResult { readonly kind: string; readonly text?: string }
/** The host's own commands, as far as they are used here. */
export interface HostCommands {
  find(agent: unknown, name: string): unknown
  execute(agent: unknown, line: string, attachments: readonly never[], signal: AbortSignal): Promise<{ readonly result: CommandResult } | undefined>
}

/** What follows `/goal`, trimmed; undefined for any other text. */
const goalAsked = (text: string): string | undefined => /^\/(?:goal|目标)(?=$|\s)(.*)$/s.exec(text.trim())?.[1]?.trim()

/**
 * `/goal …` as the host's own page takes it. A goal that is paused is resumed by a person's command alone: the host refuses it to the
 * model, whoever spoke to it. Of the host's commands only this one, as others give a session more than the owner's word does.
 * @returns what runs it; undefined for any other text, and on a host without the command.
 */
export function goalCommand(commands: () => HostCommands | undefined, agent: unknown, text: string): (() => Promise<CommandResult>) | undefined {
  const asked = goalAsked(text)
  const host = asked === undefined || agent === undefined ? undefined : commands()
  if (host?.find(agent, 'goal') === undefined) return undefined
  return async () => (await host.execute(agent, `/goal ${asked}`, [], new AbortController().signal))?.result ?? { kind: 'error', text: 'this host has no /goal any more' }
}

/** Whether and how busy a live seat is: its status and the messages waiting in its inbox (best effort: undefined when the host hides them). */
export function seatState(agent: unknown): { status?: string; queued?: number } {
  const nextTurn = inboxQueue(agent, 'nextTurn')
  const nextStep = inboxQueue(agent, 'nextStep')
  const queued = nextTurn !== undefined && nextStep !== undefined ? nextTurn.length + nextStep.length : undefined
  const status = readSeatStatus(agent)
  return { ...(status !== undefined ? { status } : {}), ...(queued !== undefined ? { queued } : {}) }
}

/** Whether a loaded session is at work, since when, and when it last did something: `heardAt` is when a piece of an answer last came in. Nothing when the host cannot tell. */
export function atWork(agent: unknown, heardAt = 0): { readonly state?: 'working' | 'idle'; readonly since?: number; readonly activeAt?: number } {
  const status = readSeatStatus(agent)
  if (status === undefined || status === 'idle') return status === undefined ? {} : { state: 'idle' }
  const { session } = agent as { readonly session?: SessionEventSource }, since = turnBegan(session), events = sessionEventsView<{ readonly time?: number }>(session)
  const activeAt = Math.max(heardAt, Number(events.at(events.length - 1)?.time) || 0)
  return { state: 'working', ...(since !== undefined ? { since } : {}), ...(activeAt > 0 ? { activeAt } : {}) }
}

/**
 * How a session of this host stands: as `atWork` says, unless its turn stands still until somebody answers on DSH's page (`dialog`), or its last turn broke off
 * and no other has begun (`error`, with `failed` for how).
 */
export function standsNow(works: ReturnType<typeof atWork>, asks: boolean, broke: () => BrokenOff | undefined): Pick<UserSessionRow, 'state' | 'why' | 'since' | 'activeAt' | 'failed'> {
  if (works.state === 'working') return asks ? { state: 'stopped', why: 'dialog' } : works
  const failed = broke()
  return failed === undefined ? works : { state: 'stopped', why: 'error', failed }
}

export function readSeatStatus(agent: unknown): string | undefined {
  try {
    const status = (agent as { status?: unknown } | undefined)?.status
    return typeof status === 'string' ? status : undefined
  } catch { return undefined }
}

/** Read one queue independently so an unavailable field never looks like an empty queue. */
export function inboxQueue(agent: unknown, key: 'nextTurn' | 'nextStep'): readonly unknown[] | undefined {
  try {
    const queue = (agent as { inbox?: Partial<Record<typeof key, unknown>> } | undefined)?.inbox?.[key]
    return Array.isArray(queue) ? queue : undefined
  } catch { return undefined }
}

/** Project only queue counts and source kinds. Never forward a source object or a message. */
export function ownerSeatState(agent: unknown) {
  const status = readSeatStatus(agent)
  const nextTurn = inboxQueue(agent, 'nextTurn')
  const nextStep = inboxQueue(agent, 'nextStep')
  const inbox = {
    ...(nextTurn !== undefined ? { nextTurn: nextTurn.length } : {}),
    ...(nextStep !== undefined ? { nextStep: nextStep.length } : {}),
  }
  const kinds = new Map<string, number>()
  if (nextTurn === undefined || nextStep === undefined) {
    return { ...(status !== undefined ? { status } : {}), inbox, available: false }
  }
  for (const queue of [nextTurn, nextStep]) {
    for (const message of queue) {
      const kind = (message as { source?: { kind?: unknown } } | null | undefined)?.source?.kind
      if (typeof kind === 'string') kinds.set(kind, (kinds.get(kind) ?? 0) + 1)
    }
  }
  return {
    ...(status !== undefined ? { status } : { available: false }),
    inbox: { ...inbox, total: nextTurn.length + nextStep.length, kinds: Object.fromEntries(kinds) },
  }
}

/** Waiting messages of a seat: queued for its next turn, steered into this one. Undefined unless both queues are readable. */
export function seatQueuesOf(agent: unknown): { queued: number; steered: number } | undefined {
  const nextTurn = inboxQueue(agent, 'nextTurn')
  const nextStep = inboxQueue(agent, 'nextStep')
  return nextTurn === undefined || nextStep === undefined ? undefined : { queued: nextTurn.length, steered: nextStep.length }
}

/** The reason kind of the newest finished turn in a session's events. */
export function lastTurnReason(events: IndexedEvents): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events.at(i) as { type?: unknown; data?: { reason?: { kind?: unknown } } } | null | undefined
    if (event?.type === 'turn/end') return typeof event.data?.reason?.kind === 'string' ? event.data.reason.kind : undefined
  }
  return undefined
}

export type OwnerPromptChannel = 'delegate' | 'browser'

const sanitizeMarkerPart = (text: string): string => text.replace(/[\u0000-\u001f\u007f\]\[]/g, ' ').trim().slice(0, 64)

/**
 * The neutral provenance line (#1341): states the verified authorization channel (browser owner login vs owner-authorized
 * ops CLI delegate), the verified identity (and optional onBehalfOf), and the delivery mode. Delegate names are the
 * owner's own words; control characters and brackets are replaced.
 */
export function ownerPromptMarker(name: string, mode: OwnerPromptMode, onBehalfOf?: OnBehalfOf, channel: OwnerPromptChannel = 'delegate'): string {
  const origin = channel === 'browser' ? '属主浏览器登录' : '属主授权的运维 CLI'
  const who = sanitizeMarkerPart(name)
  const behalf = onBehalfOf === undefined ? '' : `${sanitizeMarkerPart(onBehalfOf.name)} · `
  return `[来源：${origin} · ${who} · ${behalf}${mode}]`
}

/** Host-written lead block prepended before a deputy's (`speaker.via`) untouched prompt body. */
export function ownerDeputyLead(name: string, confirm: readonly string[] = []): string {
  const who = sanitizeMarkerPart(name)
  const items = confirm.map(item => sanitizeMarkerPart(item)).filter(item => item !== '')
  return `下一段由 ${who} 替属主发出。可以照它开工、建目标、恢复目标${items.length > 0 ? `；${items.join('、')}，要属主本人另外点头。` : '。'}`
}

export interface OwnerPromptInput {
  readonly id: unknown
  readonly mode: unknown
  readonly text: unknown
  /** The numbers of images that were brought here before. */
  readonly images?: unknown
  readonly requestId?: unknown
  /** Whose words these are ({@link readSpeaker}). Left out they are the delegate's. */
  readonly speaker?: unknown
  /** Where the owner is, for their own words: the host reads a time of day in them as the time there. */
  readonly timeZone?: unknown
  readonly onBehalfOf?: OnBehalfOf
  /**
   * The calling session's taint: '' when clean. Required with no default, so a caller that forgets it does not compile; a
   * value that is not a string is read as tainted. The HTTP routes cannot see an outside caller's taint and pass '': that is the owner's
   * trust boundary (the owner at the browser, or a delegate the owner issued, counts as the owner typing).
   */
  readonly callerTaint: string
  /** Who was verified: the delegate record, or the browser owner (id null). */
  readonly delegate: { readonly id: string | null; readonly name: string }
  /** What the delegate's scope names; absent for one without a scope. */
  readonly scope?: readonly OwnerAction[]
}

export interface PreparedOwnerPrompt {
  readonly ok: true
  readonly replay?: undefined
  /** The audit fields of an accepted delivery. */
  readonly audit: Readonly<Record<string, unknown>>
  /** Deliver it. Call only after the audit line was written. */
  readonly deliver: () => OwnerPromptOutcome
  /** In place of `deliver` where the host itself does what the owner typed, or takes in images first. */
  readonly run?: () => Promise<OwnerPromptOutcome>
}
export type OwnerPromptOutcome = { readonly ok: true; readonly response: Record<string, unknown> } | UserRefusal
export interface ReplayedOwnerPrompt { readonly ok: true; readonly replay: Record<string, unknown> }

/** Validate the target for owner operations on a joined seat, loaded or not. */
export function ownerSeat(deps: Pick<UserSessionsDeps, 'live' | 'joined' | 'archived'>, id: unknown): { ok: true; id: string } | UserRefusal {
  if (typeof id !== 'string' || !SESSION_ID_SHAPE.test(id)) return refuse(400, 'id', 'id must be a session id (session-…)')
  const live = deps.live(id)
  const joined = deps.joined(id)
  if (!live && !joined) return refuse(404, 'unknown-session', 'no such session on this host')
  if (deps.archived(id)) return refuse(409, 'archived', 'the session is archived: it takes no turns until it is restored from the workspace archive')
  if (live && !joined) return refuse(409, 'not-joined', 'the session is running but has not joined the network; a prompt goes only to joined sessions')
  return { ok: true, id }
}

/** Validate the target for owner operations that require a live, joined seat. */
export function ownerLiveSeat(deps: Pick<UserSessionsDeps, 'live' | 'joined' | 'archived'>, id: unknown): { ok: true; id: string } | UserRefusal {
  const seat = ownerSeat(deps, id)
  return seat.ok && !deps.live(seat.id) ? refuse(409, 'not-live', 'the session is joined but not running') : seat
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

/** Validate the prompt fields shared by immediate delivery and release scheduling. */
export function validateOwnerPromptFields(input: Pick<OwnerPromptInput, 'mode' | 'text' | 'requestId'>, opts: { readonly allowEmptyText?: boolean } = {}) {
  const { mode, text, requestId } = input
  if (mode !== 'steer' && mode !== 'queue' && mode !== 'trigger') return refuse(400, 'mode', "mode must be 'steer', 'queue' or 'trigger'")
  if (typeof text !== 'string' || (!opts.allowEmptyText && text.trim() === '')) return refuse(400, 'text', 'text must be a non-empty string')
  const chars = [...text].length
  if (chars > OWNER_PROMPT_TEXT_MAX) return refuse(400, 'text-too-long', 'text is at most ' + String(OWNER_PROMPT_TEXT_MAX) + ' characters')
  if (requestId !== undefined && (typeof requestId !== 'string' || !OWNER_REQUEST_ID.test(requestId))) return refuse(400, 'request-id', 'request_id must be 1 to 64 of letters, digits, . _ : -')
  return { ok: true as const, mode: mode as OwnerPromptMode, text, requestId, chars, digest: sha256(text) }
}

/** A time zone under the one name the host takes: any other would fail the session's next request to a model. Undefined for what is none. */
function hostZone(value: unknown): string | undefined {
  try {
    const zone = typeof value === 'string' ? new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone : ''
    return /^(?:UTC|[A-Za-z][\w+.-]*(?:\/[\w+.-]+)+)$/.test(zone) ? zone : undefined
  } catch { return undefined }
}

/** Whether these words may come from whoever brings them. The owner's own never come from a delegate that is not expressly given that right, nor from a session; `speaker.via` comes only from a delegate scoped to `session.owner-deputy`. */
export function speakerRefusal(speaker: Speaker | undefined | null, { delegate, scope, callerTaint }: Pick<OwnerPromptInput, 'delegate' | 'scope' | 'callerTaint'>): UserRefusal | undefined {
  const brings = (action: OwnerAction): boolean => delegate.id === null || (scope?.includes(action) ?? action === 'session.prompt')
  if (speaker === null) return refuse(400, 'speaker', "speaker must be { kind: 'owner' | 'colleague' | 'agent', id, name }, with optional via: { id, name } on 'owner', ids up to 64 and names up to 32 characters")
  if (speaker?.kind === 'colleague') return refuse(403, 'speaker-not-open', 'a colleague cannot speak to a session from outside yet; nothing was delivered')
  if (speaker?.kind !== 'owner') return brings('session.prompt') ? undefined : scopeRefusal
  if (speaker.via !== undefined) return delegate.id !== null && scope?.includes('session.owner-deputy') === true && callerTaint === '' ? undefined : refuse(403, 'owner-deputy-required', 'only a delegate scoped to session.owner-deputy may send speaker.via; nothing was delivered')
  return brings('session.owner-voice') && callerTaint === '' ? undefined : refuse(403, 'owner-voice-required', "whoever asks may not bring the owner's own words; nothing was delivered")
}

/**
 * Only the owner's own voice: valid `speaker` of kind `'owner'`, no deputy `via`, and a caller allowed to bring it
 * (host browser login or `session.owner-voice` delegate). Shared by DSH `answer`, held `answer`, and held `open`.
 */
export function ownerOnlySpeaker(
  rawSpeaker: unknown,
  actor: Pick<OwnerPromptInput, 'delegate' | 'scope' | 'callerTaint'>,
): { readonly ok: true; readonly speaker: Speaker } | UserRefusal {
  const speaker = readSpeaker(rawSpeaker)
  if (speaker === null) return speakerRefusal(speaker, actor)!
  if (speaker?.kind !== 'owner' || speaker.via !== undefined) return refuse(403, 'owner-voice-required', "whoever asks may not bring the owner's own words; nothing was delivered")
  return speakerRefusal(speaker, actor) ?? { ok: true, speaker }
}

/** What the host's store finds wrong with an image that another image could mend, as the `why` of 400 `images`. */
const ADMISSION_WHY: Readonly<Record<string, 'number' | 'size' | 'type'>> = {
  TOO_MANY_IMAGES: 'number',
  IMAGE_TOO_LARGE: 'size', IMAGES_TOO_LARGE: 'size', IMAGE_TOO_MANY_PIXELS: 'size', IMAGE_DIMENSION_TOO_LARGE: 'size',
  UNSUPPORTED_IMAGE_TYPE: 'type', IMAGE_TYPE_MISMATCH: 'type', INVALID_IMAGE: 'type', INVALID_IMAGE_BASE64: 'type',
}
function attachmentRefusal(error: unknown): UserRefusal | undefined {
  const code = error instanceof Error && 'code' in error && typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : undefined
  const why = code === undefined ? undefined : ADMISSION_WHY[code]
  return why === undefined ? undefined : refuse(400, 'images', (error as Error).message || 'image was rejected by this host', { why })
}

/** Words with images go into a session in the order they came: `lines` has the last of each session that has any on their way. */
function inTurn<T>(lines: Map<string, Promise<unknown>>, id: string, work: () => Promise<T>): Promise<T> {
  const done = (lines.get(id) ?? Promise.resolve()).then(work), over = done.then(() => undefined, () => undefined)
  lines.set(id, over)
  void over.then(() => { if (lines.get(id) === over) lines.delete(id) })
  return done
}

/**
 * Check an owner prompt; write nothing. The cases, one status and code each: words that may not come from whoever brings them
 * ({@link speakerRefusal}), or images without the owner's own voice (403 owner-voice-required); bad `images` 400 images;
 * id spelled wrong 400 id; neither live nor joined 404 unknown-session; archived 409 archived; live but not joined 409 not-joined;
 * joined but not live 409 not-live; mode 400 mode; text empty (unless images are present) or not text 400 text; over 8000 code points
 * 400 text-too-long; request id spelled wrong 400 request-id; a time zone the host does not know 400 time-zone; the request id used
 * before with other content (including different images) 409 request-id-conflict; the same again is a replay; images on a host without
 * attachments 409 no-images; `/goal` with images 422 command; missing uploaded image 409 image-gone.
 * @param deps - the host.
 * @param input - the request and who was verified.
 * @returns a refusal, a replay of the earlier answer, or the audit fields and the delivery to run after the audit is written.
 */
export function prepareOwnerPrompt(deps: UserSessionsDeps, input: OwnerPromptInput): UserRefusal | PreparedOwnerPrompt | ReplayedOwnerPrompt {
  const speaker = readSpeaker(input.speaker), notTheirs = speakerRefusal(speaker, input)
  if (notTheirs !== undefined) return notTheirs
  if (input.images !== undefined && (speaker?.kind !== 'owner' || speaker.via !== undefined)) {
    return refuse(403, 'owner-voice-required', "only the owner's own words may bring images; nothing was delivered")
  }
  const pictures = validateImagesField(input.images)
  if (!pictures.ok) return refuse(400, 'images', pictures.error, { why: pictures.why })
  const target = ownerLiveSeat(deps, input.id)
  if (!target.ok) return target
  const { id } = target
  const validated = validateOwnerPromptFields(input, { allowEmptyText: pictures.ids !== undefined })
  if (!validated.ok) return validated
  const { mode, text, requestId, chars, digest } = validated
  const zone = hostZone(input.timeZone), said = speaker ? { speaker } : {}
  if (input.timeZone !== undefined && zone === undefined) return refuse(400, 'time-zone', 'time_zone must be UTC or an IANA name such as Asia/Shanghai')
  const key = sha256(JSON.stringify([input.delegate.id ?? 'browser-owner', id, mode, digest, input.onBehalfOf, speaker, zone, ...(pictures.ids === undefined ? [] : [pictures.ids])]))
  const replayOrConflict = (): OwnerPromptOutcome | undefined => {
    if (typeof requestId !== 'string') return undefined
    const earlier = deps.idem.lookup(requestId)
    if (earlier === undefined) return undefined
    return earlier.key === key ? { ok: true, response: { ...earlier.response, replayed: true } } : refuse(409, 'request-id-conflict', 'this request_id was used for different content')
  }
  const seen = replayOrConflict()
  if (seen !== undefined) return seen.ok ? { ok: true, replay: seen.response } : seen
  if (pictures.ids !== undefined && deps.promptImages === undefined) return refuse(409, 'no-images', 'this host does not accept images on its sessions')
  const seat = seatState(deps.agent(id)), command = speaker?.kind === 'owner' ? deps.command?.(id, text) : undefined
  if (pictures.ids !== undefined && (command !== undefined || goalAsked(text) !== undefined)) {
    return refuse(422, 'command', 'commands cannot be sent with images; nothing was delivered')
  }
  // A goal is read out at each of its rounds as the owner's own, without the line that names the deputy.
  if (command !== undefined && speaker?.via !== undefined && !['', 'resume', 'pause'].includes(goalAsked(text) ?? '')) return refuse(422, 'deputy-goal', 'a deputy can look at a goal, pause and resume it, not write or clear one; nothing was delivered')
  const notIdle = (status = readSeatStatus(deps.agent(id))): UserRefusal | undefined => mode !== 'trigger' || command !== undefined || status === 'idle' ? undefined
    : status === 'running' ? refuse(409, 'busy', 'trigger requires an idle session') : refuse(409, 'no-idle-signal', 'this host cannot confirm that the session is idle')
  const busy = notIdle()
  if (busy !== undefined) return busy
  // Held again when it is their turn: whatever comes in between needs nothing to let go of.
  let auditImages: Readonly<Record<string, unknown>> = {}
  if (pictures.ids !== undefined) {
    const checked = deps.promptImages!.images.pin(pictures.ids)
    if (!checked.ok) return refuse(409, 'image-gone', 'one or more images are no longer on this host', { images: checked.missing })
    auditImages = imageAuditFields(checked.items)
    checked.release()
  }
  const delivered = command !== undefined ? 'command' : mode === 'queue' ? 'queued' : 'steered'
  const auditRequestId = typeof requestId === 'string' ? requestId : newOwnerAuditRequestId()
  const response: Record<string, unknown> = {
    ok: true, id, mode, delivered, role: deps.role(id),
    ...said, ...seat, ...(typeof requestId === 'string' ? { request_id: requestId } : {}),
  }
  const audit = { action: `prompt-${mode}`, target: id, phase: 'accepted', outcome: delivered, chars, bytes: Buffer.byteLength(text, 'utf8'), sha256: digest, ...said, ...auditImages, request_id: auditRequestId }
  const undelivered = (error: unknown): UserRefusal => refuse(500, 'deliver-failed', `delivery failed: ${error instanceof Error ? error.message : String(error)}`)
  const failed = (error: unknown): UserRefusal => {
    if (typeof requestId === 'string') deps.idem.revoke(requestId)
    return undelivered(error)
  }
  const put = (admitted?: UserMessage['content']): OwnerPromptOutcome => {
    const agent = deps.agent(id)
    if (agent === undefined) return refuse(409, 'not-live', 'the session stopped before the line was delivered')
    const own = speaker?.kind === 'owner', by = { delegateName: input.delegate.name, ...(input.delegate.id !== null ? { delegateId: input.delegate.id } : {}), ...(typeof requestId === 'string' ? { requestId } : {}) }
    // A notice that cannot be made never stops the owner's line.
    let notice: string | undefined
    if (!own) try { notice = deps.ticketNotice?.(id, text) } catch { /* delivered without it */ }
    const channel: OwnerPromptChannel = input.delegate.id === null ? 'browser' : 'delegate'
    const lead = speaker?.via === undefined ? undefined : `${ownerDeputyLead(speaker.via.name, deps.deputyConfirm?.())}\n\n`
    const message: UserMessage = own ? {
      id: MessageId(`a2a-owner-voice-${randomUUID()}`), role: 'user',
      content: admitted ?? (lead === undefined ? [{ type: 'text', text }] : [{ type: 'text', text: lead }, { type: 'text', text }]),
      source: { kind: 'user', ...(zone === undefined ? {} : { clientTimeZone: zone }), speaker, ...by },
    } : {
      id: MessageId(`a2a-owner-proxy-${randomUUID()}`), role: 'user',
      content: [{ type: 'text', text: `${ownerPromptMarker(input.delegate.name, mode, input.onBehalfOf, channel)}\n${notice === undefined ? '' : `${notice}\n`}${text}` }],
      source: { kind: 'a2a-owner-proxy', ...by, mode, ...(input.onBehalfOf === undefined ? {} : { onBehalfOf: input.onBehalfOf }), ...said },
    }
    // Registered after the audit line and before the delivery, in one synchronous stretch: a concurrent retry sees it, a throw below undoes it.
    if (typeof requestId === 'string') deps.idem.register(requestId, key, response)
    try {
      if (typeof input.callerTaint !== 'string' || input.callerTaint !== '') deps.taint(id)
      if (mode === 'queue') agent.followup(message); else agent.steer(message)
      if (mode === 'trigger') response.woken = readSeatStatus(deps.agent(id)) === 'running'
      if (!own) try { deps.prompted?.(id, text) } catch { /* the line is delivered; only the later question is lost */ }
    } catch (error) { return failed(error) }
    return { ok: true, response }
  }
  const run = command !== undefined ? async (): Promise<OwnerPromptOutcome> => {
    if (typeof requestId === 'string') deps.idem.register(requestId, key, response)
    try { response.result = await command(); return { ok: true, response } } catch (error) { return failed(error) }
  } : pictures.ids === undefined ? undefined : (): Promise<OwnerPromptOutcome> => inTurn(deps.promptImages!.lines, id, async () => {
    const before = replayOrConflict(), { images, store } = deps.promptImages!
    if (before !== undefined) return before
    const held = images.pin(pictures.ids!)
    if (!held.ok) return refuse(409, 'image-gone', 'one or more images are no longer on this host', { images: held.missing })
    let content: readonly unknown[]
    try {
      content = await store.admitPromptContent([
        ...(text.trim() === '' ? [] : [{ type: 'text', text }]),
        ...held.items.map(({ image, type }) => ({ type: 'image', mediaType: type, data: images.dataOf(image)!.toString('base64') })),
      ])
    } catch (error) {
      return attachmentRefusal(error) ?? undelivered(error)
    } finally { held.release() }
    // The store took its time: what was asked before is asked again, and from here on nothing waits.
    const still = ownerLiveSeat(deps, id)
    return replayOrConflict() ?? (still.ok ? notIdle() : still) ?? put(content as UserMessage['content'])
  })
  return { ok: true, audit, deliver: () => put(), ...(run === undefined ? {} : { run }) }
}

/** Why a session's goal is stopped and not continuing on its own. */
export type SessionGoalWhy = 'paused' | 'disarmed' | 'blocked' | 'round-limit' | 'complete'

/** Current goal status of a DSH session on this host, read from in-memory goal state or stored projections without loading the session. */
export interface SessionGoal {
  readonly id?: string
  readonly state: 'active' | 'stopped'
  readonly why?: SessionGoalWhy
  readonly rounds: number
  readonly maxRounds: number
  /** Broken off by a failure that may pass: how often it was taken up again, and when that is tried next. With `why` `rest` or `same-error` it only rests until `next`. */
  readonly pickup?: Pickup
}

/** Normalize either a live `GoalView` or a stored `GoalProjection` into a row's `goal` summary (never includes objective or blocker text). */
export function sessionGoalFrom(raw: unknown, live: boolean): SessionGoal | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const snap = rec.goal !== null && typeof rec.goal === 'object' && !Array.isArray(rec.goal) ? rec.goal as Record<string, unknown> : rec
  const phase = snap.phase, rounds = rec.roundsStarted, maxRounds = snap.maxGoalRounds
  if (typeof rounds !== 'number' || !Number.isSafeInteger(rounds) || rounds < 0) return undefined
  if (typeof maxRounds !== 'number' || !Number.isSafeInteger(maxRounds) || maxRounds < 1) return undefined
  const id = typeof snap.id === 'string' && snap.id !== '' ? snap.id : undefined
  const blocked = snap.blockedReason !== null && typeof snap.blockedReason === 'object' ? (snap.blockedReason as Record<string, unknown>).code : undefined
  const base = { ...(id !== undefined ? { id } : {}), rounds, maxRounds }
  if (phase === 'active') return live && rec.activation !== 'disarmed' ? { ...base, state: 'active' } : { ...base, state: 'stopped', why: rounds >= maxRounds ? 'round-limit' : 'disarmed' }
  if (phase === 'paused') return { ...base, state: 'stopped', why: 'paused' }
  if (phase === 'blocked') return { ...base, state: 'stopped', why: blocked === 'round-limit' ? 'round-limit' : 'blocked' }
  if (phase === 'complete') return { ...base, state: 'stopped', why: 'complete' }
  return undefined
}

/** What such a goal is, in the words it was set with. They are for the page of the session that the owner opens, and for no row. */
export function objectiveFrom(raw: unknown): string | undefined {
  const { goal = raw } = (raw ?? {}) as { readonly goal?: unknown }, { objective } = (goal ?? {}) as { readonly objective?: unknown }
  return typeof objective === 'string' ? objective : undefined
}

/** A goal with what is known of its being taken up again. One that rests has not stopped: its next round is only not due yet. */
export function goalWithPickup(goal: SessionGoal, pickup: Pickup | undefined): SessionGoal {
  if (pickup === undefined) return goal
  const { why, ...rest } = goal
  return rests(pickup.why) && pickup.next !== undefined && why === 'disarmed' ? { ...rest, state: 'active', pickup } : { ...goal, pickup }
}

/** The sessions of this host that have neither joined nor been archived: how many there are, and those whose goal is not finished. */
export interface OutsideSessions {
  readonly total: number
  readonly goals: ReadonlyArray<{ readonly id: string; readonly name: string; readonly state: string; readonly goal: SessionGoal }>
}

/** What loading a session takes, and what this host lets its sessions take in all, in MiB. One that sleeps and takes as much as that can neither be loaded here nor reset, which loads it too. */
export interface SessionWake {
  readonly takes: number
  readonly limit: number
}

/** One row of the session list: a session of this host, or one that another machine tells of ({@link ReportedSession}). */
export interface UserSessionRow extends Omit<ReportedSession, 'state'> {
  readonly team: string | null
  readonly joined: boolean
  readonly live: boolean
  readonly archived: boolean
  readonly role: SeatRole
  readonly accepting?: boolean
  readonly status?: string
  readonly queued?: number
  /** `working`, `idle` or `stopped` (with its `why`); a reported session also `lost`. Absent when the host cannot read it. */
  readonly state?: string
  /** Of a session of this host that has stopped with an `error`: how its last turn broke off. */
  readonly failed?: BrokenOff
  /** Current goal status of a session of this host, absent when no goal is set. */
  readonly goal?: SessionGoal
  /** Of a session of this host that is not loaded: nobody has read yet whether it has a goal. */
  readonly goalUnread?: true
  /** Of a session of this host with a large log, once that was counted. */
  readonly wake?: SessionWake
  readonly unanswered?: { readonly what: string; readonly at: number }
  /** When a session of this host that is at work last did something: a line in its log, or a piece of an answer that came in. */
  readonly activeAt?: number
  /** The machine it runs on, and for one that another machine tells of when that was. */
  readonly machine?: Machine & { readonly seenAt?: number }
  /**
   * What the owner can do with it from here: `read` a page of it, `say` something to it, `via` speak as a deputy, `stop` its turn, choose its `model`. Of a session on another
   * machine also whether words can go into the turn at hand (`steer`) and wait for its end (`queue`): a session of this host takes both; and whether it can be opened to an agent (`lets`).
   */
  readonly can: readonly string[]
  /** Of a session on another machine (or a DSH host without queue support): why words cannot be steered, stopped, or recalled, its model not be chosen, or it not be opened to an agent. */
  readonly cannot?: { readonly steer?: string; readonly stop?: string; readonly recall?: string; readonly model?: string; readonly lets?: string }
  /** Of a session on another machine: the agents the owner lets speak to it (`POST /__dsh_a2a/user/session/lets`). */
  readonly opened?: readonly LetIn[]
}

/** What the list needs beyond UserSessionsDeps. */
export interface UserSessionListDeps extends UserSessionsDeps {
  /** Every session the host knows as live or joined. */
  ids(): readonly string[]
  accepting?(id: string): boolean | undefined
  name(id: string): string
  team(id: string): string | null
  /** Last write of the session's log, when it has one. */
  mtimeMs(id: string): number | undefined
  /** When a piece of an answer last came in. */
  heardAt?(id: string): number | undefined
  /** Whether this host lets the owner choose a session's model from here. */
  readonly chooses?: boolean
  /** Whether this host lets the owner rename its own DSH sessions from here. */
  readonly renames?: boolean
  /** Whether this host lets the owner recall queued owner words on its own DSH sessions. */
  readonly recalls?: boolean
  /** Whether this host admits uploaded images for its own DSH sessions. */
  readonly images?: boolean
  /** Whether the caller holds `session.owner-deputy` and may send `speaker.via` to this host's sessions. */
  readonly deputy?: boolean
  /** How many words wait for one that is not loaded. */
  waiting?(id: string): number
  /** What it said last. */
  said?(id: string): ReportedSession['said'] | undefined
  /** How its last turn broke off, when no other has begun. */
  failed?(id: string): BrokenOff | undefined
  /** Current goal status of a session of this host, without loading it. */
  goal?(id: string): SessionGoal | undefined
  /** Whether nobody can tell yet if it has one. */
  goalUnread?(id: string): boolean
  /** What loading it takes, when its log is large and was counted. */
  wake?(id: string): SessionWake | undefined
  /** Estimated memory footprint of a live DSH session (omitted for sleeping sessions). */
  memory?(id: string): SessionMemory | undefined
  unanswered?(id: string): { readonly what: string; readonly at: number } | undefined
  /** What it asks of a person and nobody has answered yet. */
  asked?(id: string): readonly OwnerMatter[]
  /** The machine this host runs on. */
  readonly machine?: Machine
  /** The sessions other machines tell of. */
  reported?(): readonly SessionElsewhere[]
  /** Whether whoever tells of one waits here to be asked for a page, for the owner's words, or for held-session actions. */
  reads?(reporter: string): boolean
  says?(reporter: string): boolean
  does?(reporter: string): boolean
  files?(reporter: string): boolean
}

/** The most rows of this host's own sessions a list returns, and the most of those others tell of. */
export const USER_SESSIONS_MAX = 200

/**
 * The sessions of this host the owner may read or prompt, and those other machines tell of, newest first. Whatever others tell, it
 * takes none of this host's own off the list. Where those told of have to be cut, the ones that wait for the owner or have stopped
 * stay before all others: nobody has moved them for longest. Those whose window is closed go first.
 * @param deps - the host.
 * @param filter - keep only one canvas team's sessions.
 * @returns the rows and whether the list was cut.
 */
export function listUserSessions(deps: UserSessionListDeps, filter: { team?: string } = {}): { sessions: UserSessionRow[]; truncated: boolean } {
  const rows: UserSessionRow[] = []
  for (const id of deps.ids()) {
    const team = deps.team(id)
    if (filter.team !== undefined && team !== filter.team) continue
    const live = deps.live(id)
    const mtimeMs = deps.mtimeMs(id), said = deps.said?.(id), asked = deps.asked?.(id) ?? [], unanswered = deps.unanswered?.(id), goal = deps.goal?.(id), wake = deps.wake?.(id), memory = live ? deps.memory?.(id) : undefined
    const seat = live ? seatState(deps.agent(id)) : {}, queued = live ? 0 : deps.waiting?.(id) ?? 0, joined = deps.joined(id), archived = deps.archived(id), hears = joined && !archived
    rows.push({
      id, name: deps.name(id), team, joined, live, archived, role: deps.role(id), harness: 'dsh', ...(deps.machine === undefined ? {} : { machine: deps.machine }),
      can: [...(mtimeMs !== undefined ? ['read', 'files'] : []), ...(hears ? ['say'] : []), ...(hears && deps.images === true ? ['image'] : []), ...(hears && deps.deputy === true ? ['via'] : []), ...(hears && live ? ['stop'] : []), ...(hears && deps.chooses === true ? ['model'] : []), ...(hears && deps.renames === true ? ['rename'] : []), ...(hears && deps.recalls === true ? ['recall'] : [])],
      ...(hears && deps.recalls === false ? { cannot: { recall: 'no-entry' } } : {}),
      ...standsNow(live ? atWork(deps.agent(id), deps.heardAt?.(id)) : { state: 'idle' }, asked.length > 0, () => deps.failed?.(id)), ...(asked.length > 0 ? { waiting: asked } : {}), ...(unanswered !== undefined ? { unanswered } : {}), ...(goal !== undefined ? { goal } : deps.goalUnread?.(id) === true ? { goalUnread: true as const } : {}), ...(wake !== undefined ? { wake } : {}), ...(memory !== undefined ? { memory } : {}),
      ...(deps.accepting?.(id) !== undefined ? { accepting: deps.accepting(id) } : {}),
      ...(live ? seat : queued > 0 ? { queued } : {}), ...(said !== undefined ? { said } : {}), ...(mtimeMs !== undefined ? { mtimeMs } : {}),
    })
  }
  const told = (filter.team === undefined ? deps.reported?.() ?? [] : []).map((all): UserSessionRow => {
    const { reporter, say, images, nativeImages, files, rename, renames: _, goals, ways: __, lets: ___, ...row } = all, says = deps.says?.(reporter) === true, does = deps.does?.(reporter) === true, canSay = !row.ambiguous && row.state !== 'lost' && say === true && says
    const canRename = !row.ambiguous && row.state !== 'lost' && rename === true && !isHeldSession(all) && does
    const canImage = row.delivery === 'native' ? nativeImages === true : images === true
    const ways = Object.entries(turnWays(all, says, does)), cannot = ways.filter(([way, can]) => way !== 'queue' && can !== true)
    return {
      ...row, team: null, joined: false, live: row.state !== 'lost', archived: false, role: null,
      can: [...(!row.ambiguous && deps.reads?.(reporter) === true ? ['read'] : []), ...(!row.ambiguous && files === true && deps.files?.(reporter) === true ? ['files'] : []), ...(canSay ? ['say'] : []), ...(canSay && canImage ? ['image'] : []), ...(canRename ? ['rename'] : []), ...(canSay && goals === true ? ['goal'] : []), ...ways.flatMap(([way, can]) => can === true ? [way] : [])],
      ...(cannot.length > 0 ? { cannot: Object.fromEntries(cannot) } : {}),
    }
  })
  const newest = (a: UserSessionRow, b: UserSessionRow): number => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  const first = (row: UserSessionRow): number => row.mute === 'exited' ? 2 : row.waiting !== undefined || row.state === 'stopped' ? 0 : 1
  const kept = [...rows.sort(newest).slice(0, USER_SESSIONS_MAX), ...told.sort((a, b) => first(a) - first(b) || newest(a, b)).slice(0, USER_SESSIONS_MAX)]
  return { sessions: kept.sort(newest), truncated: kept.length < rows.length + told.length }
}
