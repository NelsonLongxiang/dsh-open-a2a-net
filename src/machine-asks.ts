/**
 * Questions for the sessions of a machine that opens no port. The report program there (`a2a-net user report --interval`) waits here for
 * the next question, reads the page from the log on its own disk and brings it back. A page passes through this host's memory and is
 * kept nowhere.
 * @module @nelsonlongxiang/dsh-open-a2a-net/machine-asks
 */
import { randomUUID } from 'node:crypto'
import type { EventsAsked, EventsPage } from './session-events-page.ts'

/** How long a machine waits here before it asks anew. */
export const MACHINE_WAIT_MS = 25_000
/** How long whoever asks waits for a machine. */
export const MACHINE_ANSWER_MS = 10_000
/** A page is at most a megabyte of characters. */
export const ANSWER_BODY_MAX_BYTES = 4 * 1024 * 1024
/** A machine that waited here this long ago is taken to come back at once: between two waits it reads a page. */
const AWAY_MS = 30_000
/** Questions that may stand in line for one reporter. */
const LINE_MOST = 16

export interface MachineAsk extends EventsAsked {
  readonly id: string
  readonly session: string
}
/** A page, or null when the machine cannot read the session. */
export type MachineAnswer = EventsPage | null
interface Line { readonly asks: MachineAsk[]; readonly waits: Array<(ask: MachineAsk | undefined) => void>; at: number }

export class MachineAsks {
  private readonly lines = new Map<string, Line>()
  private readonly open = new Map<string, (answer: MachineAnswer | undefined) => void>()
  constructor(private readonly now: () => number = () => Date.now()) {}

  /** The next question for a reporter (`reporterOf`); undefined when none came in `ms`, or when whoever waits has gone. */
  async next(reporter: string, gone: AbortSignal, ms = MACHINE_WAIT_MS): Promise<MachineAsk | undefined> {
    const line: Line = this.lines.get(reporter) ?? { asks: [], waits: [], at: 0 }
    this.lines.set(reporter, line)
    line.at = this.now()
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

  /** Whether the sessions a reporter tells of can be read from here now. */
  reads(reporter: string): boolean {
    const line = this.lines.get(reporter)
    return line !== undefined && (line.waits.length > 0 || this.now() - line.at < AWAY_MS)
  }

  /** Put a question to a reporter. Undefined when no answer came in time. */
  async ask(reporter: string, session: string, asked: EventsAsked, ms = MACHINE_ANSWER_MS): Promise<MachineAnswer | undefined> {
    const line = this.lines.get(reporter)
    if (line === undefined || !this.reads(reporter) || line.asks.length >= LINE_MOST) return undefined
    const question: MachineAsk = { ...asked, id: randomUUID(), session }
    return await new Promise(resolve => {
      const done = (answer: MachineAnswer | undefined): void => {
        clearTimeout(timer); this.open.delete(question.id)
        const at = line.asks.indexOf(question); if (at >= 0) line.asks.splice(at, 1)
        resolve(answer)
      }
      const timer = setTimeout(done, ms, undefined)
      this.open.set(question.id, done)
      if (line.waits[0] !== undefined) line.waits[0](question); else line.asks.push(question)
    })
  }

  /** The answer a machine brings. False when nobody waits for it any more. */
  answer(id: string, answer: MachineAnswer): boolean {
    const done = this.open.get(id)
    done?.(answer)
    return done !== undefined
  }

  /** This host goes away: nobody is kept waiting. */
  end(): void {
    for (const line of this.lines.values()) for (const give of [...line.waits]) give(undefined)
    for (const done of [...this.open.values()]) done(undefined)
  }
}
