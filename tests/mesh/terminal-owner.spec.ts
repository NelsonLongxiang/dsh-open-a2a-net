// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as machine from '../../src/machine.ts'
import { issueOwnerDelegate, revokeOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import { ownerRouteActions, type OwnerAction } from '../../src/superagent/host/owner-delegate-scope.ts'
import { TerminalService } from '../../src/terminal/service.ts'
import { TerminalLedger } from '../../src/terminal/ledger.ts'
import { addressOf } from '../../src/terminal/protocol.ts'
import { bootNode, MockGuiConnection, mockGuiLogin, mockApiLogin, tmpHome } from './harness.ts'

const base = '/__dsh_a2a/user/'
const team = 'view/canvas/one', actor = 'member/1234567812345678'
const apiKey = 'test-control-only'
const key = { 'x-api-key': apiKey }
const denied = { ok: false, code: 'not-found' }
const active: Awaited<ReturnType<typeof bootNode>>[] = []
// The short-lived nodes must not launch a host board probe that outlives their temp homes.
beforeEach(() => {
  vi.spyOn(machine, 'thisMachine').mockResolvedValue({ id: '000000000001', name: 'test-owner' })
})
afterEach(async () => {
  vi.restoreAllMocks()
  for (const node of active.splice(0)) await node.dispose()
})

async function fixture() {
  const home = tmpHome()
  const file = (name: string) => join(home, 'a2a', name)
  mkdirSync(file(''), { recursive: true })
  const config = file('shared-terminals.json')
  const ledger = file('terminal-ledger.sqlite')
  const store = file('owner-delegates.json')
  const audit = file('owner-delegates-audit.jsonl')
  const opt = (ownerRead?: unknown, on = true) => writeFileSync(config, JSON.stringify({
    on, ownerRead, teams: { [team]: { root: home, agent: 'seat', trusted: [actor] } },
  }))
  opt()
  const node = await bootNode({ home, name: 'view', session: 'view', team: 'view', apiKey, silent: true })
  active.push(node)
  await node.ctx.plugin(MockGuiConnection)
  const io = {
    read: (path: string) => existsSync(path) ? readFileSync(path, 'utf8') : undefined,
    write: (path: string, text: string) => writeFileSync(path, text),
    random: () => ({ id: randomUUID(), token: randomUUID() }), now: () => new Date(),
  }
  function issue(scope?: readonly OwnerAction[]) {
    const { record, token } = issueOwnerDelegate(store, 'market', 1, io, scope)
    return { headers: { 'x-dsh-owner-delegate': token }, revoke: () => revokeOwnerDelegate(store, record.id, io) }
  }
  const owner = issue(['terminal.read'])
  const get = (path: string, headers: Record<string, string> = owner.headers, method = 'GET') =>
    fetch(node.baseUrl + base + path, { headers, method })
  const address = addressOf(team, randomUUID())
  const query = '?address=' + encodeURIComponent(address)
  const closed = () => {
    const db = new TerminalLedger(ledger)
    const secret = randomUUID()
    db.finish(db.begin(secret, { address, actor, act: 'start', epoch: 1 }), 'started')
    db.end(address, { reason: 'closed' })
    db.close()
    return secret
  }
  return { opt, owner, issue, get, ledger, closed, address, query, audit, config }
}

async function missing(response: Response) {
  expect(response.status).toBe(404)
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(await response.json()).toEqual(denied)
}

async function needsPermission(response: Response) {
  expect(response.status).toBe(403)
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(await response.json()).toMatchObject({ ok: false, code: 'owner-delegate-scope' })
}

describe('GET-only terminal view on the real control and owner routes', () => {
  it('is off on existing configs and gives neither an API peer, a legacy token nor a session reader any terminal data', async () => {
    const f = await fixture()
    const legacy = f.issue(), sessions = f.issue(['session.list', 'session.read']), reader = f.owner.headers
    for (const headers of [reader, mockGuiLogin()]) await missing(await f.get('terminals', headers))
    f.opt('true')
    await missing(await f.get('terminals'))
    f.opt(true)
    const list = await f.get('terminals')
    expect(list.status).toBe(200)
    expect(list.headers.get('cache-control')).toBe('no-store')
    expect(await list.json()).toEqual({ items: [], asOf: expect.any(Number) })
    expect((await f.get('terminals', mockGuiLogin())).status).toBe(200)
    expect((await f.get('terminal/ledger?team=' + encodeURIComponent(team))).status).toBe(200)
    expect(existsSync(f.ledger)).toBe(false)
    f.closed()
    for (const path of ['terminals', 'terminal/screen' + f.query, 'terminal/ledger' + f.query]) {
      expect(ownerRouteActions({ method: 'GET', url: base + path })).toEqual(['terminal.read'])
      expect(ownerRouteActions({ method: 'POST', url: base + path })).toEqual([])
      for (const headers of [{}, key, mockApiLogin(), { ...mockApiLogin(), ...key }, { ...key, 'x-dsh-owner-delegate': 'invalid' }]) {
        await missing(await f.get(path, headers))
      }
      for (const headers of [legacy.headers, { ...key, ...legacy.headers }, sessions.headers, f.issue(['disk.read']).headers, { ...sessions.headers, ...mockGuiLogin() }]) {
        await needsPermission(await f.get(path, headers))
        await needsPermission(await f.get(path + (path.includes('?') ? '&' : '?') + 'bad=invalid', headers))
      }
      for (const method of ['POST', 'PUT', 'DELETE']) await missing(await f.get(path, { ...reader, ...key }, method))
    }
    expect((await f.get('sessions', reader)).status).toBe(403)
    await missing(await f.get('terminal/screen' + f.query))
    await missing(await f.get('terminal/ledger?address=' + encodeURIComponent(addressOf(team, randomUUID()))))
    for (const path of ['terminals?host=elsewhere', 'terminals?team=other', 'terminal/ledger' + f.query + '&check=' + randomUUID()]) {
      await missing(await f.get(path))
    }
  })

  it('shows the host name without inventing an identity when the board number is unreadable', async () => {
    vi.mocked(machine.thisMachine).mockResolvedValue(undefined)
    const f = await fixture()
    f.opt(true)
    const row = { team, address: f.address, opener: actor, hand: actor, idleMs: 9, handIdleMs: 600_000,
      openedAt: 10, folder: 'report', next: null, handAway: false, disk: false, piece: null }
    const list = vi.spyOn(TerminalService.prototype, 'ownerTerminals').mockReturnValue([row])
    const res = await f.get('terminals?team=' + encodeURIComponent(team))
    expect(await res.json()).toEqual({ items: [{ ...row, host: null, hostName: hostname() }], asOf: expect.any(Number) })
    expect(list).toHaveBeenCalledExactlyOnceWith(team)
  })

  it('accepts one browser audit identifier on each read without selecting a stop receipt', async () => {
    const f = await fixture()
    f.opt(true)
    f.closed()
    const screen = vi.spyOn(TerminalService.prototype, 'ownerScreen').mockImplementationOnce(async address =>
      ({ address, hand: actor, idleMs: 9, text: 'visible', truncated: false }))
    for (const path of ['terminals', 'terminal/screen' + f.query, 'terminal/ledger' + f.query]) {
      const id = randomUUID()
      const url = path + (path.includes('?') ? '&' : '?') + 'request_id='
      const res = await f.get(url + id)
      expect(res.status).toBe(200)
      expect(res.headers.get('x-dsh-request-id')).toBe(id)
      expect(await res.text()).not.toContain(id)
      expect(readFileSync(f.audit, 'utf8')).toContain(id)
      await missing(await f.get(url + id + '&request_id=' + id))
      await missing(await f.get(url + 'bad%2Fid'))
    }
    const header = randomUUID()
    expect((await f.get('terminals', { ...f.owner.headers, 'x-dsh-request-id': header })).headers.get('x-dsh-request-id')).toBe(header)
    expect(screen).toHaveBeenCalledExactlyOnceWith(f.address)
  })

  it('retains history after close, audits only the view and never returns a private request ID', async () => {
    const f = await fixture()
    f.opt(true)
    const secret = f.closed()
    const before = readFileSync(f.ledger)
    const list = await f.get('terminals')
    expect(await list.json()).toMatchObject({ items: [] })
    for (const selector of [f.query, '?team=' + encodeURIComponent(team)]) {
      const res = await f.get('terminal/ledger' + selector)
      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(await res.json()).toEqual({ items: [{ actor, act: 'start', outcome: 'started',
        address: f.address, at: expect.any(Number), reason: 'closed' }], nextCursor: null, asOf: expect.any(Number) })
    }
    expect(readFileSync(f.ledger).equals(before)).toBe(true)
    const log = readFileSync(f.audit, 'utf8')
    expect(log).toContain('terminal.ledger')
    expect(log).not.toContain(secret)
    expect(log).not.toContain(f.owner.headers['x-dsh-owner-delegate'])
    f.owner.revoke()
    await missing(await f.get('terminal/ledger' + f.query))
    f.opt(true, false)
    await missing(await f.get('terminal/ledger' + f.query, mockGuiLogin()))
  })

  it.each(['revoked', 'disabled', 'broken'])('rechecks a delayed screen before responding when access is %s', async state => {
    const f = await fixture()
    f.opt(true)
    const started = Promise.withResolvers<void>(), ready = Promise.withResolvers<void>()
    const read = vi.spyOn(TerminalService.prototype, 'ownerScreen').mockImplementationOnce(async address => {
      started.resolve()
      await ready.promise
      return { address, hand: actor, idleMs: 99, text: 'no longer visible', truncated: false }
    })
    const response = f.get('terminal/screen' + f.query)
    await started.promise
    if (state === 'revoked') f.owner.revoke()
    else if (state === 'broken') writeFileSync(f.config, '{')
    else f.opt(false)
    ready.resolve()
    await missing(await response)
    expect(read).toHaveBeenCalledExactlyOnceWith(f.address)
    expect(readFileSync(f.audit, 'utf8')).not.toContain('no longer visible')
  })

  it('does not open a screen for a session delegate, and sends no content when the audit is unavailable', async () => {
    const f = await fixture()
    f.opt(true)
    const read = vi.spyOn(TerminalService.prototype, 'ownerScreen').mockResolvedValue({
      address: f.address, hand: actor, idleMs: 3, text: 'sensitive', truncated: false,
    })
    await needsPermission(await f.get('terminal/screen' + f.query, f.issue(['session.read']).headers))
    expect(read).not.toHaveBeenCalled()
    mkdirSync(f.audit)
    const res = await f.get('terminal/screen' + f.query)
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ ok: false, code: 'unavailable' })
  })
})
