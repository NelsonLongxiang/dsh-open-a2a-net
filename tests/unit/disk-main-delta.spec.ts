import { describe, expect, it } from 'vitest'
import { compareTrees, mergedTree, overlaps, removesFile, visible } from '../../src/disk/main-delta.ts'
import { compared, mostChanges } from '../../src/disk/publication.ts'

const tree = (data: Record<string, string>) => new Map(Object.entries(data))
const base = tree({ a: '0', b: '0' })

describe('whole-file publication into the team main', () => {
  it('keeps disjoint changes under the same new directory', () => {
    const left = tree({ a: '1', b: '0', pkg: 'dir', 'pkg/x': 'x' })
    const right = tree({ a: '0', b: '2', pkg: 'dir', 'pkg/y': 'y' })
    const patch = compareTrees(base, left)
    expect(overlaps(patch, [compareTrees(base, right)])).toEqual([])
    expect(mergedTree(right, left, patch)).toEqual(tree({ a: '1', b: '2', pkg: 'dir', 'pkg/x': 'x', 'pkg/y': 'y' }))
    expect(right.get('a')).toBe('0')
  })
  it('uses the full change set even beyond the page limit', () => {
    const left = new Map(base)
    for (let i = 0; i < mostChanges; i++) left.set('k-' + i, 'x')
    left.set('z-last', 'y')
    expect(compared(base, left).changes.some(c => c.path === 'z-last')).toBe(false)
    const other = new Map(base).set('Z-LAST', 'z')
    expect(overlaps(compareTrees(base, left), [compareTrees(base, other)])).toEqual(['z-last'])
  })
  it('refuses an intervening edit even after a restore', () => {
    const a = new Map(base).set('a', '1')
    const b = new Map(base).set('a', '2')
    expect(overlaps(compareTrees(base, a), [compareTrees(base, b), compareTrees(b, base)])).toEqual(['a'])
    expect(() => mergedTree(b, a, compareTrees(base, a))).toThrow()
  })
  it('blocks a directory replaced by a file against an added child in either order', () => {
    const from = tree({ pkg: 'dir' })
    const a = compareTrees(from, tree({ pkg: 'file' }))
    const b = compareTrees(from, tree({ pkg: 'dir', 'pkg/foo': 'new' }))
    expect(overlaps(a, [b])).toEqual(['pkg'])
    expect(overlaps(b, [a])).toEqual(['pkg/foo'])
  })
  it('requires approval for a deletion, rename and file replaced by a directory', () => {
    for (const next of [tree({ b: '0' }), tree({ b: '0', c: '0' }), tree({ a: 'dir', b: '0' })]) {
      const diff = compareTrees(base, next)
      expect(removesFile(diff)).toBe(true)
      expect(diff.map(visible)).toContainEqual({ path: 'a', kind: 'deleted', type: 'file' })
    }
    expect(removesFile(compareTrees(base, tree({ a: '1', b: '2' })))).toBe(false)
  })
  it('rejects missing parents, aliases and changed source bytes before applying', () => {
    for (const next of [tree({ 'x/y': 'a' }), tree({ x: 'a', X: 'b' }), tree({ x: 'a', 'x/y': 'b' })]) {
      expect(() => mergedTree(base, next, compareTrees(base, next))).toThrow()
    }
    const left = new Map(base).set('a', 'other')
    expect(() => mergedTree(base, base, compareTrees(base, left))).toThrow()
  })
})
