/**
 * The owner's words for a session in a window of another machine (`POST /__dsh_a2a/user/session/prompt` with an id such as
 * `claude-code:<id>`). The report program there types them into that window, and to the session they are its user's own. So they come
 * from the owner alone, and each browser they come from has to be let in once at the machine itself. What may go into a window, and
 * when, is the machine's to say (`cli/say.mjs`).
 *
 * An agent's words go there only to a session that the owner has opened to that agent, and with the delegate that was done with (`letsIn`): the machine
 * looks at that again itself, and puts a line before them that says whose they are.
 *
 * Words with pictures may take minutes over a slow line. Then no request is kept waiting that long: each is told after a while how much
 * has gone out (409 `image-sending`), and the next one with the same `request_id` goes on with the same delivery.
 * @module @nelsonlongxiang/dsh-open-a2a-net/machine-say
 */
import { createHash } from 'node:crypto'
import { letsIn, type SessionElsewhere } from './machine-reports.ts'
import { imageAuditFields, validateImagesField, type ImageGrant, type SessionImages } from './session-images.ts'
import { readSpeaker } from './superagent/host/owner-delegate-scope.ts'
import { speakerRefusal, validateOwnerPromptFields, type OwnerPromptInput } from './user-sessions.ts'

/** How long the machine has: it looks at the window, types, and sees whether the session took it. */
const TYPES_MS = 15_000
/** How long one request waits for words with pictures before it is told how far they are. */
export const IMAGE_WAIT_MS = 25_000
/** How long the pictures have to get there, all requests for them together. */
export const IMAGE_FLIGHT_MS = 5 * 60_000
/** How long it is known here that they went in (the machine knows it for longer), and how long a failure waits for the next request when none was there to hear of it. */
const WENT_MS = 10 * 60_000, UNTOLD_MS = 60_000

