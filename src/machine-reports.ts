/**
 * The sessions of machines that run no DSH. `a2a-net user report` there tells this host every minute what the sessions of its
 * harnesses are doing, and the owner's list (GET /__dsh_a2a/user/sessions) shows them beside this host's own. The harnesses keep
 * their files in a home folder: a machine with two of them, such as Windows and the Linux inside it, sends two reports.
 *
 * What a session said last and what it waits for are the owner's business. They are kept in one private file and go out on that
 * one list, which asks for the owner's proof: not in the state, not on the card, not to another host.
 * @module @nelsonlongxiang/dsh-open-a2a-net/machine-reports
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, posix, win32 } from 'node:path'
import { readClosedSessions, type ClosedSession } from './closed-sessions.ts'
import { readHeldRow, type HeldRow } from './harness-sessions.ts'
import type { Machine } from './machine.ts'
import { readMachineStatsReport, readSessionMemory, type MachineStatsEntry, type MachineStatsReport, type SessionMemory } from './machine-stats.ts'
import { questionsFrom } from './owner-asks.ts'
import { SESSIONS_MAX } from './report-limits.ts'
import type { BrokenOff } from './session-events-page.ts'
import { agentIn } from './superagent/host/owner-delegate-scope.ts'
import type { SessionGoal, SessionGoalWhy } from './user-sessions.ts'

/** A machine that has said nothing for so long is cut off. A session that says nothing is only idle. */
export const MACHINE_LOST_MS = 15 * 60_000
/** A machine that has said nothing for so long is forgotten. */
export const MACHINE_FORGOTTEN_MS = 7 * 24 * 60 * 60_000
export const REPORTS_MAX = 32
/** So long a session stays open to an agent when its machine does not see it (`cli/lets.mjs`), and so many may be. */
export const LET_UNSEEN_MS = 30 * 24 * 60 * 60_000, LETS_MAX = 200
/** So long a session may have been opened to an agent without this host having heard of it. */
const UNHEARD_MS = 5 * 60_000
export { REPORT_BODY_MAX_BYTES } from './report-limits.ts'
/** How much a row says of a session's last words. */
export const SAID_MAX = 2000

/** One question a session asks of a person, rebuilt field-by-field for the owner's list. */
export interface AskedQuestion { readonly id: string; readonly question: string; readonly header?: string; readonly detail?: string; readonly options?: ReadonlyArray<{ readonly label: string; readonly description?: string }>; readonly multiSelect?: boolean; readonly cut?: true }

/** One thing a session waits for its owner to decide. It stands until the session takes it off, whatever the session does meanwhile. */
export interface OwnerMatter {
  readonly what: string
  readonly by?: string
  readonly since: number
  /** Where in its log the session said next what it is about, as a page of events counts it (`seq`). */
  readonly seq?: number
  /** Of a session of this host: the tool call that asks, when DSH names it. */
  readonly call?: string
  /** Issued by this plugin (or a held ACP harness) when the question/approval can be answered through POST /__dsh_a2a/user/session/answer. */
  readonly key?: string; readonly questions?: readonly AskedQuestion[]; readonly until?: number
}

/** What a session in a window of that machine asks its user, when an answer can be handed over there. */
const asked = (value: unknown): { readonly questions?: readonly AskedQuestion[] } => { const questions = questionsFrom(value as Parameters<typeof questionsFrom>[0]); return questions === undefined ? {} : { questions } }

/** An agent that the owner lets speak to a session of another machine, and since when. Its words come with the delegate of the owner's that this was done with (`by`). */
export interface LetIn { readonly id: string; readonly name: string; readonly at: number; readonly by: string }
type Let = LetIn & { readonly session: string }
/** One of them, checked. */
export function letIn(value: unknown): LetIn | undefined {
  const { id, name, at, by } = object(value), who = agentIn({ id, name })
  return who !== null && time(at) && text(by, 128) ? { ...who, at, by } : undefined
}
/** Whether the owner lets this agent speak to a session of another machine, with words that come with this delegate. */
export const letsIn = ({ opened }: Pick<SessionElsewhere, 'opened'>, agent: string | undefined, by: string | null | undefined): boolean => opened?.some(one => one.id === agent && one.by === by) === true

