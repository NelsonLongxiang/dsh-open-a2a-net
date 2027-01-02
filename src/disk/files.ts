/** Compare ordinary files by bytes, not timestamps. Never mirror into a member's live folder. */
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdir, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { DiskError, invalid, leaf, missing } from './address.ts'
import { FileSample, type FileKind } from './file-kind.ts'

const privateName = /^(?:\.env(?:\..*)?|\.ssh|\.gnupg|\.npmrc|\.pypirc|\.netrc|id_(?:rsa|dsa|ed25519|ecdsa)(?:_sk)?|.+\.(?:pem|p12|pfx|key|ppk|jks|keystore)|credentials(?:\.json)?)$/i
const dependency = /^(?:node_modules|\.venv|__pycache__)$/i
const privateKey = /-----BEGIN (?:[A-Z0-9-]{1,24} ){0,3}PRIVATE KEY(?: BLOCK)?-----|PuTTY-User-Key-File-/i
const directory = 'dir'
export type Contents = Map<string, string>
export type FileFacts = Map<string, { kind: FileKind; sizeBytes: number }>

function block(path: string): never { throw new DiskError('blocked', { paths: [path] }) }
function allowed(path: string): void {
  for (const name of path.split('/')) {
    leaf(name)
    if (privateName.test(name) || dependency.test(name)) block(path)
  }
}
export function allowText(path: string, text: string): void {
  if (typeof text !== 'string' || /[\ud800-\udfff]/u.test(text)) invalid()
  if (privateKey.test(text.replaceAll('\0', ''))) block(path)
}

async function kind(root: string, path: string): Promise<'file' | 'dir' | undefined> {
  allowed(path)
  let stat
  try { stat = await lstat(join(root, path)) } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
    throw err
  }
  if (stat.isSymbolicLink()) block(path)
  if (stat.isDirectory()) return 'dir'
  if (!stat.isFile() || stat.nlink !== 1) block(path)
  return 'file'
}

// A listed entry can disappear or change type before readdir or open.
// Keep the relative name and do not translate policy or other I/O failures.
function pathError(path: string, error: unknown): never {
  const code = (error as NodeJS.ErrnoException)?.code
  if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') {
    throw new DiskError('dirty', { paths: [path || '.'] })
  }
  throw error
}

// WinFsp may surface reading a directory as EINVAL. Inspect only the type
// after a failed read. Never reopen the stream or hide an unrelated EINVAL.
async function readError(root: string, path: string, error: unknown): Promise<never> {
  const failure = error as NodeJS.ErrnoException
  if (failure?.code === 'EINVAL' && failure.syscall === 'read') {
    const current = await kind(root, path).catch(err => pathError(path, err))
    if (current !== 'file') throw new DiskError('dirty', { paths: [path] })
  }
  return pathError(path, error)
}

async function fingerprint(root: string, path: string, facts?: FileFacts): Promise<string> {
  const digest = createHash('sha256')
  const sample = facts && new FileSample()
  let last = ''
  for await (const chunk of createReadStream(join(root, path))) {
    digest.update(chunk)
    sample?.add(chunk as Buffer)
    // Keep ASCII markers visible in UTF-16 files as well as across stream reads.
    const text = last + (chunk as Buffer).toString('latin1').replaceAll('\0', '')
    if (privateKey.test(text)) block(path)
    last = text.slice(-128)
  }
  if (sample) facts?.set(path, { sizeBytes: sample.size, kind: sample.kind(path) })
  return digest.digest('hex')
}

export async function scan(root: string, path = '', facts?: FileFacts): Promise<Contents> {
  const tree: Contents = new Map()
  async function visit(dir: string): Promise<void> {
    const entries = await readdir(join(root, dir)).catch(error => pathError(dir, error))
    for (const item of entries) {
      const name = dir ? dir + '/' + leaf(item) : leaf(item)
      const type = await kind(root, name).catch(error => pathError(name, error))
      if (!type) throw new DiskError('dirty', { paths: [name] })
      if (type === 'file') tree.set(name, await fingerprint(root, name, facts).catch(error => readError(root, name, error)))
      else {
        tree.set(name, directory)
        await visit(name)
      }
    }
  }
  await visit(path)
  return tree
}

