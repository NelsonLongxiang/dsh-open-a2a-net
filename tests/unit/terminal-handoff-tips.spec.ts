import { randomUUID } from 'node:crypto'
import { describe, it, expect, vi } from 'vitest'
import { address, uri } from '../../src/disk/address.ts'
import { directoryItems } from '../../src/faces/disk.ts'
import { sharedEntry } from '../../src/faces/terminal.ts'
// @ts-expect-error Command modules ship as ESM.
import { dispatch as terminal, terminalTools } from '../../cli/terminal.mjs'
// @ts-expect-error Command modules ship as ESM.
import { dispatch as disk, diskTools } from '../../cli/disk.mjs'

const team = 'dsh/canvas/工厂'
const host = 'https://example.test:4040'
const target = 'a2a://' + encodeURIComponent(team) + '/terminal/' + randomUUID()
const source = { member: 'alice/1234567890abcdef', piece: 'day' }
const version = 'ab'.repeat(33)
const work = 'h-' + 'a'.repeat(32)
const live = { ok: true as const, running: true, address: target, diskNotice: 'disk', hand: 'operator', work, screen: 'private' }
const at = uri(team, source, version, '甲 @/folder')
const listing = { ...source, kind: 'folder', at, version, entries: ['下级/', '餐单 @自选+50%.txt', 'x%2Fy'] }

