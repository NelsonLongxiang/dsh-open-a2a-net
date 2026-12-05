// @vitest-environment node
/** #924: synthetic delegate + loopback host only; never reads the operator's real identity or host. */
import { createServer } from 'node:http'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'

const CLI = fileURLToPath(new URL('../../cli/a2a.mjs', import.meta.url))
const TOKEN = 'synthetic-watch-only'
const state = (idle = false, held = false) => ({ settings: { router: 'r', observers: ['o'] },
  executor: { members: ['a', 'o'], bindings: held ? [{ member: 'a', ticketId: 't', assignmentId: 'as' }] : [] },
  tickets: [{ id: 't', title: 'Focus task', assignments: [{ id: 'as', report: { state: 'progress', summary: 'Only synthetic evidence' } }] }],
  health: idle ? [{ code: 'session-orphan-stop', session: 'a', ticketId: 't', minutes: 5 }] : [], memberTools: [] })

async function fixture(answer: (count: number, req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void) {
  let count = 0
  const requests: Array<{ method: string | undefined; url: string | undefined; delegate: string | string[] | undefined }> = []
  const server = createServer((req, res) => { requests.push({ method: req.method, url: req.url, delegate: req.headers['x-dsh-owner-delegate'] }); answer(++count, req, res) })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const base = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port
  // tmp/ is git-ignored, so a fresh checkout does not have it yet: make it before taking a directory from it.
  const scratchRoot = new URL('../../tmp/', import.meta.url).pathname
  mkdirSync(scratchRoot, { recursive: true })
  const home = mkdtempSync(join(scratchRoot, 'cli-watch-'))
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'owner-delegates.json'), JSON.stringify({ homes: { [base]: { token: TOKEN } } }), { mode: 0o600 })
  const original = readFileSync(join(home, 'owner-delegates.json'), 'utf8')
  const children: ChildProcess[] = []
  const run = (args: string[]) => {
    const child = spawn(process.execPath, [CLI, ...args, '--home', base], { env: { PATH: process.env.PATH, A2A_CLI_HOME: home, NODE_NO_WARNINGS: '1' } })
    children.push(child)
    const output = { stdout: '', stderr: '' }
    child.stdout!.on('data', b => { output.stdout += b }); child.stderr!.on('data', b => { output.stderr += b })
    const ended = once(child, 'exit').then(([code, signal]) => ({ code, signal, ...output }))
    const until = (predicate: () => boolean) => new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { clean(); reject(Error('watch output did not arrive')) }, 15_000)
      const check = () => { if (predicate()) { clean(); resolve() } }
      const early = () => { clean(); reject(Error('watch ended early: ' + output.stderr)) }
      function clean() { clearTimeout(timer); child.stdout!.off('data', check); child.off('exit', early) }
      child.stdout!.on('data', check); child.once('exit', early); check()
    })
    return { child, output, ended, until }
  }
  return { base, requests, run, unchanged: () => readFileSync(join(home, 'owner-delegates.json'), 'utf8') === original,
    close: async () => { for (const child of children) if (child.exitCode === null && child.signalCode === null) { child.kill('SIGTERM'); await once(child, 'exit') }; server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); rmSync(home, { recursive: true, force: true }) } }
}
const json = (res: import('node:http').ServerResponse, body: unknown, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)) }

describe('#924 user watch command', () => {
  it('GET-only JSON changes, unchanged polls suppressed, observer excluded, SIGTERM exits cleanly', async () => {
    const f = await fixture((n, _req, res) => json(res, n < 3 ? state(true, true) : state(false, true)))
    try {
      const p = f.run(['user', 'watch', '--team', 'team x', '--focus', 'Focus.*', '--interval', '1', '--json'])
      await p.until(() => p.output.stdout.includes('BACK'))
      p.child.kill('SIGTERM')
      const out = await p.ended
      expect(out.code).toBe(0)
      expect(out.stdout.trim().split(String.fromCharCode(10)).map(s => JSON.parse(s))).toMatchObject([{ type: 'IDLE', member: 'a', ticket: 't' }, { type: 'BACK', member: 'a' }])
      expect(f.requests.length).toBeGreaterThanOrEqual(3)
      expect(f.requests.every(r => r.method === 'GET' && r.url === '/__dsh_a2a/superagent?teamId=team%20x&only=settings,executor,tickets,health,memberTools' && r.delegate === TOKEN)).toBe(true)
      expect(out.stdout + out.stderr).not.toContain(TOKEN)
      expect(f.unchanged()).toBe(true)
    } finally { await f.close() }
  }, 25_000)

  it('a failed read after a good snapshot exits nonzero, with no fake BACK/FREE or private body', async () => {
    const f = await fixture((n, _req, res) => n === 1 ? json(res, state(true, true)) : json(res, { error: 'PRIVATE_TEST_FAILURE' }, 503))
    try {
      const p = f.run(['user', 'watch', '--team', 't', '--interval', '1', '--json']), out = await p.ended
      expect(out.code).toBe(1)
      expect(out.stdout.trim().split(String.fromCharCode(10)).map(s => JSON.parse(s))).toMatchObject([{ type: 'IDLE', member: 'a' }])
      expect(out.stdout + out.stderr).not.toContain('PRIVATE_TEST_FAILURE')
      expect(out.stdout).not.toContain('BACK')
    } finally { await f.close() }
  }, 20_000)

  it('validates required team, interval and focus before any authenticated request', async () => {
    const f = await fixture((_n, _req, res) => json(res, state()))
    try {
      for (const args of [[], ['--team', 't', '--interval', '0'], ['--team', 't', '--interval', 'NaN'], ['--team', 't', '--focus', '[']]) {
        const out = await f.run(['user', 'watch', ...args]).ended
        expect(out.code).toBe(2)
      }
      expect(f.requests).toEqual([])
    } finally { await f.close() }
  }, 20_000)

  it('SIGTERM aborts an in-flight read without waiting for its 30-second timeout', async () => {
    const f = await fixture(() => {})
    try {
      const p = f.run(['user', 'watch', '--team', 't'])
      await vi.waitFor(() => expect(f.requests).toHaveLength(1))
      p.child.kill('SIGTERM')
      const out = await p.ended
      expect(out.code).toBe(0)
      expect(out.stdout).toBe('')
    } finally { await f.close() }
  }, 10_000)

  it('a denied initial read never publishes team data or falls back to another credential', async () => {
    const f = await fixture((_n, _req, res) => json(res, { error: 'not-authorized' }, 401))
    try {
      const out = await f.run(['user', 'watch', '--team', 't', '--json']).ended
      expect(out.code).toBe(1)
      expect(out.stdout).toBe('')
      expect(f.requests).toHaveLength(1)
      expect(out.stdout + out.stderr).not.toContain(TOKEN)
      expect(f.unchanged()).toBe(true)
    } finally { await f.close() }
  }, 10_000)

  it('text mode stays line oriented and SIGINT ends the idle polling timer', async () => {
    const f = await fixture((_n, _req, res) => json(res, state()))
    try {
      const p = f.run(['user', 'watch', '--team', 't', '--interval', '60'])
      await p.until(() => p.output.stdout.includes('FREE a'))
      p.child.kill('SIGINT')
      const out = await p.ended
      expect(out.code).toBe(0)
      expect(out.stdout.trim()).toBe('FREE a')
      expect(f.requests).toHaveLength(1)
    } finally { await f.close() }
  }, 20_000)
})
