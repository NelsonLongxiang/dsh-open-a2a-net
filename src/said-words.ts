/**
 * What was said to a session of Claude Code or of Antigravity from its home's page, on its way into that session's log. People say the same words again and
 * again, so words alone do not tell whose a row is. The log is read on from where it ended when they were typed, and a saying has its number only as long as
 * its words are the only such ones on their way. One without a number is found by its words as before; a wrong number would be believed.
 */
import { statSync } from 'node:fs'
import { waitsOf, wordSteps, type WordStep } from './session-events-page.js'

/** The control characters and other line breaks out, as they are typed; and what only turns the direction of writing, as it comes along from pages and lists of files: Claude Code takes that out at the first Enter, and waits for another. */
export const plain = (text: string): string => text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Bidi_Control}]/gu, '').trim()
/** Words as these programs write them down: a tab that is pasted becomes four spaces, and some signs that do not show are left out, or made one with the letter before them. So none of these tells words apart. */
export const asLogged = (text: string): string => plain(text.replace(/\p{Default_Ignorable_Code_Point}/gu, '').normalize('NFC')).replaceAll('\t', '    ')
/** Where in a session's log, from a place on, a person says such words and nothing else. */
export const placesOf = (harness: string, path: string, from: number, are: (words: string, hooked: boolean, key: string | undefined) => boolean): number[] =>
  wordSteps(harness, path, from).steps.filter(({ person, text, hooked, key }) => person === true && asLogged(text ?? '') !== '' && are(asLogged(text ?? ''), hooked === true, key)).map(({ place }) => place)

/** One saying on its way. */
export interface Saying {
  /** Undefined where the log does not say it. */
  readonly text?: string | undefined
  /** Undefined for one of somebody else's, and where nobody can tell which it is. */
  request?: string | undefined
  /** This program hands it over itself: it comes into the line without its words, and its row does not say how it was said at a window. */
  readonly held?: boolean
  /** Delivered through Claude Code's peer inbox channel: only matches `peer` rows, never window/ACP person rows. */
  readonly peer?: boolean
  /** Where its entry in the line begins in the log. */
  place?: number
  /** When what was taken for it was written, its entry or its row. */
  at?: number
  /** Of one from the page: its row, or its entry in the line, may come until then. That is open while it is typed or its session has not answered, and where the log does not say what waits. */
  until?: number
}

/** So far before the end of a log it is begun: what was taken out of the line by then may not stand there as said yet, as hooks run in between. */
const BEFORE = 1024 * 1024
/**
 * What was typed stands in the log within this time at the latest. Claude Code runs a person's hooks first: until they are over it stands nowhere, and the
 * session may say meanwhile that it is at rest.
 */
export const LATE_MS = 30_000

export class SaidWords {
  /** What has no row of its own yet, the oldest first; undefined until the log could be read. */
  private under: Saying[] | undefined
  /** Those whose row has been told. */
  private readonly told: Saying[] = []
  /** So far the log has been read. */
  read = 0

  /**
   * @param log - the session's log; undefined as long as it has none.
   * @param found - hears where the row of a saying stands, and of no place when that is in doubt.
   */
  constructor(private readonly harness: string, private readonly log: () => string | undefined, private readonly found: (request: string, place: number | undefined) => void) {}

  /**
   * These words are about to be typed or handed over.
   * @param size - so long the log was when it was measured for `how`.
   * @param how - `still`: the session had been at rest for so long that nothing waited there, whatever its log says; `held`: this program holds it, and hands them over.
   */
  expect(request: string | undefined, text: string, size: number, { still = false, held = false, peer = false } = {}): Saying {
    const mine: Saying = { text: asLogged(text), request, held, peer, until: Infinity }
    try {
      if (this.under === undefined) {
        const path = still || held ? undefined : this.log()
        this.read = path === undefined ? size : Math.max(0, size - BEFORE)
        this.under = (path === undefined ? undefined : waitsOf[this.harness]?.(path, this.read, true))?.map(one => ({ text: asLogged(one.text), place: one.place })) ?? []
      }
      if (!this.follow()) mine.request = undefined
    } catch {
      // What waits there nobody knows then, and it may be any words.
      this.under ??= [{}]; mine.request = undefined
    }
    // One is handed over at a time: what came into the line without words until now was an earlier one, or the session's own.
    if (held) this.under = this.under!.filter(one => one.text !== undefined)
    this.comes(mine)
    return mine
  }

