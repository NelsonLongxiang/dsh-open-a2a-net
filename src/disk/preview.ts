/** An immutable, version-qualified file. No local path, directory listing, HTML response or generic download. */
import { open } from 'node:fs/promises'
import { hideSecrets } from '../session-templates.ts'
import { BYTES_MOST, partAsked, typeOf } from '../workspace-files.ts'
import { DiskError, missing } from './address.ts'
import { allowText, publishedFile } from './files.ts'
import { bodyText, raster, textMost } from './file-kind.ts'

export { textMost }
export const imageMost = BYTES_MOST
export interface RequestedBytes { range?: string; ifRange?: string }

export type Preview =
  | { kind: 'binary'; sizeBytes: number; type: string }
  | { kind: 'text'; sizeBytes: number; text: string; truncated: boolean; redacted: boolean; hidden?: number }
  | { kind: 'image'; sizeBytes: number; type: string; bytes: Buffer; name: string; modified: number; etag: string;
      part: { from: number; to: number; part: boolean } }
  | { kind: 'range'; sizeBytes: number }
  | { kind: 'too-large'; sizeBytes: number; most: number }

function asText(path: string, data: Buffer, sizeBytes: number): Preview {
  const truncated = data.length < sizeBytes
  let value = bodyText(data, truncated)
  if (value === undefined || data.toString('latin1', 0, 5) === '%PDF-') {
    const type = typeOf(path)
    return { kind: 'binary', type: /^(?:text|image)\//.test(type) ? 'application/octet-stream' : type, sizeBytes }
  }
  // Never expose half a credential at the cutoff. A long single line can have an empty prefix.
  allowText(path, value)
  if (truncated) value = value.slice(0, value.lastIndexOf('\n') + 1)
  const text = hideSecrets(value)
  // A literal marker already present in a file is not an additional redaction.
  const hidden = text.split('〔已遮住〕').length - value.split('〔已遮住〕').length
  return { kind: 'text', sizeBytes, text, truncated, redacted: value !== text, ...(hidden > 0 && { hidden }) }
}

export async function preview(root: string, path: string,
  request: RequestedBytes & { version?: string; savedAt?: number } = {}): Promise<Preview> {
  const file = await open(await publishedFile(root, path), 'r')
  try {
    const stat = await file.stat()
    const sizeBytes = stat.size
    if (!stat.isFile() || stat.nlink !== 1 || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) missing()
    const read = async (into: Buffer, start: number, from = 0) => {
      let offset = start
      while (offset < into.length) {
        const { bytesRead } = await file.read(into, offset, into.length - offset, from + offset)
        if (!bytesRead) throw new DiskError('unavailable')
        offset += bytesRead
      }
    }
    const head = Buffer.alloc(Math.min(sizeBytes, 16))
    await read(head, 0)
    const type = raster(path, head)
    const name = path.split('/').at(-1)!
    const modified = request.savedAt ?? stat.mtimeMs
    const etag = request.version ?? String(modified)
    const part = type ? partAsked(request.range, request.ifRange, {
      path, name, absolutePath: '', bytes: sizeBytes, mtimeMs: modified, version: etag, type,
    }) : { from: 0, to: Math.min(textMost, sizeBytes), part: false }
    if (!part) return { kind: 'range', sizeBytes }
    if (part.to - part.from > imageMost) return { kind: 'too-large', sizeBytes, most: imageMost }
    const bytes = Buffer.alloc(part.to - part.from)
    const copied = part.from < head.length ? head.copy(bytes, 0, part.from, Math.min(head.length, part.to)) : 0
    await read(bytes, copied, part.from)
    const end = await file.stat()
    if (end.size !== stat.size || end.nlink !== 1 || stat.mtimeMs !== end.mtimeMs) throw new DiskError('unavailable')
    if (!type) return asText(path, bytes, sizeBytes)
    return { kind: 'image', type, bytes, sizeBytes, name, modified, etag, part }
  } finally { await file.close() }
}
