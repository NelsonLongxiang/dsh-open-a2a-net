/**
 * #1308 step 4: synchronous chunked streaming parser for `state.json`.
 *
 * Reads a v1 superagent store in fixed 64 KiB chunks (`openSync` + `readSync` + `StringDecoder('utf8')`),
 * extracts one top-level array element at a time, and hands each parsed row directly to its target map.
 * Neither the full-file Buffer, nor the full-file JSON String, nor the intermediate Snapshot arrays ever
 * coexist on the V8 heap at startup.
 *
 * Fail-closed: any syntax error, trailing garbage, truncated input, missing/non-array section, wrong
 * version, or row callback error throws so `JsonRepositories.load()` clears its maps and refuses writes.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/store-stream
 */
import { closeSync, openSync, readSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'

/** Fixed I/O buffer size per chunk read (64 KiB). */
export const STREAM_CHUNK_BYTES = 64 * 1024

export type StoreSection = 'triggers' | 'dispositions' | 'threads' | 'tickets' | 'decisions' | 'outbox'

const SECTIONS: ReadonlySet<string> = new Set<StoreSection>(['triggers', 'dispositions', 'threads', 'tickets', 'decisions', 'outbox'])

export interface StoreStreamHandlers {
  /** Called when a section array begins (called again on duplicate keys so last-writer-wins matches JSON.parse). */
  readonly onSection: (section: StoreSection) => void
  /** Called once per parsed element of a section array. */
  readonly onElement: (section: StoreSection, value: unknown) => void
}

const isWs = (code: number): boolean => code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d
const isDelimiter = (code: number): boolean => isWs(code) || code === 0x2c || code === 0x7d || code === 0x5d

class ChunkedJsonReader {
  private readonly raw: Buffer
  private readonly decoder = new StringDecoder('utf8')
  private buf = ''
  private pos = 0
  private eof = false

  constructor(private readonly fd: number, chunkBytes: number) {
    if (!Number.isInteger(chunkBytes) || chunkBytes < 1) throw new RangeError('chunkBytes must be a positive integer')
    this.raw = Buffer.allocUnsafe(chunkBytes)
  }

  private refill(): boolean {
    while (this.pos >= this.buf.length) {
      if (this.eof) return false
      const n = readSync(this.fd, this.raw, 0, this.raw.length, null)
      if (n === 0) {
        this.eof = true
        this.buf = this.decoder.end()
        this.pos = 0
        return this.buf.length > 0
      }
      this.buf = this.decoder.write(n === this.raw.length ? this.raw : this.raw.subarray(0, n))
      this.pos = 0
      if (this.buf.length > 0) return true
    }
    return true
  }

  peek(): number {
    if (this.pos >= this.buf.length && !this.refill()) return -1
    return this.buf.charCodeAt(this.pos)
  }

  next(): number {
    if (this.pos >= this.buf.length && !this.refill()) return -1
    return this.buf.charCodeAt(this.pos++)
  }

  skipWs(): void {
    for (;;) {
      if (this.pos >= this.buf.length && !this.refill()) return
      while (this.pos < this.buf.length) {
        if (!isWs(this.buf.charCodeAt(this.pos))) return
        this.pos += 1
      }
    }
  }

  expect(code: number, label: string): void {
    this.skipWs()
    if (this.next() !== code) throw new SyntaxError(`expected ${label}`)
  }

  readString(): string {
    this.skipWs()
    if (this.peek() !== 0x22) throw new SyntaxError('expected JSON string')
    return JSON.parse(this.readRawString()) as string
  }

  private readRawString(): string {
    const parts: string[] = []
    let segStart = this.pos
    this.pos += 1 // consume opening '"'
    let escaped = false
    for (;;) {
      if (this.pos >= this.buf.length) {
        if (this.pos > segStart) parts.push(this.buf.slice(segStart, this.pos))
        if (!this.refill()) throw new SyntaxError('unterminated JSON string')
        segStart = 0
      }
      while (this.pos < this.buf.length) {
        const c = this.buf.charCodeAt(this.pos++)
        if (escaped) {
          escaped = false
        } else if (c === 0x5c) {
          escaped = true
        } else if (c === 0x22) {
          if (parts.length === 0) return this.buf.slice(segStart, this.pos)
          parts.push(this.buf.slice(segStart, this.pos))
          return parts.join('')
        }
      }
    }
  }

  /** Extract the exact raw JSON slice of one value (object, array, string, or primitive) across chunk boundaries. */
  readRawValue(): string {
    this.skipWs()
    const first = this.peek()
    if (first === -1) throw new SyntaxError('unexpected end of JSON input')
    if (first === 0x22) return this.readRawString()
    if (first === 0x7b || first === 0x5b) {
      const parts: string[] = []
      let segStart = this.pos
      let depth = 0
      let inString = false
      let escaped = false
      for (;;) {
        if (this.pos >= this.buf.length) {
          if (this.pos > segStart) parts.push(this.buf.slice(segStart, this.pos))
          if (!this.refill()) throw new SyntaxError('unexpected end of JSON input')
          segStart = 0
        }
        while (this.pos < this.buf.length) {
          const c = this.buf.charCodeAt(this.pos++)
          if (inString) {
            if (escaped) escaped = false
            else if (c === 0x5c) escaped = true
            else if (c === 0x22) inString = false
          } else if (c === 0x22) {
            inString = true
          } else if (c === 0x7b || c === 0x5b) {
            depth += 1
          } else if (c === 0x7d || c === 0x5d) {
            depth -= 1
            if (depth === 0) {
              if (parts.length === 0) return this.buf.slice(segStart, this.pos)
              parts.push(this.buf.slice(segStart, this.pos))
              return parts.join('')
            }
          }
        }
      }
    }
    const parts: string[] = []
    let segStart = this.pos
    for (;;) {
      if (this.pos >= this.buf.length) {
        if (this.pos > segStart) parts.push(this.buf.slice(segStart, this.pos))
        if (!this.refill()) break
        segStart = 0
      }
      while (this.pos < this.buf.length) {
        if (isDelimiter(this.buf.charCodeAt(this.pos))) {
          const out = parts.length === 0 ? this.buf.slice(segStart, this.pos) : (parts.push(this.buf.slice(segStart, this.pos)), parts.join(''))
          if (out === '') throw new SyntaxError('unexpected JSON token')
          return out
        }
        this.pos += 1
      }
    }
    const out = parts.length === 0 ? this.buf.slice(segStart, this.pos) : (parts.push(this.buf.slice(segStart, this.pos)), parts.join(''))
    if (out === '') throw new SyntaxError('unexpected JSON token')
    return out
  }
}

/**
 * Stream-parse a v1 superagent `state.json` file directly into section callbacks.
 * Validates JSON syntax, schema version (`v === 1`), and presence of all six section arrays.
 */
export function streamParseStoreFile(path: string, handlers: StoreStreamHandlers, chunkBytes = STREAM_CHUNK_BYTES): void {
  const fd = openSync(path, 'r')
  try {
    const reader = new ChunkedJsonReader(fd, chunkBytes)
    reader.skipWs()
    if (reader.peek() !== 0x7b) {
      // Distinguish valid non-object JSON (e.g. `null`, `[]`) from syntax errors, matching load()'s fail-closed message.
      JSON.parse(reader.readRawValue())
      reader.skipWs()
      if (reader.peek() !== -1) throw new SyntaxError('unexpected trailing JSON content')
      throw Error('not a v1 superagent store')
    }
    reader.next() // consume '{'
    reader.skipWs()

    let version: unknown
    const seen = new Set<StoreSection>()
    const sectionErrors = new Map<StoreSection, unknown>()
    if (reader.peek() !== 0x7d) {
      for (;;) {
        const key = reader.readString()
        reader.expect(0x3a, "':'")
        if (key === 'v') {
          version = JSON.parse(reader.readRawValue()) as unknown
        } else if (SECTIONS.has(key)) {
          const section = key as StoreSection
          reader.skipWs()
          if (reader.peek() !== 0x5b) {
            // Still parse to surface JSON syntax errors immediately, while deferring schema failure so a later
            // duplicate key with a valid array wins just like JSON.parse.
            JSON.parse(reader.readRawValue())
            seen.delete(section)
            sectionErrors.delete(section)
            handlers.onSection(section)
          } else {
            reader.next() // consume '['
            sectionErrors.delete(section)
            handlers.onSection(section)
            seen.add(section)
            reader.skipWs()
            if (reader.peek() === 0x5d) {
              reader.next() // consume ']'
            } else {
              for (;;) {
                const parsedEl = JSON.parse(reader.readRawValue()) as unknown
                if (!sectionErrors.has(section)) {
                  try {
                    handlers.onElement(section, parsedEl)
                  } catch (error) {
                    // Defer row-handling failure until EOF so a later valid duplicate section key still wins.
                    sectionErrors.set(section, error)
                  }
                }
                reader.skipWs()
                const sep = reader.next()
                if (sep === 0x2c) {
                  reader.skipWs()
                  if (reader.peek() === 0x5d) throw new SyntaxError('trailing comma in JSON array')
                  continue
                }
                if (sep === 0x5d) break
                throw new SyntaxError("expected ',' or ']' in JSON array")
              }
            }
          }
        } else {
          // Validate and skip any unknown top-level key identically to JSON.parse.
          JSON.parse(reader.readRawValue())
        }
        reader.skipWs()
        const sep = reader.next()
        if (sep === 0x2c) {
          reader.skipWs()
          if (reader.peek() === 0x7d) throw new SyntaxError('trailing comma in JSON object')
          continue
        }
        if (sep === 0x7d) break
        throw new SyntaxError("expected ',' or '}' in JSON object")
      }
    } else {
      reader.next() // consume '}'
    }
    reader.skipWs()
    if (reader.peek() !== -1) throw new SyntaxError('unexpected trailing JSON content')
    if (version !== 1 || seen.size !== SECTIONS.size) throw Error('not a v1 superagent store')
    for (const error of sectionErrors.values()) throw error
  } finally {
    closeSync(fd)
  }
}