const TURN = ['steer', 'queue', 'stop', 'recall', 'model', 'asks'] as const
/** With the turn a session is in: `steer` puts words into it, `queue` keeps them for its end, `stop` ends it, `recall` takes back waiting owner words; and `model`, what it runs on, can be chosen; so can `asks`, whether the owner is asked before each step, of one that was opened from here. `true`, or the word for why it cannot be done. */
export type TurnWays = Partial<Readonly<Record<typeof TURN[number], true | string>>>
/** One session of a harness, as its machine tells of it. */
export interface ReportedSession {
  /** `<harness>:<the harness's own session id>`. */
  readonly id: string
  readonly name: string
  readonly harness: string
  /** `working`, `idle`, or `stopped` with a `why`: `limit`, `error`, `dialog`, `exited`. */
  readonly state: string
  readonly why?: string
  /** When the limit that stopped it is over, as its harness was told. */
  readonly until?: number
  /** Since when its window has asked for leave to do something, once nobody has answered for ten minutes: the session itself may go on beside it. */
  readonly dialogSince?: number
  /** Since when words of its owner's that wait for it could have gone in, and what keeps them out: the session itself is not at work. */
  readonly stuck?: { readonly since: number; readonly why: string }
  /** When its window was closed, if the program there saw it open before; then `mute` is `exited`. */
  readonly closedAt?: number
  /** In a window: nobody is asked before a step there, or was when a person had it there last. */
  readonly skipped?: true
  /** Since when it has been at work. */
  readonly since?: number
  /** When it last did something while at work. */
  readonly activeAt?: number
  /** How its last turn broke off, when it did and no other has begun. */
  readonly failed?: BrokenOff
  readonly waiting?: readonly OwnerMatter[]
  readonly said?: { readonly text: string; readonly at: number }
  /** When something last happened in it. */
  readonly mtimeMs?: number
  /** Its machine types the owner's words into the window it runs in; or why not: `off` (not switched on there), `window` (it runs in none that this can be done in), `exited`. */
  readonly say?: true
  /** Present when the machine delivers owner text directly to a native client rather than window typing or ACP. */
  readonly delivery?: 'native'
  /** Present when a native client session (such as Pi Web) accepts uploaded images on its own route. */
  readonly nativeImages?: true
  readonly mute?: string
  /** What can be done there with the turn it is in, and why something cannot. */
  readonly ways?: TurnWays
  /** Its machine gives files of it to the owner (`a2a-net user report --files`). */
  readonly files?: true
  /** Its machine can rename this session from here (`POST /__dsh_a2a/user/session/rename`). */
  readonly rename?: true
  /** Its machine keeps a standing goal for it when the owner sets one (`/goal …`), and how far that is. */
  readonly goals?: true
  readonly goal?: SessionGoal
  /** Present when this session is opened and managed by `a2a-net user report --open` (`HeldRow`). */
  readonly folder?: string
  readonly asksFirst?: boolean
  readonly asksSince?: HeldRow['asksSince']
  readonly queued?: number
  readonly asks?: HeldRow['asks']
  /** Memory footprint of this session (measured process tree, shared server group, or DSH estimate). */
  readonly memory?: SessionMemory
}
/** Whether a reported session is opened and managed by `a2a-net user report --open`. */
export const isHeldSession = (row: Pick<ReportedSession, 'folder' | 'asksFirst'>): boolean => row.folder !== undefined && typeof row.asksFirst === 'boolean'
/** A reported session as the list takes it. `reporter` is for this host alone: who can be asked for a page of it. */
export interface SessionElsewhere extends ReportedSession {
  readonly machine: Machine & { readonly seenAt: number }
  readonly reporter: string
  readonly images?: true
  /** True when the reporting machine's client supports the session rename protocol. */
  readonly renames?: true
  /** Whether its machine lets agents speak to a session when the owner opens it to them, and to which this one is open. */
  readonly lets?: true
  readonly opened?: readonly LetIn[]
  /** More than one report carries this session id: nobody knows on which machine it is. Its pages, prompts and files are refused. */
  readonly ambiguous?: true
}
/**
 * What the owner can do from here with the turn of a session another machine tells of, and with its model; and whether they can open it to an agent of theirs (`lets`).
 * @param says - whether that machine waits here for words, and `does` for something to be done.
 */
