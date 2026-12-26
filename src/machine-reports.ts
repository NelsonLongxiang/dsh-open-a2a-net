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
import { dirname } from 'node:path'
import type { Machine } from './machine.ts'

/** A machine that has said nothing for so long is cut off. A session that says nothing is only idle. */
export const MACHINE_LOST_MS = 15 * 60_000
/** A machine that has said nothing for so long is forgotten. */
export const MACHINE_FORGOTTEN_MS = 7 * 24 * 60 * 60_000
export const REPORTS_MAX = 32
export const REPORT_BODY_MAX_BYTES = 2 * 1024 * 1024
const SESSIONS_MAX = 200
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
  /** Issued by this plugin when the question can be answered through POST /__dsh_a2a/user/session/answer. */
  readonly key?: string; readonly questions?: readonly AskedQuestion[]; readonly until?: number
}

/** One session of a harness, as its machine tells of it. */
export interface ReportedSession {
  /** `<harness>:<the harness's own session id>`. */
  readonly id: string
  readonly name: string
  readonly harness: string
  /** `working`, `idle`, or `stopped` with a `why`: `limit`, `error`, `dialog`, `exited`. */
  readonly state: string
  readonly why?: string
  /** Since when it has been at work. */
  readonly since?: number
  readonly waiting?: readonly OwnerMatter[]
  readonly said?: { readonly text: string; readonly at: number }
  /** When something last happened in it. */
  readonly mtimeMs?: number
  /** Its machine types the owner's words into the window it runs in; or why not: `off` (not switched on there), `window` (it runs in none that this can be done in), `exited`. */
  readonly say?: true
  readonly mute?: string
}
/** A reported session as the list takes it. `reporter` is for this host alone: who can be asked for a page of it. */
export interface SessionElsewhere extends ReportedSession { readonly machine: Machine & { readonly seenAt: number }; readonly reporter: string }
export interface MachineReport {
  readonly machine: Machine
  /** Which home folder on it (`homeNumber`). */
  readonly home: string
  readonly sessions: readonly ReportedSession[]
}

const WORD = /^[a-z0-9][a-z0-9-]{0,31}$/
/** The id of a session another machine tells of. */
export const REPORTED_ID_SHAPE = /^[a-z0-9][a-z0-9-]{0,31}:[A-Za-z0-9._:-]{1,128}$/
const KEY = /^[0-9a-f]{12}$/
const text = (value: unknown, most: number): value is string => typeof value === 'string' && value.trim() !== '' && [...value].length <= most
/** A name stands on one line, in a terminal too. */
const line = (value: unknown): unknown => typeof value === 'string' ? value.replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').trim() : value
const time = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}

/** One session of a report, built anew from the fields that are known; or the name of the first that is not as it should be. */
function readSession(value: unknown): ReportedSession | string {
  const s = object(value), said = object(s.said), name = line(s.name)
  if (typeof s.harness !== 'string' || !WORD.test(s.harness)) return 'harness'
  if (typeof s.id !== 'string' || !REPORTED_ID_SHAPE.test(s.id) || !s.id.startsWith(`${s.harness}:`)) return 'id'
  if (!text(name, 200)) return 'name'
  if (typeof s.state !== 'string' || !WORD.test(s.state)) return 'state'
  if (s.why !== undefined && (typeof s.why !== 'string' || !WORD.test(s.why))) return 'why'
  if (s.since !== undefined && !time(s.since)) return 'since'
  if (s.said !== undefined && !(text(said.text, SAID_MAX) && time(said.at))) return 'said'
  if (s.mtimeMs !== undefined && !time(s.mtimeMs)) return 'mtimeMs'
  const waiting = s.waiting === undefined ? [] : Array.isArray(s.waiting) && s.waiting.length <= 16 ? s.waiting.map(object).map((m): Record<string, unknown> => ({ ...m, what: line(m.what) })) : undefined
  if (waiting === undefined || !waiting.every(m => text(m.what, 500) && time(m.since) && (m.seq === undefined || (Number.isSafeInteger(m.seq) && (m.seq as number) >= 0)) && (m.by === undefined || (typeof m.by === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(m.by))))) return 'waiting'
  return {
    id: s.id, name, harness: s.harness, state: s.state, ...(s.why !== undefined ? { why: s.why } : {}), ...(s.since !== undefined ? { since: s.since as number } : {}),
    ...(waiting.length > 0 ? { waiting: waiting.map(m => ({ what: m.what as string, ...(m.by !== undefined ? { by: m.by as string } : {}), since: m.since as number, ...(m.seq !== undefined ? { seq: m.seq as number } : {}) })) } : {}),
    ...(s.said !== undefined ? { said: { text: said.text as string, at: said.at as number } } : {}), ...(s.mtimeMs !== undefined ? { mtimeMs: s.mtimeMs as number } : {}),
    ...(s.say === true ? { say: true } : typeof s.mute === 'string' && WORD.test(s.mute) ? { mute: s.mute } : {}),
  }
}

