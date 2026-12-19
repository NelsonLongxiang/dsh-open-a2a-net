// @vitest-environment node
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, linkSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { BlobStore, LOCAL_TICKET_BLOB_PREFIX } from '../../src/blob-store.ts'
import { TicketFiles, type TicketFileContext, type TicketDelivery } from '../../src/superagent/host/ticket-files.ts'
import { readTicketFileSources } from '../../src/superagent/host/ticket-file-source.ts'

function fixture(maxBytes?: number) {
  const root = mkdtempSync(join(tmpdir(), 'ticket-files-')), project = join(root, 'project'), ticket = 'ticket-1'
  const artifact = join(project, 'tmp', ticket)
  mkdirSync(artifact, { recursive: true }); writeFileSync(join(project, 'package.json'), '{}')
  const a = join(artifact, 'a.txt'), b = join(artifact, 'b.txt')
  writeFileSync(a, 'one'); writeFileSync(b, 'two-two')
  let clock = 1000, current = true, recipient = true
  const receipts = new Set<string>()
  const store = new BlobStore(join(root, 'blobs'), () => clock)
  if (maxBytes !== undefined) { const lease = store.lease.bind(store); vi.spyOn(store, 'lease').mockImplementation((bytes, meta) => bytes.byteLength > maxBytes ? { ok: false, code: 'full', error: 'synthetic second-file capacity failure' } : lease(bytes, meta)) }
  const context: TicketFileContext = { ticketId: ticket, assignmentId: 'assignment-1', sender: 'sender', senderBinding: 'sender-1', recipient: 'receiver', recipientBinding: 'receiver-1', peerGrantId: 'peer-1', team: 'zone/canvas/team', workspace: project }
  const path = join(root, 'state', 'deliveries.json')
  const make = () => new TicketFiles(path, { store, origin: () => 'http://127.0.0.1:3084' }, { current: () => current, recipient: () => recipient, receipt: r => receipts.has(r.reportHash) })
  return { root, project, artifact, a, b, store, context, path, make, book: make(), clock: (v: number) => { clock = v }, current: (v: boolean) => { current = v }, recipient: (v: boolean) => { recipient = v }, receipt: (r: TicketDelivery) => { receipts.add(r.reportHash) } }
}