/** Why nothing went into the window, as the machine says it. */
const WHY: Readonly<Record<string, string>> = {
  off: 'typing into windows is not switched on at that machine (a2a-net user report --say, on Windows --send-to)',
  window: 'the session runs in no window that can be typed into: the Terminal of a Mac, tmux and the console windows of Windows are known',
  exited: 'the session has ended',
  dialog: 'a question stands open in the window, which is to be answered first',
  draft: 'something half typed stands in the window, and would be sent along',
  view: 'the window shows something else than its input box',
  closed: 'the session is not in its window any more',
  access: 'the Terminal of that machine takes no words from the program now: macOS may have a question open on its screen, or did not let the program control it; on Windows its window may belong to an administrator',
  unsent: 'nothing shows that the session took the words: they may stand in its input box, or not have arrived',
}
/** What else a machine answers: shared refusal table (status + host-owned wording) so raw machine errors never leave the machine. */
export const NOT_SAID: Readonly<Record<string, readonly [status: number, error: string]>> = {
  'browser-asks': [409, 'words come from this browser for the first time: that machine asks its owner whether to let them in'],
  'browser-refused': [403, 'this browser was refused at that machine'],
  browser: [400, 'browser must be { id, name }: 32 to 64 letters, digits, - or _, and at most 80 characters on one line'],
  command: [422, 'words that begin as a command does are typed in the window itself'],
  text: [400, 'nothing that can be typed is left of these words'],
  'request-id-conflict': [409, 'this request_id was used for something else'],
  'unknown-session': [404, 'that machine does not hold this session'],
  folder: [409, 'that folder is not among the allowed folders on that machine'],
  name: [400, 'name does not match this closed session'],
  harness: [409, 'that harness is not installed or enabled on that machine'],
  'not-signed-in': [409, 'that harness is not signed in on that machine'],
  busy: [409, 'that machine has no free session slot right now, or is just taking this session up'],
  'in-window': [409, 'that session is open in a window on that machine'],
  model: [409, 'that model or effort is not available for this harness on that machine'],
  option: [400, 'that option is not among the choices for this ask'],
  gone: [409, 'this ask is no longer open; it may have been answered or ended'],
  'queue-full': [409, 'fifty of their words wait for that session already; nothing was delivered'],
  'image-gone': [409, 'one or more images are no longer on this host'],
  'image-lost': [502, 'the images could not be delivered to that machine; nothing was typed'],
  failed: [502, 'the operation failed on that machine'],
  'stop-unconfirmed': [503, 'that machine asked for the end of the turn, but nothing shows yet that it is over'],
  'rename-unconfirmed': [503, 'that machine tried to rename the session, but nothing shows yet that the name changed'],
  'recall-unconfirmed': [503, 'that machine tried to take the words back, but nothing confirms whether they were recalled'],
  'model-unavailable': [409, 'that session cannot run on this model now, or not with this effort: it keeps the one it had'],
  'model-unconfirmed': [503, 'that machine chose the model in the window, but nothing shows yet that the session has it'],
  older: [409, 'the a2a-net on that machine is of an earlier release and does not support this'],
  'no-images': [409, 'this session does not accept images'],
  'owner-voice-required': [403, "only the owner's own words may do this"],
  'speaker-not-open': [403, 'the owner has not opened this session to that agent, or has closed it again; nothing was delivered'],
}
/** Why a turn cannot be ended from here, where the window itself does not stand in the way. */
const NO_STOP: Readonly<Record<string, string>> = {
  'no-entry': 'that program leaves no way in from outside to end its turn',
  'no-server': 'that window of Codex is not joined to the background server its windows share, and only there can its turn be ended from outside',
  older: 'the a2a-net on that machine is of an earlier release, which ends only turns of sessions opened from here',
}
/** Why queued words cannot be recalled from here. */
const NO_RECALL: Readonly<Record<string, string>> = {
  'no-entry': 'that program leaves no way in from outside to take queued words back',
  'no-server': 'that Codex session cannot reach its queue server right now',
  older: 'the a2a-net on that machine is of an earlier release and does not support recalling queued messages',
  off: WHY.off!,
  window: WHY.window!,
  exited: WHY.exited!,
  dialog: WHY.dialog!,
  access: WHY.access!,
}
/** Why the model of a session cannot be chosen from here, where its window does not stand in the way. */
const NO_MODEL: Readonly<Record<string, string>> = {
  'no-entry': 'that program leaves no way in from outside to choose the model of this session',
  older: 'the a2a-net on that machine is of an earlier release and does not support choosing a model',
}
/** Why a session cannot be opened to an agent from here, where its window does not stand in the way. */
const NO_LETS: Readonly<Record<string, string>> = {
  'no-entry': 'that session takes no words from here',
  older: 'the a2a-net on that machine is of an earlier release and does not support opening a session to an agent',
}
/** Why it cannot be chosen from here whether a session asks before a step. */
const NO_ASKS: Readonly<Record<string, string>> = {
  'no-entry': 'whether this session asks is chosen in its own window',
  older: 'the a2a-net on that machine is of an earlier release, which takes this only when a session is opened',
}
/** What a machine says stood in the way, in this host's own words: its own never leave it. Undefined for a code nobody here knows. */
export function refusedThere(code: unknown, why: unknown): { readonly status: number; readonly code: string; readonly error: string; readonly why?: string } | undefined {
  const words = code === 'window' ? WHY : code === 'no-stop' ? NO_STOP : code === 'no-recall' ? NO_RECALL : code === 'no-model' ? NO_MODEL : code === 'no-lets' ? NO_LETS : code === 'no-asks' ? NO_ASKS : undefined
  if (words !== undefined) return typeof why === 'string' && Object.hasOwn(words, why) ? { status: 409, code: code as string, error: words[why]!, why } : undefined
  if (typeof code !== 'string' || !Object.hasOwn(NOT_SAID, code)) return undefined
  const [status, error] = NOT_SAID[code]!
  return { status, code, error }
}

