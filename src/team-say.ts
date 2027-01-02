/**
 * What the owner says to some of a team by name: `POST /__dsh_a2a/user/team/say`.
 *
 * Each of them gets it as a message of its own under a number of its own, by the way that words of the owner take to it anyway;
 * nobody else of the team is woken. What is kept here is what was said, who got it under which number, and how far that had
 * come when somebody last looked.
 * @module @nelsonlongxiang/dsh-open-a2a-net/team-say
 */
import { createHash } from 'node:crypto'
import { MAILBOX_TEXT_CAP } from './cli-deposit.ts'
import { words, type Answer } from './kept-answer.ts'
import type { EventsPage } from './session-events-page.ts'
import { SessionFile } from './session-file.ts'
import { TALK_TEXT_MAX, type Said } from './team-talk.ts'
import type { Team, TeamMember } from './team-roster.ts'

/** So long, and so many of them, it is known who got what. */
export const SAID_KEEP_MS = 72 * 60 * 60_000
export const SAID_KEEP_MAX = 256
/** So many can be named at once. */
export const SAY_TO_MAX = 32

/** What else whoever said it is to know of one it did not reach: the letters to compare when a browser speaks there for the first time, why, and what can be done. */
export interface Hints { readonly confirm?: string; readonly why?: string; readonly next?: string }
/** `unsure`: it may have arrived, so it is not sent again. */
export type SentState = 'sent' | 'unsure' | 'failed'
export interface SentTo extends Hints {
  readonly to: string
  readonly name: string
  /** The number it has there: the `request_id` of the words in a session, the task of a message in a mailbox. */
  readonly task: string
  /** The session it was said to; left out of one that has it in its mailbox. */
  readonly session?: string
  readonly state: SentState
  readonly code?: string
  readonly error?: string
  /** Of one that lives at another host: where it has to be said. */
  readonly home?: string
  readonly went?: Went
  /** When this book learnt last how it stands with this one. */
  readonly changed?: number
}
/** How far it has come with one of them: read, its turn over, or nothing comes of it any more; `unsure` when it was looked for and nobody can tell. */
export interface Went { readonly unsure?: true; readonly taken_at?: number; readonly done_at?: number; readonly receipt?: Answer; readonly over?: { readonly at: number; readonly why: 'cancelled' } }
/** What is known by now: a look that began earlier, or found nothing, takes nothing of it back. */
export const further = (was: Went | undefined, now: Went): Went => was !== undefined && (was.done_at !== undefined || was.over !== undefined || was.taken_at !== undefined && now.taken_at === undefined && now.over === undefined) ? was : now
export interface SaidToSeveral { readonly id: string; readonly team: string; readonly at: number; readonly delegate: string | null; readonly by: string; readonly key: string; readonly text: string; readonly cut?: true; readonly members: readonly SentTo[] }

const sha = (...parts: readonly unknown[]): string => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const isSaid = (value: unknown): value is SaidToSeveral => {
  const { id, team, at, by, key, text, members } = (value ?? {}) as Partial<SaidToSeveral>
  return typeof id === 'string' && typeof team === 'string' && Number.isSafeInteger(at) && typeof key === 'string' && typeof by === 'string' && typeof text === 'string' && Array.isArray(members) && members.every(one => typeof one?.to === 'string' && typeof one.name === 'string' && typeof one.task === 'string' && ['sent', 'unsure', 'failed'].includes(one.state))
}

export class SaidBook {
  private readonly file: SessionFile<SaidToSeveral>
  /** @param warn - told of a file that could not be read or written. */
  constructor(path: string, warn: (message: string) => void, private readonly now: () => number = () => Date.now()) {
    this.file = new SessionFile<SaidToSeveral>({ path, what: 'who was told what', warn, read: value => isSaid(value) ? value : undefined })
    this.tidy()
  }

