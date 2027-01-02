// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { TerminalLedger } from '../../src/terminal/ledger.ts'
import { addressOf, parseAction } from '../../src/terminal/protocol.ts'
import { ownerFolder, ownerLedger, ownerQuery, ownerScreenText } from '../../src/terminal/owner-view.ts'
import { TerminalService, type Screen } from '../../src/terminal/service.ts'
import { workspaceNotice } from '../../src/terminal/workspace.ts'

const team = 'host/canvas/车间_test'
const alice = 'alice/1111111111111111', bob = 'bob/2222222222222222'
const work = 'a'.repeat(32)
const screen = (text: string): Screen => ({ text, totalLines: 1, lineBegin: 0, lineEnd: 1, truncated: false })
const active: TerminalService[] = []
afterEach(async () => { for (const host of active.splice(0)) await host.dispose() })

async function fixture(options: { disk?: boolean; piece?: string; next?: string } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'terminal-owner-')))
  const path = join(root, 'ledger.sqlite')
  let now = 0, on = true, online = true, absent = ''
  const read = vi.fn(async () => screen('ready'))
  const send = vi.fn(async () => 'sent')
  const close = vi.fn(async () => ({ reason: 'closed' as const }))
  const binding = { agent: 'holder', memoryMiB: 64, lifetimeMs: 3_600_000, ...(options.disk ? { disk: true } : { root }) }
  const host = new TerminalService({
    ledger: path, idleClock: () => now, policy: () => ({ on, binding, trusted: new Set([alice, bob]), sandboxed: false }),
    admits: () => true, present: (_, handle) => handle !== absent,
    open: async () => ({ read, send, close, online: () => online, async interrupt() {} }),
    attach: async () => ({ root, notice: workspaceNotice, ...(options.piece !== undefined && { piece: options.piece }),
      async verify() { return true }, bindTerminal() {}, release() {}, stopped() {} }),
  })
  active.push(host)
  const call = (handle: string, params: object) =>
    host.request({ handle, publicKey: handle }, parseAction({ requestId: randomUUID(), ...params })!)
  const opened = await call(alice, { act: 'start', team, folder: '.', ...(options.disk && { work }), ...(options.next && { next: options.next }) })
  if (!opened.ok) throw Error(opened.code)
  const address = String(opened.address)
  return { host, address, path, root, read, send, close, call, binding, remove: (handle: string) => { absent = handle },
    at: (ms: number) => { now = ms }, disable: () => { on = false }, leave: () => { online = false } }
}

