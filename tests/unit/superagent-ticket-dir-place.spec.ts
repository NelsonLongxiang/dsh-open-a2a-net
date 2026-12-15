// @vitest-environment node
/** #1420 A (docs/design/superagent-ticket-dirs.md): a new ticket's own directory is a2a-tickets/<month>/<id> in the member's workspace. */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { assignmentCard, makeTicketDir, ticketDirRelative, TICKET_DIR_FOLDER, type PrepareRunner } from '../../src/superagent/host/executor.ts'
import { readTicketFileSources, TICKET_DIR_FOLDER as READ_FOLDER } from '../../src/superagent/host/ticket-file-source.ts'
import { heldDirs } from '../../src/superagent/host/held-dir.ts'

const ID = '0123456789abcdef0123456789abcdef'
const ticket = { id: ID, createdAt: '2026-12-15T08:00:00.000Z' }
const ws = (): string => realpathSync(mkdtempSync(join(tmpdir(), 'sa-tdir-')))
const card = (opts: { ticketDir?: string } = {}, id = ID): string => assignmentCard({ ...ticket, id, title: 'x', origin: { triggerId: 'tr' }, mandate: { scope: 's', strength: 'explicit', basis: { via: 'v' }, actor: { source: 'workbench', id: 'owner' } } } as never, () => undefined, undefined, [], [], undefined, [], opts)

describe('the ticket directory', () => {
  it('lies under a2a-tickets by the month the ticket was created, the folder the file reader knows', () => {
    expect(ticketDirRelative(ticket)).toBe(`a2a-tickets/2026-12/${ID}`)
    expect(TICKET_DIR_FOLDER).toBe(READ_FOLDER)
  })
  it('is made with a ticket.json naming the ticket, the team, the member and when, never the title; what is there stays', () => {
    const w = ws()
    const dir = makeTicketDir(w, ticket, 'session-a', 'ops')
    expect(dir).toBe(join(w, 'a2a-tickets', '2026-12', ID))
    expect(JSON.parse(readFileSync(join(dir!, 'ticket.json'), 'utf8'))).toEqual({ ticketId: ID, team: 'ops', member: 'session-a', createdAt: ticket.createdAt, writtenBy: 'superagent host (#1420)' })
    expect(JSON.parse(readFileSync(join(makeTicketDir(ws(), ticket, 'session-a')!, 'ticket.json'), 'utf8'))).toMatchObject({ team: '' })
    writeFileSync(join(dir!, 'ticket.json'), '{"kept":true}\n')
    writeFileSync(join(dir!, 'work.md'), 'w')
    expect(makeTicketDir(w, ticket, 'session-b')).toBe(dir)
    expect(readFileSync(join(dir!, 'ticket.json'), 'utf8')).toBe('{"kept":true}\n')
    expect(readFileSync(join(dir!, 'work.md'), 'utf8')).toBe('w')
  })
  it('is never made through a link or over a file, nor for an id that is not one path segment, nor in a missing workspace', () => {
    const outside = ws()
    const a = ws(); symlinkSync(outside, join(a, 'a2a-tickets'))
    const b = ws(); mkdirSync(join(b, 'a2a-tickets')); symlinkSync(outside, join(b, 'a2a-tickets', '2026-12'))
    const c = ws(); mkdirSync(join(c, 'a2a-tickets', '2026-12'), { recursive: true }); writeFileSync(join(c, 'a2a-tickets', '2026-12', ID), 'a file')
    for (const w of [a, b, c]) expect(makeTicketDir(w, ticket, 'session-a')).toBeUndefined()
    expect(readdirSync(outside)).toEqual([])
    const d = ws()
    for (const id of ['..', '.', 'a/b', '']) expect(makeTicketDir(d, { id, createdAt: ticket.createdAt }, 'session-a')).toBeUndefined()
    expect(makeTicketDir(undefined, ticket, 'session-a')).toBeUndefined()
    expect(makeTicketDir('relative/ws', ticket, 'session-a')).toBeUndefined()
    expect(makeTicketDir(join(d, 'missing'), ticket, 'session-a')).toBeUndefined()
    expect(readdirSync(d)).toEqual([])
  })
})

