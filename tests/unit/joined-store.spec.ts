/**
 * Joined-store unit tests: join-intent set semantics (most-recent-first,
 * re-join reorders, quiet remove), the JOIN_CAP bound and its protected
 * eviction order (#1408), and whole-file persistence (round-trip, non-string
 * filtering, corrupt degradation with its flag and kept bytes, atomic writes).
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const writeFault = { prefix: '', partialTempPrefix: '', failRenameTarget: '', directWrites: [] as string[] }
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    writeFileSync: (file: Parameters<typeof fs.writeFileSync>[0], ...rest: unknown[]) => {
      if (typeof file === 'string') {
        if (writeFault.failRenameTarget !== '' && file === writeFault.failRenameTarget) {
          writeFault.directWrites.push(file)
        }
        if (writeFault.partialTempPrefix !== '' && file.startsWith(writeFault.partialTempPrefix)) {
          fs.writeFileSync(file, '{"sessions":[', 'utf8')
          throw Object.assign(new Error('ENOSPC: partial write interrupted'), { code: 'ENOSPC' })
        }
        if (writeFault.prefix !== '' && file.startsWith(writeFault.prefix)) {
          throw Object.assign(new Error('injected unwritable joined.json'), { code: 'EACCES' })
        }
      }
      return (fs.writeFileSync as (...args: unknown[]) => unknown)(file, ...rest)
    },
    renameSync: (oldPath: Parameters<typeof fs.renameSync>[0], newPath: Parameters<typeof fs.renameSync>[1]) => {
      if (writeFault.failRenameTarget !== '' && typeof newPath === 'string' && newPath === writeFault.failRenameTarget) {
        throw Object.assign(new Error('EXDEV: injected rename failure'), { code: 'EXDEV' })
      }
      return fs.renameSync(oldPath, newPath)
    },
  }
})

import { JOIN_CAP, JoinedSessions } from '../../src/joined-store.ts'

afterEach(() => {
  writeFault.prefix = ''
  writeFault.partialTempPrefix = ''
  writeFault.failRenameTarget = ''
  writeFault.directWrites.length = 0
})

/** A fresh persistence path under a per-test directory. */
function storePath(): string {
  return join(mkdtempSync(join(tmpdir(), 'dsh-a2a-joined-')), 'a2a', 'joined.json')
}

/** Pre-create the persistence directory so a hand-written snapshot lands. */
function seedFile(path: string, contents: string): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, contents, 'utf8')
}

