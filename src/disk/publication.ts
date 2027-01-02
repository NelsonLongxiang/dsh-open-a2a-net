/** Evidence from the exact staged bytes, before the single Commit. No draft path, message or user-supplied diff. */
import { fingerprint, populate, type ChangeSet } from './changes.ts'
import { applyPaths, differences, put, scan, stage, type Contents, type FileFacts } from './files.ts'
import type { FileChange, FileIndex, FileRow, Publication } from './history.ts'

export type Summary = Pick<Publication, 'changes' | 'changeCount' | 'tree' | 'index'>
export const mostChanges = 256
export const mostChangeBytes = 48 * 1024

// Empty directories count towards the tree, but the page asks which files changed.
// Bound only the display list, never a save, a transfer or the number of mutations.
function summary(files: Contents, paths: Iterable<FileChange>): Summary {
  const changes: FileChange[] = []
  let changeCount = 0, bytes = 0
  for (const entry of paths) {
    changeCount++
    bytes += Buffer.byteLength(JSON.stringify(entry)) + 1
    if (changes.length < mostChanges && bytes <= mostChangeBytes) changes.push(entry)
  }
  return { changes, changeCount, tree: fingerprint(files) }
}

export function compared(before: Contents, after: Contents) {
  function* files(): Iterable<FileChange> {
    for (const path of differences(before, after)) {
      const had = before.has(path) && before.get(path) !== 'dir'
      const has = after.has(path) && after.get(path) !== 'dir'
      if (has || had) yield { path, kind: !has ? 'deleted' : had ? 'modified' : 'added' }
    }
  }
  return summary(after, files())
}

// A fork starts with its complete view, including files inherited from a different person.
// Later versions store one small tuple per changed file. Rendering never has to mount the disk.
function index(facts: FileFacts, changed: string[], full: boolean): FileIndex {
  const rows: FileRow[] = []
  for (const name of full ? facts.keys() : changed) {
    const file = facts.get(name)
    rows.push(file ? [name, file.kind, file.sizeBytes] : [name, 'deleted'])
  }
  return { full, rows }
}

export async function writeOne(root: string, path: string, text: string, full: boolean) {
  const facts: FileFacts = new Map()
  const kind = await put(root, path, text)
  const tree = await scan(root, '', facts)
  return { ...summary(tree, [{ path, kind }]), index: index(facts, [path], full) }
}

function snapshot(existing: Contents, desired: Contents, facts: FileFacts, full: boolean) {
  const changed = differences(existing, desired).filter(name =>
    facts.has(name) || (existing.has(name) && existing.get(name) !== 'dir'))
  return { ...compared(existing, desired), index: index(facts, changed, full) }
}

export async function stageDraft(source: string, target: string, full: boolean) {
  const facts: FileFacts = new Map()
  const { existing, desired } = await stage(source, target, facts)
  return snapshot(existing, desired, facts, full)
}

export async function stageReviewed(source: string, target: string, existing: Contents, sourceTree: Contents, desired: Contents, full: boolean) {
  const facts: FileFacts = new Map()
  await applyPaths(source, target, existing, sourceTree, desired, facts)
  return snapshot(existing, desired, facts, full)
}

export async function stagePacket(root: string, delta: ChangeSet, full: boolean) {
  const previous = await scan(root)
  const facts: FileFacts = new Map()
  const desired = await populate(root, delta, previous, facts)
  return snapshot(previous, desired, facts, full)
}
