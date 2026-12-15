// @vitest-environment node
/**
 * #1420 A (docs/design/superagent-ticket-dirs.md): a level of a ticket's directory swapped for a link while the host makes
 * the directory. Each level is made in the one held open before it, and ticket.json in the last (held-dir.ts), so nothing
 * is made or written where the link points, in either phase; the path is handed out only if it still leads to what was
 * made. Its own file: node:fs is mocked to time the swap.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync } from '../temp-dirs.ts'
import { makeTicketDir } from '../../src/superagent/host/executor.ts'
import { heldDirs } from '../../src/superagent/host/held-dir.ts'

const hook = vi.hoisted(() => ({ before: undefined as undefined | ((call: 'mkdir' | 'open', path: string) => void) }))
vi.mock('node:fs', async original => {
  const real = await original<typeof import('node:fs')>()
  return {
    ...real,
    mkdirSync: ((path: fs.PathLike, options?: fs.MakeDirectoryOptions) => { hook.before?.('mkdir', String(path)); return real.mkdirSync(path, options) }) as typeof real.mkdirSync,
    openSync: ((path: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => { hook.before?.('open', String(path)); return real.openSync(path, flags, mode) }) as typeof real.openSync,
  }
})

const ID = '0123456789abcdef0123456789abcdef'
const ticket = { id: ID, createdAt: '2026-12-15T08:00:00.000Z' }
const dir = (prefix: string): string => fs.realpathSync(mkdtempSync(join(tmpdir(), prefix)))
/** Runs `swap` once, just before the host's first `call` on a path ending in `/<last>`; reports whether it ran. */
function swapBefore(call: 'mkdir' | 'open', last: string, swap: () => void): () => boolean {
  let ran = false
  hook.before = (made, path) => { if (!ran && made === call && path.endsWith(`/${last}`)) { ran = true; swap() } }
  return () => ran
}
afterEach(() => { hook.before = undefined })

describe('a ticket directory and links', () => {
  it.runIf(heldDirs())('makes nothing where a level points once it is swapped for a link after being made, and hands out no path', () => {
    // removed: the level made is gone and a link to outside stands in its place; renamed: moved aside in the workspace,
    // same link; relinked: moved aside and linked to where it went; replaced: moved aside, real directories in its place.
    for (const away of ['removed', 'renamed', 'relinked', 'replaced'] as const) {
      const w = dir('sa-tdir-race-'), outside = dir('sa-tdir-out-')
      const swapped = swapBefore('mkdir', '2026-12', () => {
        if (away === 'removed') fs.rmdirSync(join(w, 'a2a-tickets')); else fs.renameSync(join(w, 'a2a-tickets'), join(w, 'elsewhere'))
        if (away === 'relinked') fs.symlinkSync(join(w, 'elsewhere'), join(w, 'a2a-tickets'))
        else if (away === 'replaced') fs.mkdirSync(join(w, 'a2a-tickets', '2026-12', ID), { recursive: true })
        else fs.symlinkSync(outside, join(w, 'a2a-tickets'))
      })
      expect(makeTicketDir(w, ticket, 'session-a'), away).toBeUndefined()
      expect(swapped(), away).toBe(true)
      expect(fs.readdirSync(outside), away).toEqual([]) // no directory and no ticket.json where the link points
      // Moved aside, the level held still takes what follows: inside the workspace, under its new name.
      if (away !== 'removed') expect(fs.readdirSync(join(w, 'elsewhere', '2026-12', ID)), away).toEqual(['ticket.json'])
      if (away === 'replaced') expect(fs.readdirSync(join(w, 'a2a-tickets', '2026-12', ID))).toEqual([])
    }
  })
  it.runIf(heldDirs())('writes ticket.json only in the directory made though it is swapped for a link just before, and hands out no path', () => {
    const w = dir('sa-tdir-race-'), outside = dir('sa-tdir-out-')
    const swapped = swapBefore('open', 'ticket.json', () => {
      fs.renameSync(join(w, 'a2a-tickets', '2026-12', ID), join(w, 'moved'))
      fs.symlinkSync(outside, join(w, 'a2a-tickets', '2026-12', ID))
    })
    expect(makeTicketDir(w, ticket, 'session-a')).toBeUndefined()
    expect(swapped()).toBe(true)
    expect(fs.readdirSync(outside)).toEqual([])
    expect(JSON.parse(fs.readFileSync(join(w, 'moved', 'ticket.json'), 'utf8'))).toMatchObject({ ticketId: ID, member: 'session-a' })
  })
  it('is made under a workspace whose own path goes through a link (the host\'s layout)', () => {
    const real = dir('sa-tdir-real-'), via = join(dir('sa-tdir-via-'), 'ws')
    fs.symlinkSync(real, via)
    expect(makeTicketDir(via, ticket, 'session-a')).toBe(join(via, 'a2a-tickets', '2026-12', ID))
    expect(fs.existsSync(join(real, 'a2a-tickets', '2026-12', ID, 'ticket.json'))).toBe(true)
  })
  it('is not made where the host cannot hold a directory open (Windows)', () => {
    const w = dir('sa-tdir-win-')
    const platform = process.platform
    Object.defineProperty(process, 'platform', { value: 'win32' })
    try {
      expect(heldDirs()).toBe(false)
      expect(makeTicketDir(w, ticket, 'session-a')).toBeUndefined()
    } finally { Object.defineProperty(process, 'platform', { value: platform }) }
    expect(fs.readdirSync(w)).toEqual([])
  })
})
