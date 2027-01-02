/** Only actual, named raster images have a byte route. An SVG, regardless of name, never does. */
import { TextDecoder } from 'node:util'

export type FileKind = 'text' | 'image' | 'binary'
export const textMost = 256 * 1024

export function raster(path: string, bytes: Buffer) {
  if (/\.png$/i.test(path) && bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
    bytes.toString('latin1', 12, 16) === 'IHDR') return 'image/png'
  if (/\.jpe?g$/i.test(path) && bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg'
  if (/\.gif$/i.test(path) && /^GIF8[79]a$/.test(bytes.toString('latin1', 0, 6))) return 'image/gif'
  if (/\.webp$/i.test(path) && bytes.toString('latin1', 0, 4) === 'RIFF' &&
    /^WEBPVP8[ LX]$/.test(bytes.toString('latin1', 8, 16))) return 'image/webp'
}

export function bodyText(bytes: Buffer, partial: boolean, decoder = new TextDecoder('utf8', { fatal: true })) {
  if (bytes.includes(0)) return
  let value: string
  try { value = decoder.decode(bytes, { stream: partial }) } catch { return }
  if (!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) return value
}

/** Compute only metadata while the ordinary save verification is already reading the file. */
export class FileSample {
  size = 0
  #head = Buffer.alloc(0)
  #decoder?: TextDecoder = new TextDecoder('utf8', { fatal: true })
  add(bytes: Buffer) {
    if (this.size < 16) this.#head = Buffer.concat([this.#head, bytes.subarray(0, 16 - this.size)])
    if (this.#decoder && this.size < textMost) {
      if (bodyText(bytes.subarray(0, textMost - this.size), true, this.#decoder) === undefined) this.#decoder = undefined
    }
    this.size += bytes.length
  }
  kind(path: string): FileKind {
    if (raster(path, this.#head)) return 'image'
    if (this.#head.toString('latin1', 0, 5) === '%PDF-') return 'binary'
    if (!this.#decoder) return 'binary'
    if (this.size <= textMost && bodyText(Buffer.alloc(0), false, this.#decoder) === undefined) return 'binary'
    return 'text'
  }
}