/**
 * Read a report. Everything in it is checked: it ends up on the owner's page. A session that is not as it should be is left out
 * and named, and does not take the others with it.
 * @returns the report and the first few that were left out, or the name of the field without which there is no report.
 */
export function readMachineReport(body: unknown): { readonly report: MachineReport; readonly left: ReadonlyArray<{ readonly at: number; readonly field: string }> } | string {
  const { machine, home, sessions } = object(body), { id } = object(machine), name = line(object(machine).name)
  if (typeof id !== 'string' || !KEY.test(id)) return 'machine.id'
  if (!text(name, 100)) return 'machine.name'
  if (typeof home !== 'string' || !KEY.test(home)) return 'home'
  if (!Array.isArray(sessions)) return 'sessions'
  const rows: ReportedSession[] = [], left: Array<{ at: number; field: string }> = []
  for (const [at, value] of sessions.entries()) {
    const row = rows.length < SESSIONS_MAX ? readSession(value) : 'number'
    if (typeof row !== 'string') rows.push(row); else if (left.length < 8) left.push({ at, field: row })
  }
  return { report: { machine: { id, name }, home, sessions: rows }, left }
}

/** Whose report it is: one home folder on one machine. */
export const reporterOf = (machine: string, home: string): string => `${machine}-${home}`
interface Told extends MachineReport {
  readonly seenAt: number
  /** The owner's delegate it came with; '' for the owner's own login. */
  readonly by: string
}

/** What was told last from each home. A report has all its sessions at once, so the last one stands for it whole. */
export class MachineReports {
  private readonly last = new Map<string, Told>()

  /** @param path - `<dsh-home>/a2a/machine-reports.json`; empty = memory only. */
  constructor(private readonly path: string, private readonly now: () => number = () => Date.now()) {
    try {
      for (const row of JSON.parse(readFileSync(path, 'utf8')) as unknown[]) {
        const read = readMachineReport(row), { seenAt, by } = object(row)
        if (typeof read !== 'string' && time(seenAt)) this.last.set(reporterOf(read.report.machine.id, read.report.home), { ...read.report, seenAt, by: String(by) })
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
    for (const [key, row] of this.last) if (now - row.seenAt > MACHINE_FORGOTTEN_MS) this.last.delete(key)
    if (!this.last.has(reporter) && this.last.size >= REPORTS_MAX) return false
    this.last.set(reporter, { ...report, seenAt: now, by })
    if (this.path !== '') {
      mkdirSync(dirname(this.path), { recursive: true })
      writeFileSync(`${this.path}.tmp`, JSON.stringify([...this.last.values()]), { mode: 0o600 })
      chmodSync(`${this.path}.tmp`, 0o600)
      renameSync(`${this.path}.tmp`, this.path)
    }
    return true
  }

  /** Every reported session with its machine and who told of it; those nobody has told of for too long are `lost`. */
  sessions(): readonly SessionElsewhere[] {
    const now = this.now()
    return [...this.last].filter(([, row]) => now - row.seenAt <= MACHINE_FORGOTTEN_MS).flatMap(([reporter, { machine, seenAt, sessions }]) => sessions.map(({ why, since, ...session }) => ({
      ...session, ...(now - seenAt > MACHINE_LOST_MS ? { state: 'lost' } : { ...(why === undefined ? {} : { why }), ...(since === undefined ? {} : { since }) }), machine: { ...machine, seenAt }, reporter,
    })))
  }
}