export function turnWays(row: SessionElsewhere, says: boolean, does: boolean): TurnWays & { readonly lets: true | string } {
  const held = isHeldSession(row)
  const not = row.ambiguous ? 'ambiguous' : row.state === 'lost' ? 'lost' : row.mute ?? (row.say === true ? undefined : row.why === 'dialog' ? 'dialog' : 'off')
  // Only Claude Code has a list to choose from, and in its own window alone.
  const model = held || row.harness !== 'claude-code' || row.delivery === 'native' ? 'no-entry' : not ?? row.ways?.model ?? 'older'
  // Whom it is open to stands beside the session: a question in its window is not in the way of that.
  const lets = not !== undefined && not !== 'dialog' ? not : row.lets !== true ? 'older' : does ? true : 'lost'
  if (not !== undefined) {
    // Recalling a held/expired message never types into a window, so neither `off` (no-typing / no `--say`) nor `exited` (it is closed) disables recall when advertised.
    const canRecall = (not === 'off' || not === 'exited') && row.ways?.recall === true ? (does ? true : 'lost') : not
    return { steer: not, stop: not, recall: canRecall, model, ...(held ? { asks: not } : {}), lets }
  }
  // A session opened from here takes words when its turn is over, and could be stopped before its machine said so in this field.
  // An older reporter that omits `recall` cannot recall (`older`).
  const { asks = 'older', ...told } = row.ways ?? {}
  const base: TurnWays = row.ways !== undefined ? told : (held ? { steer: 'no-entry', queue: true, stop: true, recall: 'older' } : { steer: 'older', stop: 'older', recall: 'older' })
  const ways: TurnWays = { ...base, recall: base.recall ?? 'older', model, ...(held ? { asks } : {}) }
  return { ...Object.fromEntries(TURN.flatMap(way => ways[way] === undefined ? [] : [[way, ways[way] === true && !(way === 'steer' || way === 'queue' ? says : does) ? 'lost' : ways[way]]])), lets }
}
/** One reachable machine that runs `user report --open` and can open new or closed ACP sessions in its allowed folders. */
export interface MachineOpener {
  readonly machine: Machine & { readonly seenAt: number }
  readonly home: string
  readonly reporter: string
  readonly opens: readonly string[]
  readonly folders: readonly string[]
  /** The sessions closed last in those folders; not there when its program is older and goes on with none. */
  readonly closed?: readonly ClosedSession[]
}
export interface MachineReport {
  readonly machine: Machine
  /** Which home folder on it (`homeNumber`). */
  readonly home: string
  readonly sessions: readonly ReportedSession[]
  /** Installed openable harness ids reported by `a2a-net user report --open`. */
  readonly opens?: readonly string[]
  /** Allowed + recent working directories reported by `a2a-net user report --open`. */
  readonly folders?: readonly string[]
  /** Recent closed native sessions inside allowed folders reported by `a2a-net user report --open`. */
  readonly closed?: readonly ClosedSession[]
  /** True when the reporting machine's client supports receiving images alongside owner prompts. */
  readonly images?: true
  /** True when the reporting machine's client supports renaming sessions. */
  readonly renames?: true
  /** Optional machine resource sample (CPU, RAM, DSH hosts), refreshed every 15 minutes. */
  readonly stats?: MachineStatsReport
  /** Every session that is open to an agent there, told of or not; not there when its program is older and opens none. */
  readonly lets?: readonly Let[]
}

