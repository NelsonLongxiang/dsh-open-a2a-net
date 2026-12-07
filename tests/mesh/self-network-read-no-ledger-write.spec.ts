// @vitest-environment node
/** #1162: a2a_status and a2a_tasks (network/status, network/tasks) must not change the task ledger: an overdue pending row stays on disk as it was. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { TaskLedger } from '../../src/task-ledger.ts'
import { bootNode, postJson, reservePort, runContext, tmpHome, type MeshNode } from './harness.ts'

beforeEach(() => { vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') }) })
afterEach(() => { vi.unstubAllGlobals() })

const ID = 'session-aaaaaaaa11112222'
const TTL = 2500
const run = async (n: MeshNode, tool: string): Promise<Record<string, any>> => await n.ctx.tools.get(tool)!.execute({}, runContext(n.agents.agent)) as Record<string, any>

describe('#1162 network/status and network/tasks leave the task ledger byte for byte', () => {
  it('an overdue pending row is still pending on disk after each call, though the call reports it as dead (tasks)', async () => {
    const home = tmpHome()
    const ledgerPath = join(home, 'a2a', 'tasks.json')
    new TaskLedger(ledgerPath).track('overdue-1', 'dsh/bbbbbbbb', 'http://peer.invalid:1')
    const n = await bootNode({ name: 'A', session: 'hostA', team: 'alpha', agentId: ID, port: await reservePort(), peers: [], home, sessionNodes: true, taskStaleTtlMs: TTL } as never)
    try {
      expect((await postJson(n.baseUrl, '/__dsh_a2a/join', { id: ID })).status).toBe(200)
      const before = readFileSync(ledgerPath, 'utf8')
      expect(JSON.parse(before).tasks.map((r: any) => [r.taskId, r.status])).toEqual([['overdue-1', 'pending']])
      await new Promise(r => setTimeout(r, TTL + 600))
      expect(readFileSync(ledgerPath, 'utf8')).toBe(before)
      const tasks = await run(n, 'a2a_tasks')
      expect(tasks.tasks.find((t: any) => t.taskId === 'overdue-1')?.status).toBe('dead')
      expect(readFileSync(ledgerPath, 'utf8')).toBe(before)
      await run(n, 'a2a_status')
      expect(readFileSync(ledgerPath, 'utf8')).toBe(before)
    } finally { await n.dispose() }
  })
})