  get(id: string): SaidToSeveral | undefined { const said = this.file.get(id); return said !== undefined && this.now() - said.at < SAID_KEEP_MS ? said : undefined }
  /** What somebody found out of one of them. @returns what is known with that. */
  went(id: string, to: string, found: Went): Went {
    const said = this.get(id), now = said?.members.find(one => one.to === to), went = further(now?.went, found)
    if (said !== undefined && now !== undefined && JSON.stringify(now.went) !== JSON.stringify(went)) this.put(said, [{ ...now, went }])
    return went
  }
  /** What was said to some of this team, as the talk of a team tells a message: how it stood when somebody last looked. One it did not reach is told of as well: whoever reads on may have seen it on its way. */
  talk(team: string): Said[] {
    return [...this.file.values()].filter(said => said.team === team && this.get(said.id) !== undefined).flatMap(({ id, at, by, text, cut, members }) => members.flatMap(({ to, name, task, state, changed = at, went = state === 'unsure' ? { unsure: true } : {} }): Said => ({
      seq: changed, task, said: id, at, from: { name: by, kind: 'owner' }, to: { handle: to, name }, text, ...(cut === true ? { cut } : {}), ...(state === 'failed' ? { state: 'dead', why: 'failed' } : standsAt(went)),
    })))
  }
  /**
   * Writes down how it stands with these, and leaves the others of the sentence as they are by now. What was found out of one of them stays.
   * @returns the sentence, or undefined when it stands in no file: whoever has not been told then is not to be.
   */
  put(said: SaidToSeveral, rows: readonly SentTo[]): SaidToSeveral | undefined {
    const was = this.get(said.id) ?? said, by = new Map([...was.members, ...rows.map(one => ({ ...one, changed: this.now() }))].map(one => [one.to, one])), now = { ...was, members: [...by.values()] }
    this.file.replace([...this.lasting().filter(([id]) => id !== said.id), [said.id, now] as const].slice(-SAID_KEEP_MAX))
    return this.file.kept ? now : undefined
  }
  /** As it was before: with this sentence, or without one under this number. */
  back(id: string, before: SaidToSeveral | undefined): void { this.file.replace([...[...this.file].filter(([one]) => one !== id), ...(before === undefined ? [] : [[id, before] as const])]) }
  /** Takes out what is over: called now and then, never by a look. */
  tidy(): void { const left = this.lasting(); if (left.length < this.file.size) this.file.replace(left) }
  private lasting(): Array<readonly [string, SaidToSeveral]> { return [...this.file].filter(([, { at }]) => this.now() - at < SAID_KEEP_MS) }
}

/** How one of them stands, in the words of a team's talk. */
export const standsAt = ({ taken_at, done_at, receipt, over, unsure }: Went): Pick<Said, 'state' | 'why' | 'taken_at' | 'done_at' | 'receipt'> => ({
  state: done_at !== undefined ? 'done' : over !== undefined ? 'dead' : taken_at !== undefined ? 'taken' : unsure === true ? 'unsure' : 'waiting',
  ...(over !== undefined && done_at === undefined ? { why: over.why } : {}), ...(taken_at !== undefined ? { taken_at } : {}), ...(done_at !== undefined ? { done_at } : {}), ...(receipt !== undefined ? { receipt } : {}),
})
/** What the newest page of a session, or that with those before it, says of the words with this number: nothing when it does not reach back to them. */
export function wentIn({ events, queued, now }: EventsPage, task: string, time: number): Went | undefined {
  const n = events.findIndex(one => one.type === 'user/message' && (one.data.source as { request_id?: unknown } | undefined)?.request_id === task)
  if (n < 0) return queued?.some(one => one.said === task || one.request_id === task) === true ? {} : undefined
  const after = events.slice(n + 1), end = after.find(one => one.type === 'turn/end'), last = after.findLast(one => one.type === 'assistant/message'), done = end ?? (now?.state !== undefined && now.state !== 'working' ? last : undefined)
  return { taken_at: events[n]!.time ?? time, ...(done === undefined ? {} : { done_at: done.time ?? time }) }
}

/** So many pages are looked through for words that are on none of the newer ones, and so far the clock of another machine may be off. */
const LOOK_PAGES = 20, CLOCKS_MS = 10 * 60_000
/**
 * How far words have come in a session: looked for from its newest page back to when they were said.
 * @returns `unsure` when they stand nowhere; nothing when the session cannot be read now.
 */
export async function lookFor(page: (before?: number) => Promise<EventsPage | undefined>, task: string, since: number, time: number): Promise<Went | undefined> {
  let newest: EventsPage | undefined, events: EventsPage['events'] = [], before: number | undefined
  for (let n = 0; n < LOOK_PAGES; n++) {
    const one = await page(before)
    if (one === undefined) return undefined
    newest ??= one; events = [...one.events, ...events]; before = one.next
    const went = wentIn({ ...newest, events }, task, time), first = events[0]?.time
    if (went !== undefined) return went
    if (before === undefined || first !== undefined && first < since - CLOCKS_MS) break
  }
  return { unsure: true }
}

