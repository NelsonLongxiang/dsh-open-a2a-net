/**
 * A map by session id that is kept in a file: a host that is started again goes on with it.
 * @module @nelsonlongxiang/dsh-open-a2a-net/session-file
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export interface SessionFileOptions<T> {
  readonly path: string
  /** What is in it, as the log calls it. */
  readonly what: string
  /** Told of a file that could not be read or written: the map is then in memory only. */
  readonly warn: (message: string) => void
  /** What of a value goes into the file; all of it, when this is left out. */
  readonly write?: (value: T) => unknown
  /** What a value in the file is; one that this knows nothing of is left out. Taken as it stands, when this is left out. */
  readonly read?: (value: unknown) => T | undefined
}

export class SessionFile<T> extends Map<string, T> {
  /** Whether the file has what the map has, as far as the last change to it goes. */
  kept = true

  constructor(private readonly options: SessionFileOptions<T>) {
    super()
    try {
      const { path, read = value => value as T } = options
      for (const [id, raw] of Object.entries(JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>)) { const value = read(raw); if (value !== undefined) super.set(id, value) }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') options.warn(`a2a: ${options.what} could not be read: ${error instanceof SyntaxError ? 'the file holds no JSON' : String(error)}`)
    }
  }

  override set(id: string, value: T): this {
    super.set(id, value)
    this.save()
    return this
  }

  override delete(id: string): boolean {
    const had = super.delete(id)
    if (had) this.save()
    return had
  }

  /** Everything in it at once, and written once. */
  replace(entries: Iterable<readonly [string, T]>): void {
    const all = [...entries]
    super.clear()
    for (const [id, value] of all) super.set(id, value)
    this.save()
  }

  private save(): void {
    const { path, what, warn, write = value => value } = this.options
    const temporary = `${path}.tmp-${String(process.pid)}`
    try {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(temporary, JSON.stringify(Object.fromEntries([...this].map(([id, value]) => [id, write(value)]))), { mode: 0o600 })
      renameSync(temporary, path)
      this.kept = true
    } catch (error) {
      this.kept = false
      warn(`a2a: ${what} could not be written: ${String(error)}`)
    }
  }
}