describe('#983 scoped ticket artifact source', () => {
  it('reads this ticket namespace; preserves exact bytes and rejects unrelated/protected/link paths before staging', () => {
    const f = fixture()
    expect(readTicketFileSources(f.project, f.context.ticketId, [f.a], 'owner/project')[0]).toMatchObject({ size: 3, name: 'a.txt' })
    const outside = join(f.root, 'private-marker.txt'); writeFileSync(outside, 'SYNTHETIC_ONLY')
    const hidden = join(f.artifact, '.env'); writeFileSync(hidden, 'FAKE_SECRET_MARKER')
    const link = join(f.artifact, 'link.txt'); symlinkSync(outside, link)
    for (const p of [outside, hidden, link, join(f.project, 'tmp', 'another-ticket', 'x')]) expect(() => readTicketFileSources(f.project, f.context.ticketId, [p])).toThrow()
    expect(f.store.grantsBy('sender')).toHaveLength(0)
  })
  it.each([
    [false, 'relative'], [false, 'workspace-absolute'], [false, 'canonical-absolute'],
    [true, 'relative'], [true, 'workspace-absolute'], [true, 'canonical-absolute'],
  ] as const)('accepts an ancestor symlink (container=%s, path=%s), but refuses links inside the workspace', (container, pathKind) => {
    const f = fixture(), parent = join(f.root, 'actual-parent'), project = join(parent, 'workspace', 'project')
    const artifact = join(project, 'tmp', f.context.ticketId), a = join(artifact, 'a.txt')
    mkdirSync(artifact, { recursive: true }); writeFileSync(join(project, 'package.json'), '{}'); writeFileSync(a, 'one')
    const parentAlias = join(f.root, 'parent-alias'); symlinkSync(parent, parentAlias, 'dir')
    const workspace = container ? join(parentAlias, 'workspace') : join(parentAlias, 'workspace', 'project')
    const localPath = join(...(container ? ['project'] : []), 'tmp', f.context.ticketId, 'a.txt')
    const input = pathKind === 'relative' ? localPath : pathKind === 'workspace-absolute' ? join(workspace, localPath) : realpathSync(a)
    const source = readTicketFileSources(workspace, f.context.ticketId, [input], 'owner/project')[0]!
    expect(source).toMatchObject({ project: realpathSync(project), name: 'a.txt', size: 3 })
    expect(new TextDecoder().decode(source.bytes)).toBe('one')
    const fileAlias = join(artifact, 'file-alias.txt'); symlinkSync(a, fileAlias)
    const dirAlias = join(project, 'tmp', 'ticket-alias'); symlinkSync(artifact, dirAlias, 'dir')
    expect(() => readTicketFileSources(workspace, f.context.ticketId, [fileAlias])).toThrow('source-path-denied')
    expect(() => readTicketFileSources(workspace, f.context.ticketId, [join(dirAlias, 'a.txt')])).toThrow('source-path-denied')
    expect(f.store.grantsBy('sender')).toEqual([])
  })
  it('preserves the workspace-leaf symlink refusal code and still distinguishes a missing workspace', () => {
    const f = fixture(), alias = join(f.root, 'project-alias')
    symlinkSync(f.project, alias, 'dir')
    expect(() => readTicketFileSources(alias, f.context.ticketId, [join('tmp', f.context.ticketId, 'a.txt')])).toThrow('source-path-denied')
    expect(() => readTicketFileSources(join(f.root, 'missing'), f.context.ticketId, [f.a])).toThrow('project-root-unknown')
  })
  it('refuses a ticket-local hard link to bytes outside its namespace before granting anything', () => {
    const f = fixture(), outside = join(f.root, 'outside.txt'), alias = join(f.artifact, 'hard.txt')
    writeFileSync(outside, 'synthetic bytes outside this ticket'); linkSync(outside, alias)
    expect(f.book.prepare(f.context, [alias], 'progress', 'hard-link refusal')).toMatchObject({ ok: false, code: 'source-path-denied' })
    expect(f.store.grantsBy('sender')).toEqual([])
    expect(existsSync(f.path)).toBe(false)
  })
  it('recognizes the declared ticket worktree below a container workspace without reading another task', () => {
    const f = fixture(), worktree = join(f.project, '.worktrees', f.context.ticketId), dir = join(worktree, 'tmp', f.context.ticketId)
    mkdirSync(dir, { recursive: true }); writeFileSync(join(worktree, 'package.json'), '{}'); writeFileSync(join(dir, 'artifact.txt'), 'owned')
    expect(readTicketFileSources(f.root, f.context.ticketId, [join(dir, 'artifact.txt')], 'owner/project')[0]?.project).toBe(realpathSync(f.project))
    expect(() => readTicketFileSources(f.root, f.context.ticketId, [join(dir, 'artifact.txt')], 'owner/other')).toThrow('source-project-mismatch')
  })
})

describe('#983 file channel fresh leases', () => {
  it('does not renew an earlier grant and rolls back only its own unchanged fresh write', () => {
    const f = fixture(), bytes = new TextEncoder().encode('one'), meta = { name: 'a', to: 'target', by: 'sender' }
    const first = f.store.lease(bytes, meta); expect(first.ok).toBe(true); if (!first.ok) return
    expect(first.fresh).toBe(true)
    const expires = first.expiresAt
    f.clock(2000)
    const repeated = f.store.lease(bytes, meta); expect(repeated).toMatchObject({ ok: true, fresh: false, expiresAt: expires })
    if (repeated.ok) expect(repeated.rollback()).toBe(false)
    f.store.stage(bytes, meta) // another legitimate write, including when timestamps coincide
    expect(first.rollback()).toBe(false)
    expect(f.store.grantsBy('sender')).toHaveLength(1)
    const other = f.store.lease(bytes, { ...meta, to: 'other' }); if (!other.ok) throw Error('lease failed')
    expect(other.rollback()).toBe(true); expect(f.store.grantsBy('sender')).toHaveLength(1)
  })
})