describe('JoinedSessions intent set', () => {
  it('remembers intents most-recent-first and moves a re-join to the front', () => {
    const store = new JoinedSessions('')
    store.add('agent-1')
    store.add('agent-2')
    expect(store.list()).toEqual(['agent-2', 'agent-1'])
    store.add('agent-1')
    expect(store.list()).toEqual(['agent-1', 'agent-2'])
    expect(store.has('agent-1')).toBe(true)
  })

  it('removes an intent and stays quiet for an unknown id', () => {
    const store = new JoinedSessions('')
    store.add('agent-1')
    store.remove('agent-1')
    store.remove('never-joined')
    expect(store.list()).toEqual([])
    expect(store.has('agent-1')).toBe(false)
  })

  it('bounds the intents at JOIN_CAP, evicting the oldest', () => {
    const store = new JoinedSessions('')
    for (let index = 0; index < JOIN_CAP + 5; index++) store.add(`agent-${String(index)}`)
    expect(store.list()).toHaveLength(JOIN_CAP)
    expect(store.list()[0]).toBe(`agent-${String(JOIN_CAP + 4)}`)
    expect(store.has('agent-0')).toBe(false)
  })

  it('#1408: holds well past the old 64 so a long-lived team host keeps its early seats', () => {
    expect(JOIN_CAP).toBeGreaterThanOrEqual(512)
    const store = new JoinedSessions('')
    for (let index = 0; index < 200; index++) store.add(`agent-${String(index)}`)
    expect(store.list()).toHaveLength(200)
    expect(store.has('agent-0')).toBe(true)
  })

  it('#1408: evicts unprotected intents first, oldest first, and keeps protected ones', () => {
    const store = new JoinedSessions('')
    // The seat joined first is protected (say, a running team member); then the cap fills with dead ids.
    store.add('seat-early')
    for (let index = 0; index < JOIN_CAP - 1; index++) store.add(`dead-${String(index)}`)
    store.setProtected(id => id.startsWith('seat-'))
    store.add('seat-new')
    store.add('dead-new')
    expect(store.list()).toHaveLength(JOIN_CAP)
    expect(store.has('seat-early')).toBe(true)
    expect(store.has('seat-new')).toBe(true)
    expect(store.has('dead-new')).toBe(true)
    // The two oldest dead ids made the room.
    expect(store.has('dead-0')).toBe(false)
    expect(store.has('dead-1')).toBe(false)
    expect(store.has('dead-2')).toBe(true)
  })

  it('#1408: keeps the bound when every intent is protected, never evicting the one just added', () => {
    const store = new JoinedSessions('')
    store.setProtected(() => true)
    for (let index = 0; index < JOIN_CAP + 3; index++) store.add(`seat-${String(index)}`)
    expect(store.list()).toHaveLength(JOIN_CAP)
    expect(store.list()[0]).toBe(`seat-${String(JOIN_CAP + 2)}`)
    expect(store.has('seat-0')).toBe(false)
  })

  it('#1408: a throwing protection check counts as unprotected', () => {
    const store = new JoinedSessions('')
    store.add('first')
    for (let index = 0; index < JOIN_CAP - 1; index++) store.add(`next-${String(index)}`)
    store.setProtected(id => { if (id === 'first') throw new Error('registry not ready'); return true })
    store.add('latest')
    expect(store.list()).toHaveLength(JOIN_CAP)
    expect(store.has('first')).toBe(false)
    expect(store.has('latest')).toBe(true)
  })
})

