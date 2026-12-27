/**
 * The pictures the owner sends to a session on another computer (`POST /__dsh_a2a/user/session/image`), between the upload and the words
 * they go with. They are kept in this host's memory alone: ten minutes from their last use, 40 MiB together, the longest unused go first
 * and none that is on its way. That computer can fetch one only while it is asked for words that name it.
 * @module @nelsonlongxiang/dsh-open-a2a-net/session-images
 */
import { createHash } from 'node:crypto'

export const IMAGE_MAX_BYTES = 5 * 1024 * 1024
export const IMAGE_STORE_MAX_BYTES = 40 * 1024 * 1024
export const IMAGE_TTL_MS = 10 * 60_000
export const IMAGE_COUNT_MAX = 4
/** What one request of the other computer brings of a picture. */
export const IMAGE_PIECE_BYTES = 512 * 1024
/** How often it is looked for pictures whose time is over while there are any. */
const SWEEP_MS = 60_000
export const IMAGE_ID_SHAPE = /^[0-9a-f]{32}$/

export type ImageMime = 'image/png' | 'image/jpeg' | 'image/webp'

export const IMAGE_EXT: Readonly<Record<ImageMime, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
}

export interface ImageMeta {
  readonly image: string
  readonly type: ImageMime
  readonly bytes: number
  readonly sha256: string
}

/** What the audit says of the images that came with words: number, size and hash. */
export const imageAuditFields = (items: readonly ImageMeta[]): Readonly<Record<string, unknown>> => ({
  images: items.map(({ image, bytes, sha256 }) => ({ image, bytes, sha256 })),
  imageCount: items.length,
  imageBytes: items.reduce((sum, { bytes }) => sum + bytes, 0),
})

/** What a picture is, by its own first bytes: what it is said to be does not count. */
export function detectImageType(data: Uint8Array): ImageMime | undefined {
  if (data.length >= 8
    && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47
    && data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a) {
    return 'image/png'
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return 'image/jpeg'
  }
  if (data.length >= 12
    && data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46
    && data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50) {
    return 'image/webp'
  }
  return undefined
}

/** The numbers of the pictures that go with the words of `POST /__dsh_a2a/user/session/prompt`. */
export function validateImagesField(raw: unknown):
  | { readonly ok: true; readonly ids: readonly string[] | undefined }
  | { readonly ok: false; readonly why: 'form' | 'number'; readonly error: string } {
  if (raw === undefined) return { ok: true, ids: undefined }
  if (!Array.isArray(raw)) return { ok: false, why: 'form', error: 'images must be an array of 1 to 4 image ids' }
  if (raw.length === 0 || raw.length > IMAGE_COUNT_MAX) {
    return { ok: false, why: 'number', error: `images must contain between 1 and ${String(IMAGE_COUNT_MAX)} image ids` }
  }
  for (const item of raw) {
    if (typeof item !== 'string' || !IMAGE_ID_SHAPE.test(item)) {
      return { ok: false, why: 'form', error: 'each entry in images must be a 32-character lowercase hex image id' }
    }
  }
  return { ok: true, ids: raw as string[] }
}

interface StoredImage {
  readonly id: string
  readonly type: ImageMime
  readonly bytes: number
  readonly sha256: string
  readonly data: Buffer
  touchedAt: number
  pins: number
}

/** What one computer may fetch while it is asked for words that name these: how large each is, in the order it fetches them, and how much of them all has come there. */
interface ActiveGrant {
  readonly reporter: string
  readonly sizes: ReadonlyMap<string, number>
  come: number
}

export interface ImageGrant {
  progress(): { readonly sent: number; readonly total: number }
  revoke(): void
}

export type PutImageResult =
  | { readonly ok: true; readonly image: string; readonly type: ImageMime; readonly bytes: number; readonly sha256: string }
  | { readonly ok: false; readonly code: 'images'; readonly why: 'type' | 'size'; readonly error: string }
  | { readonly ok: false; readonly code: 'image-gone'; readonly error: string }

