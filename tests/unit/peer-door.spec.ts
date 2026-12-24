// @vitest-environment node
/** A2A's own port: what is served there, by which address, and how it opens, waits and closes. With real sockets. */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cameByPeerDoor, forOtherHosts, isLoginAnswer, PEER_DOOR_RETRY_MS, PeerDoor, shutBy } from '../../src/peer-door.ts'

type Route = Parameters<Parameters<PeerDoor['beside']>[0]['register']>[0]
type Handler = (req: IncomingMessage, res: ServerResponse) => unknown

const closing: Array<() => unknown> = []
afterEach(async () => { vi.useRealTimers(); for (const close of closing.splice(0).reverse()) await close() })

const free = async (): Promise<number> => {
  const server = createServer()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  await new Promise(resolve => server.close(resolve))
  return port
}
/** The host's web server: one table, where a second route at one address throws, as in the host's. */
function web() {
  const table = new Map<string, Route>()
  return {
    host: '127.0.0.1', port: 1, table,
    register(route: Route) {
      const key = `${route.kind} ${route.path}`
      if (table.has(key)) throw new Error(`duplicate ${key}`)
      table.set(key, route)
      return () => { table.delete(key) }
    },
  }
}
function door(port: number, host = '127.0.0.1', mayControl?: (req: IncomingMessage) => boolean) {
  const lines: string[] = [], said = (text: string): void => { lines.push(text) }
  const it = new PeerDoor(port, host, { info: said, warn: said }, mayControl), server = web(), beside = it.beside(server as never)
  const serve = (path: string, handler: Handler, kind: 'exact' | 'prefix' = 'exact'): (() => void) => beside.register({ kind, path, handler } as Route) as () => void
  return { it, server, beside, serve, lines, open: async () => { const close = it.open(); closing.push(close); await vi.waitFor(() => { expect(it.report()!.open).toBe(true) }); return close } }
}
const says = (words: string): Handler => (_req, res) => { res.end(words) }
const get = async (port: number, path: string, accept = 'application/json'): Promise<string> => { const r = await fetch(`http://127.0.0.1:${String(port)}${path}`, { headers: { accept } }); return `${String(r.status)} ${await r.text()}` }

