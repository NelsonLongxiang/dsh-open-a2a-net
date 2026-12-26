// @vitest-environment node
/**
 * Somebody switches on a login in front of one host's DSH (a PIN proxy). It is for people, and turns the other hosts and the
 * command-line clients of other machines away as well: the links stand and nothing goes through any more, in either
 * direction. With `peerPort` they come in at a port of A2A's own, and the pages and the control addresses stay behind the
 * login.
 */
import { spawn } from 'node:child_process'
import { createPrivateKey, generateKeyPairSync } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { bootNode, bootWithRetry, MockGuiConnection, mockGuiLogin, postJson, reservePorts, runContext, signedCliDepositAction, tmpHome, type MeshNode } from './harness.ts'
import { signCard } from '../../src/card.ts'
import { issueOwnerDelegate, revokeOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import type { OwnerAction } from '../../src/superagent/host/owner-delegate-scope.ts'
import { mkdtempSync } from '../temp-dirs.ts'

beforeEach(() => { vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') }) })
const open: Array<() => Promise<unknown>> = []
afterEach(async () => { vi.unstubAllGlobals(); for (const close of open.splice(0).reverse()) await close() })

const A_ID = 'session-aaaaaaaa11112222'
const B_ID = 'session-bbbbbbbb33334444'
const TO_A = 'dsh/aaaaaaaa'
const TO_B = 'dsh/bbbbbbbb'

/** The login: with it on, whoever brings no cookie gets 401 on every address; what it lets in goes on to the host on loopback. With `moved` it leads on to that origin instead. */
interface Pin { on: boolean; moved?: string }
async function login(at: number, host: number): Promise<Pin> {
  const pin: Pin = { on: false }
  const server: Server = createServer((req, res) => {
    if (pin.moved !== undefined) { res.writeHead(308, { Location: `${pin.moved}${String(req.url)}` }); res.end(); return }
    if (pin.on && req.headers.cookie !== 'pin=ok') { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end('{"error":"unauthorized"}'); return }
    const up = request({ host: '127.0.0.1', port: host, method: req.method, path: req.url, headers: { ...req.headers, host: `127.0.0.1:${String(host)}` } }, answer => { res.writeHead(answer.statusCode ?? 502, answer.headers); answer.pipe(res) })
    up.on('error', () => { res.writeHead(502); res.end() })
    req.pipe(up)
  })
  await new Promise<void>((resolve, reject) => { server.on('error', reject); server.listen(at, '127.0.0.1', resolve) })
  open.push(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  return pin
}

const state = async (n: MeshNode): Promise<Record<string, any>> => await (await fetch(`${n.baseUrl}/__dsh_a2a/state`)).json() as Record<string, any>
const findings = async (n: MeshNode): Promise<string[]> => ((await (await fetch(`${n.baseUrl}/__dsh_a2a/net-doctor`)).json()) as any).findings.map((row: any) => row.code)
const route = async (n: MeshNode, team: string, message: string): Promise<Record<string, any>> =>
  await n.ctx.tools.get('a2a_route')!.execute({ team, message, async: true }, runContext(n.agents.agent as Agent)) as Record<string, any>
const settled = async (n: MeshNode, id: string): Promise<Record<string, any> | undefined> => ((await state(n)).archived ?? []).find((row: any) => row.taskId === id)
/** Longer than the hosts keep a card here. */
const cardsOld = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 150))

/** The command-line client as a program of its own. */
const run = (args: string[], env: Record<string, string>): Promise<{ code: number; out: string }> => new Promise(resolve => {
  const child = spawn(process.execPath, [join(process.cwd(), 'cli', 'a2a.mjs'), ...args], { env: { PATH: process.env.PATH ?? '', A2A_RETRY_BASE_MS: '10', A2A_HARNESS: 'script', ...env } })
  let out = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { out += String(chunk) })
  child.on('close', code => { resolve({ code: code ?? -1, out }) })
})

interface Pair { readonly A: MeshNode; readonly B: MeshNode; readonly pin: Pin; /** Where people sign in at B. */ readonly people: string; /** The address B gives to other hosts. */ readonly given: string }
/** Two hosts whose sessions share a canvas; B's DSH is on loopback, behind the login. With `own` A2A has the address B gives, and the login another port. */
async function pair(own: boolean): Promise<Pair> {
  const { A, B, given, other, host } = await bootWithRetry(async () => {
    const [pA, host, given, other] = await reservePorts(4) as [number, number, number, number]
    const url = (port: number): string => `http://127.0.0.1:${String(port)}`
    const base = { team: 'dsh', sessionNodes: true, teamScope: true, cardCacheTtlMs: 80, cardCacheNegativeTtlMs: 80, remoteRowsTtlMs: 80 }
    const A = await bootNode({ ...base, name: 'A', session: 'hostA', agentId: A_ID, port: pA, peers: [url(given)], home: tmpHome() })
    try {
      const B = await bootNode({ ...base, name: 'B', session: 'hostB', agentId: B_ID, port: host, peers: [url(pA)], originClaimUrl: url(given), ...(own ? { peerPort: given, peerHost: '127.0.0.1' } : {}), home: tmpHome() })
      return { A, B, given, other, host }
    } catch (error) { await A.dispose(); throw error }
  })
  open.push(() => A.dispose(), () => B.dispose())
  const pin = await login(own ? other : given, host)
  for (const [n, id] of [[A, A_ID], [B, B_ID]] as const) expect((await postJson(n.baseUrl, '/__dsh_a2a/join', { id })).status).toBe(200)
  for (const [n, id, far, peer] of [[A, A_ID, TO_B, given], [B, B_ID, TO_A, Number(new URL(A.baseUrl).port)]] as const) {
    for (const step of [{ action: 'create' }, { action: 'add-member', id }, { action: 'add-member', id: far, peer: `http://127.0.0.1:${String(peer)}` }]) {
      expect(await (await postJson(n.baseUrl, '/__dsh_a2a/canvas', { ...step, name: 'ops' })).json(), JSON.stringify(step)).toMatchObject({ ok: true })
    }
  }
  await cardsOld()
  return { A, B, pin, people: `http://127.0.0.1:${String(own ? other : given)}`, given: `http://127.0.0.1:${String(given)}` }
}

/** Work and its receipt, from the one host to the other. */
async function works(from: MeshNode, to: MeshNode, team: string, words: string): Promise<void> {
  const job = await route(from, team, words)
  expect(job.ok, JSON.stringify(job)).toBe(true)
  expect(JSON.stringify(to.steered)).toContain(words)
  await vi.waitFor(async () => {
    expect(await settled(from, job.task_id)).toMatchObject({ direction: 'outbound', endedBy: 'receipt' })
    expect(await settled(to, job.task_id)).toMatchObject({ direction: 'inbound', endedBy: 'receipt' })
  }, { timeout: 8_000 })
}

describe('a login in front of one host', () => {
  it('cuts its links in both directions, and both hosts say so', async () => {
    const { A, B, pin, given } = await pair(false)
    await works(A, B, TO_B, 'before, to B')
    await works(B, A, TO_A, 'before, to A')
    expect(await findings(B)).not.toContain('own-address-shut')

    pin.on = true
    await cardsOld()
    const to = await route(A, TO_B, 'can you hear me')
    expect(to.ok, JSON.stringify(to)).not.toBe(true)
    expect(to.error).toContain(`a login turns this host away at ${given}`)
    expect((await state(A)).peers[0]).toMatchObject({ lastContactOk: false, lastContactShut: { status: 401 } })
    // From B it is no better: A cannot read the card, so it cannot check what B signs.
    expect(await findings(B)).toContain('own-address-shut')
    const from = await route(B, TO_A, 'and you me')
    expect(from.ok, JSON.stringify(from)).not.toBe(true)
    expect(from.error).toContain('this host is cut off')
    expect(JSON.stringify((await state(A)).claimRejectsRecent)).toContain('no-card')
    expect(JSON.stringify([A.steered, B.steered])).not.toMatch(/can you hear me|and you me/)
    expect((await state(B)).host).toMatchObject({ addressShut: { url: given, status: 401 } })
    // Read again and again, it is one line in the log.
    expect(await findings(B)).toContain('own-address-shut')
    expect(readFileSync(join(B.home, 'a2a', 'plugin.log'), 'utf8').split('\n').filter(line => line.includes('other hosts are turned away at'))).toEqual([expect.stringContaining(`at ${given}, the address this host gives them (HTTP 401, as a login in front of DSH answers)`)])

    pin.on = false
    await cardsOld()
    await works(B, A, TO_A, 'after, to A')
    await works(A, B, TO_B, 'after, to B')
    expect(await findings(B)).not.toContain('own-address-shut')
    expect((await state(A)).peers[0]).not.toHaveProperty('lastContactShut')
  }, 60_000)

  it('an address that leads on to another is no login: both hosts say where to, and what to write there', async () => {
    const { A, B, pin, given } = await pair(false)
    pin.moved = 'https://b.example'
    await cardsOld()
    const to = await route(A, TO_B, 'can you hear me')
    expect(to.ok, JSON.stringify(to)).not.toBe(true)
    expect(to.error).toContain(`${given} leads on to https://b.example; tell the human (that address belongs in this host's peers in its place)`)
    expect(to.error).not.toContain('login')
    expect((await state(A)).peers[0]).toMatchObject({ lastContactOk: false, lastContactShut: { status: 308, moved: 'https://b.example' } })
    const { peerCheck } = await (await fetch(`${A.baseUrl}/__dsh_a2a/net-doctor?peer=${encodeURIComponent(given)}`)).json() as { peerCheck: Record<string, unknown> }
    expect(peerCheck).toMatchObject({ status: 'refused', httpStatus: 308, note: "This address leads on to https://b.example. Put that one in this host's peers in its place." })

    expect(await findings(B)).toContain('own-address-shut')
    const from = await route(B, TO_A, 'and you me')
    expect(from.error).toContain(`this host is cut off: the address it gives the other hosts, ${given}, leads on to https://b.example, so they cannot check what it signs`)
    expect((await state(B)).host).toMatchObject({ addressShut: { url: given, status: 308, moved: 'https://b.example' } })
    expect(readFileSync(join(B.home, 'a2a', 'plugin.log'), 'utf8')).toContain('(HTTP 308, leading on to https://b.example); a2a-net doctor says what to do')
  }, 40_000)

  it('a login switched on while nobody looks is seen within the minute', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const { B, pin, given } = await pair(false)
      pin.on = true
      const shut = async (): Promise<unknown> => (await state(B)).host.addressShut
      await vi.advanceTimersByTimeAsync(59_000)
      expect(await shut()).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1_000)
      await vi.waitFor(async () => { expect(await shut()).toEqual({ url: given, status: 401 }) })
      pin.on = false
      await vi.advanceTimersByTimeAsync(60_000)
      await vi.waitFor(async () => { expect(await shut()).toBeUndefined() })
    } finally { vi.useRealTimers() }
  }, 40_000)

  it('leaves them alone when A2A has a port of its own, and keeps everything else', async () => {
    const { A, B, pin, people, given } = await pair(true)
    pin.on = true
    await cardsOld()
    await works(A, B, TO_B, 'work for B')
    await works(B, A, TO_A, 'work for A')
    expect((await state(A)).peers[0]).toMatchObject({ lastContactOk: true })
    expect((await state(B)).host).toMatchObject({ peerPort: { open: true, host: '127.0.0.1' } })
    expect((await state(B)).host).not.toHaveProperty('addressShut')
    expect(await findings(B)).toEqual([])
    // What people use is not served there, nor what drives this host, whoever asks and from wherever.
    for (const path of ['/', '/__dsh_a2a_nexus/', '/__dsh_a2a/state', '/__dsh_a2a/net-doctor', '/__dsh_a2a/dispatch', '/__dsh_a2a/canvas', '/__dsh_a2a/nodes', '/__dsh_a2a/owner-delegates', '/__dsh_a2a/cli-deposit/x']) {
      expect((await fetch(given + path)).status, path).toBe(404)
      expect((await fetch(given + path, { method: 'POST', body: '{}' })).status, path).toBe(404)
      expect((await fetch(people + path)).status, path).toBe(401)
    }
    expect(await (await fetch(`${given}/`, { headers: { accept: 'text/html' } })).text()).toContain('DSH 和它的页面在本机的另一个端口')
    expect((await fetch(`${people}/__dsh_a2a/state`, { headers: { cookie: 'pin=ok' } })).status).toBe(200)
  }, 60_000)

  it('the link check says it is a login that answers, not the other host', async () => {
    const { A, pin, given } = await pair(false)
    pin.on = true
    const { peerCheck } = await (await fetch(`${A.baseUrl}/__dsh_a2a/net-doctor?peer=${encodeURIComponent(given)}`)).json() as { peerCheck: Record<string, unknown> }
    expect(peerCheck).toMatchObject({ status: 'refused', httpStatus: 401, note: expect.stringMatching(/a login in front of its DSH, turns this host away.*peerPort/) })
  }, 40_000)
})

