// @vitest-environment node
/**
 * #57 CLI single-task ledger lookup (`a2a-net tasks --task <id>`):
 * 1. Filters `pending`, `dead`, and `archived` to one task id on both the forwarding home host and target host,
 *    preserving `settlement`, `forward`, and `conservation` blocks without truncating behind the 20-row plain cap.
 * 2. Reports `[tasks] no retained ledger row for task <id>` in plain mode and empty tier arrays in `--json` mode
 *    when the id is not in any retained tier.
 * 3. Rejects missing, malformed, duplicate, or `--readiness`-combined `--task` flags with exit code 2 before HTTP.
 */
import { createServer } from 'node:http'
import { generateKeyPairSync } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { signCard } from '../../src/card.ts'
import { bootNode, cliEnv, reservePort, type MeshNode } from './harness.ts'

beforeEach(() => vi.stubGlobal('WebSocket', function noSocket() { throw Error('no socket') }))
afterEach(() => vi.unstubAllGlobals())

const cliHandle = 'tasks57-cli/2233445566778899'
const cliKey = generateKeyPairSync('ed25519').privateKey
const memberSessionId = 'session-57777777aaaabbbb'

const post = async (node: MeshNode, path: string, body: unknown): Promise<any> =>
  await fetch(node.baseUrl + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async r => await r.json())

async function runCli(cliHome: string, args: string[]) {
  return await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [join(process.cwd(), 'cli/a2a.mjs'), ...args], { env: cliEnv(cliHome) })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += String(chunk) })
    child.stderr.on('data', chunk => { stderr += String(chunk) })
    child.on('error', reject)
    child.on('close', code => resolve({ code, stdout, stderr }))
  })
}