describe('the own port', () => {
  it('is for the addresses that check their caller themselves', () => {
    for (const path of ['/.well-known/agent-card.json', '/a2a/direct', '/a2a/cli', '/a2a/relay', '/__dsh_a2a/cli-deposit', '/__dsh_a2a/cli-receipt-read']) expect(forOtherHosts(path), path).toBe(true)
    for (const path of ['/', '/a2a', '/a2ax/direct', '/__dsh_a2a/state', '/__dsh_a2a/cli-deposit/x', '/__dsh_a2a/a2a/direct', '/__dsh_a2a_nexus', '/.well-known/openid-configuration']) expect(forOtherHosts(path), path).toBe(false)
  })

  it('tells a login from an address that has moved', () => {
    for (const status of [401, 403, 302, 307]) expect(isLoginAnswer({ status }), String(status)).toBe(true)
    for (const status of [0, 200, 404, 429, 500, 502]) expect(isLoginAnswer({ status }), String(status)).toBe(false)
    expect(isLoginAnswer(undefined)).toBe(false)
    const card = 'http://a.example/x/.well-known/agent-card.json?discovery=1'
    // The same path elsewhere has moved; a login sends to a page of its own, wherever that is.
    for (const [status, location, moved] of [[308, 'https://a.example/x/.well-known/agent-card.json?discovery=1', 'https://a.example/x'], [301, 'https://a.example/x/.well-known/agent-card.json', 'https://a.example/x'], [302, '//b.example/x/.well-known/agent-card.json', 'http://b.example/x'], [307, 'http://a.example:8080/x/.well-known/agent-card.json', 'http://a.example:8080/x']] as Array<[number, string, string]>) {
      expect(shutBy(card, status, location), location).toEqual({ status, moved })
      expect(isLoginAnswer(shutBy(card, status, location)), location).toBe(false)
    }
    // The address it leads to is the host's, with the path the host is mounted at.
    for (const [asked, location, moved] of [
      ['http://a.example/.well-known/agent-card.json', 'https://a.example/.well-known/agent-card.json', 'https://a.example'], ['http://a.example/m/a/.well-known/agent-card.json', 'https://b.example/m/a/.well-known/agent-card.json', 'https://b.example/m/a'],
      ['http://a.example/m/a2a/direct', 'https://b.example/m/a2a/direct', 'https://b.example/m'], ['http://a.example/a2a/x/a2a/pair/propose', 'https://b.example/a2a/x/a2a/pair/propose', 'https://b.example/a2a/x'],
    ] as const) expect(shutBy(asked, 308, location), asked).toEqual({ status: 308, moved })
    for (const location of ['/login', 'https://id.example/login?next=/x/card.json', '/x/.well-known/agent-card.json?signed-out', card, 'http://[', '', null, undefined]) {
      expect(shutBy(card, 302, location), String(location)).toEqual({ status: 302 })
      expect(isLoginAnswer(shutBy(card, 302, location)), String(location)).toBe(true)
    }
    // Only a redirect leads anywhere.
    for (const status of [200, 201, 401, 404]) expect(shutBy(card, status, 'https://a.example/x/.well-known/agent-card.json')).toEqual({ status })
  })

  it('serves them there and at the web server, the exact address first, then the longest prefix; a face that goes is gone at both', async () => {
    const port = await free(), d = door(port)
    d.serve('/a2a/relay', says('relay'), 'prefix'); d.serve('/a2a/relay/deep', says('deep'), 'prefix'); d.serve('/a2a/relay/deep/one', says('one'))
    d.serve('/__dsh_a2a/state', says('state'))
    const off = d.serve('/a2a/direct', says('first'))
    await d.open()
    expect([...d.server.table.keys()]).toEqual(['prefix /a2a/relay', 'prefix /a2a/relay/deep', 'exact /a2a/relay/deep/one', 'exact /__dsh_a2a/state', 'exact /a2a/direct'])
    for (const [path, words] of [['/a2a/relay', 'relay'], ['/a2a/relay/x?y=/a2a/direct', 'relay'], ['/a2a/relay/deep/x', 'deep'], ['/a2a/relay/deeper', 'relay'], ['/a2a/relay/deep/one', 'one'], ['/a2a/direct', 'first']]) expect(await get(port, path!), path).toBe(`200 ${words!}`)
    for (const path of ['/a2a/relayed', '/a2a/direct/x', '/__dsh_a2a/state', '/', '/a2a/../__dsh_a2a/state', '//a2a/direct']) expect(await get(port, path), path).toMatch(/^404 /)
    off()
    expect(await get(port, '/a2a/direct')).toMatch(/^404 /)
    // The plugin starts anew on the same server: the old face's end does not take the new one's place.
    d.serve('/a2a/direct', says('second')); off()
    expect(await get(port, '/a2a/direct')).toBe('200 second')
  })

  it('has a control address for a request that brings something for one, and no page for any', async () => {
    const port = await free(), d = door(port, '127.0.0.1', req => req.url!.includes('credential'))
    d.serve('/__dsh_a2a_nexus', says('page'), 'prefix'); d.serve('/__dsh_a2a/tasks', says('tasks'), 'prefix'); d.serve('/a2a/direct', says('direct'))
    const off = d.serve('/__dsh_a2a/state', says('state'))
    await d.open()
    expect(await get(port, '/__dsh_a2a/state?credential')).toBe('200 state')
    expect(await get(port, '/__dsh_a2a/tasks/cancel?credential')).toBe('200 tasks')
    expect(await get(port, '/a2a/direct?credential')).toBe('200 direct')
    for (const path of ['/__dsh_a2a/state', '/__dsh_a2a/tasks', '/__dsh_a2a_nexus?credential', '/__dsh_a2a_nexus/x?credential', '/?credential']) expect(await get(port, path), path).toMatch(/^404 /)
    off()
    expect(await get(port, '/__dsh_a2a/state?credential')).toMatch(/^404 /)
  })

  it('says where the rest is, in words a person can read when a browser asks', async () => {
    const port = await free(), d = door(port)
    await d.open()
    expect(JSON.parse((await get(port, '/__dsh_a2a/state')).slice(4))).toEqual({ ok: false, code: 'peer-port', error: 'This port takes other A2A hosts and command-line clients. DSH and its pages are at another port; the state of this host and its controls are here only for a request that brings the owner\'s delegate or the control key.', next: 'have the owner allow this client (`a2a-net user pair`) or bring the control key (`--key` / $A2A_KEY), then ask again; the pages are at this host\'s other address, with its login' })
    expect(await get(port, '/', 'text/html,*/*')).toBe('404 这个端口只接别的 A2A 主机和命令行客户端。DSH 和它的页面在本机的另一个端口。\nThis port takes other A2A hosts and command-line clients. DSH and its pages are at another port; the state of this host and its controls are here only for a request that brings the owner\'s delegate or the control key.\n')
  })

  it('marks what comes in there, and only that', async () => {
    const port = await free(), d = door(port), seen: boolean[] = []
    d.serve('/a2a/direct', (req, res) => { seen.push(cameByPeerDoor(req)); res.end() })
    await d.open()
    const other = createServer((req, res) => { void d.server.table.get('exact /a2a/direct')!.handler(req, res) })
    await new Promise<void>(resolve => other.listen(0, '127.0.0.1', resolve)); closing.push(() => new Promise(resolve => { other.close(resolve); other.closeAllConnections() }))
    await get(port, '/a2a/direct'); await get((other.address() as AddressInfo).port, '/a2a/direct')
    expect(seen).toEqual([true, false])
  })

  it('a face that throws, before or in the middle of its answer, ends that request alone', async () => {
    const port = await free(), d = door(port)
    d.serve('/a2a/direct', () => { throw new Error('at once') })
    d.serve('/a2a/log', async (_req, res) => { res.writeHead(200, { 'Content-Length': 9 }); res.write('half'); await new Promise(resolve => setTimeout(resolve, 5)); throw new Error('halfway') })
    d.serve('/a2a/query', says('fine'))
    await d.open()
    expect(await get(port, '/a2a/direct')).toBe('400 ')
    await expect(get(port, '/a2a/log')).rejects.toThrow()
    expect(await get(port, '/a2a/query')).toBe('200 fine')
    expect(d.lines.slice(1)).toEqual(['a2a: a request at the own port failed: Error: at once', 'a2a: a request at the own port failed: Error: halfway'])
  })

  it('waits while something else has the port, says so once, and opens by itself; closed, it tries no more', async () => {
    const port = await free(), taken = createServer((_req, res) => { res.end('the login') })
    await new Promise<void>(resolve => taken.listen(port, '127.0.0.1', resolve))
    const d = door(port)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    d.serve('/a2a/direct', says('here'))
    const close = d.it.open(); closing.push(close)
    const tries = async (): Promise<void> => { await vi.advanceTimersByTimeAsync(PEER_DOOR_RETRY_MS); await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve)) }
    await vi.waitFor(() => { expect(d.it.report()).toEqual({ port, host: '127.0.0.1', open: false, why: 'EADDRINUSE' }) })
    await tries(); await tries()
    expect(d.lines).toEqual([`a2a: the own port 127.0.0.1:${String(port)} could not be opened (EADDRINUSE); trying again every 5 s`])
    await new Promise(resolve => { taken.close(resolve); taken.closeAllConnections() })
    await tries()
    vi.useRealTimers()
    await vi.waitFor(() => { expect(d.it.report()).toEqual({ port, host: '127.0.0.1', open: true }) })
    expect(await get(port, '/a2a/direct')).toBe('200 here')
    close()
    expect(d.it.report()).toMatchObject({ open: false })
    await expect(get(port, '/a2a/direct')).rejects.toThrow()
  })

  it('closed, it still answers what is under way; what comes next goes to the port that took its place', async () => {
    const port = await free(), old = door(port), next = door(port)
    let answer: (() => void) | undefined
    old.serve('/a2a/direct', async (_req, res) => { if (answer === undefined) await new Promise<void>(resolve => { answer = resolve }); res.end('under way') })
    next.serve('/a2a/direct', says('next'))
    const close = await old.open(), first = get(port, '/a2a/direct')
    await vi.waitFor(() => { expect(answer).toBeDefined() })
    close()
    await next.open()
    answer!()
    expect(await first).toBe('200 under way')
    // The client keeps its connections for later requests, as another host does: none of them leads to the port that is gone.
    await new Promise(resolve => setTimeout(resolve, 50))
    for (let i = 0; i < 4; i++) expect(await get(port, '/a2a/direct')).toBe('200 next')
  })

  it('closed while it waits, it stays closed', async () => {
    const port = await free(), taken = createServer()
    await new Promise<void>(resolve => taken.listen(port, '127.0.0.1', resolve))
    const d = door(port)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const close = d.it.open()
    await vi.waitFor(() => { expect(d.it.report()!.why).toBe('EADDRINUSE') })
    close()
    await new Promise(resolve => taken.close(resolve))
    await vi.advanceTimersByTimeAsync(3 * PEER_DOOR_RETRY_MS)
    vi.useRealTimers()
    await new Promise(resolve => setTimeout(resolve, 30))
    await expect(get(port, '/')).rejects.toThrow()
  })

  it('without a port nothing is different', () => {
    const d = door(0)
    expect(d.beside).toBe(d.server)
    expect([d.it.report(), d.it.url('192.0.2.7')]).toEqual([undefined, undefined])
    d.it.open()()
    expect(d.lines).toEqual([])
  })

  it('is given to other hosts by the address they can reach', () => {
    const url = (host: string, lan: string): string | undefined => new PeerDoor(7000, host, { info: () => {}, warn: () => {} }).url(lan)
    expect([url('0.0.0.0', '192.0.2.7'), url('::', '192.0.2.7'), url('0.0.0.0', ''), url('192.0.2.9', '192.0.2.7'), url('2001:db8::1', ''), url('a.example', '192.0.2.7')])
      .toEqual(['http://192.0.2.7:7000', 'http://192.0.2.7:7000', 'http://127.0.0.1:7000', 'http://192.0.2.9:7000', 'http://[2001:db8::1]:7000', 'http://a.example:7000'])
  })
})
