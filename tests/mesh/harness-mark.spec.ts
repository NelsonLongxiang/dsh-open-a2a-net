// @vitest-environment node
/**
 * The owner sees whose agent an identity is: Claude Code's, Codex's, Antigravity's. It says so itself in the card it signs, and
 * every host and every session that lists it reads it there.
 */
import { spawn } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { bootNode, bootWithRetry, postJson, reservePorts, runContext, tmpHome, type MeshNode } from './harness.ts'
import { nodeConfig, startNode } from '../../cli/serve.mjs'
import { signCard } from '../../src/card.ts'
import { mkdtempSync } from '../temp-dirs.ts'

beforeEach(() => { vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') }) })
const open: Array<() => Promise<unknown>> = []
afterEach(async () => { vi.unstubAllGlobals(); vi.restoreAllMocks(); for (const close of open.splice(0).reverse()) await close() })

const HANDLE = 'seat/a1b2c3d4e5f60718'
const HOUR = 3_600_000

/** The client in a shell that shows what `env` says and nothing else. */
const run = (home: string, args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string }> => new Promise(resolve => {
  const child = spawn(process.execPath, [join(process.cwd(), 'cli', 'a2a.mjs'), ...args], { env: { PATH: process.env.PATH ?? '', HOME: home, A2A_CLI_HOME: home, A2A_RETRY_BASE_MS: '10', ...env } })
  let out = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { out += String(chunk) })
  child.on('close', code => { resolve({ code: code ?? -1, out }) })
})

/** Hosts of one name, as they are where nobody gives them another. */
async function hosts(n: 1 | 2 | 3, teamScope = false): Promise<MeshNode[]> {
  return await bootWithRetry(async () => {
    const ports = await reservePorts(n), up: MeshNode[] = []
    try {
      for (const [i, port] of ports.entries()) {
        up.push(await bootNode({
          name: `H${String(i)}`, session: `mark-host-${String(i)}`, team: 'dsh', agentId: `session-${String(i).repeat(8)}`, sessionNodes: true, teamScope, port, home: tmpHome(),
          peers: ports.filter(p => p !== port).map(p => `http://127.0.0.1:${String(p)}`), cardCacheTtlMs: 50, cardCacheNegativeTtlMs: 50, remoteRowsTtlMs: 50,
        }))
      }
    } catch (error) { for (const node of up) await node.dispose(); throw error }
    open.push(...up.map(node => () => node.dispose()))
    return up
  })
}

const state = async (n: MeshNode): Promise<Record<string, any>> => await (await fetch(`${n.baseUrl}/__dsh_a2a/state`)).json() as Record<string, any>
const { privateKey } = generateKeyPairSync('ed25519')
const publish = async (n: MeshNode, harness?: unknown): Promise<Record<string, any>> => {
  const card = signCard({ name: 'seat', session: 'cli-seat', team: HANDLE, capabilities: { route: true, async: true, ...(harness !== undefined ? { harness } : {}) } as never, expiresAt: Date.now() + 48 * HOUR }, privateKey)
  return await (await postJson(n.baseUrl, '/__dsh_a2a/cli-deposit', { action: 'publish', card: JSON.stringify(card) })).json() as Record<string, any>
}

it('an identity is made with the harness the shell shows, or the one it is given, and not without', async () => {
  const home = mkdtempSync(join(tmpdir(), 'a2a-mark-')), file = join(home, 'cli.json')
  const init = (args: string[], env?: Record<string, string>): Promise<{ code: number; out: string }> => run(home, ['init', 'seat', ...args], env)
  const bare = await init([])
  expect(bare, bare.out).toMatchObject({ code: 2, out: expect.stringContaining('a2a-net init seat --harness <id>') })
  // Codex started from the shell of Claude Code: which of the two asks cannot be told.
  expect(await init([], { CLAUDECODE: '1', CODEX_THREAD_ID: 't' })).toMatchObject({ code: 2, out: expect.stringContaining('claude-code and codex') })
  expect(existsSync(file)).toBe(false)

  const shell = { CLAUDECODE: '1' }
  for (const [args, env, id] of [[[], shell, 'claude-code'], [[], { ...shell, A2A_HARNESS: 'codex' }, 'codex'], [['--harness', 'constructor'], {}, 'constructor'], [['--harness', 'agy'], { ...shell, A2A_HARNESS: 'codex' }, 'antigravity'], [['--harness', 'newone'], {}, 'newone']] as const) {
    const made = await init([...args, '--force'], env)
    expect(made, made.out).toMatchObject({ code: 0, out: expect.stringContaining(`harness ${id}`) })
    expect(JSON.parse(readFileSync(file, 'utf8')).harness).toBe(id)
  }
  // What is refused leaves the identity that is there as it is.
  const kept = readFileSync(file, 'utf8')
  for (const args of [[], ['--harness', 'two words'], ['--harness=']]) expect((await init([...args, '--force'])).code).toBe(2)
  expect(await init(['--force'], { A2A_HARNESS: 'two words' })).toMatchObject({ code: 2, out: expect.stringContaining('A2A_HARNESS must be') })
  expect(readFileSync(file, 'utf8')).toBe(kept)
}, 30_000)

it('a host takes no new identity without it, and goes on with one it holds, also after a time away', async () => {
  const [n] = await hosts(1) as [MeshNode]
  const clients = async (): Promise<unknown> => (await state(n)).clients
  for (const none of [undefined, '', 'Two Words', 7]) expect(await publish(n, none)).toMatchObject({ ok: false, code: 'cli-harness-required', next: expect.stringContaining('a2a-net publish --harness <id>') })
  expect(await clients()).toEqual([])

  expect(await publish(n, 'codex')).toMatchObject({ ok: true, handle: HANDLE })
  expect(await clients()).toEqual([{ team: HANDLE, name: 'seat', offline: false, harness: 'codex' }])
  // A client from before the mark renews what it has.
  expect(await publish(n)).toMatchObject({ ok: true })
  expect(await clients()).toEqual([{ team: HANDLE, name: 'seat', offline: false }])
  const now = Date.now.bind(Date)
  vi.spyOn(Date, 'now').mockImplementation(() => now() + 5 * HOUR)
  expect(await clients()).toEqual([{ team: HANDLE, name: 'seat', offline: true }])
  expect(await publish(n)).toMatchObject({ ok: true })
  expect(await clients()).toEqual([{ team: HANDLE, name: 'seat', offline: false }])
})

it('whoever lists it shows it: another host, its page, its sessions', async () => {
  const [A, B] = await hosts(2) as [MeshNode, MeshNode]
  expect(await publish(A, 'claude-code')).toMatchObject({ ok: true })
  for (const n of [A, B]) expect((await postJson(n.baseUrl, '/__dsh_a2a/join', { id: String((n.agents.agent as Agent).id) })).status).toBe(200)
  const tool = B.ctx.tools.get('a2a_teams')!
  const teams = async (query?: string): Promise<any> => await tool.execute(query === undefined ? {} : { query }, runContext(B.agents.agent as Agent))
  const all = await teams()
  const of = (team: string): unknown => all.teams.filter((row: any) => row.team === team).map((row: any) => row.harness)
  // A client answers for itself; a session runs in its host's.
  expect([HANDLE, 'dsh', 'dsh/00000000', 'dsh/11111111'].map(of)).toEqual([['claude-code'], ['dsh', 'dsh'], ['dsh'], ['dsh']])
  const said = (tool as any).output.render({}, all)[0].text as string
  expect(said.split('\n').filter(line => line.includes('[claude-code]'))).toEqual([expect.stringContaining(HANDLE)])
  expect(said).not.toContain('[dsh]')
  for (const words of ['Claude-Code', 'claude code', 'claude']) expect((await teams(words)).teams.map((row: any) => row.team), words).toEqual([HANDLE])
  const remote = async (harness: string | undefined): Promise<void> => {
    await vi.waitFor(async () => {
      const rows = (await state(B)).remote as any[]
      expect(Object.fromEntries(rows.map(row => [row.team, row.harness]))).toMatchObject({ [HANDLE]: harness, 'dsh/00000000': 'dsh' })
    }, { timeout: 5_000 })
  }
  await remote('claude-code')

  // One that says nothing is not shown as its host's.
  expect(await publish(A)).toMatchObject({ ok: true })
  await remote(undefined)
  // It has moved to this host: here it is one, though the other still has it for a while. The other host has the same name, and stays.
  expect(await publish(B, 'codex')).toMatchObject({ ok: true })
  const now = (await teams()).teams as any[]
  expect(now.filter(row => row.team === HANDLE)).toEqual([expect.objectContaining({ local: true, harness: 'codex' })])
  expect(now.filter(row => row.team === 'dsh').map(row => row.local === true)).toEqual([true, false])
})

it('one registered at two hosts is listed as the host here has it, if the session may see that; otherwise as the others have it', async () => {
  const seen = async (n: MeshNode): Promise<unknown[]> => ((await n.ctx.tools.get('a2a_teams')!.execute({ query: 'seat' }, runContext(n.agents.agent as Agent)) as any).teams as any[]).filter(row => row.team === HANDLE).map(row => [row.local === true, row.harness])
  const join = async (n: MeshNode): Promise<void> => { expect((await postJson(n.baseUrl, '/__dsh_a2a/join', { id: String((n.agents.agent as Agent).id) })).status).toBe(200) }
  // A third host cannot tell which of the two is the newer: it lists both.
  const [first, second, third] = await hosts(3) as [MeshNode, MeshNode, MeshNode]
  expect(await publish(first, 'codex')).toMatchObject({ ok: true }); expect(await publish(second, 'pi')).toMatchObject({ ok: true }); await join(third)
  expect((await seen(third)).sort()).toEqual([[false, 'codex'], [false, 'pi']])

  // The session shares a canvas with it at the other host only: the one here is not for it to see, and the other is not left out.
  const [A, B] = await hosts(2, true) as [MeshNode, MeshNode]
  expect(await publish(A, 'codex')).toMatchObject({ ok: true }); await join(A); await join(B)
  for (const body of [{ action: 'create' }, { action: 'add-member', id: HANDLE }, { action: 'add-member', id: 'dsh/11111111', peer: B.baseUrl }]) {
    await vi.waitFor(async () => { expect(await (await postJson(A.baseUrl, '/__dsh_a2a/canvas', { ...body, name: 'theirs' })).json(), JSON.stringify(body)).toMatchObject({ ok: true }) }, { timeout: 5_000 })
  }
  expect(await publish(B, 'pi')).toMatchObject({ ok: true })
  await vi.waitFor(async () => { expect(await seen(B)).toEqual([[false, 'codex']]) }, { timeout: 5_000 })
}, 40_000)

it('a session finds the clients of its own host too: those on a canvas with it, or all where teams are open', async () => {
  for (const teamScope of [true, false]) {
    const [n] = await hosts(1, teamScope) as [MeshNode], id = String((n.agents.agent as Agent).id)
    expect(await publish(n, 'codex')).toMatchObject({ ok: true })
    expect((await postJson(n.baseUrl, '/__dsh_a2a/join', { id })).status).toBe(200)
    const found = async (query: string): Promise<any> => (await n.ctx.tools.get('a2a_teams')!.execute({ query }, runContext(n.agents.agent as Agent)) as any).teams
    const canvas = async (body: object): Promise<void> => { expect(await (await postJson(n.baseUrl, '/__dsh_a2a/canvas', body)).json(), JSON.stringify(body)).toMatchObject({ ok: true }) }
    await canvas({ action: 'create', name: 'theirs' }); await canvas({ action: 'add-member', name: 'theirs', id: HANDLE })
    expect(await found('codex')).toEqual(teamScope ? [] : [expect.objectContaining({ team: HANDLE })])
    await canvas({ action: 'add-member', name: 'theirs', id })
    expect(await found('codex')).toEqual([expect.objectContaining({ team: HANDLE, name: 'seat', local: true, harness: 'codex' })])
    const now = Date.now.bind(Date), later = vi.spyOn(Date, 'now').mockImplementation(() => now() + 5 * HOUR)
    expect(await found('codex')).toEqual([]); later.mockRestore()
  }
})

it('a node that runs no agents of its own does not say dsh', async () => {
  const home = mkdtempSync(join(tmpdir(), 'a2a-mark-')), [port] = await reservePorts(1)
  const node = await startNode(nodeConfig({ team: 'alone' }, { port: String(port), home }), async (what: string) => what.startsWith('file:') ? await import('../../src/index.ts') : await import(what))
  open.push(() => node.close())
  await vi.waitFor(async () => {
    expect((await (await fetch(`${node.url}/.well-known/agent-card.json`)).json() as any).capabilities).toMatchObject({ harness: 'a2a-net', route: true })
  }, { timeout: 10_000 })
}, 30_000)

it('an identity made by an older client says it from the first publish on that can tell', async () => {
  const [n] = await hosts(1) as [MeshNode]
  const home = mkdtempSync(join(tmpdir(), 'a2a-mark-')), file = join(home, 'cli.json')
  const cli = (args: string[], env?: Record<string, string>): Promise<{ code: number; out: string }> => run(home, [...args, '--home', n.baseUrl], env)
  const forget = (): void => { const { harness: _, ...older } = JSON.parse(readFileSync(file, 'utf8')); writeFileSync(file, JSON.stringify(older)) }
  const mark = async (): Promise<unknown[]> => [JSON.parse(readFileSync(file, 'utf8')).harness, (await state(n)).clients[0]?.harness]
  expect((await cli(['init', 'seat', '--harness', 'script'])).code).toBe(0)
  expect((await cli(['publish', '--owes'])).code).toBe(0)
  expect(await mark()).toEqual(['script', 'script'])

  // Where nothing tells it goes on as it is, and says how to put it right.
  forget()
  const plain = await cli(['publish', '--owes'])
  expect(plain, plain.out).toMatchObject({ code: 0, out: expect.stringContaining('a2a-net publish --harness <id>') })
  expect(await mark()).toEqual([undefined, undefined])
  // A renewal may be run by another's session: it marks nobody. A publish of its own does.
  expect((await cli(['publish', '--renew'], { CLAUDECODE: '1' })).out).toContain('a2a-net publish --harness <id>')
  expect(await mark()).toEqual([undefined, undefined])
  expect((await cli(['publish', '--owes'], { CLAUDECODE: '1' })).out).toContain('runs in claude-code')
  expect(await mark()).toEqual(['claude-code', 'claude-code'])
  // From then on the saved one counts, whatever shell it is called from, until another is named. Where the two differ it says so.
  expect((await cli(['publish'], { CLAUDECODE: '1' })).out).not.toContain('harness')
  for (const env of [{ CODEX_THREAD_ID: 't' }, { A2A_HARNESS: 'codex' }]) expect((await cli(['publish'], env)).out).toContain("runs in claude-code, and this shell is codex's; if that is where it runs: a2a-net publish --harness codex")
  expect((await cli(['publish', '--renew'], { A2A_HARNESS: 'codex' })).out).not.toContain('codex')
  expect(await mark()).toEqual(['claude-code', 'claude-code'])
  for (const words of ['Claude Code', 'claude']) expect((await cli(['teams', words])).out).toMatch(/^seat\/\S+ .* claude-code$/m)
  expect((await cli(['publish', '--harness', 'codex'])).out).toContain('runs in codex')
  expect(await mark()).toEqual(['codex', 'codex'])
  expect((await cli(['whoami'])).out).toMatch(/^harness +codex$/m); expect(JSON.parse((await cli(['whoami', '--json'])).out)).toMatchObject({ harness: 'codex' })
  for (const words of ['codex', 'CODEX']) expect((await cli(['teams', words])).out).toMatch(/^seat\/\S+ .* codex$/m)
  for (const words of ['Claude Code', 'two words?']) expect((await cli(['teams', words])).out).toContain('(no team matches')

  // A Pi seat is Pi's, wherever it was made; so it stays when it is renewed, with all it declared. Gone from the host, one without a mark is a new one there.
  expect((await cli(['publish', '--pi-seat', '--owes'], { CLAUDECODE: '1' })).out).toContain('runs in pi')
  expect((await cli(['publish', '--pi-seat', '--owes', '--harness', 'codex'])).out).toContain('a Pi seat runs in pi: --harness codex is left out')
  expect(await mark()).toEqual(['pi', 'pi'])
  forget()
  expect((await cli(['publish', '--renew'], { CLAUDECODE: '1' })).code).toBe(0)
  expect(await mark()).toEqual(['pi', 'pi']); expect(JSON.parse(readFileSync(file, 'utf8')).published).toEqual({ declare: ['piSeat'], owes: true })
  forget()
  expect((await cli(['revoke'])).code).toBe(0)
  const refused = await cli(['publish'])
  expect(refused, refused.out).toMatchObject({ code: 1, out: expect.stringContaining('next: publish it again with `a2a-net publish --harness <id>`') })
  expect((await state(n)).clients).toEqual([])
}, 60_000)
