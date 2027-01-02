/** Real clients, signatures, canvas, on-disk deposits, HTTP and audit. No host account, model or live shell. */
import { createPrivateKey, generateKeyPairSync, randomUUID } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { createServer, request } from 'node:http'
import { once } from 'node:events'
import { readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { signCard } from '../../src/card.ts'
import { CanvasStore } from '../../src/canvas-store.ts'
import { CliDepositStore } from '../../src/cli-deposit.ts'
import { signOriginClaim, verifyOriginClaim, type CliDepositCard } from '../../src/origin-claim.ts'
import { terminalHandler, terminalRoster } from '../../src/faces/terminal.ts'
import { TerminalService } from '../../src/terminal/service.ts'
import { localPolicy } from '../../src/terminal/settings.ts'

const cli = join(process.cwd(), 'cli', 'a2a.mjs')
const team = 'dsh/canvas/shared'
const run = promisify(execFile)

async function host(idleClock?: () => number, depositClock?: () => number) {
  const root = mkdtempSync(join(tmpdir(), 'terminal-http-'))
  const members = new CanvasStore(join(root, 'teams.json'))
  const deposits = new CliDepositStore(join(root, 'deposits.json'), { now: depositClock })
  const config = join(root, 'shared-terminals.json')
  const cards = new Map<string, CliDepositCard>()
  members.create('shared')
  const send = vi.fn(async (_text: string) => 'stdin_read')
  const service = new TerminalService({
    ...terminalRoster({ members, deposits, canvas: t => t === team ? 'shared' : undefined }),
    ledger: join(root, 'ledger.sqlite'), idleClock, policy: t => localPolicy(config, t),
    open: async () => ({
      send, online: () => true, interrupt: async () => {},
      read: async () => ({ text: 'output-only', totalLines: 1, lineBegin: 0, lineEnd: 1, truncated: false }),
      close: async () => ({ reason: 'closed' }),
    }),
  })
  let base = ''
  const externalFetch = vi.fn(async () => { throw Error('no card fetch allowed') })
  const handler = terminalHandler({
    key: r => r.headers['x-api-key'] === 'test', deposited: url => cards.has(url),
    verifyOriginClaim: (req, { rawBody }) => verifyOriginClaim(req, {
      cliDeposit: url => cards.get(url), rawBody, cardCache: new Map(), now: Date.now(), unboundOpen: false,
      audiences: [base], freshCard: true, loopbackArrival: false, onUnbound: () => {}, fetch: externalFetch,
    }),
  }, service)
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const where = server.address()
  if (!where || typeof where === 'string') throw Error()
  base = 'http://127.0.0.1:' + where.port
  const env = (name: string) => ({
    ...process.env, A2A_CLI_HOME: join(root, name), A2A_KEY: 'test', A2A_HOME: base,
    A2A_CLAIM_AUDIENCE: '', A2A_POCKET_TOKEN: '', A2A_TOKEN: '',
  })
  function add(name: string, handle: string, pem: string, member = true) {
    const callerUrl = base + '/a2a/cli/' + encodeURIComponent(handle)
    const privateKey = createPrivateKey(pem)
    const card = signCard({ name, team: handle, session: name, capabilities: { route: true, async: true }, expiresAt: Date.now() + 5 * 3_600_000 }, privateKey)
    expect(deposits.deposit(JSON.stringify(card)).ok).toBe(true)
    if (member) members.addMember('shared', handle, undefined, { ownerKey: card.publicKey })
    cards.set(callerUrl, { handle, name, card })
    return { caller: name, callerUrl, privateKey, now: Date.now(), unbound: false }
  }
  async function init(name: string, harness: string) {
    await run(process.execPath, [cli, 'init', name, '--harness', harness], { env: env(name) })
    const { handle, privateKeyPem } = JSON.parse(readFileSync(join(root, name, 'cli.json'), 'utf8'))
    add(name, handle, privateKeyPem)
    return handle
  }
  const allow = (...trusted: string[]) => writeFileSync(config, JSON.stringify({ on: true, teams: { [team]: { agent: 'host', root, trusted } } }))
  return {
    base, add, allow, env, init, send, members, deposits,
    async close() {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      await service.dispose()
      expect(externalFetch).not.toHaveBeenCalled()
    },
  }
}

it('a permissive intermediary cannot vouch for an outsider, change the payload or substitute a seat key', async () => {
  const h = await host()
  // The forwarder passes every caller and the exact signed bytes. Only the destination checks the team.
  const relay = createServer((incoming, outgoing) => {
    const forward = request(h.base + '/a2a/terminal', {
      method: 'POST', headers: { ...incoming.headers, host: new URL(h.base).host, connection: 'close' },
    }, reply => { outgoing.writeHead(reply.statusCode!); reply.pipe(outgoing) })
    forward.on('error', () => { outgoing.writeHead(502); outgoing.end() })
    incoming.pipe(forward)
  })
  try {
    relay.listen(0, '127.0.0.1')
    await once(relay, 'listening')
    const via = relay.address()
    if (!via || typeof via === 'string') throw Error()
    const handle = 'actor/aabbccdd11223344'
    const key = generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
    const who = h.add('actor', handle, key, false)
    h.allow(handle)
    const url = h.base + '/a2a/terminal'
    const body = JSON.stringify({ act: 'start', team, folder: '.', requestId: randomUUID() })
    const signed = signOriginClaim({ url, method: 'POST', body }, who)
    expect((await fetch(url, { method: 'POST', body, headers: signed })).status).toBe(403)
    const large = 'x'.repeat(65_537)
    const largeHeaders = { 'X-API-Key': 'test', ...signOriginClaim({ url, method: 'POST', body: large }, who) }
    const oversized = await fetch(url, { method: 'POST', body: large, headers: largeHeaders })
    expect(oversized.status).toBe(413)
    expect(await oversized.json()).toMatchObject({ code: 'too-large' })
    const send = (payload = body, headers = signed) => fetch('http://127.0.0.1:' + via.port + '/forward', { method: 'POST', body: payload, headers: {
      'X-API-Key': 'test', 'X-Forwarded-For': '127.0.0.1', ...headers,
    } })
    expect((await send(body + ' ')).status).toBe(403)
    expect((await send(body, signOriginClaim({ url, method: 'POST' }, who))).status).toBe(403)
    expect((await send(body, signOriginClaim({ url, method: 'POST', body }, { ...who, privateKey: generateKeyPairSync('ed25519').privateKey }))).status).toBe(403)
    expect((await send(body, { ...signed, 'x-dsh-owner-delegate': 'token' })).status).toBe(403)
    const out = await send()
    expect(out.status).toBe(404)
    expect(await out.json()).toMatchObject({ code: 'not-found' })
    h.members.addMember('shared', handle, undefined, { ownerKey: 'different-key' })
    expect((await send()).status).toBe(404)
    h.members.removeMember('shared', handle)
    h.members.addMember('shared', handle)
    expect((await send()).status).toBe(200)
    h.members.removeMember('shared', handle)
    expect((await send()).status).toBe(404)
  } finally {
    relay.closeAllConnections()
    await new Promise<void>(resolve => relay.close(() => resolve()))
    await h.close()
  }
})

it('only the signed writer keeps its hand active, and a returning writer gets the same handoff time as the ledger', async () => {
  let elapsed = 0
  const h = await host(() => elapsed)
  try {
    const client = (name: string, handle: string) => {
      const pem = generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
      const who = h.add(name, handle, pem)
      return async (action: object, status = 200, tamper = false) => {
        const url = h.base + '/a2a/terminal', body = JSON.stringify({ requestId: randomUUID(), ...action })
        const signed = signOriginClaim({ url, method: 'POST', body }, who)
        const res = await fetch(url, { method: 'POST', headers: { 'X-API-Key': 'test', ...signed }, body: tamper ? body + ' ' : body })
        expect(res.status).toBe(status)
        return res.json()
      }
    }
    const a = 'alpha/1111111111111111', b = 'beta/2222222222222222'
    const writer = client('alpha', a), reader = client('beta', b)
    h.allow(a, b)
    const { address } = await writer({ act: 'start', team, folder: '.' })
    const read = { act: 'read', address }, take = { act: 'take', address, epoch: 1 }
    elapsed = 599_000
    await writer(read)
    elapsed = 600_000
    expect(await reader(take, 409)).toMatchObject({ code: 'not-your-turn' })
    elapsed = 1_198_000
    await writer(read, 403, true)
    await reader(read)
    expect(await reader(take, 409)).toMatchObject({ code: 'not-your-turn' })
    elapsed = 1_199_000
    expect(h.deposits.get(a)).toBeDefined()
    const taken = await reader(take)
    expect(taken).toMatchObject({ hand: b, epoch: 2, screen: { text: 'output-only' }, takenAt: expect.any(Number) })
    const old = await writer({ act: 'type', address, epoch: 1, seq: 1, text: 'never' }, 409)
    expect(old).toMatchObject({ code: 'not-your-turn', hand: b, takenAt: taken.takenAt })
    const audit = await writer({ act: 'ledger', address, member: b })
    expect(audit.entries[0]).toMatchObject({ act: 'take', outcome: 'taken', fromHand: a, toHand: b, at: old.takenAt })
    expect(JSON.stringify(audit)).not.toContain('output-only')
    expect(h.send).not.toHaveBeenCalled()
  } finally { await h.close() }
})

it('denies the next signed action as soon as a four-hour deposit expires, even with a valid card', async () => {
  let elapsed = 0
  const now = Date.now(), h = await host(undefined, () => now + elapsed)
  try {
    const handle = 'actor/1111111111111111'
    const who = h.add('actor', handle, generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }).toString())
    h.allow(handle)
    const post = async (action: object) => {
      const url = h.base + '/a2a/terminal', body = JSON.stringify({ requestId: randomUUID(), ...action })
      const headers = { 'X-API-Key': 'test', ...signOriginClaim({ url, method: 'POST', body }, who) }
      return fetch(url, { method: 'POST', body, headers })
    }
    const started = await post({ act: 'start', team, folder: '.' })
    expect(started.status).toBe(200)
    const { address } = await started.json() as { address: string }
    elapsed = 4 * 3_600_000 - 1
    expect((await post({ act: 'read', address })).status).toBe(200)
    elapsed++
    const refused = await post({ act: 'type', address, epoch: 1, seq: 1, text: 'never' })
    expect(refused.status).toBe(404)
    expect(await refused.json()).toMatchObject({ code: 'not-found' })
    expect(h.send).not.toHaveBeenCalled()
  } finally { await h.close() }
})

