// @vitest-environment node
/** #1088: which `GET /__dsh_a2a/superagent` parameters `a2a-net user state` sends; synthetic delegate and loopback host only. */
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'

const run = promisify(execFile)
const CLI = fileURLToPath(new URL('../../cli/a2a.mjs', import.meta.url))
const TOKEN = 'synthetic-state-trim'
const body = { tickets: [{ id: 't-open', title: 'Open work', stage: { stage: 'member' } }, { id: 't-done', title: 'Done work', ended: { outcome: 'completed' } }], memberTools: [] }

async function ask(args: string[], answer: unknown = body) {
  const urls: string[] = []
  const server = createServer((req, res) => { urls.push(req.url ?? ''); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(answer)) })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const base = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port
  // tmp/ is git-ignored, so a fresh checkout does not have it yet: make it before taking a directory from it.
  const scratchRoot = new URL('../../tmp/', import.meta.url).pathname
  mkdirSync(scratchRoot, { recursive: true })
  const home = mkdtempSync(join(scratchRoot, 'cli-state-'))
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'owner-delegates.json'), JSON.stringify({ homes: { [base]: { token: TOKEN } } }), { mode: 0o600 })
  try {
    const out = await run(process.execPath, [CLI, 'user', 'state', ...args, '--home', base], { env: { PATH: process.env.PATH, A2A_CLI_HOME: home, NODE_NO_WARNINGS: '1' } })
    return { stdout: out.stdout, params: new URL(urls[0]!, 'http://x').searchParams, count: urls.length }
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string }
    return { stdout: failed.stdout ?? '', stderr: failed.stderr ?? '', code: failed.code ?? 1, params: new URL(urls[0]!, 'http://x').searchParams, count: urls.length }
  } finally { server.closeAllConnections(); server.close() }
}

describe('#1088 user state parameters', () => {
  it('the plain listing asks only for the open tickets and the member tools, and still prints the open ones', async () => {
    const r = await ask(['--team', 'ops'])
    expect(r.count).toBe(1)
    expect(Object.fromEntries(r.params)).toEqual({ teamId: 'ops', open: '1', only: 'tickets,memberTools' })
    expect(r.stdout).toContain('t-open')
  })

  it('--json with no trimming flag asks for the whole state, as before', async () => {
    const r = await ask(['--team', 'ops', '--json'])
    expect(Object.fromEntries(r.params)).toEqual({ teamId: 'ops' })
  })

  it('--only, --open-only, --summary and --summary-max are sent as asked', async () => {
    const r = await ask(['--team', 'ops', '--only', 'health,executor,tickets', '--open-only', '--summary', '--summary-max', '200', '--json'])
    expect(Object.fromEntries(r.params)).toEqual({ teamId: 'ops', only: 'health,executor,tickets', open: '1', summary: '1', summaryMax: '200' })
  })

  it('a flag given alone is not widened by the plain-listing defaults', async () => {
    expect(Object.fromEntries((await ask(['--team', 'ops', '--only', 'health'])).params)).toEqual({ teamId: 'ops', only: 'health' })
    expect(Object.fromEntries((await ask(['--team', 'ops', '--open-only', '--json'])).params)).toEqual({ teamId: 'ops', open: '1' })
    expect(Object.fromEntries((await ask(['--team', 'ops', '--summary', '--json'])).params)).toEqual({ teamId: 'ops', summary: '1' })
  })

  it('prints the originClaim section line by line, names quoted (#64)', async () => {
    const originClaim = { since: '2026-12-07T00:00:00.000Z', dropped: 2, sources: [{ source: 'http://a.example.invalid', team: 'alpha', verified: true, bound: 3, unbound: 1, noEnvelope: 0 }, { source: 'beta', team: 'beta', verified: false, bound: 0, unbound: 0, noEnvelope: 4 }], uncountable: [{ source: 'this host', team: '示例队' }, { source: 'bad\u001b[2J', team: 'bad\u001b[2J', noEnvelope: 1 }] }
    const r = await ask(['--team', 'ops', '--only', 'originClaim'], { originClaim })
    expect(Object.fromEntries(r.params)).toEqual({ teamId: 'ops', only: 'originClaim' })
    expect(r.stdout.trimEnd().split('\n')).toEqual([
      'origin-claim  since 2026-12-07T00:00:00.000Z  not attributed 2',
      '  "http://a.example.invalid"  team "alpha"  bound 3  unbound 1  no-envelope 0',
      '  "beta"  team "beta" (claimed)  bound 0  unbound 0  no-envelope 4',
      '  uncountable  "this host"  team "示例队"',
      '  uncountable  "bad\\u001b[2J"  team "bad\\u001b[2J"  no-envelope 1',
    ])
  })

  it('an unreadable team history reported by the host makes the plain listing fail, not print an empty list', async () => {
    const r = await ask(['--team', 'ops'], { error: 'superagent store unreadable (Error: not a v1 superagent store)', tickets: [], memberTools: [] }) as { code?: number; stdout: string; stderr?: string }
    expect(r.code).not.toBe(undefined)
    expect(r.code).not.toBe(0)
    expect((r.stderr ?? '') + r.stdout).toContain('unreadable')
  })
})