describe('the assignment card', () => {
  it('names the directory the host made, or the same path in the member\'s own workspace, and keeps git work in .worktrees', () => {
    expect(card({ ticketDir: `/w/a2a-tickets/2026-12/${ID}` })).toContain(`This ticket's directory is /w/a2a-tickets/2026-12/${ID}: keep its files there.`)
    const remote = card({ ticketDir: ticketDirRelative(ticket) })
    expect(remote).toContain(`This ticket's directory is a2a-tickets/2026-12/${ID} in your workspace (make it if it is missing): keep its files there.`)
    expect(remote).toContain(`create a worktree at .worktrees/${ID} in the checkout instead and list .worktrees/ in the checkout's .git/info/exclude`)
    expect(remote).toContain("Earlier tickets' directories are under a2a-tickets/<yyyy-mm>/<ticket id>/.")
  })
  it('names no directory where there is none to name, and none for an id that cannot stand as one path segment', () => {
    const none = card()
    expect(none).not.toContain("This ticket's directory is")
    expect(none).toContain(`Work in your own workspace. For git work, create a worktree at .worktrees/${ID} in the checkout and list .worktrees/`)
    for (const id of ['..', '.', 'a/b', '../x', '']) {
      expect(ticketDirRelative({ id, createdAt: ticket.createdAt }), id).toBeUndefined()
      expect(card({ ticketDir: ticketDirRelative({ id, createdAt: ticket.createdAt }) }, id), id).not.toContain("This ticket's directory is")
    }
  })
})

// The host side, as superagent-prepare.spec.ts drives it: a local member whose workspace exists.
async function team(settings: Record<string, unknown>, run: PrepareRunner, deps: Record<string, unknown> = {}) {
  const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
  const { routeItem } = await import('../../src/superagent/host/tools.ts')
  const sent: Array<[string, string]> = []
  const root = ws()
  mkdirSync(join(root, 'session-a'))
  const h = new SuperagentHost({
    canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-a'], remote: [] } : undefined, home: mkdtempSync(join(tmpdir(), 'sa-tdir-home-')), logger: { info: () => {}, warn: () => {} },
    deliverToSession: (id: string, text: string) => { sent.push([id, text]); return true }, interval: () => () => {}, memberTurn: () => ({ quiet: true, text: '' }), sessionName: (id: string) => id,
    workspaceOf: (id: string) => join(root, id), runPrepare: run, ...deps,
  } as never)
  expect(h.saveSettings({ canvas: 'team', router: 'session-r', ...settings }, () => true)).toMatchObject({ ok: true })
  h.start()
  const open = (text: string): string => {
    const asked = h.request(text) as { triggerId: string }
    h.pass()
    return (routeItem(h, { trigger_id: asked.triggerId, kind: 'accept', title: text, scope: 's', reason: 'r' } as never) as { ticket_id: string }).ticket_id
  }
  const cards = () => sent.filter(([id, t]) => id === 'session-a' && t.startsWith('[superagent assignment]')).map(([, t]) => t)
  const dirOf = (id: string): string => join(root, 'session-a', 'a2a-tickets', h.store.tickets.get(id)!.createdAt.slice(0, 7), id)
  return { h, open, cards, dirOf, root }
}
const WAIT = { timeout: 10_000 }

