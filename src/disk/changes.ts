/** Internal transfer between the two nodes. The CLI never supplies paths to a host directory. */
import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, rmdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DiskError, invalid, keys } from './address.ts'
import { allowFile, allowText, differences, scan, type Contents, type FileFacts } from './files.ts'

// One envelope in the isolated trial. Fail before publishing or closing a draft on overflow.
export const envelopeBytes = 16 * 1024 * 1024
type Entry = { name: string; file: string | null | false } // false removes an entry, null adds a folder
export interface ChangeSet { before: string; after: string; entries: Entry[] }
export const empty = () => new Map<string, string>()
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
export function fingerprint(files: Contents) {
  return hash(JSON.stringify([...files.keys()].sort().map(name => [name, files.get(name)])))
}
const unknown = () => new DiskError('unresolved')

function checkTree(files: Contents) {
  const aliases = new Set<string>()
  for (const name of files.keys()) {
    allowFile(name, '')
    const key = name.toUpperCase()
    if (aliases.has(key)) invalid()
    aliases.add(key)
    const last = name.lastIndexOf('/')
    if (last >= 0 && files.get(name.slice(0, last)) !== 'dir') invalid()
  }
}

function decode(entry: Entry): Buffer {
  if (typeof entry.file !== 'string') invalid()
  const value = Buffer.from(entry.file, 'base64')
  if (value.toString('base64') !== entry.file) invalid()
  allowText(entry.name, value.toString('latin1'))
  return value
}

/** Check the entire result, including unchanged parents, before touching a private staging volume. */
export function projected(previous: Contents, delta: ChangeSet): Contents {
  keys(delta, ['before', 'after', 'entries'])
  if (delta.before !== fingerprint(previous) || !Array.isArray(delta.entries)) invalid()
  const files = new Map(previous)
  let last = ''
  for (const entry of delta.entries) {
    keys(entry, ['name', 'file'])
    const { name, file } = entry
    if (typeof name !== 'string' || name <= last) invalid()
    allowFile(name, '')
    last = name
    if (file === false) {
      if (!files.delete(name)) invalid()
    } else {
      const mark = file === null ? 'dir' : hash(decode(entry))
      if (previous.get(name) === mark) invalid()
      files.set(name, mark)
    }
  }
  checkTree(files)
  if (fingerprint(files) !== delta.after) invalid()
  return files
}

/** Take one snapshot. A concurrent editor can leave later changes dirty but cannot change this packet. */
export async function changes(root: string, previous: Contents): Promise<ChangeSet> {
  const current = await scan(root)
  checkTree(current)
  const entries: Entry[] = []
  let bytes = 0
  for (const name of differences(previous, current)) {
    const mark = current.get(name)
    if (mark === undefined) entries.push({ name, file: false })
    else if (mark === 'dir') entries.push({ name, file: null })
    else {
      const path = join(root, name)
      const item = await lstat(path)
      if (!item.isFile() || item.isSymbolicLink() || item.nlink !== 1) throw new DiskError('blocked', { paths: [name] })
      if (bytes + Math.ceil(item.size / 3) * 4 > envelopeBytes) throw new DiskError('oversize')
      const contents = await readFile(path)
      if (hash(contents) !== mark) throw new DiskError('dirty', { paths: [name] })
      entries.push({ name, file: contents.toString('base64') })
    }
    bytes += Buffer.byteLength(JSON.stringify(entries.at(-1))) + 1
    if (bytes > envelopeBytes - 4096) throw new DiskError('oversize')
  }
  return { before: fingerprint(previous), after: fingerprint(current), entries }
}

/** New, unpublished volumes only. Never apply a peer packet to a live editor's folder. */
export async function populate(root: string, delta: ChangeSet, before?: Contents, facts?: FileFacts) {
  const previous = before ?? await scan(root)
  const expected = projected(previous, delta)
  for (const { name } of [...delta.entries].reverse()) {
    if (!previous.has(name)) continue
    if (previous.get(name) === 'dir') await rmdir(join(root, name))
    else await unlink(join(root, name))
  }
  for (const entry of delta.entries) {
    if (entry.file === false) continue
    if (entry.file === null) await mkdir(join(root, entry.name))
    else await writeFile(join(root, entry.name), decode(entry), { flag: 'wx' })
  }
  if (differences(expected, await scan(root, '', facts)).length) throw unknown()
  return expected
}