const GOAL_WHY: ReadonlySet<unknown> = new Set<SessionGoalWhy>(['paused', 'disarmed', 'blocked', 'round-limit', 'complete'])
const indexedChat = (harness: string): boolean => harness === 'codex' || harness === 'pi-web'
const WORD = /^[a-z0-9][a-z0-9-]{0,31}$/
/** The id of a session another machine tells of. */
export const REPORTED_ID_SHAPE = /^[a-z0-9][a-z0-9-]{0,31}:[A-Za-z0-9._:-]{1,128}$/
const KEY = /^[0-9a-f]{12}$/
const text = (value: unknown, most: number): value is string => typeof value === 'string' && value.trim() !== '' && [...value].length <= most
/** A name stands on one line, in a terminal too. */
const line = (value: unknown): unknown => typeof value === 'string' ? value.replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').trim() : value
const time = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}

/** How far a goal is that a machine keeps for a session (never includes objective text). */
function readGoal(value: unknown): SessionGoal | undefined {
  const { state, why, rounds, maxRounds } = object(value), count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
  if ((state !== 'active' && state !== 'stopped') || !count(rounds) || !count(maxRounds) || maxRounds < 1) return undefined
  return { state, ...(state === 'stopped' && GOAL_WHY.has(why) ? { why: why as SessionGoalWhy } : {}), rounds, maxRounds }
}

