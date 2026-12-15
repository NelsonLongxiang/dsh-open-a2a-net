// @vitest-environment node
/**
 * #1420 A (docs/design/superagent-ticket-dirs.md): a level of a ticket's directory swapped for a link while the host
 * makes the directory sends nothing there and hands out no path. Its own file: node:fs is mocked to time the swap.
 */
import { describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync } from '../temp-dirs.ts'
import { makeTicketDir } from '../../src/superagent/host/executor.ts'

const hook = vi.hoisted(() => ({ beforeMkdir: undefined as undefined | ((path: string) => void) }))
vi.mock('node:fs', async original => {
  const real = await original<typeof import('node:fs')>()
  return { ...real, mkdirSync: ((path: fs.PathLike, options?: fs.MakeDirectoryOptions) => { hook.beforeMkdir?.(String(path)); return real.mkdirSync(path, options) }) as typeof real.mkdirSync }
})

const ID = '0123456789abcdef0123456789abcdef'
const ticket = { id: ID, createdAt: '2026-12-15T08:00:00.000Z' }
const dir = (prefix: string): string => fs.realpathSync(mkdtempSync(join(tmpdir(), prefix)))

describe('a ticket directory and links', () => {
  it('writes nothing through a level swapped for a link after it was checked, and hands out no path', () => {
    const w = dir('sa-tdir-race-'), outside = dir('sa-tdir-out-')
    hook.beforeMkdir = path => {
      if (path !== join(w, 'a2a-tickets', '2026-12')) return
      hook.beforeMkdir = undefined
      fs.rmdirSync(join(w, 'a2a-tickets')) // the level just made and checked...
      fs.symlinkSync(outside, join(w, 'a2a-tickets')) // ...is now a link elsewhere
    }
    expect(makeTicketDir(w, ticket, 'session-a')).toBeUndefined()
    expect(hook.beforeMkdir).toBeUndefined() // the swap happened
    expect(fs.existsSync(join(outside, '2026-12', ID, 'ticket.json'))).toBe(false)
  })
  it('is made under a workspace whose own path goes through a link (the host\'s layout)', () => {
    const real = dir('sa-tdir-real-'), via = join(dir('sa-tdir-via-'), 'ws')
    fs.symlinkSync(real, via)
    expect(makeTicketDir(via, ticket, 'session-a')).toBe(join(via, 'a2a-tickets', '2026-12', ID))
    expect(fs.existsSync(join(real, 'a2a-tickets', '2026-12', ID, 'ticket.json'))).toBe(true)
  })
})