/** Hashed browser identity forwarded to a reporting machine (never the raw browser id). */
export interface BrowserMark { readonly mark: string; readonly name: string }

/** The browser that words come from: a number of its own that the owner's page gave it, and a name the owner knows it by. */
export function browserIn(value: unknown): BrowserMark | undefined {
  const { id, name } = (value ?? {}) as Readonly<Record<string, unknown>>
  if (typeof id !== 'string' || !/^[\w-]{32,64}$/.test(id) || typeof name !== 'string' || !/^[^\p{Cc}]{1,80}$/u.test(name.trim())) return undefined
  // The number itself is as good as a key: it goes no further than this.
  return { mark: createHash('sha256').update(id).digest('hex'), name: name.trim() }
}

/** `unsure`: the words may have gone in all the same. */
type Answer = { readonly status: number; readonly response: Record<string, unknown>; readonly unsure?: true }

type Went = 'steered' | 'queued'
/** `click`: that window holds them back until somebody lets them in there. */
type WaitUntil = 'step' | 'turn' | 'click'
const WAITS: readonly unknown[] = ['step', 'turn', 'click'] satisfies WaitUntil[]

/** Words with pictures on their way to a machine: which they are, how far they have come, and how many requests wait for them just now. */
interface Flight {
  readonly key: string
  readonly grant: ImageGrant
  readonly answer: Promise<Answer>
  waits: number
  over?: { readonly at: number; readonly answer: Answer; readonly went: Went | undefined; readonly until?: WaitUntil }
}

/** Those that are on their way and, for a while, what came of them, by their request's number: whoever asks again under it goes on with the same delivery. */
export class SayFlights {
  private readonly items = new Map<string, Flight>()

  get(id: string): Flight | undefined {
    for (const [key, { over }] of this.items) if (over !== undefined && Date.now() - over.at >= (over.went === undefined ? UNTOLD_MS : WENT_MS)) this.items.delete(key)
    return this.items.get(id)
  }

  set(id: string, flight: Flight): void { this.items.set(id, flight) }
  delete(id: string): void { this.items.delete(id) }
}

export interface WindowDeps {
  row(id: string): SessionElsewhere | undefined
  /** Whether its machine waits to be given words. */
  hears(reporter: string): boolean
  /** Hand words to the machine: what it says came of them, undefined when it says nothing in time. */
  ask(reporter: string, id: string, words: object, ms: number): Promise<object | undefined>
  /** Leave a line in the audit; false when that cannot be done. */
  commit(fields: Readonly<Record<string, unknown>>): boolean
  /** The pictures kept here, and those on their way. */
  readonly images?: SessionImages
  readonly flights?: SayFlights
}

const refuse = (status: number, code: string, error: string, more: object = {}): Answer => ({ status, response: { ok: false, code, error, ...more } })

/** What came of it, or after a while how far it is. */
async function waitFor(flight: Flight): Promise<Answer> {
  let timer: NodeJS.Timeout | undefined
  flight.waits++
  try {
    return await Promise.race([flight.answer, new Promise<Answer>(go => {
      timer = setTimeout(() => { go(refuse(409, 'image-sending', 'the images are on their way to that machine', flight.grant.progress())) }, IMAGE_WAIT_MS)
    })])
  } finally { clearTimeout(timer); flight.waits-- }
}

