// @vitest-environment node
/**
 * `a2a-net task cancel <task_id>` CLI subcommand tests:
 * Verifies exact human-readable outcomes for removed-before-read, already-running-steered,
 * peer-unreachable, real TaskLedger `already-terminal` & `unknown`, `--json`, `--reason`, and invalid task id refusal.
 */
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { TaskLedger } from '../../src/task-ledger.ts'
import { mkdtempSync } from '../temp-dirs.ts'

const execFileAsync = promisify(execFile)
const CLI = join(import.meta.dirname, '..', '..', 'cli', 'a2a.mjs')

let server: ReturnType<typeof createServer> | undefined
afterEach(async () => {
  if (server !== undefined) {
    server.closeAllConnections()
    await new Promise<void>(go => server!.close(() => go()))
    server = undefined
  }
})

async function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], { timeout: 10_000 })
    return { code: 0, stdout, stderr }
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string }
    return { code: typeof e.code === 'number' ? e.code : 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' }
  }
}

describe('a2a-net task cancel CLI', () => {
  it('prints clear outcomes for removed, steered, unreachable, real ledger already-terminal & unknown, and supports --reason and --json', async () => {
    const ledger = new TaskLedger(join(mkdtempSync(join(tmpdir(), 'a2a-cancel-cli-')), 'tasks.json'))
    ledger.track('t-set', 'beta/11111111', 'http://127.0.0.1:41243', 'done task')
    ledger.cancel('t-set', 'already done')

    const received: Array<{ task_id?: string; reason?: string }> = []
    server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', d => chunks.push(d))
      req.on('end', () => {
        if (req.url === '/__dsh_a2a/tasks/cancel' && req.method === 'POST') {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { task_id?: string; reason?: string }
          received.push(body)
          const id = body.task_id ?? ''
          let out: object
          if (id === 't-rem') out = { outcome: 'cleared', removed: true, steered: false }
          else if (id === 't-str') out = { outcome: 'cleared', removed: false, steered: true }
          else if (id === 't-unr') out = { outcome: 'cleared', removed: false, steered: false, unreachable: true }
          else out = { ...ledger.cancel(id, body.reason), removed: false, steered: false }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(out))
          return
        }
        res.writeHead(404); res.end('{}')
      })
    })
    await new Promise<void>(go => server!.listen(0, '127.0.0.1', go))
    const home = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`

    const rRem = await runCli(['task', 'cancel', 't-rem', '--reason', 'no longer needed', '--home', home])
    expect(rRem.code).toBe(0)
    expect(rRem.stdout).toContain('对方还没读，拿掉了')
    expect(received[0]).toEqual({ task_id: 't-rem', reason: 'no longer needed' })

    const rStr = await runCli(['task', 'cancel', 't-str', '--home', home])
    expect(rStr.code).toBe(0)
    expect(rStr.stdout).toContain('对方已经在做，叫它停了')

    const rUnr = await runCli(['task', 'cancel', 't-unr', '--home', home])
    expect(rUnr.code).toBe(0)
    expect(rUnr.stdout).toContain('对方那台联系不上')

    const rSet = await runCli(['task', 'cancel', 't-set', '--home', home])
    expect(rSet.code).toBe(0)
    expect(rSet.stdout).toContain('这条已经了结了')

    const r404 = await runCli(['task', 'cancel', 't-404', '--home', home])
    expect(r404.code).toBe(0)
    expect(r404.stdout).toContain('没找到这条任务')

    const rJson = await runCli(['task', 'cancel', 't-rem', '--json', '--home', home])
    expect(rJson.code).toBe(0)
    expect(JSON.parse(rJson.stdout)).toEqual({ outcome: 'cleared', removed: true, steered: false })

    const rBad = await runCli(['task', 'cancel', '--home', home])
    expect(rBad.code).not.toBe(0)
    expect(rBad.stderr).toContain('usage: a2a task cancel <task_id>')
  })
})