export function differences(a: Contents, b: Contents): string[] {
  return [...new Set([...a.keys(), ...b.keys()])].filter(name => a.get(name) !== b.get(name)).sort()
}

// Compare the unpublished branch with both source scans. This detects observed
// changes during staging, but writers must still stop for a consistent snapshot.
export async function stage(source: string, target: string, facts?: FileFacts) {
  const desired = await scan(source)
  const existing = await scan(target)
  return applyPaths(source, target, existing, desired, desired, facts)
}

// Check the source and staging snapshots independently. Main can contain
// other people's changes which the proposal's source never contained.
export async function applyPaths(source: string, target: string, existing: Contents, sourceTree: Contents, desired: Contents, facts?: FileFacts) {
  const delta = differences(existing, desired)
  for (const path of [...delta].reverse()) {
    if (!existing.has(path)) continue
    const file = join(target, path)
    if (existing.get(path) === directory) await rmdir(file)
    else await unlink(file)
  }
  for (const path of delta) {
    if (!desired.has(path)) continue
    const file = join(target, path)
    if (desired.get(path) === directory) await mkdir(file)
    else {
      try {
        if (await kind(source, path) !== 'file') throw new DiskError('dirty', { paths: [path] })
        await pipeline(createReadStream(join(source, path)), createWriteStream(file, { flags: 'wx' }))
      } catch (error) { return readError(source, path, error) }
    }
  }
  const staged = await scan(target, '', facts)
  const changed = new Set(differences(desired, staged))
  for (const path of differences(sourceTree, await scan(source))) changed.add(path)
  if (changed.size) throw new DiskError('dirty', { paths: [...changed].sort() })
  return { existing, desired }
}

async function walk(root: string, path: string, creating: boolean): Promise<void> {
  allowed(path)
  let parent = ''
  for (const name of path.split('/').slice(0, -1)) {
    parent = parent ? parent + '/' + name : name
    const type = await kind(root, parent)
    if (creating && !type) await mkdir(join(root, parent))
    else if (type !== 'dir') missing()
  }
}
/** Only for reading a regular file below an already verified, immutable volume. */
export async function publishedFile(root: string, path: string) {
  await walk(root, path, false)
  if (await kind(root, path) !== 'file') missing()
  return join(root, path)
}
export function allowFile(path: string, text: string): void {
  allowed(path)
  allowText(path, text)
}
export async function put(root: string, path: string, text: string) {
  allowFile(path, text)
  await walk(root, path, true)
  const type = await kind(root, path)
  if (type === 'dir') invalid()
  await writeFile(join(root, path), text, { flag: type ? 'w' : 'wx' })
  return type ? 'modified' as const : 'added' as const
}

export async function look(root: string, path: string, find?: string) {
  if (path) await walk(root, path, false)
  const type = path ? await kind(root, path) ?? missing() : 'dir'
  if (find === undefined) {
    if (type === 'file') {
      const bytes = await readFile(join(root, path))
      return { kind: 'file' as const, bytes }
    }
    const entries = await readdir(join(root, path), { withFileTypes: true })
    return { kind: 'folder' as const, entries: entries.map(e => leaf(e.name) + (e.isDirectory() ? '/' : '')).sort() }
  }
  if (typeof find !== 'string' || !find) invalid()
  const matches: { path: string; line: number; text: string }[] = []
  const paths = type === 'file' ? [path] : [...await scan(root, path)].filter(([, kind]) => kind !== directory).map(([name]) => name)
  for (const name of paths) {
    const bytes = await readFile(join(root, name))
    if (!bytes.includes(0)) bytes.toString('utf8').split(/\r?\n/).forEach((text, index) => {
      if (text.includes(find)) matches.push({ path: name, line: index + 1, text })
    })
  }
  return { kind: 'matches' as const, matches }
}