/** One session of a report, built anew from the fields that are known; or the name of the first that is not as it should be. */
function readSession(value: unknown): ReportedSession | string {
  const s = object(value), said = object(s.said), name = line(s.name)
  if (typeof s.harness !== 'string' || !WORD.test(s.harness)) return 'harness'
  if (typeof s.id !== 'string' || !REPORTED_ID_SHAPE.test(s.id) || !s.id.startsWith(`${s.harness}:`)) return 'id'
  if (!text(name, 200)) return 'name'
  if (typeof s.state !== 'string' || !WORD.test(s.state)) return 'state'
  if (s.why !== undefined && (typeof s.why !== 'string' || !WORD.test(s.why))) return 'why'
  if (s.until !== undefined && !time(s.until)) return 'until'
  if (s.dialogSince !== undefined && !time(s.dialogSince)) return 'dialogSince'
  const stuck = s.stuck === undefined ? undefined : object(s.stuck)
  if (stuck !== undefined && !(time(stuck.since) && typeof stuck.why === 'string' && WORD.test(stuck.why))) return 'stuck'
  if (s.closedAt !== undefined && !time(s.closedAt)) return 'closedAt'
  if (s.since !== undefined && !time(s.since)) return 'since'
  if (s.activeAt !== undefined && !time(s.activeAt)) return 'activeAt'
  const failed = s.failed === undefined ? undefined : object(s.failed)
  if (failed !== undefined && !(text(failed.code, 64) && time(failed.at) && (failed.after === undefined || (Number.isSafeInteger(failed.after) && (failed.after as number) >= 0)))) return 'failed'
  if (s.said !== undefined && !(text(said.text, SAID_MAX) && time(said.at))) return 'said'
  if (s.mtimeMs !== undefined && !time(s.mtimeMs)) return 'mtimeMs'
  const waiting = s.waiting === undefined ? [] : Array.isArray(s.waiting) && s.waiting.length <= 16 ? s.waiting.map(object).map((m): Record<string, unknown> => ({ ...m, what: line(m.what) })) : undefined
  if (waiting === undefined || !waiting.every(m => text(m.what, 500) && time(m.since) && (m.seq === undefined || (Number.isSafeInteger(m.seq) && (m.seq as number) >= 0)) && (m.by === undefined || (typeof m.by === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(m.by))) && (m.key === undefined || text(m.key, 200)))) return 'waiting'
  const told = object(s.ways), ways = TURN.flatMap(way => told[way] === true || (typeof told[way] === 'string' && WORD.test(told[way])) ? [[way, told[way]] as const] : [])
  const goal = s.goal === undefined ? undefined : readGoal(s.goal)
  if (s.goal !== undefined && goal === undefined) return 'goal'
  const indexed = indexedChat(s.harness)
  const native = (indexed || s.harness === 'claude-code') && s.delivery === 'native' && s.say === true &&
    s.mute === undefined && s.why !== 'dialog' && s.why !== 'exited' && /^[\w-]+:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(s.id)
  let held: HeldRow | undefined
  if (s.folder !== undefined || s.asksFirst !== undefined || s.queued !== undefined || s.asks !== undefined) {
    if (indexed || native) return 'held'
    held = readHeldRow(s)
    if (held === undefined) return 'held'
  }
  const memory = readSessionMemory(s.memory)
  return {
    id: s.id, name, harness: s.harness, state: s.state, ...(s.why !== undefined ? { why: s.why } : {}), ...(s.why === 'limit' && s.until !== undefined ? { until: s.until as number } : {}), ...(s.dialogSince !== undefined ? { dialogSince: s.dialogSince as number } : {}), ...(stuck !== undefined ? { stuck: { since: stuck.since as number, why: stuck.why as string } } : {}), ...(s.why === 'exited' && s.closedAt !== undefined ? { closedAt: s.closedAt as number } : {}), ...(held === undefined && s.skipped === true ? { skipped: true as const } : {}), ...(s.since !== undefined ? { since: s.since as number } : {}),
    ...(s.activeAt !== undefined ? { activeAt: s.activeAt as number } : {}),
    ...(failed !== undefined ? { failed: { code: failed.code as string, at: failed.at as number, ...(failed.after !== undefined ? { after: failed.after as number } : {}) } } : {}),
    ...(waiting.length > 0 ? { waiting: waiting.map(m => ({ what: m.what as string, ...(m.by !== undefined ? { by: m.by as string } : {}), since: m.since as number, ...(m.seq !== undefined ? { seq: m.seq as number } : {}), ...(m.key !== undefined ? { key: m.key as string, ...asked(m.questions) } : {}) })) } : {}),
    ...(s.said !== undefined ? { said: { text: said.text as string, at: said.at as number } } : {}), ...(s.mtimeMs !== undefined ? { mtimeMs: s.mtimeMs as number } : {}),
    ...(native ? { say: true, delivery: 'native' as const, ...(s.harness === 'pi-web' && (s.images === true || s.nativeImages === true) ? { nativeImages: true as const } : {}) } : indexed || s.delivery !== undefined ? {} : s.say === true ? { say: true } : typeof s.mute === 'string' && WORD.test(s.mute) ? { mute: s.mute } : {}),
    ...(ways.length > 0 ? { ways: Object.fromEntries(ways) } : {}), ...(s.files === true ? { files: true } : {}),
    ...(s.rename === true && held === undefined && (indexed || (s.mute === undefined && s.why !== 'exited' && s.why !== 'dialog')) ? { rename: true as const } : {}),
    ...(held === undefined && ((s.harness === 'codex' && native) || ((s.harness === 'claude-code' || s.harness === 'antigravity') && !native)) ? { ...(s.goals === true && s.say === true ? { goals: true as const } : {}), ...(goal === undefined ? {} : { goal }) } : {}),
    ...(held !== undefined ? held : {}),
    ...(memory !== undefined ? { memory } : {}),
  }
}

/**
 * Read a report. Everything in it is checked: it ends up on the owner's page. A session that is not as it should be is left out
 * and named, and does not take the others with it.
 * @returns the report and the first few that were left out, or the name of the field without which there is no report.
 */