describe('a local member\'s ticket', () => {
  it('gets its directory made before the card, which names it', async () => {
    const m = await team({}, async () => ({ ok: true, output: '' }))
    const id = m.open('写文档')
    await vi.waitFor(() => { expect(m.cards()).toHaveLength(1) }, WAIT)
    expect(existsSync(join(m.dirOf(id), 'ticket.json'))).toBe(true)
    expect(m.cards()[0]).toContain(`This ticket's directory is ${m.dirOf(id)}: keep its files there.`)
    await m.h.stop()
  }, 20_000)
  it('names its team in ticket.json, with a prepare command or without: an extra team by its id, the primary team as ""', async () => {
    for (const [settings, deps, want] of [[{}, { decisionTeamId: 'ops' }, 'ops'], [{ prepare: { command: 'p' } }, { decisionTeamId: 'ops' }, 'ops'], [{}, {}, '']] as const) {
      const m = await team(settings, async () => ({ ok: true, output: '' }), deps)
      const id = m.open('写文档')
      await vi.waitFor(() => { expect(m.cards()).toHaveLength(1) }, WAIT)
      expect(JSON.parse(readFileSync(join(m.dirOf(id), 'ticket.json'), 'utf8'))).toMatchObject({ ticketId: id, team: want, member: 'session-a' })
      await m.h.stop()
    }
  }, 40_000)
  it('tells the prepare command the directory, already made', async () => {
    const seen: string[] = []
    const run = vi.fn<PrepareRunner>(async (_command, _cwd, env) => { seen.push(existsSync(env.SUPERAGENT_TICKET_DIR!) ? 'made' : 'missing'); return { ok: true, output: '' } })
    const m = await team({ prepare: { command: 'p' } }, run)
    const id = m.open('写文档')
    await vi.waitFor(() => { expect(m.cards()).toHaveLength(1) }, WAIT)
    expect(run).toHaveBeenCalledWith('p', join(m.root, 'session-a'), expect.objectContaining({ SUPERAGENT_TICKET_DIR: m.dirOf(id) }), expect.any(Number))
    expect(seen).toEqual(['made'])
    expect(m.cards()[0]).toContain(`This ticket's directory is ${m.dirOf(id)}: keep its files there.`)
    await m.h.stop()
  }, 20_000)
  it('still gets its card when a file stands where the directory would go: the card names no directory, the prepare command none', async () => {
    for (const settings of [{}, { prepare: { command: 'p' } }]) {
      const run = vi.fn<PrepareRunner>(async () => ({ ok: true, output: '' }))
      const m = await team(settings, run)
      writeFileSync(join(m.root, 'session-a', 'a2a-tickets'), 'not a directory')
      m.open('写文档')
      await vi.waitFor(() => { expect(m.cards()).toHaveLength(1) }, WAIT)
      expect(m.cards()[0]).toContain('Work in your own workspace. For git work, create a worktree at .worktrees/')
      expect(m.cards()[0]).not.toContain("This ticket's directory is")
      if ('prepare' in settings) expect(run).toHaveBeenCalledWith('p', join(m.root, 'session-a'), expect.objectContaining({ SUPERAGENT_TICKET_DIR: '' }), expect.any(Number))
      expect(readFileSync(join(m.root, 'session-a', 'a2a-tickets'), 'utf8')).toBe('not a directory')
      await m.h.stop()
    }
  }, 40_000)
  it.runIf(heldDirs())('where the host holds no directory open (Windows), is told to make the directory itself; the prepare command gets none', async () => {
    const platform = process.platform
    Object.defineProperty(process, 'platform', { value: 'win32' })
    try {
      const run = vi.fn<PrepareRunner>(async () => ({ ok: true, output: '' }))
      const m = await team({ prepare: { command: 'p' } }, run)
      const id = m.open('写文档')
      await vi.waitFor(() => { expect(m.cards()).toHaveLength(1) }, WAIT)
      const month = m.h.store.tickets.get(id)!.createdAt.slice(0, 7)
      expect(m.cards()[0]).toContain(`This ticket's directory is a2a-tickets/${month}/${id} in your workspace (make it if it is missing): keep its files there.`)
      expect(run).toHaveBeenCalledWith('p', join(m.root, 'session-a'), expect.objectContaining({ SUPERAGENT_TICKET_DIR: '' }), expect.any(Number))
      expect(readdirSync(join(m.root, 'session-a'))).toEqual([])
      await m.h.stop()
    } finally { Object.defineProperty(process, 'platform', { value: platform }) }
  }, 20_000)
})

describe('ticket files from the ticket directory', () => {
  it('are read from the ticket\'s own directory whichever repository it names, and from nowhere beside it', () => {
    const w = ws()
    const dir = makeTicketDir(w, ticket, 'session-a')!
    writeFileSync(join(dir, 'report.md'), 'hello')
    mkdirSync(join(dir, 'out')); writeFileSync(join(dir, 'out', 'r.csv'), 'a,b')
    expect(readTicketFileSources(w, ID, [join(dir, 'report.md'), join(dir, 'out', 'r.csv')], 'owner/some-repo').map(f => [f.name, f.size])).toEqual([['report.md', 5], ['r.csv', 3]])
    const other = makeTicketDir(w, { id: 'f'.repeat(32), createdAt: ticket.createdAt }, 'session-a')!
    writeFileSync(join(other, 'x.md'), 'x')
    mkdirSync(join(dir, '.hidden')); writeFileSync(join(dir, '.hidden', 'h.md'), 'h')
    writeFileSync(join(w, 'secret.md'), 's'); symlinkSync(join(w, 'secret.md'), join(dir, 'link.md'))
    mkdirSync(join(w, 'a2a-tickets', 'not-a-month', ID), { recursive: true }); writeFileSync(join(w, 'a2a-tickets', 'not-a-month', ID, 'x.md'), 'x')
    for (const p of [join(other, 'x.md'), join(dir, '.hidden', 'h.md'), join(dir, 'link.md'), join(w, 'a2a-tickets', 'not-a-month', ID, 'x.md')]) expect(() => readTicketFileSources(w, ID, [p])).toThrow()
    expect(() => readTicketFileSources(w, ID, [join(other, 'x.md')])).toThrow('source-ticket-mismatch') // another ticket's directory, not this one's to share
  })
  it('are not read through a linked month folder', () => {
    const outside = ws()
    mkdirSync(join(outside, ID)); writeFileSync(join(outside, ID, 'x.md'), 'x')
    const w = ws(); mkdirSync(join(w, 'a2a-tickets')); symlinkSync(outside, join(w, 'a2a-tickets', '2026-12'))
    expect(() => readTicketFileSources(w, ID, [join(w, 'a2a-tickets', '2026-12', ID, 'x.md')])).toThrow('source-path-denied')
  })
})
