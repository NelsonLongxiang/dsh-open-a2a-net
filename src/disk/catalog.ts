/** The owner sees published addresses, never the raw records, pending messages or staging branches. */
import { lstat, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { hideSecrets } from '../session-templates.ts'
import { DiskError, invalid, isCommit, pieceName, uri, type Piece } from './address.ts'
import { allowFile } from './files.ts'
import { History, type Intent, type Saved } from './history.ts'
import type { FileKind } from './file-kind.ts'
import { digest } from './outbox.ts'
import { mostChangeBytes, mostChanges } from './publication.ts'

export type Section = 'versions' | 'conflicts' | 'drafts' | 'files' | 'proposals' | 'main-history'
export type Entry = { id: string; when: number | null; order: number; item: object }
export interface Selection {
  team: string
  section: Section
  limit: number
  cursor?: string
  prefix?: string
  proposal?: string
  version?: string
}

export function ensure(valid: unknown): asserts valid {
  if (!valid) throw new DiskError('unavailable')
}
export function identity({ member, piece }: Piece) {
  ensure(typeof member === 'string' && member.length > 0 && !/[\x00-\x1f\x7f\\]/.test(member)
    && hideSecrets(member) === member)
  return { member, piece: pieceName(piece) }
}

export async function names(directory: string, optional = false) {
  const meta = await lstat(directory).catch(error => {
    if (!optional || error.code !== 'ENOENT') throw error
  })
  if (!meta) return []
  ensure(meta.isDirectory() && !meta.isSymbolicLink())
  return (await readdir(directory)).filter(name => !name.endsWith('.part'))
}

export async function record(path: string, most = 1024 * 1024) {
  const info = await lstat(path)
  ensure(info.isFile() && !info.isSymbolicLink() && info.nlink === 1 && info.size <= most)
  return JSON.parse(await readFile(path, 'utf8'))
}

// A cursor is an opaque position in one section of one team's ledger. Refuse a missing
// position, rather than silently wrapping to page one or skipping new rows by offset.
export function page(entries: Entry[], { team, section, limit, cursor, prefix }: Selection) {
  entries.sort((a, b) => (b.when ?? -1) - (a.when ?? -1) || b.order - a.order ||
    (a.id < b.id ? -1 : Number(a.id !== b.id)))
  const token = (entry: Entry) => digest([team, section, prefix ?? '', entry.id])
  const start = cursor === undefined ? 0 : entries.findIndex(entry => token(entry) === cursor) + 1
  if (cursor !== undefined && !start) invalid()
  const batch = entries.slice(start, start + limit)
  return { items: batch.map(row => row.item),
    nextCursor: start + limit < entries.length ? token(batch.at(-1)!) : null }
}

function version(team: string, row: Saved, savedAt: number | null) {
  const item = { ...identity(row), version: row.commit, at: uri(team, row, row.commit), savedAt }
  const data = row.publication
  if (!data) return { ...item, changes: null, changesTotal: null, basedOn: null, changesTruncated: null }
  ensure(isCommit(data.basedOn) && Number.isSafeInteger(data.changeCount) && Array.isArray(data.changes)
    && data.changeCount >= data.changes.length && data.changes.length <= mostChanges
    && Buffer.byteLength(JSON.stringify(data.changes)) <= mostChangeBytes + 2)
  const changes = data.changes.map(({ path, kind }) => {
    ensure(typeof path === 'string' && hideSecrets(path) === path && ['added', 'modified', 'deleted'].includes(kind))
    allowFile(path, '')
    return { path, kind }
  })
  return { ...item, basedOn: data.basedOn, changes, changesTotal: data.changeCount,
    changesTruncated: changes.length < data.changeCount }
}

type File = { kind: FileKind; sizeBytes: number }

function time(row: Saved) {
  return typeof row.savedAt === 'number' && Number.isSafeInteger(row.savedAt) && row.savedAt > 0 ? row.savedAt : null
}

export function folderPrefix(prefix?: string) {
  if (prefix === undefined) return ''
  const folder = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix
  allowFile(folder, '')
  if (hideSecrets(folder) !== folder) invalid()
  return folder + '/'
}

// Newest record wins for each name, including a tombstone. An absent ancestor, a crossed pin or
// a damaged tuple must not resurrect an older file. Nothing here opens a CLR, CLI, or mounted path.
async function filesAt(history: History, head: Saved, prefix = '') {
  const files = new Map<string, File | null>()
  let row = head
  while (true) {
    const index = row.publication?.index
    if (!index) return
    ensure(typeof index.full === 'boolean' && Array.isArray(index.rows))
    const names = new Set<string>()
    for (const item of index.rows) {
      ensure(Array.isArray(item))
      const [path, kind, sizeBytes] = item
      ensure(typeof path === 'string' && !names.has(path))
      names.add(path)
      if (!path.startsWith(prefix) || files.has(path)) continue
      allowFile(path, '')
      if (kind === 'deleted') {
        ensure(!index.full && item.length === 2)
        files.set(path, null)
      } else {
        ensure(item.length === 3 && Number.isSafeInteger(sizeBytes) && sizeBytes >= 0 &&
          (kind === 'text' || kind === 'image' || kind === 'binary'))
        files.set(path, { kind, sizeBytes })
      }
    }
    if (index.full) return files
    ensure(row.order > 1 && row.publication?.basedOn === row.previous)
    const previous = await history.number(head, row.order - 1)
    ensure(previous.commit === row.previous)
    row = previous
  }
}

export async function currentFiles(root: string, team: string, prefix = '') {
  const history = new History(root)
  const entries: Entry[] = []
  let incomplete = false
  const heads = await history.list()
  // A new version can move a different member's rows across a page boundary even when the last
  // file on the previous page has not changed. Bind the position to all published heads.
  const generation = digest(heads.map(row => row.attempt).sort())
  for (const head of heads) {
    const ref = identity(head)
    const files = await filesAt(history, head, prefix)
    if (!files) { incomplete = true; continue }
    const when = time(head)
    for (const [path, info] of files) {
      if (!info) continue
      if (hideSecrets(path) !== path) { incomplete = true; continue }
      entries.push({ id: JSON.stringify([path, head.member, head.piece, generation]), order: 0, when, item: {
        ...ref, path, savedAt: when, ...info, at: uri(team, ref, head.commit, path),
      } })
    }
  }
  return { entries, incomplete }
}

async function sides(team: string, history: History, left: Saved, right: Saved | Intent, base: string | null, retained: boolean) {
  const ref = identity(left), other = identity(right)
  const leftFiles = await filesAt(history, left)
  const rightFiles = 'commit' in right && !retained ? await filesAt(history, right) : undefined
  const when = 'commit' in right && !retained ? time(right) : null
  const paths = right.publication?.changes.map(change => change.path) ?? []
  let incomplete = !leftFiles || (!retained && !rightFiles) || paths.length !== right.publication?.changeCount
  const rows: Entry[] = []
  for (const path of paths.length ? paths : [null]) {
    if (path !== null) {
      ensure(typeof path === 'string')
      allowFile(path, '')
      if (hideSecrets(path) !== path) { incomplete = true; continue }
    }
    // An edit can delete a file. Expose a clickable address only where that exact file exists.
    const leftAt = path && leftFiles?.get(path) ? uri(team, ref, left.commit, path) : null
    const rightAt = path && rightFiles?.get(path) && 'commit' in right ? uri(team, other, right.commit, path) : null
    rows.push({ id: JSON.stringify([right.attempt, path]), when, order: right.order, item: {
      ...ref, state: retained ? 'retained' : 'published', path, base, leftAt, rightAt, savedAt: when,
      leftMember: left.member, leftSavedAt: time(left), rightMember: other.member, rightSavedAt: when,
      leftPieceAt: uri(team, ref, left.commit),
      rightPieceAt: 'commit' in right && !retained ? uri(team, other, right.commit) : null,
    } })
  }
  return { rows, incomplete }
}

export async function ledger(root: string, team: string, conflicts: boolean) {
  const history = new History(root)
  const entries: Entry[] = []
  let incomplete = false
  for await (const row of history.versions()) {
    const { member, piece } = identity(row)
    const when = time(row)
    const position = { id: row.attempt, when, order: row.order }
    if (!conflicts) {
      entries.push({ ...position, item: version(team, row, when) })
      continue
    }
    if (!row.publication) incomplete = true
    const pair = row.publication?.divergent
    if (!pair) continue
    ensure(row.order === 1 && piece !== pair.piece && isCommit(pair.left) && (pair.base === null || isCommit(pair.base)))
    const original = { member, piece: pieceName(pair.piece) }
    const left = await history.at(original, pair.left)
    if (pair.base !== null) await history.at(original, pair.base)
    const result = await sides(team, history, left, row, pair.base, false)
    for (const entry of result.rows) entries.push(entry)
    incomplete ||= result.incomplete
  }
  if (conflicts) {
    // A local publication race can also leave a confirmed commit without a public address.
    // Its private branch never becomes readable by guessing a URL from the losing attempt.
    const dir = join(root, 'conflicts')
    for (const name of await names(dir)) {
      ensure(/^[a-f0-9]{32}\.json$/.test(name))
      const lost: Intent & { commit: string } = await record(join(dir, name))
      const ref = identity(lost)
      ensure(lost.attempt + '.json' === name && lost.branch === 'v-' + lost.attempt && isCommit(lost.commit)
        && Number.isSafeInteger(lost.order) && lost.order > 0 && (lost.previous === null || isCommit(lost.previous)))
      const winner = await history.number(ref, lost.order)
      ensure(winner.attempt !== lost.attempt && winner.previous === lost.previous)
      const result = await sides(team, history, winner, lost, lost.previous, true)
      for (const entry of result.rows) entries.push(entry)
      incomplete ||= result.incomplete
    }
  }
  return { entries, incomplete }
}