export class SessionImages {
  private readonly items = new Map<string, StoredImage>()
  private readonly grants = new Set<ActiveGrant>()
  private totalBytes = 0
  private sweeping: NodeJS.Timeout | undefined

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly opts: { readonly maxBytes?: number; readonly ttlMs?: number; readonly itemMaxBytes?: number } = {},
  ) {}

  private get maxBytes(): number { return this.opts.maxBytes ?? IMAGE_STORE_MAX_BYTES }
  private get ttlMs(): number { return this.opts.ttlMs ?? IMAGE_TTL_MS }
  private get itemMaxBytes(): number { return this.opts.itemMaxBytes ?? IMAGE_MAX_BYTES }

  private prune(at: number): void {
    for (const [id, entry] of this.items) {
      if (entry.pins === 0 && at - entry.touchedAt >= this.ttlMs) {
        this.items.delete(id)
        this.totalBytes -= entry.bytes
      }
    }
  }

  private evictFor(needed: number): boolean {
    if (this.totalBytes + needed <= this.maxBytes) return true
    const candidates = [...this.items.values()].filter(e => e.pins === 0).sort((a, b) => a.touchedAt - b.touchedAt)
    for (const entry of candidates) {
      this.items.delete(entry.id)
      this.totalBytes -= entry.bytes
      if (this.totalBytes + needed <= this.maxBytes) return true
    }
    return this.totalBytes + needed <= this.maxBytes
  }

  /** Keep a picture. Its number goes by what is in it: the same one again has the same number. */
  put(data: Buffer, beforeKeep?: (meta: ImageMeta) => boolean): PutImageResult | { readonly ok: false; readonly code: 'audit' } {
    if (data.length > this.itemMaxBytes) {
      return { ok: false, code: 'images', why: 'size', error: `image exceeds ${String(this.itemMaxBytes)} bytes` }
    }
    const type = detectImageType(data)
    if (type === undefined) {
      return { ok: false, code: 'images', why: 'type', error: 'image must be PNG, JPEG, or WebP' }
    }
    const at = this.now()
    this.prune(at)
    const sha256 = createHash('sha256').update(data).digest('hex'), meta = { image: sha256.slice(0, 32), type, bytes: data.length, sha256 }, there = this.items.get(meta.image)
    if (there === undefined && !this.evictFor(data.length)) return { ok: false, code: 'image-gone', error: 'the images that are on their way take all the room: try again shortly' }
    if (beforeKeep?.(meta) === false) return { ok: false, code: 'audit' }
    if (there !== undefined) there.touchedAt = at
    else {
      this.items.set(meta.image, { id: meta.image, type, bytes: data.length, sha256, data, touchedAt: at, pins: 0 })
      this.totalBytes += data.length
      // One that nobody asks for again goes in its time as well.
      this.sweeping ??= setInterval(() => { if (this.sizeBytes() === 0) this.rest() }, SWEEP_MS).unref()
    }
    return { ok: true, ...meta }
  }

  /** Hold these while they are on their way. When some are gone none is held, and those are named. */
  pin(ids: readonly string[]):
    | { readonly ok: true; readonly items: readonly ImageMeta[]; release(): void }
    | { readonly ok: false; readonly missing: readonly string[] } {
    const at = this.now()
    this.prune(at)
    const missing: string[] = []
    const seenMissing = new Set<string>()
    for (const id of ids) {
      if (!this.items.has(id) && !seenMissing.has(id)) {
        seenMissing.add(id)
        missing.push(id)
      }
    }
    if (missing.length > 0) return { ok: false, missing }
    const unique = [...new Set(ids)]
    for (const id of unique) {
      const entry = this.items.get(id)!
      entry.pins += 1
      entry.touchedAt = at
    }
    const items: ImageMeta[] = ids.map(id => {
      const e = this.items.get(id)!
      return { image: e.id, type: e.type, bytes: e.bytes, sha256: e.sha256 }
    })
    let released = false
    return {
      ok: true,
      items,
      release: () => {
        if (released) return
        released = true
        const doneAt = this.now()
        for (const id of unique) {
          const entry = this.items.get(id)
          if (entry !== undefined) {
            entry.pins = Math.max(0, entry.pins - 1)
            entry.touchedAt = doneAt
          }
        }
      },
    }
  }

  /** Let one computer fetch these, until it is taken back. */
  grant(reporter: string, ids: readonly string[]): ImageGrant {
    const sizes = new Map<string, number>()
    let total = 0
    for (const id of new Set(ids)) {
      const entry = this.items.get(id)
      if (entry !== undefined) {
        sizes.set(id, entry.bytes)
        total += entry.bytes
      }
    }
    const g: ActiveGrant = { reporter, sizes, come: 0 }
    this.grants.add(g)
    return { progress: () => ({ sent: g.come, total }), revoke: () => { this.grants.delete(g) } }
  }

  /**
   * A picture from so many bytes on, one piece of it, for a computer that may fetch it now. What that asks for says how much has come there. What has left here does
   * not: something on the way may take it all at once.
   */
  piece(reporter: string, imageId: string, from: number): Buffer | undefined {
    const granted = [...this.grants].filter(g => g.reporter === reporter && g.sizes.has(imageId)), entry = this.items.get(imageId)
    if (granted.length === 0 || entry === undefined) return undefined
    entry.touchedAt = this.now()
    for (const g of granted) {
      let come = Math.min(from, entry.bytes)
      for (const [id, bytes] of g.sizes) { if (id === imageId) break; come += bytes }
      // Two deliveries may share a picture: what one asks for takes nothing from how far the other is.
      g.come = Math.max(g.come, come)
    }
    return entry.data.subarray(from, from + IMAGE_PIECE_BYTES)
  }

  /** What is in a picture. One that is not held may be gone. */
  dataOf(id: string): Buffer | undefined {
    return this.items.get(id)?.data
  }

  /** How much is kept, without those whose time is over. */
  sizeBytes(): number {
    this.prune(this.now())
    return this.totalBytes
  }

  private rest(): void { clearInterval(this.sweeping); this.sweeping = undefined }

  /** This host goes away. */
  clear(): void {
    this.rest()
    this.grants.clear()
    this.items.clear()
    this.totalBytes = 0
  }
}
