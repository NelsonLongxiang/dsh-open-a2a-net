/**
 * What this host asks a machine that opens no port. The report program there (`a2a-net user report --interval`) waits here for the next
 * question and brings what came of it: a page of a session, read from the log on its own disk, how it went to type the owner's words
 * into a session's window (`--say`), a held-session action (`--open`), or a file of a session (`--files`). All pass through this host's memory and are kept nowhere.
 * @module @nelsonlongxiang/dsh-open-a2a-net/machine-asks
 */
import { randomUUID } from 'node:crypto'
import { readDid, type HarnessDid, type HarnessDoes } from './harness-sessions.ts'
import type { BrowserMark } from './machine-say.ts'

/** How long a machine waits here before it asks anew. */
export const MACHINE_WAIT_MS = 25_000
/** How long whoever asks waits for a machine. */
export const MACHINE_ANSWER_MS = 10_000
/** How long whoever asks for something to be done waits: a harness may have to start first. */
export const MACHINE_DOES_MS = 30_000
/** A page is at most a megabyte of characters. */
export const ANSWER_BODY_MAX_BYTES = 4 * 1024 * 1024
/** A machine that waited here this long ago is taken to come back at once: between two waits it reads a page. */
const AWAY_MS = 30_000
/** Questions that may stand in one line. */
const LINE_MOST = 16
const UNREADABLE_DID: HarnessDid = { ok: false, code: 'failed' }

/** What is asked for. Each has a line of its own: files and pages that are long on their way do not hold up the owner's words or session actions. */
export type AskedFor = 'page' | 'say' | 'does' | 'file'
/** What a machine says it comes for. */
export const askedFor = (value: string | null): AskedFor => value === 'say' || value === 'does' || value === 'file' ? value : 'page'
/** A question for a machine: about one session (page/say/file), or an action on a held ACP session (`does`). */
export type MachineAsk = { readonly id: string } & ({ readonly session: string; readonly does?: undefined } | { readonly does: HarnessDoes; readonly request?: string; readonly browser?: BrowserMark })
interface Line { readonly asks: MachineAsk[]; readonly waits: Array<(ask: MachineAsk | undefined) => void>; at: number }

export class MachineAsks {
  private readonly lines = new Map<string, Line>()
  private readonly open = new Map<string, (answer: object | undefined) => void>()
  constructor(private readonly now: () => number = () => Date.now()) {}

  /** The next question for a reporter (`reporterOf`); undefined when none came in `ms`, or when whoever waits has gone. */
  async next(reporter: string, gone: AbortSignal, what: AskedFor = 'page', ms = MACHINE_WAIT_MS): Promise<MachineAsk | undefined> {
    const at = this.now()
    for (const [k, l] of this.lines) if (l.asks.length === 0 && l.waits.length === 0 && at - l.at >= AWAY_MS) this.lines.delete(k)
    const line: Line = this.lines.get(`${reporter} ${what}`) ?? { asks: [], waits: [], at }
    this.lines.set(`${reporter} ${what}`, line)
    line.at = at
    const ready = line.asks.shift()
    if (ready !== undefined) return ready
    return await new Promise(resolve => {
      const give = (ask: MachineAsk | undefined): void => {
        clearTimeout(timer); gone.removeEventListener('abort', leave)
        line.waits.splice(line.waits.indexOf(give), 1)
        line.at = this.now(); resolve(ask)
      }
      const leave = (): void => give(undefined), timer = setTimeout(leave, ms)
      line.waits.push(give)
      if (gone.aborted) leave(); else gone.addEventListener('abort', leave)
    })
  }

  /** Whether a reporter can be asked for this now. */
  hears(reporter: string, what: AskedFor = 'page'): boolean {
    const line = this.lines.get(`${reporter} ${what}`)
    return line !== undefined && (line.waits.length > 0 || this.now() - line.at < AWAY_MS)
  }

  /** Put a question to a reporter: what it brings back, as it brings it. Undefined when that did not come in time. */
  async ask(reporter: string, session: string, asked: object, what: AskedFor = 'page', ms = MACHINE_ANSWER_MS): Promise<object | undefined> {
    return await this.enqueue(reporter, { ...asked, id: randomUUID(), session }, what, ms)
  }

  /** Ask a reporter to do something with a session it holds open. Undefined when no answer came in time. */
  async does(reporter: string, what: HarnessDoes, request?: string, browser?: BrowserMark, ms = MACHINE_DOES_MS): Promise<HarnessDid | undefined> {
    const question: MachineAsk = { id: randomUUID(), does: what, ...(request !== undefined ? { request } : {}), ...(browser !== undefined ? { browser } : {}) }
    const came = await this.enqueue(reporter, question, 'does', ms) as { readonly did?: unknown } | undefined
    return came === undefined ? undefined : readDid(what, came.did) ?? UNREADABLE_DID
  }

  /** The answer a machine brings. False when nobody waits for it any more. */
  answer(id: string, answer: object): boolean {
    const done = this.open.get(id)
    done?.(answer)
    return done !== undefined
  }

  /** This host goes away: nobody is kept waiting. */
  end(): void {
    for (const line of this.lines.values()) for (const give of [...line.waits]) give(undefined)
    for (const done of [...this.open.values()]) done(undefined)
  }

  private async enqueue(reporter: string, question: MachineAsk, what: AskedFor, ms: number): Promise<object | undefined> {
    const line = this.lines.get(`${reporter} ${what}`)
    if (line === undefined || !this.hears(reporter, what) || line.asks.length >= LINE_MOST) return undefined
    return await new Promise(resolve => {
      const done = (answer: object | undefined): void => {
        clearTimeout(timer); this.open.delete(question.id)
        const at = line.asks.indexOf(question); if (at >= 0) line.asks.splice(at, 1)
        resolve(answer)
      }
      const timer = setTimeout(done, ms, undefined)
      this.open.set(question.id, done)
      if (line.waits[0] !== undefined) line.waits[0](question); else line.asks.push(question)
    })
  }
}