describe('observer never becomes a keyboard holder', () => {
  it('lists without a screen read, keeps the clock and the operation ledger intact through a real take', async () => {
    const f = await fixture()
    f.at(599_900)
    const { address } = f
    const list = [{ address, team, opener: alice, hand: alice, idleMs: 599_900, handIdleMs: 600_000, disk: false, piece: null,
      openedAt: expect.any(Number), folder: '.', next: null, handAway: false }]
    expect(f.host.ownerTerminals(team)).toEqual(list)
    expect(f.host.ownerTerminals()).toEqual(list)
    expect(f.host.ownerTerminals(team + '-other')).toEqual([])
    expect(f.read).not.toHaveBeenCalled()
    const history = () => ownerLedger(f.path, { view: 'ledger', team, address, limit: 25, before: Number.MAX_SAFE_INTEGER })
    const before = history()
    expect(before!.items).toHaveLength(1)
    for (let i = 0; i < 3; i++) {
      f.at(599_990 + i)
      expect(await f.host.ownerScreen(address)).toEqual({ address, hand: alice, idleMs: 599_990 + i, text: 'ready', truncated: false })
    }
    expect(f.read).toHaveBeenCalledTimes(3)
    expect(history()).toEqual(before)
    expect(f.send).not.toHaveBeenCalled()
    expect(f.close).not.toHaveBeenCalled()
    expect(await f.call(bob, { act: 'take', address, epoch: 1 })).toMatchObject({ code: 'not-your-turn' })
    f.at(600_000)
    expect(f.host.ownerTerminals()[0]?.handAway).toBe(true)
    expect(await f.call(bob, { act: 'take', address, epoch: 1 })).toMatchObject({ ok: true, hand: bob })
    expect(f.host.ownerTerminals()[0]).toMatchObject({ hand: bob, idleMs: 0, handAway: false, next: null })
    expect(history()!.items[0]).toMatchObject({ act: 'take', fromHand: alice, toHand: bob })
    expect(await f.call(bob, { act: 'stop', address })).toMatchObject({ ok: true })
    expect(f.host.ownerTerminals()).toEqual([])
    expect(await f.host.ownerScreen(address)).toBeUndefined()
    expect(history()!.items[0]).toMatchObject({ act: 'stop', reason: 'closed' })
  })

  it('distinguishes an explicit nomination from an absent holder without changing the start time', async () => {
    const f = await fixture({ next: bob })
    const start = f.host.ownerTerminals()[0]!
    expect(start).toMatchObject({ team, hand: alice, next: bob, handAway: false })
    f.at(1)
    f.remove(alice)
    expect(f.host.ownerTerminals()[0]).toMatchObject({ ...start, handAway: true, idleMs: 1 })
    expect(f.read).not.toHaveBeenCalled()
    expect(await f.call(bob, { act: 'take', address: f.address, epoch: 1 })).toMatchObject({ ok: true, hand: bob })
    expect(f.host.ownerTerminals()[0]).toMatchObject({ openedAt: start.openedAt, hand: bob, handAway: false, next: null })
    expect(f.read).toHaveBeenCalledExactlyOnceWith(0, 40) // Only the member's take preview.
  })

  it.each(['report-2027', undefined, work, '../report', 'C:\\private\\x', 'h-' + work, 'sk-12345678901234'])(
    'only exposes a disk flag and a validated piece label (%s)', async piece => {
      const f = await fixture({ disk: true, ...(piece !== undefined && { piece }) })
      const rows = f.host.ownerTerminals()
      expect(rows).toEqual([{ team, address: f.address, hand: alice, opener: alice, idleMs: 0, handIdleMs: 600_000,
        openedAt: expect.any(Number), folder: '.', next: null, handAway: false,
        disk: true, piece: piece === 'report-2027' ? piece : null }])
      expect(JSON.stringify(rows)).not.toContain(work)
      expect(JSON.stringify(rows)).not.toContain(f.root)
    })

  it.each(['disable', 'leave', 'binding', 'stop', 'take', 'dispose'])('discards an in-flight view on %s without blocking the team', async event => {
    const f = await fixture()
    const next = Promise.withResolvers<Screen>()
    f.read.mockImplementationOnce(() => next.promise)
    const { address } = f
    const old = f.host.ownerScreen(address)
    const concurrent = f.host.ownerScreen(address)
    expect(f.read).toHaveBeenCalledTimes(1)
    if (event === 'disable') f.disable()
    if (event === 'leave') f.leave()
    if (event === 'binding') f.binding.agent = 'other'
    if (event === 'dispose') {
      await f.host.dispose()
      active.splice(active.indexOf(f.host), 1)
    }
    if (event === 'stop') expect(await f.call(alice, { act: 'stop', address })).toMatchObject({ ok: true })
    if (event === 'take') {
      f.at(600_000)
      expect(await f.call(bob, { act: 'take', epoch: 1, address })).toMatchObject({ ok: true })
      expect(await f.host.ownerScreen(address)).toMatchObject({ hand: bob, text: 'ready' })
    }
    next.resolve(screen('stale'))
    expect(await old).toBeUndefined()
    expect(await concurrent).toBeUndefined()
    if (event !== 'take') expect(f.host.ownerTerminals()).toEqual([])
  })

  it('a failed request is not a cached response and cannot interrupt Bash', async () => {
    const f = await fixture()
    f.read.mockRejectedValueOnce(Error('private process detail'))
    await expect(f.host.ownerScreen(f.address)).rejects.toThrow()
    expect(await f.host.ownerScreen(f.address)).toMatchObject({ text: 'ready' })
    expect(f.close).not.toHaveBeenCalled()
  })
})

