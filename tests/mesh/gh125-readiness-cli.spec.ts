// @vitest-environment node
/** #125: `a2a-net tasks --readiness` against a real node — reads the state face, changes nothing. */
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskLedger } from '../../src/task-ledger.ts'
import { mkdtempSync } from '../temp-dirs.ts'
import { bootNode, cliEnv } from './harness.ts'

beforeEach(() => vi.stubGlobal('WebSocket', function () { throw Error('no socket') }))
afterEach(() => vi.unstubAllGlobals())

async function cli(home: string, args: string[]) {
  return await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [join(process.cwd(), 'cli/a2a.mjs'), ...args], { env: cliEnv(home) })
    let stdout = '', stderr = ''
    child.stdout.on('data', x => { stdout += String(x) })
    child.stderr.on('data', x => { stderr += String(x) })
    child.on('error', reject)
    child.on('close', code => resolve({ code, stdout, stderr }))
  })
}

describe('#125 readiness on a real node', () => {
  it('names the blocking debt of a host that refused enforce, and leaves mode and ledger as they were', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gh125-ready-host-')), cliHome = mkdtempSync(join(tmpdir(), 'gh125-ready-cli-'))
    new TaskLedger(join(home, 'a2a', 'tasks.json')).track('old-forwarded', 'dsh/canvas/old', 'http://unknown-peer', undefined, undefined, undefined, { forwarded: true, deliveredTo: 'dsh/canvas/old' })
    const node = await bootNode({ name: 'ready', session: 'gh125-ready', team: 'dsh', home, sessionNodes: true, settlementAuth: 'enforce', peers: [] })
    try {
      const state = async () => await fetch(node.baseUrl + '/__dsh_a2a/state').then(r => r.json()) as { settlement: unknown; tasks: Array<{ taskId: string }> }
      const before = await state()
      const out = await cli(cliHome, ['tasks', '--readiness', '--json', '--home', node.baseUrl])
      expect(out.code, out.stderr).toBe(0)
      const report = JSON.parse(out.stdout) as { host: string; verdict: string; mode: string; items: Array<{ id: string; status: string; detail: string }> }
      expect(report).toMatchObject({ host: node.baseUrl, verdict: 'blocked', mode: 'observe' })
      expect(report.items.find(row => row.id === 'C5')).toMatchObject({ status: 'FAIL', detail: expect.stringContaining('old-forwarded') })
      expect(report.items.map(row => row.id)).toEqual(['C2', 'mode', 'C5', 'C3', 'C4'])
      const text = await cli(cliHome, ['tasks', '--readiness', '--home', node.baseUrl])
      expect(text.code, text.stderr).toBe(0)
      expect(text.stdout).toContain('enforce readiness: blocked')
      expect(text.stdout).not.toContain('pending (')
      const after = await state()
      expect(after.settlement).toEqual(before.settlement)
      expect(after.tasks.map(row => row.taskId)).toEqual(before.tasks.map(row => row.taskId))
      // Without the flag the command prints what it did.
      const plain = await cli(cliHome, ['tasks', '--home', node.baseUrl])
      expect(plain.stdout).toContain('pending (')
      expect(plain.stdout).not.toContain('enforce readiness')
    } finally { await node.dispose() }
  }, 30_000)
})
