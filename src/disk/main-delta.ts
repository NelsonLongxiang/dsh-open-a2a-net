/** A proposal is a change to a saved snapshot. Never replace the current
 * team tree with the proposer's entire (possibly older) snapshot. */
import { DiskError } from './address.ts'
import { differences, type Contents } from './files.ts'
import { fingerprint } from './changes.ts'

export interface Change {
  path: string
  before: string | null
  after: string | null
}
export type ChangeList = readonly Change[]

export function compareTrees(base: Contents, saved: Contents): Change[] {
  return differences(base, saved).map(path => ({
    path, before: base.get(path) ?? null, after: saved.get(path) ?? null,
  }))
}

export function visible(change: Change) {
  const { path, before, after } = change
  if (before === 'dir' && after !== null) return { path, kind: 'added', type: 'file' }
  if (after === 'dir' && before !== null) return { path, kind: 'deleted', type: 'file' }
  return { path, kind: before === null ? 'added' : after === null ? 'deleted' : 'modified',
    type: (before ?? after) === 'dir' ? 'directory' : 'file' }
}

export function removesFile(changes: ChangeList): boolean {
  return changes.some(c => c.before !== null && c.before !== 'dir' && (c.after === null || c.after === 'dir'))
}

function parents(name: string, visit: (key: string) => void) {
  for (let i = name.indexOf('/'); i >= 0; i = name.indexOf('/', i + 1)) visit(name.slice(0, i))
}
function createdFolder(c: Change) { return c.before === null && c.after === 'dir' }

// Consult every intervening main revision, including a path changed and
// changed back. Two additions under a shared new directory are independent.
export function overlaps(proposed: ChangeList, since: Iterable<ChangeList>): string[] {
  const paths = new Map<string, Change>()
  const below = new Map<string, string[]>()
  const conflicts = new Set<string>()
  for (const change of proposed) {
    const key = change.path.toUpperCase()
    // A case-only rename has both a removal and an addition at this key.
    if (!paths.has(key) || !createdFolder(change)) paths.set(key, change)
    parents(key, p => {
      let names = below.get(p)
      if (!names) { names = []; below.set(p, names) }
      names.push(change.path)
    })
  }
  for (const changes of since) {
    for (const next of changes) {
      const key = next.path.toUpperCase()
      const same = paths.get(key)
      if (same && !(createdFolder(same) && createdFolder(next) && same.path === next.path)) conflicts.add(same.path)
      parents(key, p => {
        const above = paths.get(p)
        if (above && !createdFolder(above)) conflicts.add(above.path)
      })
      if (!createdFolder(next)) {
        for (const name of below.get(key) ?? []) conflicts.add(name)
      }
    }
  }
  return [...conflicts].sort()
}

// Apply only the reviewed names. Validate the complete shape before any
// staging write, including Windows aliases and ancestors hidden by a file.
export function mergedTree(current: Contents, saved: Contents, changes: ChangeList): Contents {
  const merged = new Map(current)
  const invalid = () => new DiskError('unresolved')
  for (const c of changes) {
    if ((saved.get(c.path) ?? null) !== c.after || c.before === c.after) throw invalid()
    if ((current.get(c.path) ?? null) !== c.before) {
      if (createdFolder(c) && current.get(c.path) === 'dir') continue
      throw invalid()
    }
    if (c.after === null) merged.delete(c.path)
    else merged.set(c.path, c.after)
  }
  const aliases = new Set<string>()
  for (const name of merged.keys()) {
    const upper = name.toUpperCase()
    const split = name.lastIndexOf('/')
    if (aliases.has(upper) || (split !== -1 && merged.get(name.slice(0, split)) !== 'dir')) throw invalid()
    aliases.add(upper)
  }
  return merged
}

export function assertTree(actual: Contents, expected: string): void {
  if (fingerprint(actual) !== expected) throw new DiskError('unresolved')
}
