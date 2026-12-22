/**
 * What was said to a session while it slept (#990), until the session is loaded and hears it. It is on disk: whoever said
 * it was answered that it is delivered, so a host that restarts before the session could be woken still says it.
 * @module @nelsonlongxiang/dsh-open-a2a-net/kept-words
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { UserMessage } from '@deepseek-ai/dsh-llm'

/** A line of the session's team, or a message with a source of its own. */
export type KeptWord = string | UserMessage

/** How many are kept for one session: the last ones. */
export const KEPT_WORDS_CAP = 100

export class KeptWords {
  private readonly words = new Map<string, readonly KeptWord[]>()

  /**
   * @param path - the file they are kept in.
   * @param warn - told of a file that could not be read or written: what is kept is then in memory only.
   */
  constructor(private readonly path: string, private readonly warn: (message: string) => void) {
    try {
      for (const [id, words] of Object.entries(JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>)) {
        if (Array.isArray(words) && words.length > 0) this.words.set(id, words as KeptWord[])
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') warn(`a2a: what was kept for sleeping sessions could not be read: ${String(error)}`)
    }
  }

  /** The sessions something is kept for. */
  sessions(): readonly string[] { return [...this.words.keys()] }

  has(id: string): boolean { return this.words.has(id) }

  /** Keep one more for the session, after what it already has. */
  keep(id: string, word: KeptWord): void {
    this.words.set(id, [...this.words.get(id) ?? [], word].slice(-KEPT_WORDS_CAP))
    this.save()
  }

  /** What is kept for the session, in order; it is not kept any longer. */
  take(id: string): readonly KeptWord[] {
    const words = this.words.get(id) ?? []
    if (this.words.delete(id)) this.save()
    return words
  }

  private save(): void {
    const temporary = `${this.path}.tmp-${String(process.pid)}`
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      writeFileSync(temporary, JSON.stringify(Object.fromEntries(this.words)), { mode: 0o600 })
      renameSync(temporary, this.path)
    } catch (error) {
      this.warn(`a2a: what is kept for sleeping sessions could not be written: ${String(error)}`)
    }
  }
}
