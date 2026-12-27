/**
 * The owner's words for a session in a window of another machine (`POST /__dsh_a2a/user/session/prompt` with an id such as
 * `claude-code:<id>`). The report program there types them into that window, and to the session they are its user's own. So they come
 * from the owner alone, and each browser they come from has to be let in once at the machine itself. What may go into a window, and
 * when, is the machine's to say (`cli/say.mjs`).
 * @module @nelsonlongxiang/dsh-open-a2a-net/machine-say
 */
import { createHash } from 'node:crypto'
import type { SessionElsewhere } from './machine-reports.ts'
import { readSpeaker } from './superagent/host/owner-delegate-scope.ts'
import { speakerRefusal, validateOwnerPromptFields, type OwnerPromptInput } from './user-sessions.ts'

/** How long the machine has: it looks at the window, types, and sees whether the session took it. */
const TYPES_MS = 15_000
/** Why nothing went into the window, as the machine says it. */
const WHY: Readonly<Record<string, string>> = {
  off: 'typing into windows is not switched on at that machine (a2a-net user report --say)',
  window: 'the session runs in no window that can be typed into: the Terminal of a Mac and tmux are known',
  exited: 'the session has ended',
  dialog: 'a question stands open in the window, which is to be answered first',
  draft: 'something half typed stands in the window, and would be sent along',
  view: 'the window shows something else than its input box',
  closed: 'the session is not in its window any more',
  access: 'that machine does not let the program control its Terminal yet',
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
  failed: [502, 'the operation failed on that machine'],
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

export interface WindowDeps {
  row(id: string): SessionElsewhere | undefined
  /** Whether its machine waits to be given words. */
  hears(reporter: string): boolean
  /** Hand words to the machine: what it says came of them, undefined when it says nothing in time. */
  ask(reporter: string, id: string, words: object, ms: number): Promise<object | undefined>
  /** Leave a line in the audit; false when that cannot be done. */
  commit(fields: Readonly<Record<string, unknown>>): boolean
}
type Answer = { readonly status: number; readonly response: Record<string, unknown> }

/** Check the owner's words for a window, write them down, and have the machine type them. */
export async function sayInWindow(d: WindowDeps, input: OwnerPromptInput & { readonly id: string; readonly browser: unknown; readonly requestId: string | undefined }): Promise<Answer> {
  const refuse = (status: number, code: string, error: string, more: object = {}): Answer => ({ status, response: { ok: false, code, error, ...more } })
  const speaker = readSpeaker(input.speaker), notTheirs = speakerRefusal(speaker, input)
  if (notTheirs !== undefined) return refuse(notTheirs.status, notTheirs.code, notTheirs.error)
  if (speaker?.kind !== 'owner') return refuse(403, 'owner-voice-required', 'only the owner\'s own words go into a window; nothing was typed')
  if (speaker.via !== undefined) return refuse(403, 'owner-deputy-not-open', 'a deputy cannot speak into a window on another machine yet; nothing was typed')
  const words = validateOwnerPromptFields(input), browser = browserIn(input.browser), { id, requestId } = input
  if (!words.ok) return refuse(words.status, words.code, words.error)
  if (requestId === undefined) return refuse(400, 'request-id', 'words for a window need a request_id: under one number they are typed once')
  if (browser === undefined) return refuse(400, 'browser', 'browser must be { id, name }: 32 to 64 letters, digits, - or _, and at most 80 characters on one line')
  const row = d.row(id), silent = (error: string): Answer => refuse(504, 'machine-silent', error, { next: 'send the same again with the same request_id: what was typed already is not typed twice' })
  if (row === undefined) return refuse(404, 'unknown-session', 'no machine tells of this session here')
  if (row.mute !== undefined) return refuse(409, 'window', WHY[row.mute] ?? WHY.window!, { why: row.mute })
  if (row.say !== true || !d.hears(row.reporter)) return silent(`${row.machine.name} cannot be reached now; nothing was typed`)
  const line = {
    action: 'prompt-window', target: id, chars: words.chars, bytes: Buffer.byteLength(words.text, 'utf8'), sha256: words.digest, speaker,
    browser: { name: browser.name, mark: browser.mark.slice(0, 8) }, request_id: requestId,
  }
  if (!d.commit({ ...line, phase: 'accepted', outcome: 'handed-over' })) return refuse(503, 'audit', '审计记录写不进去，未执行操作。')
  const said = ((await d.ask(row.reporter, id, { text: words.text, request_id: requestId, browser, speaker }, TYPES_MS)) as { readonly said?: unknown } | undefined)?.said
  const { delivered, replayed, code, why, confirm } = (said ?? {}) as Readonly<Record<string, unknown>>
  if (delivered === 'steered' || delivered === 'queued') {
    d.commit({ ...line, phase: 'delivered', outcome: delivered, ...(replayed === true ? { replayed } : {}) })
    return { status: 200, response: { ok: true, id, delivered, request_id: requestId, ...(replayed === true ? { replayed } : {}) } }
  }
  const known = typeof code === 'string' && Object.hasOwn(NOT_SAID, code) ? NOT_SAID[code] : undefined, reason = code === 'window' && typeof why === 'string' && Object.hasOwn(WHY, why) ? why : undefined
  const answer = known !== undefined ? refuse(known[0], code as string, known[1], typeof confirm === 'string' && /^[A-Z]{4}$/.test(confirm) ? { confirm } : {})
    : reason !== undefined ? refuse(409, 'window', WHY[reason]!, { why: reason })
      : silent(`${row.machine.name} did not say in time whether it typed them`)
  d.commit({ ...line, phase: 'delivery-failed', outcome: 'delivery-failed', code: answer.response.code, ...(reason === undefined ? {} : { why: reason }) })
  return answer
}