export function readMachineReport(body: unknown): { readonly report: MachineReport; readonly left: ReadonlyArray<{ readonly at: number; readonly field: string }> } | string {
  const { machine, home, sessions, opens: rawOpens, folders: rawFolders, closed: rawClosed, images: rawImages, renames: rawRenames, stats: rawStats, lets: rawLets } = object(body), { id } = object(machine), name = line(object(machine).name)
  if (typeof id !== 'string' || !KEY.test(id)) return 'machine.id'
  if (!text(name, 100)) return 'machine.name'
  if (typeof home !== 'string' || !KEY.test(home)) return 'home'
  if (!Array.isArray(sessions)) return 'sessions'
  const rows: ReportedSession[] = [], left: Array<{ at: number; field: string }> = []
  for (const [at, value] of sessions.entries()) {
    const row = rows.length < SESSIONS_MAX ? readSession(value) : 'number'
    if (typeof row !== 'string') rows.push(row); else if (left.length < 8) left.push({ at, field: row })
  }
  const opens = Array.isArray(rawOpens)
    ? [...new Set(rawOpens.filter((h): h is string => typeof h === 'string' && WORD.test(h) && !indexedChat(h)).slice(0, 16))]
    : undefined
  const isAbsFolder = (v: unknown): v is string =>
    typeof v === 'string' && v.length > 0 && v.length <= 1024 && !v.includes('\0') && !/[\r\n]/.test(v) && (posix.isAbsolute(v) || win32.isAbsolute(v))
  const folders = Array.isArray(rawFolders)
    ? [...new Set(rawFolders.filter(isAbsFolder).slice(0, 20))]
    : undefined
  const closed = readClosedSessions(rawClosed)?.filter(({ id }) => !indexedChat(id.split(':', 1)[0]!))
  const read = readMachineStatsReport(rawStats), reporter = read?.versions?.reporter
  // Which version the host runs only the host itself says.
  const stats = read === undefined ? undefined : { ...read, versions: reporter === undefined ? undefined : { reporter } }
  const lets = !Array.isArray(rawLets) ? undefined : rawLets.slice(0, LETS_MAX).flatMap(one => {
    const { session } = object(one), its = letIn(one)
    return typeof session === 'string' && REPORTED_ID_SHAPE.test(session) && its !== undefined ? [{ session, ...its }] : []
  })
  return {
    report: {
      machine: { id, name }, home, sessions: rows,
      ...(opens !== undefined && opens.length > 0 ? { opens } : {}),
      ...(folders !== undefined && folders.length > 0 ? { folders } : {}),
      ...(closed !== undefined ? { closed } : {}),
      ...(rawImages === true ? { images: true as const } : {}),
      ...(rawRenames === true ? { renames: true as const } : {}),
      ...(stats !== undefined ? { stats } : {}),
      ...(lets !== undefined ? { lets } : {}),
    },
    left,
  }
}

/** Whose report it is: one home folder on one machine. */
export const reporterOf = (machine: string, home: string): string => `${machine}-${home}`
interface Told extends MachineReport {
  readonly seenAt: number
  /** The owner's delegate it came with; '' for the owner's own login. */
  readonly by: string
  /** What the owner has closed to an agent there, until the list of that machine does not have it any more. */
  readonly shut?: readonly Shut[]
}
/** `at`: since when the last was open that this is about. Without it, one that this host has not heard of yet. */
interface Shut { readonly session: string; readonly agent: string; readonly noted: number; readonly at?: number }
const isAbout = (shut: Shut, one: Let): boolean => one.session === shut.session && one.id === shut.agent && (shut.at === undefined || one.at <= shut.at)
const readShut = (value: unknown): readonly Shut[] => (Array.isArray(value) ? value : []).flatMap(one => {
  const { session, agent, noted, at } = object(one)
  return text(session, 200) && text(agent, 64) && time(noted) && (at === undefined || time(at)) ? [{ session, agent, noted, ...(at === undefined ? {} : { at }) }] : []
})

/** To whom a session is open, for its row: nothing when it is to nobody. */
const openTo = (open: readonly Let[], id: string): { readonly opened?: readonly LetIn[] } => { const its = open.filter(one => one.session === id).map(({ session: _, ...one }) => one); return its.length === 0 ? {} : { opened: its } }

/** What was told last from each home. A report has all its sessions at once, so the last one stands for it whole. */
export class MachineReports {
  private readonly last = new Map<string, Told>()

