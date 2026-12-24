// @vitest-environment node
/**
 * #57 forward counters (#1171) when the TARGET host says no. #1200's refusal case is turned away by the home host before
 * it dispatches; here the forward reaches B.
 * - B refuses the delivery (its member's queue is full): A books no row, so no counter moves, `refused` included.
 * - `dispatched` counts a forward when A books its row, before any outcome; the three still-owed rows count, the refused one does not.
 * - `refused` counts only a forward A did book and then ended itself (abandon, cancel).
 * - A task B took and later answers with a `rejected` receipt is a settlement, not a refusal.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateKeyPairSync } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { signCard } from '../../src/card.ts'
import { formatReceipt } from '../../src/receipt.ts'
import { bootNode, cliEnv, reservePort, runContext, type MeshNode } from './harness.ts'

beforeEach(() => vi.stubGlobal('WebSocket', function noSocket() { throw Error('no socket') }))
afterEach(() => vi.unstubAllGlobals())

const cliHandle = 'refuse57-cli/8877665544332211'
const cliKey = generateKeyPairSync('ed25519').privateKey
const memberSessionId = 'session-57575757ccccdddd'
const noForwards = { enabled: true, dispatched: 0, settled: 0, settledOnChain: 0, settledOffChain: 0, refused: 0 }

const post = async (node: MeshNode, path: string, body: unknown): Promise<any> =>
  await fetch(node.baseUrl + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async r => await r.json())
const nodeState = async (node: MeshNode): Promise<any> => await fetch(node.baseUrl + '/__dsh_a2a/state').then(async r => await r.json())
const taskIds = (rows: Array<{ taskId?: string }>): string[] => rows.map(row => String(row.taskId)).sort()

async function runCli(cliHome: string, args: string[]) {
  return await new Promise<{ code: number | null; out: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [join(process.cwd(), 'cli/a2a.mjs'), ...args], { env: cliEnv(cliHome) })
    let out = ''
    child.stdout.on('data', chunk => { out += String(chunk) })
    child.stderr.on('data', chunk => { out += String(chunk) })
    child.on('error', reject)
    child.on('close', code => resolve({ code, out }))
  })
}

/** A is the CLI's home and links only B's canvas; B admits the CLI, and its one member takes work and never answers. */
async function setupHosts() {
  const portA = await reservePort()
  const portB = await reservePort()
  const common = { sessionNodes: true, teamScope: true, settlementAuth: 'enforce' as const, cardCacheTtlMs: 0 }
  const a = await bootNode({ name: 'A', session: 'refuse57-home', team: 'alpha', port: portA, peers: [`http://127.0.0.1:${String(portB)}`], ...common })
  const b = await bootNode({ name: 'B', session: 'refuse57-target', team: 'beta', agentId: memberSessionId, port: portB, peers: [a.baseUrl], silent: true, ...common })
  const cliHome = mkdtempSync(join(tmpdir(), 'gh57-refuse-'))
  writeFileSync(join(cliHome, 'cli.json'), JSON.stringify({ name: 'refuse57-cli', uuid: '8877665544332211', handle: cliHandle, home: a.baseUrl, privateKeyPem: cliKey.export({ type: 'pkcs8', format: 'pem' }) }), { mode: 0o600 })
  const card = JSON.stringify(signCard({ name: 'refuse57-cli', session: 'cli-refuse57', team: cliHandle, capabilities: { harness: 'script', route: true, async: true }, expiresAt: Date.now() + 172_800_000 }, cliKey))
  expect((await post(a, '/__dsh_a2a/cli-deposit', { action: 'publish', card })).ok).toBe(true)
  await post(b, '/__dsh_a2a/join', { id: memberSessionId })
  await post(b, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: memberSessionId })
  expect((await post(b, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: cliHandle, home: a.baseUrl })).ok).toBe(true)
  await post(a, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: cliHandle })
  await post(a, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: 'beta/canvas/ops' })
  const send = async (taskId: string) => await runCli(cliHome, ['route', 'beta/canvas/ops', '--task', taskId, `work ${taskId}`])
  return { a, b, send }
}

describe('#57 forward counters when the target host says no', () => {
  it('a forward B refuses on arrival books no row on A and moves no counter', async () => {
    const { a, b, send } = await setupHosts()
    try {
      // Three unanswered tasks fill the member's queue on B.
      for (const id of ['gh57-q0', 'gh57-q1', 'gh57-q2']) { const sent = await send(id); expect(sent.code, sent.out).toBe(0) }
      const refused = await send('gh57-q3')
      expect(refused.code).not.toBe(0)
      // The refusal is B's own, reported with B's address: the forward did reach it.
      expect(refused.out).toContain(`${b.baseUrl}: target-queue-full`)
      const inbound = ((await nodeState(b)).activity as Array<{ peer?: string; ok?: boolean }>).filter(row => row.peer === cliHandle)
      expect(inbound.map(row => row.ok).sort()).toEqual([false, true, true, true])
      expect(b.steered).toHaveLength(3)
      const state = await nodeState(a)
      expect(taskIds(state.tasks)).toEqual(['gh57-q0', 'gh57-q1', 'gh57-q2'])
      expect(taskIds(state.archived)).toEqual([])
      // The three booked (still owed) forwards already count as dispatched; the refused fourth added nothing.
      expect(state.forward).toEqual({ ...noForwards, dispatched: 3 })
    } finally {
      await a.dispose()
      await b.dispose()
    }
  }, 40_000)

  it('counts refused for a booked forward A abandons or cancels, and a rejected receipt from B as settled', async () => {
    const { a, b, send } = await setupHosts()
    try {
      for (const id of ['gh57-r0', 'gh57-r1', 'gh57-r2']) { const sent = await send(id); expect(sent.code, sent.out).toBe(0) }
      expect((await nodeState(a)).forward).toEqual({ ...noForwards, dispatched: 3 })

      expect(await post(a, '/__dsh_a2a/tasks/abandon', { task_id: 'gh57-r0', reason: 'gave up' })).toMatchObject({ outcome: 'cleared' })
      expect((await nodeState(a)).forward).toEqual({ ...noForwards, dispatched: 3, refused: 1 })
      expect(await post(a, '/__dsh_a2a/tasks/cancel', { task_id: 'gh57-r1', reason: 'stop' })).toMatchObject({ outcome: 'cleared' })
      expect((await nodeState(a)).forward).toEqual({ ...noForwards, dispatched: 3, refused: 2 })

      const declined = await b.ctx.tools.get('a2a_route')?.execute(
        { team: cliHandle, message: formatReceipt('gh57-r2', 'declined by the member', { outcome: 'rejected' }), async: true },
        runContext(b.agents.agent!),
      ) as { ok: boolean; error?: string }
      expect(declined.ok, declined.error).toBe(true)
      await vi.waitFor(async () => {
        const state = await nodeState(a)
        expect((state.archived as Array<Record<string, unknown>>).find(row => row.taskId === 'gh57-r2')).toMatchObject({ endedBy: 'receipt', outcome: 'rejected', forwarded: true })
        expect(state.forward).toEqual({ ...noForwards, dispatched: 3, settled: 1, settledOnChain: 1, refused: 2 })
      }, { timeout: 10_000 })
      // B forwarded nothing of its own.
      expect((await nodeState(b)).forward).toEqual(noForwards)
    } finally {
      await a.dispose()
      await b.dispose()
    }
  }, 40_000)
})
