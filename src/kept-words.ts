/**
 * What was said to a session while it slept (#990), until the session is loaded and hears it. It is on disk: whoever said
 * it was answered that it is delivered, so a host that restarts before the session could be woken still says it.
 * @module @nelsonlongxiang/dsh-open-a2a-net/kept-words
 */
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionFile } from './session-file.ts'

/** A line of the session's team, or a message with a source of its own. */
export type KeptWord = string | UserMessage

/** How many are kept for one session: the last ones. */
export const KEPT_WORDS_CAP = 100

export class KeptWords {
  private readonly words: SessionFile<readonly KeptWord[]>

  /**
   * @param path - the file they are kept in.
   * @param warn - told of a file that could not be read or written: what is kept is then in memory only.
   */
  constructor(path: string, warn: (message: string) => void) {
    this.words = new SessionFile({ path, what: 'what is kept for sleeping sessions', warn })
  }

  /** The sessions something is kept for. */
  sessions(): readonly string[] { return [...this.words.keys()] }

  has(id: string): boolean { return this.words.has(id) }

  /** Keep one more for the session, after what it already has. */
  keep(id: string, word: KeptWord): void {
    this.words.set(id, [...this.words.get(id) ?? [], word].slice(-KEPT_WORDS_CAP))
  }

  /** What is kept for the session, in order; it is not kept any longer. */
  take(id: string): readonly KeptWord[] {
    const words = this.words.get(id) ?? []
    this.words.delete(id)
    return words
  }
}