  /**
   * @param path - `<dsh-home>/a2a/machine-reports.json`; empty = memory only.
   * @param ended - whether a delegate is known to be the owner's no more: what was opened to an agent with such a one is closed.
   */
  constructor(private readonly path: string, private readonly now: () => number = () => Date.now(), private readonly ended: (delegate: string) => boolean = () => false) {
    try {
      for (const row of JSON.parse(readFileSync(path, 'utf8')) as unknown[]) {
        const read = readMachineReport(row), { seenAt, by, shut } = object(row)
        if (typeof read !== 'string' && time(seenAt)) this.last.set(reporterOf(read.report.machine.id, read.report.home), { ...read.report, seenAt, by: String(by), shut: readShut(shut) })
      }
    } catch { /* none yet, or not readable: the next minute's reports write it anew */ }
  }

  /** Whether this reporter has told of its sessions lately, with this delegate. */
  hears(reporter: string, by: string): boolean {
    const told = this.last.get(reporter)
    return told !== undefined && told.by === by && this.now() - told.seenAt <= MACHINE_LOST_MS
  }

  /**
   * Take a report in place of the last one from there.
   * @returns false when too many report here to take another.
   */
  take(report: MachineReport, by: string): boolean {
    const now = this.now(), reporter = reporterOf(report.machine.id, report.home)
    // One that comes back later still has to hear what was closed meanwhile.
    for (const [key, row] of this.last) if (now - row.seenAt > (row.shut?.length ? LET_UNSEEN_MS : MACHINE_FORGOTTEN_MS)) this.last.delete(key)
    const prev = this.last.get(reporter)
    if (prev === undefined && this.last.size >= REPORTS_MAX) return false
    const stats = report.stats ?? prev?.stats
    const shut = report.lets === undefined ? prev?.shut : prev?.shut?.flatMap(note => {
      const one = report.lets!.find(each => isAbout(note, each))
      return one !== undefined ? [{ ...note, at: one.at }] : note.at === undefined && now - note.noted < UNHEARD_MS ? [note] : []
    })
    this.last.set(reporter, { ...report, ...(stats !== undefined ? { stats } : {}), seenAt: now, by, ...(shut !== undefined && shut.length > 0 ? { shut } : {}) })
    this.save()
    return true
  }

  private save(): void {
    if (this.path !== '') {
      mkdirSync(dirname(this.path), { recursive: true })
      writeFileSync(`${this.path}.tmp`, JSON.stringify([...this.last.values()]), { mode: 0o600 })
      chmodSync(`${this.path}.tmp`, 0o600)
      renameSync(`${this.path}.tmp`, this.path)
    }
  }

  /** What of that machine's list still stands here: not what the owner has closed, and not what was opened with a delegate that is theirs no more. */
  private open({ lets = [], shut = [] }: Told): readonly Let[] {
    const ended = new Set([...new Set(lets.map(({ by }) => by))].filter(by => this.ended(by)))
    return lets.filter(one => !shut.some(note => isAbout(note, one)) && !ended.has(one.by))
  }

  /** What a machine has open by its last report, and is to close. */
  closes(reporter: string): ReadonlyArray<{ readonly session: string; readonly agent: string; readonly at: number }> {
    const told = this.last.get(reporter), open = told === undefined ? [] : this.open(told)
    return (told?.lets ?? []).filter(one => !open.includes(one)).map(({ session, id, at }) => ({ session, agent: id, at }))
  }

  /** The machines on which a session may be open to an agent: those that tell of it, or have it on their list; `older`: its program opens none. */
  where(session: string, agent: string): ReadonlyArray<{ readonly reporter: string; readonly machine: Machine; readonly older: boolean }> {
    return [...this.last].flatMap(([reporter, { machine, sessions, lets }]) => sessions.some(({ id }) => id === session) || lets?.some(one => one.session === session && one.id === agent) ? [{ reporter, machine, older: lets === undefined }] : [])
  }

  /** The owner closes a session to an agent (`on: false`): nothing here has it open any more, and a machine that cannot be reached now hears of it with its next report. Or they open it, whatever they closed before. */
  lets(session: string, agent: string, on: boolean): void {
    for (const { reporter } of this.where(session, agent)) {
      const told = this.last.get(reporter)!, others = (told.shut ?? []).filter(one => one.session !== session || one.agent !== agent || (on && one.at !== undefined)), at = told.lets?.find(one => one.session === session && one.id === agent)?.at
      this.last.set(reporter, { ...told, shut: on ? others : [...others, { session, agent, noted: this.now(), ...(at === undefined ? {} : { at }) }] })
    }
    this.save()
  }