describe('owner response boundary', () => {
  it('shows only the starting path under the team root, never a host root or work number', async () => {
    const { root } = await fixture()
    expect(ownerFolder(root, root, false)).toBe('.')
    expect(ownerFolder(root, join(root, 'one', 'two'), false)).toBe('one/two')
    expect(ownerFolder(root, join(root, '..', 'outside'), false)).toBeNull()
    expect(ownerFolder(root, join(root, 'job', work), true)).toBeNull()
  })

  it('handles terminal escapes, key blocks, a clipped key, work IDs and the patterns used by sessions', () => {
    const fake = 'ghp_' + 'not-a-real-token'.replaceAll('-', '') + '12345'
    const input = 'start\n' + fake.slice(0, 4) + '\x1b[31m' + fake.slice(4) + '\x1b[0m\npassword=test1234\n' +
      '-----BEGIN PRIVATE KEY-----\nNO_REAL_DATA\n-----END PRIVATE KEY-----\n' + work + '\nh-' + work +
      '\n\x1b]0;hidden-title\x07finish'
    const value = ownerScreenText(screen(input))
    expect(value.hidden).toBe(5)
    expect(ownerScreenText(screen('nothing, 〔已遮住〕')).hidden).toBeUndefined()
    expect(ownerScreenText(screen('old 〔已遮住〕 and password=example456')).hidden).toBe(1)
    expect(value.text).toContain('start')
    expect(value.text).toContain('finish')
    expect(value.text).toContain('〔已遮住〕')
    for (const secret of [work, 'NO_REAL_DATA', fake.slice(4), 'test1234', '\x1b', 'hidden-title']) expect(value.text).not.toContain(secret)
    expect(ownerScreenText(screen('privatefragment\n-----END RSA PRIVATE KEY-----\nend')).text).not.toContain('privatefragment')
  })

  it('never returns more than the current screen or a broken UTF-8 code point', () => {
    const rows = ownerScreenText(screen('old\n' + 'ok\n'.repeat(39) + 'last'))
    expect(rows.truncated).toBe(true)
    expect(rows.text.split('\n')).toHaveLength(40)
    expect(rows.text).not.toContain('old')
    const clipped = ownerScreenText(screen('界'.repeat(12000) + 'end'))
    expect(clipped.text).toMatch(/^界+end$/)
    expect(Buffer.byteLength(clipped.text)).toBeLessThanOrEqual(32_768)
    expect(clipped.truncated).toBe(true)
    expect(ownerScreenText({ ...screen('one'), truncated: true }).truncated).toBe(true)
  })

  it('only accepts the declared selectors, canonical addresses and bounded cursor/limits', () => {
    const address = addressOf(team, randomUUID())
    const a = new URLSearchParams({ address }).toString()
    expect(ownerQuery('screen', new URLSearchParams(a))).toEqual({ view: 'screen', team, address })
    expect(ownerQuery('ledger', new URLSearchParams(a + '&cursor=5&limit=10'))).toMatchObject({ address, team, before: 5, limit: 10 })
    for (const params of ['team=', 'team=abc&team=def', 'host=x', a + '&check=uuid', a + '&host=x', 'act=stop']) {
      expect(ownerQuery('list', new URLSearchParams(params))).toBeUndefined()
    }
    for (const params of ['', 'team=one', a + '&text=hey', a + '&' + a, a + '&check=uuid', 'address=noncanonical']) {
      expect(ownerQuery('screen', new URLSearchParams(params))).toBeUndefined()
    }
    for (const params of ['', a + '&team=x', a + '&member=x', a + '&limit=101', a + '&cursor=0', a + '&cursor=1.2', a + '&limit=1e2']) {
      expect(ownerQuery('ledger', new URLSearchParams(params))).toBeUndefined()
    }
  })

  it('reads one team in stable pages, even after restart, without creating an empty ledger or exposing receipts', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'owner-book-')), 't.sqlite')
    const query = { view: 'ledger' as const, team, limit: 1, before: Number.MAX_SAFE_INTEGER }
    expect(ownerLedger(path, query)).toEqual({ items: [], nextCursor: null })
    expect(existsSync(path)).toBe(false)
    const address = addressOf(team, randomUUID())
    const book = new TerminalLedger(path)
    const add = (name: string) => {
      const id = book.begin(randomUUID(), { address: name, actor: alice, act: 'start', epoch: 1 })
      book.finish(id, 'started')
    }
    add(address)
    const secret = randomUUID()
    const id = book.begin(secret, { address, actor: bob, act: 'stop', epoch: 2 })
    book.finish(id, 'closed')
    book.rememberStop(id, work)
    book.end(address, { reason: 'closed' })
    add(addressOf(team.replace('_', 'x'), randomUUID()))
    const page = ownerLedger(path, query)!
    add(addressOf(team, randomUUID()))
    book.close()
    expect(page.items).toHaveLength(1)
    expect(page.items[0]).toMatchObject({ actor: bob, address, act: 'stop', outcome: 'closed', reason: 'closed' })
    expect(JSON.stringify(page)).not.toContain(work)
    expect(JSON.stringify(page)).not.toContain(secret)
    const next = ownerLedger(path, { ...query, before: Number(page.nextCursor) })
    expect(next!.items).toMatchObject([{ actor: alice, act: 'start', address }])
    expect(next!.nextCursor).toBeNull()
    expect(ownerLedger(path, { ...query, address: addressOf(team, randomUUID()) })).toBeUndefined()
  })
})
