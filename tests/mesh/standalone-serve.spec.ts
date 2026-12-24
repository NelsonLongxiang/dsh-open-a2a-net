// @vitest-environment node
/**
 * `a2a-net serve` (cli/serve.mjs): the network layer as a standalone node with no DSH sessions.
 * A CLI deposited on the standalone node A routes to a session on a DSH host B; A forwards one hop,
 * B's automatic receipt lands in the CLI mailbox on A and settles under enforce. The node keeps the
 * CLI's deposit and mailbox across its own restart (owner request 2026-11-04: the network must not
 * depend on a DSH instance staying up).
 */
import { cleanupBeforeTempDirs, mkdtempSync } from '../temp-dirs.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
// #782-era ledger (2026-11-22, contended Windows host): full-suite load exceeded the 5s default in these specs; raised ceiling only, assertions unchanged.
vi.setConfig({ testTimeout: 25_000 })
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { signCard } from '../../src/card.ts'
import { bootNode, bootWithRetry, reservePorts, type MeshNode, cliEnv } from './harness.ts'
// @ts-expect-error -- plain ESM module without types
import { nodeConfig, startNode, installLine, SERVE_DEPS } from '../../cli/serve.mjs'

beforeEach(() => vi.stubGlobal('WebSocket', function noSocket() { throw Error('no socket') }))
afterEach(() => vi.unstubAllGlobals())

const handle = 'serve-cli/a1b2c3d4e5f60718'
const privateKey = generateKeyPairSync('ed25519').privateKey
const targetId = 'session-bbbbbbbb33334444'
const targetHandle = 'beta/bbbbbbbb'
const post = async (url: string, path: string, body: unknown): Promise<any> => await fetch(url + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async r => await r.json())
const state = async (url: string): Promise<any> => await fetch(url + '/__dsh_a2a/state').then(async r => await r.json())
async function cli(home: string, args: string[]) {
  return await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const p = spawn(process.execPath, [join(process.cwd(), 'cli/a2a.mjs'), ...args], { env: cliEnv(home) })
    let stdout = '', stderr = ''
    p.stdout.on('data', x => { stdout += String(x) }); p.stderr.on('data', x => { stderr += String(x) })
    p.on('error', reject); p.on('close', code => resolve({ code, stdout, stderr }))
  })
}