describe('the own port of one host', () => {
  const boot = async (more: Record<string, unknown>): Promise<{ n: MeshNode; own: number }> => {
    const made = await bootWithRetry(async () => {
      const [port, own] = await reservePorts(2) as [number, number]
      return { n: await bootNode({ name: 'A', session: 'hostA', team: 'dsh', agentId: A_ID, port, peers: [], home: tmpHome(), sessionNodes: true, teamScope: true, peerPort: own, peerHost: '127.0.0.1', ...more } as never), own }
    })
    open.push(() => made.n.dispose())
    return made
  }
  const card = async (port: number): Promise<number> => await fetch(`http://127.0.0.1:${String(port)}/.well-known/agent-card.json`).then(r => r.status, () => 0)

  // Whoever adds an address under /a2a/ opens it to every network this port is on: it checks its caller itself, and is named here.
  it('serves these addresses and no other', async () => {
    const { n, own } = await boot({ superagent: true })
    const web = n.ctx.get('webServer') as unknown as { exact: Map<string, unknown>; prefixes: Map<string, unknown> }
    const served: string[] = [], not: string[] = []
    for (const path of [...web.exact.keys(), ...web.prefixes.keys()]) {
      const answer = await fetch(`http://127.0.0.1:${String(own)}${path}`, { redirect: 'manual' });
      (answer.status === 404 && (await answer.text()).includes('"peer-port"') ? not : served).push(path)
    }
    expect(served.sort()).toEqual(['/.well-known/agent-card.json', '/__dsh_a2a/cli-deposit', '/__dsh_a2a/cli-receipt-read', '/__dsh_a2a/owner-delegates/pair', '/a2a/blob', '/a2a/blob-grants', '/a2a/blob-stage', '/a2a/canvas-changed', '/a2a/canvas-op', '/a2a/cli', '/a2a/direct', '/a2a/link-check', '/a2a/log', '/a2a/pair/propose', '/a2a/query', '/a2a/relay', '/a2a/relay-result', '/a2a/superagent-member', '/a2a/superagent-team'])
    expect(not.filter(path => path.startsWith('/a2a/'))).toEqual([])
    expect(not).toEqual(expect.arrayContaining(['/__dsh_a2a/state', '/__dsh_a2a/user/session/prompt', '/__dsh_a2a/superagent/builder', '/__dsh_a2a_nexus']))
    // Something that looks like the owner's delegate opens none of them (the node identities ask for the control key itself),
    // and the pages are not there for anybody.
    for (const path of not) for (const method of ['GET', 'POST']) {
      const answer = await fetch(`http://127.0.0.1:${String(own)}${path}`, { method, headers: { 'x-dsh-owner-delegate': 'dshod_made-up' }, ...(method === 'POST' ? { body: '{}' } : {}), redirect: 'manual' })
      expect(`${String(answer.status)} ${String((await answer.json() as any).code)}`, `${method} ${path}`).toBe(!path.startsWith('/__dsh_a2a/') ? '404 peer-port' : `${method} ${path}` === 'POST /__dsh_a2a/nodes' ? '403 api-key-required' : '403 owner-delegate')
    }
  }, 40_000)

  const io = { read: (path: string) => { try { return readFileSync(path, 'utf8') } catch { return undefined } }, write: (path: string, text: string) => { writeFileSync(path, text) }, now: () => new Date() }
  const store = (n: MeshNode): string => join(n.home, 'a2a', 'owner-delegates.json')
  let made = 0
  const delegate = (n: MeshNode, scope?: readonly OwnerAction[]): { id: string; token: string } => { const id = `d${String(++made)}`; return { id, token: issueOwnerDelegate(store(n), id, 1, { ...io, random: () => ({ id, token: `dshod_fixture-of-this-spec-${id}` }) }, scope).token } }
  /** Ask a control address at the own port. */
  const ask = async (own: number, path: string, headers: Record<string, string>, body?: unknown): Promise<{ status: number; body: any }> => {
    const answer = await fetch(`http://127.0.0.1:${String(own)}/__dsh_a2a/${path}`, { headers, ...(body !== undefined ? { method: 'POST', body: JSON.stringify(body) } : {}) })
    return { status: answer.status, body: await answer.json() }
  }

  it('takes control requests for the owner\'s delegate they bring, for nothing else, and keeps what was done with it', async () => {
    // No superagent here: a terminal is paired on every host.
    const { n, own } = await boot({ superagent: false }), HOME = mkdtempSync(join(tmpdir(), 'a2a-door-'))
    const cli = (...args: string[]): ReturnType<typeof run> => run(args, { HOME, A2A_CLI_HOME: HOME, A2A_HOME: `http://127.0.0.1:${String(own)}` })
    await n.ctx.plugin(MockGuiConnection)
    // This machine and a browser that is signed in are let in at the host's own address.
    expect((await fetch(`${n.baseUrl}/__dsh_a2a/state`, { headers: { ...mockGuiLogin(), 'x-forwarded-for': '192.0.2.1' } })).status).toBe(200)
    for (const headers of [{}, mockGuiLogin()]) expect(await ask(own, 'state', headers)).toMatchObject({ status: 404, body: { code: 'peer-port' } })

    // The client gets its delegate there, once the owner has allowed it, and works with it there.
    const pairing = cli('user', 'pair', '--name', 'desk', '--poll-ms', '200')
    const owner = { headers: { ...mockGuiLogin(), 'Content-Type': 'application/json' } }
    const { pairings } = await vi.waitFor(async () => { const seen = await (await fetch(`${n.baseUrl}/__dsh_a2a/owner-delegates`, owner)).json() as any; expect(seen.pairings).toHaveLength(1); return seen }, { timeout: 10_000 })
    expect((await fetch(`${n.baseUrl}/__dsh_a2a/owner-delegates`, { ...owner, method: 'POST', body: JSON.stringify({ action: 'pair-approve', id: pairings[0].id }) })).status).toBe(200)
    expect(await pairing).toMatchObject({ code: 0, out: expect.stringContaining('paired with') })
    expect(await cli('user', 'api', 'POST', '/__dsh_a2a/join', '--data', JSON.stringify({ id: A_ID }))).toMatchObject({ code: 0 })
    expect(await cli('user', 'sessions')).toMatchObject({ code: 0, out: expect.stringContaining(A_ID) })
    expect(await cli('user', 'api', 'GET', '/__dsh_a2a/state', '--json')).toMatchObject({ code: 0, out: expect.stringContaining(A_ID) })
    expect(await cli('user', 'session', 'prompt', A_ID, '--steer', '--', 'from the desk')).toMatchObject({ code: 0 })
    expect(JSON.stringify(n.steered)).toContain('from the desk')
    expect(await cli('user', 'api', 'POST', '/__dsh_a2a/canvas', '--data', '{"action":"create","name":"made-there"}')).toMatchObject({ code: 0 })
    expect(JSON.stringify((await state(n)).canvas)).toContain('made-there')
    expect(await cli('user', 'api', 'POST', '/__dsh_a2a/nodes', '--data', '{"action":"create","name":"made-there"}')).toMatchObject({ code: 1, out: expect.stringContaining('apiKey') })
    expect((await cli('user', 'api', 'POST', '/__dsh_a2a/join', '--data', '{"id":"session-nobody"}')).out).toContain('no session with that id')
    // So do its other commands, the first publishing of an identity too.
    expect((await cli('init', 'ops-cli', '--uuid', 'a1b2c3d4e5f60718')).code).toBe(0)
    expect(await cli('publish')).toMatchObject({ code: 0 })
    for (const [words, answer] of [[['teams'], 'made-there'], [['tasks'], 'pending (0):'], [['status'], /deposit +ONLINE/], [['doctor'], 'effective network configuration']] as Array<[string[], string | RegExp]>)
      expect(await cli(...words), words[0]).toMatchObject({ code: 0, out: typeof answer === 'string' ? expect.stringContaining(answer) : expect.stringMatching(answer) })
    // Of the identities kept here a login in the browser learns nothing at this port, a delegate all.
    expect((await ask(own, 'cli-deposit', mockGuiLogin(), { action: 'list' })).body).toEqual({ ok: true, deposits: [] })
    expect((await ask(own, 'cli-deposit', { 'x-dsh-owner-delegate': delegate(n).token }, { action: 'list' })).body.deposits).toHaveLength(1)

    // Revoked, by itself here, it opens nothing more, and the client says so.
    const { delegates } = JSON.parse(readFileSync(store(n), 'utf8')) as { delegates: Array<{ id: string }> }
    expect(await cli('user', 'revoke', delegates[0]!.id)).toMatchObject({ code: 0 })
    expect(await cli('tasks')).toMatchObject({ code: 1, out: expect.stringMatching(/revoked[^]*next: [^]*a2a-net user pair/) })
    // One line for each thing done, whether the face itself asks for the owner's proof or not; none for what was refused or for a look at the state.
    const lines = readFileSync(join(n.home, 'a2a', 'owner-delegates-audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, string>)
    expect(lines.filter(line => line.name === 'desk' && line.method !== 'GET').map(line => line.path)).toEqual(['join', 'user/session/prompt', 'canvas', 'cli-deposit', 'owner-delegates'].map(path => `/__dsh_a2a/${path}`))
    expect(lines.filter(line => line.path === '/__dsh_a2a/state')).toEqual([])

    const { id, token } = delegate(n), headers = { 'x-dsh-owner-delegate': token }
    expect((await ask(own, 'state', headers)).status).toBe(200)
    revokeOwnerDelegate(store(n), id, io)
    expect(await ask(own, 'state', headers)).toEqual({ status: 403, body: { ok: false, status: 403, code: 'owner-delegate', error: '属主代理凭证无效（revoked），未执行操作。', next: expect.stringContaining('a2a-net user pair') } })
    expect((await ask(own, 'state', { ...headers, ...mockGuiLogin() })).status).toBe(403)
  }, 60_000)

  it('restarts this host when that is asked for there', async () => {
    const { n, own } = await boot({ superagent: false }), asked: string[] = []
    const web = n.ctx.get('webServer') as unknown as { register(route: object): unknown }
    web.register({ kind: 'exact', path: '/dsh-simple-restart/api/restart', auth: 'anonymous', handler: (req: IncomingMessage, res: ServerResponse) => { asked.push(`${String(req.method)} ${String(req.headers.host)}`); res.writeHead(202, { 'Content-Type': 'application/json' }); res.end('{"restarting":true}') } })
    expect(await ask(own, 'node-ops', { 'x-dsh-owner-delegate': delegate(n).token }, { action: 'restart' })).toEqual({ status: 200, body: { ok: true, status: 202, restarting: true } })
    expect(asked).toEqual([`POST ${new URL(n.baseUrl).host}`])
  }, 40_000)

  it('keeps a line of whatever a delegate changed, by any method, and none of a look or of what was refused', async () => {
    const { n, own } = await boot({ superagent: false }), headers = { 'x-dsh-owner-delegate': delegate(n).token }
    const send = async (method: string, path: string, body?: unknown): Promise<string> => { const answer = await fetch(`http://127.0.0.1:${String(own)}/__dsh_a2a/${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }); return `${String(answer.status)} ${String((JSON.parse(await answer.text() || '{}') as any).ok)}` }
    for (const [method, path, body] of [['PUT', 'join', { id: A_ID }], ['PUT', 'canvas', { action: 'create', name: 'by-put' }], ['DELETE', 'canvas', { action: 'remove', name: 'by-put' }], ['POST', 'canvas', { action: 'create', name: 'by-post' }], ['PATCH', 'leave', { id: A_ID }]] as Array<[string, string, unknown]>) expect(await send(method, path, body), `${method} ${path}`).toMatch(/^200 (true|undefined)$/)
    // Refused with a 200, with another answer, and only looked at.
    expect(await send('POST', 'canvas', { action: 'create', name: '' })).toBe('200 false')
    expect(await send('PUT', 'canvas', { action: 'add-member', name: 'nowhere', id: 'session-nobody' })).toBe('200 false')
    expect(await send('POST', 'cli-deposit', { action: 'publish', card: 'no card' })).toBe('200 false')
    expect(await send('POST', 'node-ops', { action: 'nothing' })).toBe('400 false')
    for (const method of ['GET', 'HEAD']) expect(await send(method, 'state'), method).toMatch(/^200 /)
    const lines = readFileSync(join(n.home, 'a2a', 'owner-delegates-audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, string>)
    expect(lines.filter(line => line.path !== '/__dsh_a2a/node-ops').map(line => `${line.method!} ${line.path!}`)).toEqual(['PUT join', 'PUT canvas', 'DELETE canvas', 'POST canvas', 'PATCH leave'].map(line => line.replace(' ', ' /__dsh_a2a/')))
  }, 40_000)

  it('takes no browser login for the owner, whatever comes with it', async () => {
    const issue = { action: 'issue', name: 'one more', days: 1 }, refused = { status: 403, body: { ok: false, code: 'owner-proof', error: '这个端口不认浏览器登录，未执行操作；这件事请属主在本机 DSH 的页面里做。' } }
    const { n, own } = await boot({ superagent: false })
    await n.ctx.plugin(MockGuiConnection)
    const both = { 'x-dsh-owner-delegate': delegate(n).token, ...mockGuiLogin() }, before = readFileSync(store(n), 'utf8')
    expect(await ask(own, 'owner-delegates', both, issue)).toMatchObject(refused)
    expect(await ask(own, 'pair', both)).toMatchObject({ status: 403 })
    expect(readFileSync(store(n), 'utf8')).toBe(before)
    expect(readFileSync(join(n.home, 'a2a', 'owner-refusals-audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, string>).filter(line => line.path === '/__dsh_a2a/owner-delegates')).toEqual([expect.objectContaining({ status: 403, code: 'owner-proof', reason: 'peer-port' })])
    // The same request at the host's own address, behind the login, is the owner's.
    expect(await (await fetch(`${n.baseUrl}/__dsh_a2a/owner-delegates`, { method: 'POST', headers: { ...both, 'Content-Type': 'application/json' }, body: JSON.stringify(issue) })).json()).toMatchObject({ ok: true })

    const keyed = await boot({ superagent: false, apiKey: 'fixture-control-key' })
    await keyed.n.ctx.plugin(MockGuiConnection)
    const key = { 'x-api-key': 'fixture-control-key', ...mockGuiLogin() }
    expect(await ask(keyed.own, 'owner-delegates', key, issue)).toMatchObject(refused)
    expect(await ask(keyed.own, 'pair', key)).toMatchObject(refused)
    expect((await fetch(`${keyed.n.baseUrl}/__dsh_a2a/pair`, { headers: key })).status).toBe(200)
  }, 40_000)

  it('a delegate with a scope opens there what the scope names', async () => {
    const { n, own } = await boot({ superagent: true }), headers = { 'x-dsh-owner-delegate': delegate(n, ['session.list']).token }
    expect(await ask(own, 'user/sessions', headers)).toMatchObject({ status: 200, body: { ok: true } })
    for (const [path, body] of [['state'], ['net-doctor'], ['owner-settings'], ['canvas', { action: 'create', name: 'made-there' }], ['dispatch', { team: TO_A, text: 'work' }], ['user/session/prompt', { id: A_ID, mode: 'steer', text: 'words' }]] as Array<[string, unknown?]>)
      expect(await ask(own, path, headers, body), path).toEqual({ status: 403, body: { ok: false, status: 403, code: 'owner-delegate-scope', error: '此操作不在属主委托的动作范围内。', next: expect.stringContaining('delegate whose scope covers') } })
    expect(JSON.stringify([(await state(n)).canvas, n.steered])).not.toMatch(/made-there|words|work/)
    // One that watches the host reads its state there and changes nothing.
    const watcher = { 'x-dsh-owner-delegate': delegate(n, ['state.read']).token }
    for (const path of ['state', 'net-doctor', 'node-ops']) expect((await ask(own, path, watcher)).status, path).toBe(200)
    expect(await ask(own, 'canvas', watcher, { action: 'create', name: 'made-there' })).toMatchObject({ status: 403, body: { code: 'owner-delegate-scope' } })
    const HOME = mkdtempSync(join(tmpdir(), 'a2a-door-')), at = `http://127.0.0.1:${String(own)}`
    writeFileSync(join(HOME, 'owner-delegates.json'), JSON.stringify({ homes: { [at]: { token: watcher['x-dsh-owner-delegate'], id: 'd', name: 'watcher' } } }))
    for (const words of [['init', 'watcher'], ['teams'], ['tasks'], ['status'], ['doctor'], ['user', 'node', 'status']]) expect(await run(words, { HOME, A2A_CLI_HOME: HOME, A2A_HOME: at }), words.join(' ')).toMatchObject({ code: 0 })
    // Nor does it speak for the command-line clients kept here.
    expect((await ask(own, 'cli-deposit', headers, { action: 'list' })).body).toEqual({ ok: true, deposits: [] })
  }, 40_000)

  it('on a host with a control key the key opens them, and a delegate without a scope needs it as well', async () => {
    const { n, own } = await boot({ superagent: true, apiKey: 'fixture-control-key' }), key = { 'x-api-key': 'fixture-control-key' }, whole = { 'x-dsh-owner-delegate': delegate(n).token }
    expect((await ask(own, 'state', key)).status).toBe(200)
    expect((await ask(own, 'state?api_key=fixture-control-key', {})).status).toBe(200)
    expect(await ask(own, 'state', { 'x-api-key': 'fixture' })).toMatchObject({ status: 404, body: { code: 'peer-port' } })
    expect(await ask(own, 'state', whole)).toMatchObject({ status: 401, body: { code: 'unauthorized' } })
    expect((await ask(own, 'state', { ...whole, ...key })).status).toBe(200)
    expect(await ask(own, 'state', { 'x-dsh-owner-delegate': 'dshod_made-up', ...key })).toMatchObject({ status: 403, body: { code: 'owner-delegate' } })
    expect(await ask(own, 'user/sessions', { 'x-dsh-owner-delegate': delegate(n, ['session.list']).token })).toMatchObject({ status: 200, body: { ok: true } })
    expect((await fetch(`http://127.0.0.1:${String(own)}/__dsh_a2a_nexus/`, { headers: key })).status).toBe(404)
  }, 40_000)

  it('is the address it gives to other hosts when no other is set; with no card to give, nothing is found wrong', async () => {
    const { n, own } = await boot({ peerHost: '0.0.0.0' })
    expect(new URL((await state(n)).ownerHost).port).toBe(String(own))
    expect(await findings(n)).toEqual([])
    const quiet = await boot({ announce: false })
    expect(await findings(quiet.n)).toEqual([])
    expect((await state(quiet.n)).host).not.toHaveProperty('addressShut')
  }, 40_000)

  it('opens anew with the plugin, moves with its setting and closes with it', async () => {
    const { n, own } = await boot({ asPlugin: true })
    await vi.waitFor(async () => { expect(await card(own)).toBe(200) })
    await n.configure({ agentName: 'another name' })
    await vi.waitFor(async () => { expect(await card(own)).toBe(200) }, { timeout: 8_000 })
    const [next] = await reservePorts(1) as [number]
    await n.configure({ peerPort: next })
    await vi.waitFor(async () => { expect(await card(next)).toBe(200) }, { timeout: 8_000 })
    expect(await card(own)).toBe(0)
    await n.configure({ peerPort: 0 })
    await vi.waitFor(async () => { expect(await card(next)).toBe(0) }, { timeout: 8_000 })
    expect((await state(n)).host).not.toHaveProperty('peerPort')
  }, 60_000)
})

describe('a command-line client whose home host has a port of its own for A2A', () => {
  const UUID = 'a1b2c3d4e5f60718'
  const HANDLE = `ops-cli/${UUID}`

  it('renews, writes and reads there; its first publishing needs the host itself', async () => {
    const { B, pin, given } = await pair(true)
    pin.on = true
    const HOME = mkdtempSync(join(tmpdir(), 'a2a-door-'))
    const cli = (args: string[], home: string): ReturnType<typeof run> => run(args, { HOME, A2A_CLI_HOME: HOME, A2A_HOME: home })
    expect((await cli(['init', 'ops-cli', '--uuid', UUID], given)).code).toBe(0)

    const first = await cli(['publish'], given)
    expect(first.code, first.out).not.toBe(0)
    expect(first.out).toContain('does not hold this identity yet')
    expect(first.out).toContain('have the owner allow this client (`a2a-net user pair`)')
    expect((await cli(['publish'], B.baseUrl)).code).toBe(0)
    const again = await cli(['publish'], given)
    expect(again.code, again.out).toBe(0)
    const who = await cli(['whoami'], given)
    expect(who.out).toMatch(/deposit +ONLINE/)
    expect(who.out).toContain('UNKNOWN — This port takes other A2A hosts and command-line clients')
    expect((await cli(['inbox', '--wait', '--renew', '--timeout', '1s', '--interval', '300ms'], given)).out).not.toContain('renew')
    expect(JSON.parse((await cli(['whoami', '--standby', HOME, '--json'], given)).out)).toMatchObject({ ok: true, primary: { status: 'online' } })
    expect(await cli(['tasks'], given)).toMatchObject({ code: 1, out: expect.stringMatching(/DSH and its pages are at another port[^]*next: have the owner allow this client/) })

    // On the canvas, as a client is that writes to the sessions there.
    expect(await (await postJson(B.baseUrl, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: HANDLE })).json()).toMatchObject({ ok: true })
    const sent = await cli(['route', TO_B, 'from another machine', '--task', 'direct-door00000001'], given)
    expect(sent.code, sent.out).toBe(0)
    expect(JSON.stringify(B.steered)).toContain('from another machine')
    await vi.waitFor(async () => {
      const inbox = await cli(['inbox', '--json'], given)
      expect(inbox.code, inbox.out).toBe(0)
      expect(inbox.out).toContain('direct-door00000001')
    }, { timeout: 10_000, interval: 300 })

    // A file for it: its line names the host by the address the host gives, the client knows the port by another.
    writeFileSync(join(HOME, 'list.txt'), 'two orders')
    expect(await B.ctx.tools.get('a2a_file_send')!.execute({ team: HANDLE, note: 'the list', paths: [join(HOME, 'list.txt')] }, runContext(B.agents.agent as Agent))).toMatchObject({ ok: true })
    const line = /\[A2A file\][^\n"\\]*/.exec((await cli(['inbox', '--json'], given)).out)![0]
    const got = await cli(['file', 'fetch', line, '--out', join(HOME, 'in')], given.replace('127.0.0.1', 'localhost'))
    expect(got.code, got.out).toBe(0)
    expect((await cli(['doctor'], given)).out).not.toContain('#838')
  }, 60_000)

  it('an old request of an identity, sent again after it published, does nothing', async () => {
    const { B, given } = await pair(true), key = generateKeyPairSync('ed25519').privateKey
    const card = JSON.stringify(signCard({ name: 'ops-cli', session: 'cli-ops-cli', team: HANDLE, capabilities: { harness: 'script', route: true, async: true }, expiresAt: Date.now() + 2 * 86_400_000 }, key))
    const ask = async (body: unknown, at = given): Promise<any> => await (await fetch(`${at}/__dsh_a2a/cli-deposit`, { method: 'POST', body: JSON.stringify(body) })).json()
    const signed = (action: 'publish' | 'revoke', ts: number): Record<string, unknown> => ({ ...signedCliDepositAction(key, action, HANDLE, { ts }), ...(action === 'publish' ? { card } : {}) })
    const held = async (): Promise<number> => (await ask({ action: 'list' }, B.baseUrl)).deposits.length
    const t = Date.now() - 60_000, first = signed('publish', t), gone = signed('revoke', t + 1_000), invalid = { ok: false, code: 'cli-signature-invalid' }
    expect(await ask(first, B.baseUrl)).toMatchObject({ ok: true })
    expect(await ask(gone)).toMatchObject({ ok: true })
    expect(await held()).toBe(0)
    expect(await ask(signed('publish', t + 2_000), B.baseUrl)).toMatchObject({ ok: true })
    // An older client renews at the host itself without saying when: what was known of the time stays.
    expect(await ask({ action: 'publish', card }, B.baseUrl)).toMatchObject({ ok: true })
    // Both were good in their time, and their five minutes are not over.
    for (const at of [given, B.baseUrl]) expect(await ask(gone, at), at).toMatchObject(invalid)
    expect(await ask(first)).toMatchObject(invalid)
    expect(await held()).toBe(1)
    // The same moment twice is no older; and what is signed later counts.
    expect(await ask(signed('publish', t + 2_000))).toMatchObject({ ok: true })
    expect(await ask(signed('revoke', t + 3_000))).toMatchObject({ ok: true })

    // From a client whose clock was a day ahead: once that is put right, what it signs counts at once.
    expect(await ask(signed('publish', Date.now() + 86_400_000), B.baseUrl)).toMatchObject({ ok: true })
    expect(await ask(signed('publish', Date.now()))).toMatchObject({ ok: true })
    expect(await ask(signed('revoke', Date.now()))).toMatchObject({ ok: true })
    expect(await held()).toBe(0)
  }, 40_000)

  it('takes only what the identity signed: no list, no stranger, no card alone, no mail for another key', async () => {
    const { B, given } = await pair(true)
    const HOME = mkdtempSync(join(tmpdir(), 'a2a-door-'))
    expect((await run(['init', 'ops-cli', '--uuid', UUID], { HOME, A2A_CLI_HOME: HOME, A2A_HOME: B.baseUrl })).code).toBe(0)
    const key = createPrivateKey((JSON.parse(readFileSync(join(HOME, 'cli.json'), 'utf8')) as { privateKeyPem: string }).privateKeyPem)
    const stranger = generateKeyPairSync('ed25519').privateKey
    const card = (days: number, signer = key): string => JSON.stringify(signCard({ name: 'ops-cli', session: 'cli-ops-cli', team: HANDLE, capabilities: { harness: 'script', route: true, async: true }, expiresAt: Date.now() + days * 86_400_000 }, signer))
    const ask = async (body: unknown, at = given): Promise<{ status: number; body: any }> => {
      const answer = await fetch(`${at}/__dsh_a2a/cli-deposit`, { method: 'POST', body: JSON.stringify(body) })
      return { status: answer.status, body: await answer.json() }
    }
    const publish = (signer: typeof key, more: { ts?: number } = {}): Record<string, unknown> => ({ ...signedCliDepositAction(signer, 'publish', HANDLE, more), card: card(2, signer) })
    // Unknown here, it is refused even with its own signature.
    expect((await ask(publish(key))).body).toMatchObject({ ok: false, code: 'cli-first-publish' })
    expect((await ask({ action: 'publish', card: card(2) }, B.baseUrl)).body).toMatchObject({ ok: true })
    // A deposited card is public, and so is a newer one of the same identity at another home of its: neither says who brings it.
    const needsKey = { ok: false, code: 'cli-signature-invalid' }
    expect((await ask({ action: 'publish', card: card(3) })).body).toMatchObject({ ok: false, code: 'cli-signature-required' })
    expect((await ask({ ...publish(stranger), card: card(3) })).body).toMatchObject(needsKey)
    expect((await ask({ ...signedCliDepositAction(key, 'inbox', HANDLE), action: 'publish', card: card(3) })).body).toMatchObject(needsKey)
    expect((await ask(publish(key, { ts: Date.now() - 6 * 60_000 }))).body).toMatchObject(needsKey)
    expect((await ask({ ...publish(key), card: card(3, stranger) })).body).toMatchObject({ ok: false, code: 'cli-publish' })
    expect((await ask(publish(key))).body).toMatchObject({ ok: true, handle: HANDLE })
    for (const body of [{ action: 'list' }, {}, { action: 'anything' }, { action: 'list', handle: 'ops-cli' }]) expect((await ask(body)).body).toEqual({ ok: true, deposits: [] })
    expect((await ask({ action: 'list', handle: HANDLE })).body.deposits).toMatchObject([{ handle: HANDLE }])
    expect((await ask({ action: 'list' }, B.baseUrl)).body.deposits).toHaveLength(1)

    expect((await ask(signedCliDepositAction(key, 'inbox', HANDLE))).body).toMatchObject({ ok: true })
    for (const body of [{ action: 'inbox', handle: HANDLE }, signedCliDepositAction(stranger, 'inbox', HANDLE), signedCliDepositAction(stranger, 'revoke', HANDLE)]) expect((await ask(body)).body.ok).toBe(false)
    expect((await ask({ action: 'list' }, B.baseUrl)).body.deposits).toHaveLength(1)
    const read = await fetch(`${given}/__dsh_a2a/cli-receipt-read`, { method: 'POST', body: JSON.stringify({ handle: HANDLE, from: TO_B, taskId: 't', contextId: 'c', ts: Date.now(), sig: 'x' }) })
    expect({ status: read.status, code: (await read.json() as any).code }).toEqual({ status: 403, code: 'cli-receipt-read-signature' })
  }, 40_000)
})