describe('JoinedSessions persistence', () => {
  it('round-trips intents across instances', () => {
    const path = storePath()
    const store = new JoinedSessions(path)
    store.add('agent-1')
    store.add('agent-2')
    const reloaded = new JoinedSessions(path)
    expect(reloaded.list()).toEqual(['agent-2', 'agent-1'])
    expect(existsSync(path)).toBe(true)
  })

  it('filters non-string and empty entries from the persisted snapshot', () => {
    const path = storePath()
    seedFile(path, JSON.stringify({ sessions: ['agent-1', '', 42, null, 'agent-2'] }))
    const reloaded = new JoinedSessions(path)
    expect(reloaded.list()).toEqual(['agent-1', 'agent-2'])
  })

  it('degrades to empty when the persisted file is corrupt', () => {
    const path = storePath()
    seedFile(path, 'not json')
    const reloaded = new JoinedSessions(path)
    expect(reloaded.list()).toEqual([])
  })

  it('#1408: flags a corrupt file and keeps its bytes once beside it', () => {
    const path = storePath()
    seedFile(path, '{"sessions":["session-aaaa')
    const reloaded = new JoinedSessions(path)
    expect(reloaded.isCorrupt()).toBe(true)
    reloaded.reload()
    reloaded.reload()
    const kept = readdirSync(join(path, '..')).filter(name => name.startsWith('joined.json.corrupt-'))
    expect(kept).toHaveLength(1)
    expect(readFileSync(join(path, '..', kept[0]!), 'utf8')).toBe('{"sessions":["session-aaaa')
  })

  it('#1408: a document of another shape is corrupt too; an absent file and a valid one are not', () => {
    const odd = storePath()
    seedFile(odd, JSON.stringify({ joined: ['agent-1'] }))
    expect(new JoinedSessions(odd).isCorrupt()).toBe(true)
    expect(new JoinedSessions(storePath()).isCorrupt()).toBe(false)
    const valid = storePath()
    seedFile(valid, JSON.stringify({ sessions: ['agent-1'] }))
    expect(new JoinedSessions(valid).isCorrupt()).toBe(false)
  })

  it('#1408: a reload that reads the file valid again clears the flag; a corrupt reload keeps memory', () => {
    const path = storePath()
    seedFile(path, 'garbage')
    const store = new JoinedSessions(path)
    expect(store.isCorrupt()).toBe(true)
    store.add('agent-1')
    expect(store.isCorrupt()).toBe(true)
    store.reload()
    expect(store.isCorrupt()).toBe(false)
    expect(store.list()).toEqual(['agent-1'])
    writeFileSync(path, 'garbage again', 'utf8')
    store.reload()
    expect(store.isCorrupt()).toBe(true)
    expect(store.list()).toEqual(['agent-1'])
  })

  it('#1408: removing a corrupt file clears the flag on the next read and keeps memory as it was', () => {
    const path = storePath()
    seedFile(path, 'garbage')
    const store = new JoinedSessions(path)
    expect(store.isCorrupt()).toBe(true)
    rmSync(path)
    store.reload()
    expect(store.isCorrupt()).toBe(false)
    expect(store.list()).toEqual([])
  })

  it('#1408: clears the temporaries an interrupted write left, and reads the store as it was', () => {
    const path = storePath()
    seedFile(path, JSON.stringify({ sessions: ['agent-1'] }))
    writeFileSync(`${path}.tmp-0000-interrupted`, '{"sessions":["agent-1","agent-2"', 'utf8')
    writeFileSync(join(path, '..', 'canvas.json.tmp-other'), 'not ours', 'utf8')
    const store = new JoinedSessions(path)
    expect(store.list()).toEqual(['agent-1'])
    expect(store.isCorrupt()).toBe(false)
    expect(readdirSync(join(path, '..')).sort()).toEqual(['canvas.json.tmp-other', 'joined.json'])
  })

  it('#1408: writes through a renamed temporary file and leaves nothing else behind', () => {
    const path = storePath()
    const store = new JoinedSessions(path)
    store.add('agent-1')
    store.add('agent-2')
    store.remove('agent-1')
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ sessions: ['agent-2'] })
    expect(readdirSync(join(path, '..'))).toEqual(['joined.json'])
  })

  it('#1408: remove fails closed on disk write failure without mutating memory or notifying listeners', () => {
    const path = storePath()
    const store = new JoinedSessions(path)
    store.add('agent-1')
    store.add('agent-2')
    const changes = vi.fn()
    store.onChange(changes)
    writeFault.prefix = path
    expect(() => store.remove('agent-1')).toThrow(/injected unwritable joined\.json/)
    expect(store.has('agent-1')).toBe(true)
    expect(store.list()).toEqual(['agent-2', 'agent-1'])
    expect(changes).not.toHaveBeenCalled()
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ sessions: ['agent-2', 'agent-1'] })
    // Clearing the fault lets a retried remove succeed cleanly.
    writeFault.prefix = ''
    store.remove('agent-1')
    expect(store.has('agent-1')).toBe(false)
    expect(store.list()).toEqual(['agent-2'])
    expect(changes).toHaveBeenCalledTimes(1)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ sessions: ['agent-2'] })
  })

  it('#1408: remove deletes an intent that exists only on disk while preserving other disk intents', () => {
    const path = storePath()
    const store = new JoinedSessions(path)
    expect(store.list()).toEqual([])
    seedFile(path, JSON.stringify({ sessions: ['agent-disk-only', 'agent-keep'] }))
    store.remove('agent-disk-only')
    expect(store.has('agent-disk-only')).toBe(false)
    expect(store.list()).toEqual(['agent-keep'])
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ sessions: ['agent-keep'] })
    expect(store.reload()).toBe('valid')
    expect(store.has('agent-disk-only')).toBe(false)
    expect(store.list()).toEqual(['agent-keep'])
  })

  it('#1408: remove fails closed when joined.json is corrupt without dropping memory or overwriting the file', () => {
    const path = storePath()
    const store = new JoinedSessions(path)
    store.add('agent-1')
    writeFileSync(path, '{"sessions":["broken', 'utf8')
    expect(() => store.remove('agent-1')).toThrow(/cannot persist leave/)
    expect(store.isCorrupt()).toBe(true)
    expect(store.has('agent-1')).toBe(true)
    expect(readFileSync(path, 'utf8')).toBe('{"sessions":["broken')
  })

  it('#1408: reload reports valid, absent, corrupt and memory-only outcomes accurately', () => {
    expect(new JoinedSessions('').reload()).toBe('memory-only')
    const path = storePath()
    const store = new JoinedSessions(path)
    expect(store.reload()).toBe('absent')
    store.add('agent-1')
    expect(store.reload()).toBe('valid')
    rmSync(path)
    expect(store.reload()).toBe('absent')
    expect(store.list()).toEqual(['agent-1'])
    writeFileSync(path, 'not-json', 'utf8')
    expect(store.reload()).toBe('corrupt')
    expect(store.list()).toEqual(['agent-1'])
    writeFileSync(path, JSON.stringify({ sessions: [] }), 'utf8')
    expect(store.reload()).toBe('valid')
    expect(store.list()).toEqual([])
  })

  it('#1408: add fails closed on disk write failure without mutating memory or diverging from a valid snapshot', () => {
    const path = storePath()
    const store = new JoinedSessions(path)
    store.add('agent-1')
    const changes = vi.fn()
    store.onChange(changes)
    writeFault.prefix = path
    expect(() => store.add('agent-2')).toThrow(/injected unwritable joined\.json/)
    expect(store.has('agent-2')).toBe(false)
    expect(store.list()).toEqual(['agent-1'])
    expect(changes).not.toHaveBeenCalled()
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ sessions: ['agent-1'] })
    // Reloading the valid snapshot stays completely consistent.
    expect(store.reload()).toBe('valid')
    expect(store.list()).toEqual(['agent-1'])
    // Clearing the fault lets a retried add succeed cleanly.
    writeFault.prefix = ''
    store.add('agent-2')
    expect(store.list()).toEqual(['agent-2', 'agent-1'])
    expect(changes).toHaveBeenCalledTimes(1)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ sessions: ['agent-2', 'agent-1'] })
  })

  it('#1408: prepareRemove + abort cleans up its staged temporary file without mutating memory or disk', () => {
    const path = storePath()
    const store = new JoinedSessions(path)
    store.add('agent-1')
    const staged = store.prepareRemove('agent-1')
    expect(store.has('agent-1')).toBe(true)
    staged.abort()
    expect(store.has('agent-1')).toBe(true)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ sessions: ['agent-1'] })
    expect(readdirSync(join(path, '..'))).toEqual(['joined.json'])
  })

  it('#1408: rename failure during commit never falls back to in-place writeFileSync and preserves the prior snapshot', () => {
    const path = storePath()
    const store = new JoinedSessions(path)
    store.add('agent-1')
    const priorBytes = readFileSync(path, 'utf8')
    writeFault.failRenameTarget = path
    const staged = store.prepareRemove('agent-1')
    expect(() => staged.commit()).toThrow(/EXDEV: injected rename failure/)
    expect(writeFault.directWrites).toEqual([])
    expect(readFileSync(path, 'utf8')).toBe(priorBytes)
    expect(store.has('agent-1')).toBe(true)
    expect(readdirSync(join(path, '..'))).toEqual(['joined.json'])
  })

  it('#1408: mid-write failure on temp file cleans up the partial temp and preserves the prior snapshot', () => {
    const path = storePath()
    const store = new JoinedSessions(path)
    store.add('agent-1')
    const priorBytes = readFileSync(path, 'utf8')
    writeFault.partialTempPrefix = `${path}.tmp-`
    expect(() => store.remove('agent-1')).toThrow(/ENOSPC: partial write interrupted/)
    expect(readFileSync(path, 'utf8')).toBe(priorBytes)
    expect(store.has('agent-1')).toBe(true)
    expect(readdirSync(join(path, '..'))).toEqual(['joined.json'])
  })
})
