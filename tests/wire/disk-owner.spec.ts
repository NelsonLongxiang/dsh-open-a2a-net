// @vitest-environment node
/** Owner-surface admission, including authority changes while a version is being read. */
import { once } from 'node:events'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { DiskError } from '../../src/disk/address.ts'
import type { OwnerDisks } from '../../src/disk/owner.ts'
import { readDisk } from '../../src/faces/user-disks.ts'
import { ownerRouteActions, validOwnerScope } from '../../src/superagent/host/owner-delegate-scope.ts'
import { configureOwnerDelegates, configureOwnerHost, scopedOwnerControl } from '../../src/superagent/host/owner-proof.ts'

const prefix = '/__dsh_a2a/user/'
const device = { id: 'owner-device', principal: { kind: 'owner' } }
const path = prefix + 'disk/file?team=trial&at=privateName'
const token = (value: string) => ({ 'x-dsh-owner-delegate': value })

afterEach(() => { configureOwnerDelegates(undefined); configureOwnerHost(undefined) })

async function wire(run: (fixture: {
  get(headers?: Record<string, string>, method?: string): Promise<{ status: number; content: string }>
  lines: object[]; state: { live: boolean; audit: boolean; reads: number; during(): void; current: boolean; active: boolean }
}) => Promise<void>) {
  const state = { live: true, audit: true, reads: 0, during() {}, current: true, active: true }
  const lines: object[] = []
  configureOwnerDelegates({
    check: value => !state.live ? { ok: false, reason: 'revoked' } :
      { ok: true, id: value, name: 'fixture', ...(value === 'legacy' ? {} :
        { scope: value === 'disk' ? ['disk.read' as const] :
          value === 'terminal' ? ['terminal.read' as const] : ['session.files' as const] }) },
    audit: (_, __, row) => { if (state.audit) lines.push(row!); return state.audit },
  })
  const routes = { session: () => ({
    read: async () => { state.reads++; state.during(); return { kind: 'image', type: 'image/png',
      sizeBytes: 6, bytes: Buffer.from('secret'), version: '12'.repeat(33), part: { from: 0, to: 6, part: false },
      name: 'image.png', etag: 'image', modified: 1 } },
    check() { if (!state.current) throw new DiskError('not-found') },
  }) } as unknown as Pick<OwnerDisks, 'session'>
  const connection = { browserPeer: { id: 'owner' }, admit: ({ headers }: IncomingMessage) => !state.live
    ? { rejection: 401 } : { peer: headers.cookie === 'owner=1' ? { id: 'owner' } : headers.cookie === 'device=1' ? device : { id: 'api' } } }
  const handle = readDisk('disk/file', routes, () => connection, () => undefined, () => state.active)
  const server = createServer((req, res) => { void handle(req, res) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  try {
    await run({ lines, state, get: async (headers = {}, method = 'GET') => {
      const response = await fetch(origin + path, { method, headers: { connection: 'close', ...headers },
        signal: AbortSignal.timeout(3500), redirect: 'error' })
      return { status: response.status, content: await response.text() }
    } })
  } finally { await new Promise<void>(resolve => server.close(() => resolve())) }
}

describe('owner read scope', () => {
  it('maps just the three owner GETs and never a member, terminal, session or write operation', async () => {
    expect(validOwnerScope(['disk.read'])).toBe(true)
    expect(validOwnerScope(['disk.write'])).toBe(false)
    for (const name of ['disks', 'disk', 'disk/file']) {
      const url = prefix + name + '?team=trial'
      expect(ownerRouteActions({ url, method: 'GET' })).toEqual(['disk.read'])
      for (const method of ['HEAD', 'POST', 'PUT', 'DELETE']) expect(ownerRouteActions({ url, method })).toEqual([])
    }
    for (const url of ['/a2a/disk', '/a2a/disk-sync', prefix + 'session/file', prefix + 'terminals', prefix + 'terminal/screen', prefix + 'terminal/ledger']) {
      expect(ownerRouteActions({ url, method: 'GET' })).not.toContain('disk.read')
    }
    await wire(async ({ get, state, lines }) => {
      expect(scopedOwnerControl({ method: 'GET', url: path, headers: token('session') })).toBe(false)
      expect(scopedOwnerControl({ method: 'GET', url: path, headers: token('legacy') })).toBe(false)
      expect(scopedOwnerControl({ method: 'GET', url: path, headers: token('disk') })).toBe(true)
      expect(await get({})).toEqual({ status: 404, content: '{"ok":false,"code":"not-found"}' })
      for (const headers of [token('legacy'), token('session'), token('terminal'), { cookie: 'owner=1', ...token('legacy') }]) {
        expect((await get(headers)).status).toBe(403)
      }
      expect((await get(token('disk'), 'DELETE')).status).toBe(405)
      expect(state.reads).toBe(0)
      expect(await get(token('disk'))).toEqual({ status: 200, content: 'secret' })
      expect(await get({ cookie: 'owner=1' })).toEqual({ status: 200, content: 'secret' })
      expect(lines).toHaveLength(2)
      expect(lines[0]).toMatchObject({ action: 'disk.read', view: 'disk/file', outcome: 'ok' })
      expect(JSON.stringify(lines)).not.toMatch(/secret|privateName|trial/)
    })
  })
  it('on a directory host, only its known owner device can read', async () => {
    await wire(async ({ get, state }) => {
      const connection = { browserPeer: { id: 'not-used' }, admit: ({ headers }: IncomingMessage) =>
        ({ peer: headers.cookie === 'device=1' ? device : { ...device, id: 'unknown' } }) }
      configureOwnerHost({ connection, signedIn: peer => peer.id === device.id && peer.principal?.kind === 'owner' })
      expect((await get({ cookie: 'owner=1' })).status).toBe(404)
      expect(await get({ cookie: 'device=1' })).toEqual({ status: 200, content: 'secret' })
      expect(state.reads).toBe(1)
    })
  })
  it('does not disclose a late quota failure after the delegate or the disk is revoked', async () => {
    await wire(async ({ get, state, lines }) => {
      state.during = () => { throw new DiskError('quota') }
      expect((await get(token('disk'))).status).toBe(507)
      state.during = () => { state.live = false; throw new DiskError('quota') }
      const hidden = await get(token('disk'))
      expect(hidden.status).toBe(404)
      expect(JSON.parse(hidden.content)).toEqual({ ok: false, code: 'not-found' })
      state.live = true
      state.during = () => { state.current = false; throw new DiskError('unavailable') }
      expect(await get(token('disk'))).toEqual(hidden)
      expect(lines).toMatchObject([{ outcome: 'quota' }, { outcome: 'not-found' }, { outcome: 'not-found' }])
    })
  })
  it('refuses a revoked token, ended login, changed configuration and failed audit before sending even one byte', async () => {
    await wire(async ({ get, state, lines }) => {
      state.during = () => { state.live = false }
      expect((await get(token('disk'))).status).toBe(404)
      state.live = true
      expect((await get({ cookie: 'owner=1' })).status).toBe(404)
      state.live = true
      state.during = () => { state.active = false }
      expect((await get(token('disk'))).status).toBe(404)
      state.active = true
      state.during = () => { state.current = false }
      expect((await get(token('disk'))).status).toBe(404)
      state.during = () => {}
      state.current = true
      state.audit = false
      const last = await get(token('disk'))
      expect(last.status).toBe(503)
      expect(JSON.parse(last.content)).toEqual({ ok: false, code: 'audit' })
      expect(lines).toHaveLength(4)
      for (const line of lines) expect(line).toMatchObject({ outcome: 'not-found' })
    })
  })
})