it('the CLI distinguishes a host without the route from a real membership refusal', async () => {
  const h = await host()
  const off = createServer((req, res) => { req.resume(); res.writeHead(404); res.end() })
  try {
    off.listen(0, '127.0.0.1')
    await once(off, 'listening')
    const where = off.address()
    if (!where || typeof where === 'string') throw Error()
    const handle = await h.init('alice', 'codex')
    h.members.removeMember('shared', handle)
    const call = async (base: string) => {
      const env = { ...h.env('alice'), A2A_HOME: base }
      const result = await run(process.execPath, [cli, 'terminal', 'start', '--team', team, '--folder', '.'], { env })
        .catch((error: { stdout: string }) => error)
      return JSON.parse(result.stdout)
    }
    expect(await call(h.base)).toMatchObject({ code: 'not-found' })
    expect(await call('http://127.0.0.1:' + where.port)).toMatchObject({ code: 'off', next: expect.stringContaining('host') })
  } finally {
    off.closeAllConnections()
    await new Promise<void>(resolve => off.close(() => resolve()))
    await h.close()
  }
})

it('the CLI and stdio MCP hand off one address and sequence, then read the audit only when asked', async () => {
  const h = await host()
  try {
    const a = await h.init('alice', 'claude-code'), b = await h.init('bob', 'codex')
    h.allow(a, b)
    const call = async (...args: string[]) => JSON.parse((await run(process.execPath, [cli, 'terminal', ...args], { env: h.env('alice') })).stdout)
    const { address } = await call('start', '--team', team, '--folder', '.')
    expect(address).toMatch(/^a2a:\/\//)
    const type = ['type', address, '--epoch', '1', '--seq', '1', '--text', 'first-only']
    expect((await call(...type)).ok).toBe(true)
    expect((await call(...type)).ok).toBe(true)
    h.deposits.revoke(a)
    const proc = spawn(process.execPath, [cli, 'terminal', 'mcp'], { env: h.env('bob'), windowsHide: true })
    const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]()
    const done = once(proc, 'exit')
    let id = 0
    const rpc = async (method: string, params: unknown) => {
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n')
      const reply = JSON.parse((await lines.next()).value)
      expect(reply.id).toBe(id)
      return reply
    }
    try {
      await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
      proc.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
      const { tools } = (await rpc('tools/list', {})).result
      expect(tools.map((t: { name: string }) => t.name)).toEqual(['start', 'read', 'type', 'take', 'stop', 'ledger'])
      expect(tools[0].inputSchema.properties.work).toMatchObject({ type: 'string' })
      for (const tool of tools.slice(1)) expect(tool.inputSchema.properties).not.toHaveProperty('work')
      expect(tools.filter((t: any) => t.annotations.readOnlyHint).map((t: any) => t.name)).toEqual(['read', 'ledger'])
      const tool = async (name: string, args = {}) => (await rpc('tools/call', { name, arguments: { address, ...args } })).result.structuredContent
      expect(await tool('read', { act: 'stop' })).toMatchObject({ code: 'bad-request', next: expect.any(String) })
      expect(await tool('stop', { work: 'a'.repeat(32) })).toMatchObject({ code: 'bad-request' })
      expect(await tool('stop', { grant: { ok: true } })).toMatchObject({ code: 'bad-request' })
      expect(await tool('take', { epoch: 1, requestId: 'invalid' })).toMatchObject({ code: 'bad-request', next: expect.any(String) })
      expect(await tool('read')).toMatchObject({ running: true, epoch: 1, screen: { text: 'output-only' } })
      expect(await tool('take', { epoch: 1 })).toMatchObject({ hand: b, epoch: 2, nextSeq: 1 })
      expect(await tool('type', { epoch: 2, seq: 1, text: 'second-only' })).toMatchObject({ ok: true })
      expect(await tool('stop')).toMatchObject({ reason: 'closed' })
      const ledger = await tool('ledger')
      expect(ledger.entries.map((e: { act: string }) => e.act)).toEqual(['stop', 'type', 'take', 'read', 'type', 'start'])
      expect(JSON.stringify(ledger)).not.toMatch(/first-only|second-only|output-only/)
      expect(h.send.mock.calls.map(([input]) => input)).toEqual(['first-only', 'second-only'])
    } finally { proc.stdin.end(); await done }
  } finally { await h.close() }
}, 45_000)