describe('#57 a2a-net tasks --task <id>', () => {
  it('validates --task syntax, rejects duplicates and --readiness combination without calling the host', async () => {
    const cliHome = mkdtempSync(join(tmpdir(), 'gh57-tasks-args-'))
    let requests = 0
    const server = createServer((_req, res) => {
      requests += 1
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ tasks: [], tasksDead: [], archived: [] }))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as { port: number }
    const homeUrl = `http://127.0.0.1:${String(addr.port)}`
    try {
      for (const bad of [
        ['tasks', '--task', '--home', homeUrl],
        ['tasks', '--task', 'bad id with spaces', '--home', homeUrl],
        ['tasks', '--task', '-starts-with-dash', '--home', homeUrl],
        ['tasks', '--task', 't1', '--task', 't2', '--home', homeUrl],
        ['tasks', '--task', 't1', '--readiness', '--home', homeUrl],
      ]) {
        const res = await runCli(cliHome, bad)
        expect(res.code).toBe(2)
        expect(res.stderr).toContain('tasks --task')
      }
      expect(requests).toBe(0)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('finds a single task past the 20-row plain cap and reports clean empty results when absent', async () => {
    const cliHome = mkdtempSync(join(tmpdir(), 'gh57-tasks-cap-'))
    const targetId = 'direct-target-row-25'
    const archived = Array.from({ length: 30 }, (_, i) => ({
      taskId: i === 25 ? targetId : `direct-noise-${String(i)}`,
      outcome: 'completed',
      disposition: 'result',
      endedBy: 'receipt',
    }))
    const server = createServer((req, res) => {
      if (req.url === '/__dsh_a2a/state') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          tasks: [{ taskId: 'direct-other-pending', team: 'alpha/11111111', direction: 'outbound' }],
          tasksDead: [{ taskId: 'direct-other-dead', team: 'alpha/11111111', reason: 'expired' }],
          archived,
          forward: { enabled: true, settled: 1, settledOnChain: 1, settledOffChain: 0, refused: 0 },
          conservation: { conserved: true, delta: 0 },
        }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as { port: number }
    const homeUrl = `http://127.0.0.1:${String(addr.port)}`
    try {
      // Plain text mode finds row #25 (beyond the unfiltered 20-row cap) and hides noise rows.
      const plainHit = await runCli(cliHome, ['tasks', '--task', targetId, '--home', homeUrl])
      expect(plainHit.code).toBe(0)
      expect(plainHit.stdout).toContain(`archived (1):`)
      expect(plainHit.stdout).toContain(targetId)
      expect(plainHit.stdout).not.toContain('direct-noise-0')
      expect(plainHit.stdout).not.toContain('direct-other-pending')
      expect(plainHit.stdout).toContain('forward: on dispatched 0 settled 1 (on-chain 1) refused 0')

      // JSON mode returns exact filtered tiers + taskId + host summary blocks.
      const jsonHit = await runCli(cliHome, ['tasks', '--task', targetId, '--json', '--home', homeUrl])
      expect(jsonHit.code).toBe(0)
      const parsed = JSON.parse(jsonHit.stdout)
      expect(parsed).toMatchObject({
        taskId: targetId,
        pending: [],
        dead: [],
        archived: [{ taskId: targetId, outcome: 'completed' }],
        forward: { enabled: true, settled: 1, settledOnChain: 1 },
        conservation: { conserved: true, delta: 0 },
      })

      // Missing task id returns clean plain message and empty JSON arrays (exit 0).
      const plainMiss = await runCli(cliHome, ['tasks', '--task', 'direct-absent-999', '--home', homeUrl])
      expect(plainMiss.code).toBe(0)
      expect(plainMiss.stdout.trim()).toBe('[tasks] no retained ledger row for task direct-absent-999')

      const jsonMiss = await runCli(cliHome, ['tasks', '--task', 'direct-absent-999', '--json', '--home', homeUrl])
      expect(jsonMiss.code).toBe(0)
      expect(JSON.parse(jsonMiss.stdout)).toMatchObject({
        taskId: 'direct-absent-999',
        pending: [],
        dead: [],
        archived: [],
      })
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('reconciles a real #57 cross-host forwarded task on both the home and target hosts via tasks --task', async () => {
    const portA = await reservePort()
    const portB = await reservePort()
    const common = { sessionNodes: true, teamScope: true, settlementAuth: 'enforce' as const, cardCacheTtlMs: 0 }
    const a = await bootNode({ name: 'A', session: 'gh57-tasks-home', team: 'alpha', port: portA, peers: [`http://127.0.0.1:${String(portB)}`], ...common })
    const b = await bootNode({ name: 'B', session: 'gh57-tasks-target', team: 'beta', agentId: memberSessionId, port: portB, peers: [a.baseUrl], ...common })

    const cliHome = mkdtempSync(join(tmpdir(), 'gh57-tasks-e2e-'))
    writeFileSync(
      join(cliHome, 'cli.json'),
      JSON.stringify({
        name: 'tasks57-cli',
        uuid: '2233445566778899',
        handle: cliHandle,
        home: a.baseUrl,
        privateKeyPem: cliKey.export({ type: 'pkcs8', format: 'pem' }),
      }),
      { mode: 0o600 },
    )
    const card = JSON.stringify(signCard({
      name: 'tasks57-cli',
      session: 'cli-gh57-tasks',
      team: cliHandle,
      capabilities: { harness: 'script', route: true, async: true },
      expiresAt: Date.now() + 172_800_000,
    }, cliKey))
    try {
      expect((await post(a, '/__dsh_a2a/cli-deposit', { action: 'publish', card })).ok).toBe(true)
      await post(b, '/__dsh_a2a/join', { id: memberSessionId })
      await post(b, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: memberSessionId })
      expect((await post(b, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: cliHandle, home: a.baseUrl })).ok).toBe(true)
      await post(a, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: cliHandle })
      await post(a, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: 'beta/canvas/ops' })

      const agent = b.agents.agent as { steer: (payload: unknown) => void; session: { events: unknown[] } }
      agent.steer = (payload: unknown) => {
        b.steered.push(payload)
        const content = typeof payload === 'string' ? [{ type: 'text', text: payload }] : (payload as { content: unknown[] }).content
        agent.session.events.push({ type: 'user/message', data: { content } })
        setTimeout(() => {
          agent.session.events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'beta reply for tasks --task' }] } } })
          b.ctx.emit('agent/status', { agent, status: 'idle' })
        }, 120)
      }

      const taskId = 'direct-gh57-tasks-filter-01'
      const routed = await runCli(cliHome, ['route', 'beta/canvas/ops', '--sync', '--task', taskId, '--', 'ping tasks --task'])
      expect(routed.code, routed.stderr).toBe(0)
      expect(routed.stdout).toContain('beta reply for tasks --task')

      // Send a second unrelated task so we prove --task isolates only the requested row.
      const otherId = 'direct-gh57-tasks-other-02'
      const routed2 = await runCli(cliHome, ['route', 'beta/canvas/ops', '--sync', '--task', otherId, '--', 'second task'])
      expect(routed2.code, routed2.stderr).toBe(0)

      await vi.waitFor(async () => {
        const homeTasks = await runCli(cliHome, ['tasks', '--task', taskId, '--json', '--home', a.baseUrl])
        expect(homeTasks.code, homeTasks.stderr).toBe(0)
        const parsedHome = JSON.parse(homeTasks.stdout)
        expect(parsedHome.taskId).toBe(taskId)
        expect(parsedHome.pending).toEqual([])
        expect(parsedHome.dead).toEqual([])
        expect(parsedHome.archived).toEqual([expect.objectContaining({ taskId, outcome: 'completed', endedBy: 'receipt', forwarded: true })])
        expect(parsedHome.forward).toMatchObject({ enabled: true, settled: 2, settledOnChain: 2 })
      }, { timeout: 10_000 })

      const targetTasks = await runCli(cliHome, ['tasks', '--task', taskId, '--json', '--home', b.baseUrl])
      expect(targetTasks.code, targetTasks.stderr).toBe(0)
      const parsedTarget = JSON.parse(targetTasks.stdout)
      expect(parsedTarget.taskId).toBe(taskId)
      expect(parsedTarget.archived).toEqual([expect.objectContaining({ taskId, outcome: 'completed' })])
    } finally {
      await a.dispose()
      await b.dispose()
    }
  }, 30_000)
})