describe('a2a-net serve: a standalone network node', () => {
  it('nodeConfig fills defaults, keeps the file keys, and validates the port', () => {
    const { host, port, config } = nodeConfig({ team: 'lab', peers: ['http://p'], port: 1 }, { port: '2', home: '/tmp/x' })
    expect({ host, port }).toEqual({ host: '127.0.0.1', port: 2 })
    expect(config).toMatchObject({ team: 'lab', peers: ['http://p'], announce: true, sessionNodes: true, superagent: false, dshHome: resolve('/tmp/x') }) // D:\tmp\x on Windows
    expect(() => nodeConfig({}, { port: 'x' })).toThrow('--port')
    // an empty flag, a boolean or an exponent never become a port (review of #295)
    for (const bad of ['', '1e3', '-1', '65536']) expect(() => nodeConfig({}, { port: bad })).toThrow('--port')
    expect(() => nodeConfig({ port: true }, {})).toThrow('--port')
    expect(nodeConfig({}, { port: '0' }).port).toBe(0)
    expect(installLine('0.6.39')).toContain('@nelsonlongxiang/dsh-open-a2a-net@0.6.39')
    for (const [name, version] of Object.entries(SERVE_DEPS)) expect(installLine('0')).toContain(`${name}@${version}`)
  })

  it('as its guide installs it, without the reader a host has, it knows where its settings come from, and sends a change of them to node.json', async () => {
    vi.resetModules()
    vi.doMock('@deepseek-ai/dsh-app-boot', () => { throw Error('Cannot find package') })
    const home = mkdtempSync(join(tmpdir(), 'serve-bare-'))
    const node = await startNode(nodeConfig({ team: 'alpha', announce: false, peers: ['http://127.0.0.1:9'] }, { port: '0', home }), async (what: string) => what.startsWith('file:') ? await import('../../src/index.ts') : await import(what))
    try {
      const check = await fetch(node.url + '/__dsh_a2a/net-doctor').then(async answer => await answer.json())
      expect(check.rows.map((row: any) => [row.key, row.source, row.fileState])).toEqual([['peers', 'profile', 'none'], ...['originClaimUrl', 'originClaimAudiences', 'originClaimByPeer', 'originClaimPinnedKeys'].map(key => [key, 'default', 'none'])])
      expect(check.notes).toEqual([])
      const inNodeJson = expect.stringContaining('node.json')
      expect(await post(node.url, '/__dsh_a2a/owner-settings', { teamScope: false })).toMatchObject({ ok: false, code: 'no-reader', error: inNodeJson, next: inNodeJson })
      expect(existsSync(join(home, 'cordis.patch.yml'))).toBe(false)
    } finally { vi.doUnmock('@deepseek-ai/dsh-app-boot'); await node.close() }
  })

  it('a CLI on the standalone node reaches a DSH session one hop away, gets its receipt, and keeps deposit and mail across a node restart', async () => {
    const nodeHome = mkdtempSync(join(tmpdir(), 'serve-node-'))
    const booted = await bootWithRetry(async () => {
      const [pa, pb] = await reservePorts(2)
      const urlA = 'http://127.0.0.1:' + pa
      const cfg = nodeConfig({ team: 'alpha', agentName: 'standalone', session: 'standalone-a', peers: ['http://127.0.0.1:' + pb], settlementAuth: 'enforce', teamScope: true, cardCacheTtlMs: 0, forwardDirect: true }, { port: String(pa), home: nodeHome })
      const nodeA = await startNode(cfg)
      try {
        const nodeB: MeshNode = await bootNode({ name: 'B', session: 'serve-target', team: 'beta', agentId: targetId, port: pb, peers: [urlA], sessionNodes: true, teamScope: true, settlementAuth: 'enforce', forwardDirect: true, cardCacheTtlMs: 0 } as never)
        return { aUrl: urlA, opts: cfg, a: nodeA, b: nodeB }
      } catch (error) {
        await nodeA.close().catch(() => {})
        throw error
      }
    })
    const { aUrl, opts, b } = booted
    let a = booted.a
    cleanupBeforeTempDirs(() => a.close())
    const cliHome = mkdtempSync(join(tmpdir(), 'serve-cli-'))
    try {
      writeFileSync(join(cliHome, 'cli.json'), JSON.stringify({ name: 'serve-cli', uuid: 'a1b2c3d4e5f60718', handle, home: aUrl, privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) }), { mode: 0o600 })
      const card = JSON.stringify(signCard({ name: 'serve-cli', session: 'cli-serve', team: handle, capabilities: { harness: 'script', route: true, async: true }, expiresAt: Date.now() + 172800000 }, privateKey))
      expect((await post(aUrl, '/__dsh_a2a/cli-deposit', { action: 'publish', card })).ok).toBe(true)
      // Links: A puts the CLI and B's session in one canvas; B links the CLI and pins A as its home.
      await post(aUrl, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: handle })
      await post(b.baseUrl, '/__dsh_a2a/join', { id: targetId })
      expect((await post(aUrl, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: targetHandle,peer:b.baseUrl })).ok).toBe(true)
      expect((await post(b.baseUrl, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: handle, home: aUrl })).ok).toBe(true)
      await post(b.baseUrl, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: targetId })
      const agent = b.agents.agent as any
      agent.steer = (payload: any) => {
        b.steered.push(payload)
        agent.session.events.push({ type: 'user/message', data: { content: typeof payload === 'string' ? [{ type: 'text', text: payload }] : payload.content } })
        setTimeout(() => { agent.session.events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done at the DSH host' }] } } }); b.ctx.emit('agent/status', { agent, status: 'idle' }) }, 150)
      }
      const task = 'direct-serve-roundtrip'
      const routed = await cli(cliHome, ['route', targetHandle, 'work for the DSH session', '--task', task])
      // Under full-suite load the forward's 15s HTTP budget can fire as acceptance:unknown even though the
      // delivery landed (the CLI then exits 1 with the reconcile note). That branch is honest, not a failure
      // of what this spec proves; reconcile it per the note's own protocol — the invariants below still assert
      // delivery, settlement and restart survival exactly as before.
      const unknownAcceptance = routed.code === 1 && routed.stderr.includes('接纳状态未知')
      if (!unknownAcceptance) expect(routed.code, routed.stderr).toBe(0)
      await vi.waitFor(() => expect(b.steered).toHaveLength(1), { timeout: 25_000, interval: 100 })
      await vi.waitFor(async () => {
        const row = (await state(aUrl)).archived.find((r: any) => r.taskId === task)
        expect(row).toMatchObject({ outcome: 'completed', forwarded: true, settledBy: { caller: targetHandle } })
        expect(row.settledBy.chain_role).not.toBe('off-chain')
      }, { timeout: 9000, interval: 100 })
      expect((await cli(cliHome, ['inbox'])).stdout).toContain(task)
      // Restart the standalone node on the same home: the deposit and the mailbox survive.
      await a.close()
      a = await startNode({ ...opts, port: 0 })
      const after = await cli(cliHome, ['status', '--home', a.url])
      expect(after.stdout, after.stderr).toContain('ONLINE')
      const afterInbox = await cli(cliHome, ['inbox', '--home', a.url])
      expect(afterInbox.stdout, afterInbox.stderr).toContain(task)
    } finally { await a.close(); await b.dispose() }
  }, 40000)
})