describe('shared work guidance', () => {
  it('hands on only an exact terminal address and its signed origin', () => {
    expect(sharedEntry(team, host, live)).toEqual({ address: target, host })
    expect(sharedEntry('dsh/canvas/different', host, live)).toBeUndefined()
    for (const other of [undefined, [host], host + '/secret', host + '?key=private', 'https://user@example.test', 'file:///drive']) {
      expect(sharedEntry(team, other, live)).toBeUndefined()
    }
    for (const change of [{ running: false }, { diskNotice: undefined }, { address: target + '/other' }]) {
      expect(sharedEntry(team, host, { ...live, ...change })).toBeUndefined()
    }
    expect(sharedEntry(team, host, { ok: false, code: 'busy', next: 'wait' })).toBeUndefined()
  })

  it('makes each folder or file immediately readable at its immutable address', () => {
    const items = directoryItems(team, listing)
    expect(items?.map(e => [e.name, e.kind])).toEqual([['下级', 'folder'], ['餐单 @自选+50%.txt', 'file'], ['x%2Fy', 'file']])
    for (const item of items!) {
      expect(address(team, 'not-the-opener', item.at)).toEqual({ ...source, path: '甲 @/folder/' + item.name, version })
    }
    const root = directoryItems(team, { ...listing, at: uri(team, source, version), entries: ['__proto__'] })
    expect(root).toEqual([{ name: '__proto__', kind: 'file', at: uri(team, source, version, '__proto__') }])
    expect(directoryItems(team, { ...listing, entries: [] })).toEqual([])
    expect(listing.entries[0]).toBe('下级/')
  })

  it('does not mint links for malformed or ambiguous replies', () => {
    for (const change of [{ version: 'a'.repeat(66) }, { at: 'day/file' }, { at: at + '/test' },
      { at: uri('other', source, version) }, { member: 'mallory' }, { piece: 'next' }, { kind: 'matches' },
      ...['..', 'a/b', 'a//', 'a\\b', 'x:', 'NUL', '/', '', 24].map(name => ({ entries: [name] }))]) {
      expect(directoryItems(team, { ...listing, ...change })).toBeUndefined()
    }
  })

  it('makes transport discovery and the order of operations visible before any call', () => {
    const info = (tools: { name: string; description: string }[], key: string) => tools.find(t => t.name === key)!.description
    expect(info(terminalTools, 'start')).toMatch(/handoff.*address.*host.*private/i)
    expect(info(terminalTools, 'stop')).toMatch(/closed.*grant.ok.*grant.work.*save/i)
    expect(info(terminalTools, 'read')).toMatch(/handoff.*host/i)
    expect(info(diskTools, 'look')).toContain('items[].at')
    expect(info(diskTools, 'open')).toMatch(/look.*omit ifVersion/i)
    expect(info(diskTools, 'save')).toMatch(/look.*verify.*close.*grant\.work.*send the receipt/)
  })

  it('explains generated request IDs and never substitutes one for a bad explicit value', async () => {
    const badId = '00000000-0000-1000-8000-000000000000'
    const post = vi.fn()
    for (const tools of [diskTools, terminalTools]) {
      for (const tool of tools) {
        const id = tool.inputSchema.properties.requestId
        expect(id.description).toMatch(/omit.*new.*automatically/i)
        expect(new RegExp(id.pattern).test(randomUUID())).toBe(true)
        expect(new RegExp(id.pattern).test(badId)).toBe(false)
        expect(tool.inputSchema.required).not.toContain('requestId')
      }
    }
    const invalid = await disk('look', { team, requestId: badId }, post)
    expect(invalid.next).toMatch(/requestId.*omit/i)
    const args = { team, work: '1'.repeat(32), folder: '.' }
    expect((await terminal('start', { ...args, requestId: badId }, post)).next).toMatch(/requestId.*omit/i)
    expect((await terminal('start', { ...args, work: 'draft' }, post)).next).toMatch(/work.*disk open/i)
    expect(post).not.toHaveBeenCalled()
    const generated = vi.fn(async (raw: string) => {
      const body = JSON.parse(raw)
      expect(body.requestId).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
      return live
    })
    await terminal('start', args, generated)
    expect(generated).toHaveBeenCalledOnce()
  })

  it('helps the opener detect an unintentionally empty workspace without exposing its key', async () => {
    const open = diskTools.find((t: { name: string }) => t.name === 'open')
    expect(open.description).toMatch(/look.*piece\/file.*empty/i)
    const requestId = randomUUID()
    const args = { team, requestId, piece: 'day' }
    const reply = { team, requestId, act: 'open', ok: true, version: null, work: 'c'.repeat(32) }
    const fresh = await disk('open', args, async () => reply)
    expect(fresh.hint).toMatch(/空白工作区.*look/)
    expect(fresh.hint).not.toContain(reply.work)
    const fork = await disk('open', args, async () => ({ ...reply, baseMain: version, openedFrom: version }))
    expect(fork.hint).not.toMatch(/空白工作区/)
    expect(fork.hint).toMatch(/folder.*requestId/)
    const from = uri(team, source, version)
    expect((await disk('open', { ...args, from }, async () => reply)).hint).not.toMatch(/空白工作区/)
    expect((await disk('open', args, async () => ({ ...reply, version }))).hint).toMatch(/folder.*requestId/)
  })

  it('distinguishes a published piece, a file link and the working directory inside Bash', async () => {
    const requestId = randomUUID()
    const selected = { ...listing, team, requestId, act: 'look', ok: true, caller: source.member,
      items: directoryItems(team, listing) }
    const args = { team, at, requestId }
    const own = await disk('look', args, async () => selected)
    expect(own.hint).toMatch(/items\[\].at.*open.*team.*piece/)
    expect(own.hint).toMatch(/主版.*open.*team.*piece.*个人稿.*from.*ifVersion/)
    expect(own.items).toEqual(selected.items)
    const other = await disk('look', args, async () => ({ ...selected, caller: 'bob' }))
    expect(other.hint ?? '').not.toMatch(/open.*team.*piece/)
    const post = vi.fn()
    const invalid = await disk('open', { team, piece: 'day', ifVersion: 'null' }, post)
    expect(invalid).toMatchObject({ code: 'invalid', next: expect.stringMatching(/team.*piece.*omit.*from.*ifVersion/i) })
    expect(post).not.toHaveBeenCalled()
    const refusal = { ok: false, requestId, code: 'invalid', next: 'Check arguments.' }
    const rejected = await disk('open', { team, piece: 'day', requestId, from: at }, async () => refusal)
    expect(rejected).toMatchObject(refusal)
    expect(rejected.hint).toMatch(/team.*piece.*from.*ifVersion/)
    const start = await terminal('start', { team, folder: '.', work: 'a'.repeat(32) },
      async () => ({ ...live, handoff: { address: target, host } }))
    expect(start.hint).toMatch(/工单根目录.*工单名/)
  })

  it('distinguishes writing a published note from editing a live terminal draft', async () => {
    const id = randomUUID()
    const opened = { ok: true, act: 'open', team, requestId: id, work: '1'.repeat(32) }
    const args = { team, piece: 'day', requestId: id }
    const open = await disk('open', args, async () => opened)
    expect(open.hint).toMatch(/terminal start.*terminal type.*disk write/)
    expect(open.hint).not.toContain(opened.work)
    expect(await disk('open', args, async () => ({ ...opened, work: undefined }))).not.toHaveProperty('hint')
    const handoff = { address: target, host }
    const started = await terminal('start', { team, folder: '.', work: opened.work },
      async () => ({ ...live, handoff }))
    expect(started.hint).toMatch(/terminal type.*handoff.*disk write/)
    expect(started.hint).not.toContain(opened.work)
    expect(started.hint).toMatch(/不要.*save.*close/)
    expect((await terminal('start', { team, folder: '.' }, async () => live)).hint).toBeUndefined()
    expect(diskTools.find((tool: { name: string }) => tool.name === 'write').description).toContain('does not edit')
  })

  it('offers a private save only after a confirmed stop or a checked receipt', async () => {
    const grant = { ok: true, work, openedFrom: version, piece: 'held-' + '0'.repeat(15) }
    const done = { ok: true, address: target, reason: 'closed', running: false, grant }
    const stop = (reply: object) => terminal('stop', { address: target, host }, async () => reply)
    expect((await stop(done)).hint).toMatch(/save.*grant.work/i)
    const checked = await terminal('read', { address: target, host, check: randomUUID() },
      async () => ({ ...done, receipt: { outcome: 'closed' } }))
    expect(checked.hint).toMatch(/save.*grant.work/i)
    for (const change of [{ reason: 'cleanup-unconfirmed' }, { running: true }, { leftovers: [{ pid: 7 }] },
      { grant: { ok: false } }, { grant: { ok: true } }, { address: 'bad' }, { grant: undefined }]) {
      expect((await stop({ ...done, ...change })).hint ?? '').not.toMatch(/grant.work/)
    }
    expect((await terminal('read', { address: target }, async () => done)).hint).toBeUndefined()
    expect((await terminal('read', { address: target, check: randomUUID() }, async () => done)).hint).toBeUndefined()
    const refused = { ok: false, code: 'not-found', next: 'stop' }
    expect(await stop(refused)).toMatchObject(refused)
  })

  it('recovers a lost publication receipt without treating a lookup as a verified file', async () => {
    const requestId = randomUUID(), check = randomUUID()
    const query = { team, requestId, check }
    const found = { ...query, ok: true, act: 'look', kind: 'receipt', version, at: uri(team, source, version) }
    const post = vi.fn(async () => found)
    expect((await disk('look', query, post)).hint).toMatch(/look.*items\[\].at.*version.*close.*回执/)
    expect(post).toHaveBeenCalledOnce()
    for (const change of [{ kind: 'folder' }, { check: randomUUID() }, { at: 'day/abc' }, { version: 'short' }]) {
      const reply = await disk('look', query, async () => ({ ...found, ...change }))
      expect(reply.hint).toBeUndefined()
    }
    expect((await disk('look', { team, requestId }, post)).hint).toBeUndefined()
    expect((await disk('look', query, async () => ({ ok: false, code: 'unresolved', next: 'check', requestId }))).hint)
      .toBeUndefined()
  })

  it('guides readback and release after save without reading, releasing or posting on its own', async () => {
    const requestId = randomUUID()
    const saved = { ok: true, act: 'save', team, requestId, version, at: uri(team, source, version) }
    const post = vi.fn(async () => saved)
    const reply = await disk('save', { team, requestId, work }, post)
    expect(reply.hint).toMatch(/look.*items\[\].at.*version.*close.*receipt/i)
    expect(reply.hint).not.toContain(work)
    expect(post).toHaveBeenCalledOnce()
    const refused = { ok: false, code: 'unresolved', requestId, next: 'look with check' }
    expect(await disk('save', { team, requestId, work }, async () => refused)).toEqual(refused)
    expect((await disk('save', { team, requestId, work: 'a'.repeat(32) }, post)).hint).toBeUndefined()
  })

  it('distinguishes a role from a nomination and leaves explicit nominations intact', async () => {
    for (const name of ['start', 'type']) {
      const tool = terminalTools.find((t: { name: string }) => t.name === name)!
      expect(tool.inputSchema.properties.next.description).toMatch(/omit.*exact.*handle.*role/i)
      expect(tool.inputSchema.required).not.toContain('next')
    }
    const args = { team, folder: '.', work: '1'.repeat(32) }
    const post = vi.fn(async (body: string) => {
      const action = JSON.parse(body)
      return { ...live, handoff: { address: target, host }, next: action.next }
    })
    const result = await terminal('start', args, post)
    expect(JSON.parse(post.mock.calls[0]![0])).not.toHaveProperty('next')
    expect(result.hint).toMatch(/交班单.*disk write.*ifVersion.*不要.*open/)
    expect(result.hint).not.toContain(args.work)
    const next = 'colleague/1234567890abcdef'
    await terminal('start', { ...args, next }, post)
    expect(JSON.parse(post.mock.calls[1]![0]).next).toBe(next)
    expect(post).toHaveBeenCalledTimes(2)
  })

  it('keeps the handoff note and receipt on the direct look and write path', async () => {
    const info = (name: string) => diskTools.find((t: { name: string }) => t.name === name)!.description
    expect(info('open')).toMatch(/do not open.*handoff note.*receipt/i)
    expect(info('write')).toMatch(/handoff note.*receipt.*without.*open/i)
    const requestId = randomUUID()
    const own = { ...listing, items: directoryItems(team, listing), team, act: 'look', requestId,
      ok: true, caller: source.member }
    const post = vi.fn(async () => own)
    const result = await disk('look', { team, at, requestId }, post)
    expect(result.hint).toMatch(/交班单.*回执.*write.*ifVersion.*无需.*open/)
    expect(result.items).toEqual(own.items)
    expect(post).toHaveBeenCalledOnce()
    const other = await disk('look', { team, at, requestId }, async () => ({ ...own, caller: 'other' }))
    expect(other.hint ?? '').not.toMatch(/write|ifVersion/)
  })

  it('uses the actual terminal address for ledger lookup and keeps host cleanup separate from delivery', () => {
    const ledger = terminalTools.find((t: { name: string }) => t.name === 'ledger')!.description
    expect(ledger).toMatch(/one terminal.*address.*handoff/i)
    const help = (name: string) => diskTools.find((t: { name: string }) => t.name === name)!.description
    expect(help('close')).toMatch(/once.*host.*do not.*retry.*poll/i)
    expect(help('save')).toMatch(/verify.*close once.*grant\.work.*send the receipt.*cleanup/i)
  })

  it('tells the holder to read back, ask for cleanup once and deliver without polling', async () => {
    const requestId = randomUUID()
    const publication = { ok: true, team, requestId, version, at: uri(team, source, version) }
    for (const name of ['save', 'look']) {
      const check = randomUUID()
      const args = name === 'save' ? { team, requestId, work } : { team, requestId, check }
      const post = vi.fn(async () => ({ ...publication, act: name, kind: 'receipt', check }))
      const result = await disk(name, args, post)
      expect(result.hint).toMatch(/look.*items\[\].at.*version.*一次 close.*回执.*收盘.*轮询/)
      expect(result.hint).not.toContain(work)
      expect(post).toHaveBeenCalledOnce()
    }
  })

  it('requires a confirmed close of a saved handoff before describing it as released', async () => {
    const requestId = randomUUID()
    const done = { ok: true, team, requestId, act: 'close', version, closed: true }
    const post = vi.fn(async () => done)
    const result = await disk('close', { team, requestId, work }, post)
    expect(result.hint).toMatch(/交接稿已关闭.*读回.*回执/)
    expect(result.hint).not.toContain(work)
    expect(post).toHaveBeenCalledOnce()
    for (const change of [{ version: 'bad' }, { closed: false }, { closed: undefined },
      { requestId: randomUUID() }, { team: 'another' }, { act: 'look' }]) {
      const r = await disk('close', { team, requestId, work }, async () => ({ ...done, ...change }))
      expect(r.hint ?? '').not.toContain('已关闭')
    }
    const unconfirmed = { ok: false, requestId, code: 'busy', next: 'still busy' }
    const r = await disk('close', { team, requestId, work }, async () => unconfirmed)
    expect(r.hint ?? '').not.toMatch(/已关闭|已排队|已接收/)
  })

  it.each([
    ['root-directory', '盘根目录正被占用'], ['directory', '有子目录正被占用'],
    ['file', '有文件正被占用'], ['unknown', '占用者尚未确认'],
  ])('reports only the acknowledged owner of deferred cleanup (%s)', async (heldBy, explanation) => {
    const requestId = randomUUID(), draft = 'b'.repeat(32)
    const cleanup = { state: 'queued', requestId, requestedAt: 1735782000000, heldBy }
    const result = { ok: true, act: 'close', team, requestId, version, closed: false, cleanup }
    const post = vi.fn(async () => result)
    const reply = await disk('close', { team, requestId, work: draft }, post)
    expect(reply).toMatchObject(result)
    expect(reply.hint).toContain(explanation)
    expect(reply.hint).toMatch(/已保存.*宿主.*收盘.*不要.*close.*轮询/)
    expect(reply.hint).not.toMatch(/已关闭|已关净|资源管理器|explorer|[a-f0-9]{32}/i)
    expect(post).toHaveBeenCalledOnce()
    expect(result).not.toHaveProperty('hint')
  })

  it('never infers host acceptance from an ordinary refusal, an unrelated reply or a handoff id', async () => {
    const requestId = randomUUID(), draft = 'b'.repeat(32)
    const cleanup = { state: 'queued', requestId, requestedAt: 1735782000000, heldBy: 'file' }
    const result = { ok: true, act: 'close', team, requestId, version, closed: false, cleanup }
    const call = (fields: object, id = draft) =>
      disk('close', { team, requestId, work: id }, async () => ({ ...result, ...fields }))
    for (const change of [{ requestId: randomUUID() }, { version: null }, { version: 'short' }, { team: 'other' },
      { act: 'save' }, { closed: true }, { closed: undefined }, { cleanup: null }, { cleanup: {} },
      { cleanup: { ...cleanup, state: 'unresolved' } }, { cleanup: { ...cleanup, requestId: randomUUID() } },
      { cleanup: { ...cleanup, heldBy: '__proto__' } }, { cleanup: { ...cleanup, heldBy: 'private detail' } },
      { cleanup: { ...cleanup, requestedAt: -1 } }, { cleanup: { ...cleanup, requestedAt: 'now' } }]) {
      expect((await call(change)).hint).toBeUndefined()
    }
    expect((await call({}, work)).hint).toBeUndefined()
    for (const code of ['busy', 'dirty', 'unresolved', 'unavailable']) {
      const reply = await call({ ok: false, code, next: 'keep the draft' })
      expect(reply.ok).toBe(false)
      expect(reply.hint ?? '').not.toMatch(/已保存|接手|已关闭/)
    }
  })
})