export interface Refused { readonly status: number; readonly code: string; readonly error: string; readonly next?: string; readonly unknown?: readonly string[] }
export type Outcome = Pick<SentTo, 'state' | 'code' | 'error' | 'home' | keyof Hints>
export interface SayDeps {
  readonly book: SaidBook
  /** Say it to a session of this host, or of a machine that reports here. */
  readonly session: (session: string, task: string) => Promise<Outcome>
  /** Lay it into the mailbox of a CLI that is deposited here. */
  readonly mail: (handle: string, task: string) => Promise<Outcome>
  /** Whether that CLI has its mailbox here. */
  readonly deposited: (handle: string) => boolean
  /** Whether words can be said into the session of this member, which stands on the owner's list. */
  readonly speaks: (session: string) => boolean
  /** The host at which a member lives that is of another one. */
  readonly homeOf: (handle: string) => Promise<string | undefined>
  readonly now?: () => number
}

/** What is under way, by its number: the same once more waits for it. */
export class SayingNow extends Map<string, Promise<SaidToSeveral | Refused>> {}

export interface SayAsked { readonly by: string; readonly team: Team; readonly to: unknown; readonly text: string; readonly mode: unknown; readonly requestId: string; readonly delegate: string | null }

/** Say it to each of those that are named, or to nobody when one of them is none of the team. */
export async function sayToSeveral(d: SayDeps, running: SayingNow, { by, team, to, text, mode, requestId, delegate }: SayAsked): Promise<SaidToSeveral | Refused> {
  if (!Array.isArray(to) || to.length === 0 || to.length > SAY_TO_MAX || !to.every((one): one is string => typeof one === 'string' && one !== '')) return { status: 400, code: 'to', error: `to must name 1 to ${String(SAY_TO_MAX)} members`, next: 'pass to as handles of members, as GET /__dsh_a2a/user/teams gives them' }
  const named = [...new Set(to)], members = named.map(handle => team.members.find(one => one.handle === handle)), unknown = named.filter((_, n) => members[n] === undefined)
  if (unknown.length > 0) return { status: 409, code: 'not-in-team', error: 'some of these are not in the team; nobody was told', unknown }
  const id = `said-${sha(delegate, requestId).slice(0, 24)}`, key = sha(team.team, [...named].sort(), text, mode), before = d.book.get(id)
  if (before !== undefined && before.key !== key) return { status: 409, code: 'request-id-conflict', error: 'this request_id was used for other words, or for others' }
  const under = running.get(id)
  if (under !== undefined) return await under
  const run = (async (): Promise<SaidToSeveral | Refused> => {
    // Until it is known what came of it each counts as one that may have it, also when this host ends now.
    const said: SaidToSeveral = before ?? { id, team: team.name, at: (d.now ?? Date.now)(), delegate, by, key, ...words(text, TALK_TEXT_MAX), members: [] }
    const earlier = new Map(said.members.map(one => [one.to, one])), due = (members as TeamMember[]).filter(({ handle }) => (earlier.get(handle)?.state ?? 'failed') === 'failed')
    const row = ({ handle, name, session }: TeamMember, outcome: Outcome): SentTo => ({ to: handle, name, task: `${id}.${sha(handle).slice(0, 8)}`, ...(session !== undefined && reaches(session) ? { session } : {}), ...outcome })
    const told = new Map<string, SentTo>(), reaches = (session: string): boolean => session.startsWith('session-') || d.speaks(session)
    if (due.length > 0 && d.book.put(said, due.map(one => row(one, { state: 'unsure' }))) === undefined) {
      d.book.back(id, before)
      return { status: 503, code: 'not-kept', error: 'this host could not write down who is told; nobody was', next: 'look for the disk of this host, then send the same once more' }
    }
    await Promise.all(due.map(async one => {
      const { task, session } = row(one, { state: 'unsure' }); let came: Outcome
      try {
        const home = session === undefined && !d.deposited(one.handle) ? await d.homeOf(one.handle) : undefined
        came = session !== undefined ? await d.session(session, task)
          : d.deposited(one.handle) ? text.length > MAILBOX_TEXT_CAP ? { state: 'failed', code: 'too-long', error: `a mailbox takes ${String(MAILBOX_TEXT_CAP)} characters` } : await d.mail(one.handle, task)
            : home !== undefined ? { state: 'failed', code: 'other-host', error: 'this member lives at another host: say it there', home } : { state: 'failed', code: 'not-there', error: 'nobody here knows where this member is' }
      } catch { came = { state: 'unsure' } }
      // It may have been taken back, or read, before this host heard that it went.
      const { unsure, ...went } = d.book.get(id)?.members.find(({ to }) => to === one.handle)?.went ?? {}
      told.set(one.handle, { ...row(one, came), ...(Object.keys(went).length > 0 ? { went } : {}) }); d.book.put(said, [told.get(one.handle)!])
    }))
    return { ...said, members: named.map(handle => told.get(handle) ?? earlier.get(handle)!) }
  })()
  running.set(id, run)
  try { return await run } finally { running.delete(id) }
}