/** Check the owner's words for a window, or an agent's, write them down, and have the machine type them. */
export async function sayInWindow(d: WindowDeps, input: OwnerPromptInput & { readonly id: string; readonly browser: unknown; readonly requestId: string | undefined; readonly images?: unknown }): Promise<Answer> {
  const speaker = readSpeaker(input.speaker), agent = speaker?.kind === 'agent' ? speaker.id : undefined, notTheirs = agent === undefined ? speakerRefusal(speaker, input) : undefined
  if (notTheirs !== undefined) return refuse(notTheirs.status, notTheirs.code, notTheirs.error)
  if (speaker?.kind !== 'owner' && agent === undefined) return refuse(403, 'owner-voice-required', 'only the owner\'s own words go into a window, and those of an agent they have opened it to; nothing was typed')
  if (speaker?.via !== undefined) return refuse(403, 'owner-deputy-not-open', 'a deputy cannot speak into a window on another machine yet; nothing was typed')
  if (agent !== undefined && input.images !== undefined) return refuse(403, 'owner-voice-required', "only the owner's own words may bring images; nothing was typed")
  const pictures = validateImagesField(input.images)
  if (!pictures.ok) return refuse(400, 'images', pictures.error, { why: pictures.why })
  const words = validateOwnerPromptFields(input, { allowEmptyText: pictures.ids !== undefined }), browser = browserIn(input.browser), { id, requestId } = input
  if (!words.ok) return refuse(words.status, words.code, words.error)
  if (requestId === undefined) return refuse(400, 'request-id', 'words for a window need a request_id: under one number they are typed once')
  if (agent !== undefined && /^\s*[/!]/.test(words.text)) return refuse(422, 'command', NOT_SAID.command![1])
  if (agent === undefined && browser === undefined) return refuse(400, 'browser', 'browser must be { id, name }: 32 to 64 letters, digits, - or _, and at most 80 characters on one line')
  // What is on its way, or went in, is told whatever became of the session since.
  const key = createHash('sha256').update(JSON.stringify([id, words.text, pictures.ids])).digest('hex'), under = d.flights?.get(requestId)
  if (under !== undefined) {
    if (under.key !== key) return refuse(409, 'request-id-conflict', NOT_SAID['request-id-conflict']![1])
    if (under.over === undefined) return await waitFor(under)
    if (under.over.went !== undefined) return { status: 200, response: { ok: true, id, delivered: under.over.went, ...(under.over.until === undefined ? {} : { until: under.over.until }), request_id: requestId, replayed: true } }
    // It failed when no request was there to hear of it: this one is told, and the next begins anew.
    d.flights?.delete(requestId)
    return under.over.answer
  }
  const row = d.row(id), silent = (error: string): Answer => refuse(504, 'machine-silent', error, { next: 'send the same again with the same request_id: what was typed already is not typed twice' })
  if (row === undefined) return refuse(404, 'unknown-session', 'no machine tells of this session here')
  if (row.ambiguous) return refuse(409, 'ambiguous-session', 'several machines report that session; nothing was delivered')
  // Their own right to speak stands with the session, not with the scope of whoever brings them.
  if (agent !== undefined && !letsIn(row, agent, input.delegate.id)) return refuse(403, 'speaker-not-open', NOT_SAID['speaker-not-open']![1])
  if (row.state === 'lost') return silent('that machine is no longer reporting this session')
  // Words are never typed without the pictures they came with.
  const acceptsImages = row.delivery === 'native' ? row.nativeImages === true : row.images === true
  if (pictures.ids !== undefined && (!acceptsImages || d.images === undefined || d.flights === undefined)) {
    return refuse(409, 'no-images', row.harness === 'codex' ? 'Codex 收不了图' : `${row.machine.name} does not take images: the a2a-net there is older`)
  }
  if (row.mute !== undefined) return refuse(409, 'window', WHY[row.mute] ?? WHY.window!, { why: row.mute })
  if (row.say !== true || !d.hears(row.reporter)) return silent(`${row.machine.name} cannot be reached now; nothing was typed`)
  const held = pictures.ids === undefined ? undefined : d.images?.pin(pictures.ids)
  if (held?.ok === false) return refuse(409, 'image-gone', 'one or more images are no longer on this host', { images: held.missing })
  const line = {
    action: 'prompt-window', target: id, chars: words.chars, bytes: Buffer.byteLength(words.text, 'utf8'), sha256: words.digest, speaker,
    ...(browser === undefined || agent !== undefined ? {} : { browser: { name: browser.name, mark: browser.mark.slice(0, 8) } }), request_id: requestId,
    ...(held === undefined ? {} : imageAuditFields(held.items)),
  }
  if (!d.commit({ ...line, phase: 'accepted', outcome: 'handed-over' })) { held?.release(); return refuse(503, 'audit', '审计记录写不进去，未执行操作。') }

  /** Has the machine deliver them, and writes down what came of it. */
  const hand = async (ms: number): Promise<{ readonly answer: Answer; readonly went?: Went; readonly until?: WaitUntil }> => {
    const by = input.delegate.id ?? ''
    const said = ((await d.ask(row.reporter, id, { text: words.text, mode: words.mode === 'queue' ? 'queue' : 'steer', request_id: requestId, ...(agent === undefined ? { browser } : {}), speaker, ...(by !== '' ? { by } : {}), ...(row.goals === true && held === undefined && agent === undefined ? { commands: true } : {}), ...(held === undefined ? {} : { images: held.items }) }, ms).catch(() => undefined)) as { readonly said?: unknown } | undefined)?.said
    const { delivered, until, replayed, code, why, confirm, images, result } = (said ?? {}) as Readonly<Record<string, unknown>>
    if (delivered === 'command') {
      const { kind, text } = (result ?? {}) as Readonly<Record<string, unknown>>
      d.commit({ ...line, phase: 'delivered', outcome: 'command', ...(replayed === true ? { replayed } : {}) })
      return { answer: { status: 200, response: { ok: true, id, delivered, result: { kind: kind === 'success' ? 'success' : 'error', ...(typeof text === 'string' ? { text: text.slice(0, 500) } : {}) }, request_id: requestId, ...(replayed === true ? { replayed } : {}) } } }
    }
    if (delivered === 'steered' || delivered === 'queued') {
      const wait: WaitUntil | undefined = delivered === 'queued' && WAITS.includes(until) ? until as WaitUntil : undefined
      d.commit({ ...line, phase: 'delivered', outcome: delivered, ...(replayed === true ? { replayed } : {}) })
      return { went: delivered, ...(wait === undefined ? {} : { until: wait }), answer: { status: 200, response: { ok: true, id, delivered, ...(wait === undefined ? {} : { until: wait }), request_id: requestId, ...(replayed === true ? { replayed } : {}) } } }
    }
    const known = code === 'no-images' && row.harness === 'codex'
      ? { status: 409, code: 'no-images', error: 'Codex 收不了图' }
      : refusedThere(code, why), reason = known?.why === undefined ? {} : { why: known.why }
    const answer = known === undefined ? silent(`${row.machine.name} did not say in time whether it typed them`)
      : refuse(known.status, known.code, known.error, typeof confirm === 'string' && /^[A-Z]{4}$/.test(confirm) ? { confirm } : code === 'image-gone' ? { images: [...new Set(pictures.ids)].filter(one => Array.isArray(images) && images.includes(one)) } : reason)
    d.commit({ ...line, phase: 'delivery-failed', outcome: 'delivery-failed', code: answer.response.code, ...reason })
    // That machine had them, and does not say, or cannot, that it left them alone.
    return { answer: known === undefined || known.status >= 500 || known.why === 'unsent' ? { ...answer, unsure: true } : answer }
  }
  if (held === undefined) return (await hand(TYPES_MS)).answer
  const grant = d.images!.grant(row.reporter, pictures.ids!)
  const flight: Flight = { key, grant, waits: 0, answer: hand(IMAGE_FLIGHT_MS).then(({ answer, went, until }) => {
    grant.revoke(); held.release()
    flight.over = { at: Date.now(), answer, went, ...(until === undefined ? {} : { until }) }
    if (went === undefined && flight.waits > 0) d.flights?.delete(requestId)
    return answer
  }) }
  d.flights?.set(requestId, flight)
  return await waitFor(flight)
}