  /** Every reported session with its machine and who told of it; those nobody has told of for too long are `lost`. */
  sessions(): readonly SessionElsewhere[] {
    const now = this.now()
    const all: SessionElsewhere[] = [...this.last].filter(([, row]) => now - row.seenAt <= MACHINE_FORGOTTEN_MS).flatMap(([reporter, told]) => { const { machine, seenAt, sessions, images, renames, lets } = told, open = this.open(told); return sessions.map(({ why, until, dialogSince, stuck, since, activeAt, failed, asks, queued, ...session }) => ({
      ...session, ...(now - seenAt > MACHINE_LOST_MS ? { state: 'lost' } : { ...(why === undefined ? {} : { why }), ...(until === undefined ? {} : { until }), ...(dialogSince === undefined ? {} : { dialogSince }), ...(stuck === undefined ? {} : { stuck }), ...(since === undefined ? {} : { since }), ...(activeAt === undefined ? {} : { activeAt }), ...(failed === undefined ? {} : { failed }), ...(asks === undefined ? {} : { asks }), ...(queued === undefined ? {} : { queued }) }), machine: { ...machine, seenAt }, reporter, ...(images === true ? { images: true as const } : {}), ...(renames === true ? { renames: true as const } : {}),
      ...(lets === undefined ? {} : { lets: true as const }), ...openTo(open, session.id),
    })) })
    // A session's log may lie on another machine too, from which its owner has moved: where its window is closed it gives way to one that is open, or to the one in which something happened last of those that can still be read.
    const first = new Map<string, SessionElsewhere>(), rank = (row: SessionElsewhere): number => row.mute === 'exited' ? (row.mtimeMs ?? 0) - (row.state === 'lost' ? Number.MAX_SAFE_INTEGER : 0) : Infinity
    for (const row of all) { const one = first.get(row.id); if (one === undefined || rank(row) > rank(one)) first.set(row.id, row) }
    const rows = all.filter(row => row.mute !== 'exited' || first.get(row.id) === row), seen = new Set<string>(), repeated = new Set<string>()
    for (const { id } of rows) { if (seen.has(id)) repeated.add(id); seen.add(id) }
    return repeated.size === 0 ? rows : rows.map(row => repeated.has(row.id) ? { ...row, ambiguous: true as const } : row)
  }

  /** Reachable machines that advertised openable harnesses and allowed folders (`user report --open`). */
  openers(hearsDoes: (reporter: string) => boolean): readonly MachineOpener[] {
    const now = this.now()
    return [...this.last].flatMap(([reporter, row]) => {
      if (now - row.seenAt > MACHINE_LOST_MS || !hearsDoes(reporter)) return []
      if (!row.opens?.length || !row.folders?.length) return []
      return [{ machine: { ...row.machine, seenAt: row.seenAt }, home: row.home, reporter, opens: row.opens, folders: row.folders, ...(row.closed !== undefined ? { closed: row.closed } : {}) }]
    })
  }

  /** The name of a machine that has reported here, even if it is away now, for clearer open refusals. */
  knownAs(machineId: unknown, home: unknown): string | undefined {
    const now = this.now()
    return [...this.last.values()].find(row => row.machine.id === machineId && row.home === home && now - row.seenAt <= MACHINE_FORGOTTEN_MS)?.machine.name
  }

  /** Machine resource snapshots from every reporting home still remembered (preserving original `at` even when >40 min stale). */
  statsEntries(): readonly MachineStatsEntry[] {
    const now = this.now()
    return [...this.last.values()].flatMap(row => {
      if (now - row.seenAt > MACHINE_FORGOTTEN_MS || row.stats === undefined) return []
      return [{ id: row.machine.id, name: row.machine.name, ...row.stats }]
    })
  }
}