describe('#983 one delivery for report and dispatch', () => {
  it('observes denied, granted-not-fetched and fetched separately and preserves the same identity on restart/dispatch', () => {
    const f = fixture()
    f.current(false)
    expect(f.book.prepare(f.context, [f.a], 'ready', 'result')).toMatchObject({ ok: false, code: 'file-delivery-not-granted' })
    expect(existsSync(f.path)).toBe(false)
    f.current(true)
    const staged = f.book.prepare(f.context, [f.a], 'ready', 'result'); if (!staged.ok) throw Error(staged.error)
    expect(f.book.view(staged.delivery)).toMatchObject({ state: 'granted', complete: true, reportAccepted: false })
    f.receipt(staged.delivery)
    expect(f.book.acceptedReport(staged.delivery)).toBe(true)
    const grants = f.store.grantsBy('sender'); expect(grants).toHaveLength(1)
    expect(grants[0]?.to).toBe(LOCAL_TICKET_BLOB_PREFIX + staged.delivery.id)
    expect(f.book.admits('another-same-team-seat', grants[0]!)).toBe(false)
    expect(f.book.admits('receiver', grants[0]!)).toBe(true)
    expect(new Uint8Array(f.store.read(grants[0]!)!)).toEqual(new TextEncoder().encode('one'))
    f.store.noteFetch(grants[0]!)
    expect(f.book.view(staged.delivery).state).toBe('fetched')
    const again = f.book.prepare(f.context, [f.a], 'ready', 'result'); expect(again.ok && again.delivery.id).toBe(staged.delivery.id)
    expect(f.store.grantsBy('sender')[0]?.expiresAt).toBe(grants[0]?.expiresAt)
    const restarted = f.make(); expect(restarted.view(staged.delivery).state).toBe('fetched')
    expect(restarted.link('next-ticket', 'another-same-team-seat', staged.delivery.id)).toBe(false)
    expect(restarted.link('next-ticket', 'receiver', staged.delivery.id)).toBe(true)
    expect(restarted.assignmentLines('next-ticket', 'receiver')).toContain(staged.delivery.files[0]!.ref)
    expect(restarted.assignmentLines('next-ticket', 'other')).toEqual([])
    f.current(false) // source ticket finishes; the accepted receipt permits the explicitly granted handoff
    expect(restarted.admits('receiver', grants[0]!)).toBe(true)
    f.recipient(false)
    expect(restarted.admits('receiver', grants[0]!)).toBe(false)
  })
  it('does not authorize an injected second-file capacity failure; prior recipients survive', () => {
    const f = fixture(3), prior = f.store.stage(new TextEncoder().encode('one'), { name: 'prior', to: 'prior-recipient', by: 'sender' }); expect(prior.ok).toBe(true)
    const out = f.book.prepare(f.context, [f.a, f.b], 'progress', 'partial')
    expect(out).toMatchObject({ ok: false, delivery: { state: 'not-authorized', complete: false } })
    expect(f.store.grantsBy('sender').map(g => g.to)).toEqual(['prior-recipient'])
  })
  it('checks every file before any grant and keeps existing successful deliveries when another report fails', () => {
    const f = fixture()
    expect(f.book.prepare(f.context, [f.a, join(f.artifact, 'missing')], 'ready', 'bad').ok).toBe(false)
    expect(f.store.grantsBy('sender')).toHaveLength(0)
    const first = f.book.prepare(f.context, [f.a], 'ready', 'ok'); if (!first.ok) throw Error(first.error)
    f.book.acceptedReport(first.delivery)
    const duplicate = f.book.prepare(f.context, [f.a], 'ready', 'ok'); if (!duplicate.ok) throw Error(duplicate.error)
    duplicate.rollbackFresh()
    expect(f.book.view(first.delivery)).toMatchObject({ state: 'granted', complete: true, reportAccepted: true })
    expect(readFileSync(f.path, 'utf8')).toContain(first.delivery.id)
  })
  it('revocation/expiry never silently regrant; an explicit new key is freshly checked', () => {
    const f = fixture(), first = f.book.prepare(f.context, [f.a], 'ready', 'ok', 'delivery-1'); if (!first.ok) throw Error(first.error)
    f.book.acceptedReport(first.delivery)
    const grant = f.store.grantsBy('sender')[0]!; f.store.revoke(grant.sha256, grant.to, 'sender')
    expect(f.book.prepare(f.context, [f.a], 'ready', 'again', 'delivery-1')).toMatchObject({ ok: false, code: 'delivery-expired-or-revoked' })
    const next = f.book.prepare(f.context, [f.a], 'ready', 'again', 'delivery-2'); expect(next.ok).toBe(true)
    f.clock(2*24*60*60*1000)
    expect(next.ok && f.book.view(next.delivery).state).toBe('not-authorized')
  })
  it('a corrupt journal is kept in place and admits nothing', () => {
    const f = fixture(); mkdirSync(join(f.root, 'state'), { recursive: true }); writeFileSync(f.path, '{BROKEN')
    const restored = f.make(); expect(restored.ready).toBe(false)
    expect(restored.prepare(f.context, [f.a], 'ready', 'x')).toMatchObject({ ok: false, code: 'ticket-file-unavailable' })
    expect(readFileSync(f.path, 'utf8')).toBe('{BROKEN')
  })
})