  /** The typing is over, and the log has been followed. What nobody saw arrive may still come. */
  typed(mine: Saying, arrived: boolean): void {
    if (waitsOf[this.harness] !== undefined) mine.until = Date.now() + LATE_MS
    if (!arrived) this.lost(mine)
  }

  /** Its session has answered for what was handed over, and the log has been followed: its row stands there, or never will. */
  answered(mine: Saying): void { mine.until = 0 }

  /** Nothing was typed. An entry that was taken for it still waits. */
  withdraw(mine: Saying): void { this.lost(mine); if (mine.place === undefined) this.under = this.under?.filter(one => one !== mine) }

  /** What was taken for this one is somebody else's then, or of one before it. */
  private lost(mine: Saying): void { this.doubt(mine); if (mine.at !== undefined) this.others(mine.text, mine.at) }

  /** The number of what waits at this place, or did until a moment ago. */
  numberAt(place: number): string | undefined { return [...this.told, ...this.under ?? []].find(one => one.place === place)?.request }

  /**
   * Reads on.
   * @returns whether that went to the end of the log. What half a line there will say nobody knows yet.
   */
  follow(): boolean {
    const path = this.under === undefined ? undefined : this.log(), size = path === undefined ? 0 : statSync(path).size
    if (size > this.read) {
      const { steps, end } = wordSteps(this.harness, path!, this.read)
      this.read = end
      for (const step of steps) this.take(step, this.under!)
    }
    return this.read >= size
  }

  /** Whose this is nobody can tell any more, also where its row has been told. */
  private doubt(one: Saying): void {
    if (one.request !== undefined) this.found(one.request, undefined)
    one.request = undefined
  }

  /** Of the same words that are on their way at once nobody can tell which is which, and what waits without its words may be any. */
  private comes(one: Saying): void {
    const all = this.under ??= []
    for (const other of all) if (one.text === undefined || other.text === undefined || one.text === other.text) one.request = other.request = undefined
    all.push(one)
  }

  private take({ place, at, text, came, person, peer, waited }: WordStep, under: Saying[]): void {
    const words = text === undefined ? undefined : asLogged(text)
    // What was typed and stands nowhere by then is lost.
    for (const one of under) if (one.place === undefined && at > one.until!) this.doubt(one)
    if (came === true) {
      if (words === undefined && under.some(one => one.held === true && one.until === Infinity)) return
      const mine = under.find(one => one.held !== true && one.place === undefined && one.text === words && one.until === Infinity)
      if (mine !== undefined) { mine.place = place; mine.at = at; return }
      this.comes({ text: words, place })
    } else {
      // What waited has an entry; what did not has none. Where a row does not say which, it may be either.
      // Peer inbox deliveries only match peer rows; window/ACP deliveries only match person rows.
      const one = under.find(one => one.text === words && ((one.peer === true ? peer === true : person === true) || one.request === undefined) && (one.place === undefined || waited !== false) && (one.held !== true || waited === undefined))
      // What goes in without waiting goes in behind those before it: one that has not is lost, or part of other words. Where nobody knows whose this row is, all may be before it.
      if (person === true && waited !== true) for (const other of under) {
        if (other === one) { if (one.request !== undefined) break } else if (other.peer !== true && (other.place === undefined || other.text === words)) this.doubt(other)
      }
      // Where a row does not say whether it waited, this may be somebody else's, and the entry too.
      if (one?.place !== undefined && person === true && waited === undefined) { this.doubt(one); return }
      if (one !== undefined) under.splice(under.indexOf(one), 1)
      if (one?.request !== undefined) { one.at = at; this.told.push(one); this.found(one.request, place); return }
      if (person !== true && peer !== true) return
      this.others(words, at, peer === true)
      return
    }
    this.others(words, at)
  }

  /** Nobody can tell whose these are. They may be what was typed a moment ago, at times with others in one: then the row that was told for that is somebody else's. */
  private others(words: string | undefined, at: number, isPeer?: boolean): void {
    // A picture alone has no words, and an empty line between others is not it.
    for (const one of this.told) if ((isPeer === undefined || (one.peer === true) === isPeer) && (words === undefined || words === one.text || (one.text !== '' && `\n${words}\n`.includes(`\n${String(one.text)}\n`))) && !(at > one.until!)) this.doubt(one)
  }
}
