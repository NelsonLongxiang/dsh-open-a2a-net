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
const state = (idle = false, held = false, idleSweep = true) => ({ settings: { router: 'r', observers: ['o'], ...(idleSweep ? { idleSweep: true } : {}) },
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
  const scratchRoot = fileURLToPath(new URL('../../tmp/', import.meta.url))
  mkdirSync(scratchRoot, { recursive: true })
  const home = mkdtempSync(join(scratchRoot, 'cli-watch-'))
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'owner-delegates.json'), JSON.stringify({ homes: { [base]: { token: TOKEN } } }), { mode: 0o600 })
  const original = readFileSync(join(home, 'owner-delegates.json'), 'utf8')
  const children: ChildProcess[] = []
  const run = (args: string[], extraEnv: Record<string, string> = {}) => {
    const child = spawn(process.execPath, [CLI, ...args, '--home', base], { env: { PATH: process.env.PATH, A2A_CLI_HOME: home, NODE_NO_WARNINGS: '1', ...extraEnv } })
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

  it('a failed read after a good snapshot exits nonzero once retries exhaust, with no fake BACK/FREE or private body', async () => {
    const f = await fixture((n, _req, res) => n === 1 ? json(res, state(true, true)) : json(res, { error: 'PRIVATE_TEST_FAILURE' }, 503))
    try {
      const p = f.run(['user', 'watch', '--team', 't', '--interval', '1', '--json'], { A2A_RETRY_BASE_MS: '10' }), out = await p.ended
      expect(out.code).toBe(1)
      expect(out.stdout.trim().split(String.fromCharCode(10)).map(s => JSON.parse(s))).toMatchObject([{ type: 'IDLE', member: 'a' }])
      expect(out.stdout + out.stderr).not.toContain('PRIVATE_TEST_FAILURE')
      expect(out.stdout).not.toContain('BACK')
      expect(out.stderr).toContain('4 consecutive attempts')
      expect(f.requests).toHaveLength(5) // 1 good + 1 initial fail + 3 retries (default --max-retries 3)
    } finally { await f.close() }
  }, 20_000)

  it('validates required team, interval, max-retries and focus before any authenticated request', async () => {
    const f = await fixture((_n, _req, res) => json(res, state()))
    try {
      for (const args of [
        [],
        ['--team', 't', '--interval', '0'],
        ['--team', 't', '--interval', 'NaN'],
        ['--team', 't', '--focus', '['],
        ['--team', 't', '--max-retries', '-1'],
        ['--team', 't', '--max-retries', '1.5'],
        ['--team', 't', '--max-retries', '101'],
        ['--team', 't', '--max-retries', 'abc'],
        ['--team', 't', '--max-retries', ''],
      ]) {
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

  it('a denied initial read never publishes team data, retries, or falls back to another credential', async () => {
    const f = await fixture((_n, _req, res) => json(res, { error: 'not-authorized' }, 401))
    try {
      const out = await f.run(['user', 'watch', '--team', 't', '--max-retries', '5', '--json'], { A2A_RETRY_BASE_MS: '10' }).ended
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

  it('#924 S2-a: emits NOTE idle-sweep-off once when idleSweep is off, suppresses repeats, and notifies on toggle', async () => {
    const f = await fixture((n, _req, res) => {
      if (n <= 2) return json(res, state(false, false, false))
      if (n === 3) return json(res, state(false, false, true))
      return json(res, state(false, false, false))
    })
    try {
      const p = f.run(['user', 'watch', '--team', 't', '--interval', '1', '--json'])
      await p.until(() => (p.output.stdout.match(/idle-sweep-off/g) ?? []).length >= 2)
      p.child.kill('SIGTERM')
      const out = await p.ended
      expect(out.code).toBe(0)
      const events = out.stdout.trim().split(String.fromCharCode(10)).map(s => JSON.parse(s))
      expect(events).toMatchObject([
        { type: 'NOTE', reason: 'idle-sweep-off' },
        { type: 'FREE', member: 'a' },
        { type: 'NOTE', reason: 'idle-sweep-on' },
        { type: 'NOTE', reason: 'idle-sweep-off' },
      ])
      expect(events.some(e => e.type === 'IDLE')).toBe(false)
      expect(f.requests.length).toBeGreaterThanOrEqual(4)
    } finally { await f.close() }
  }, 25_000)

  it('#924 S2-a: text mode prints NOTE idle-sweep-off once when idleSweep is off', async () => {
    const f = await fixture((_n, _req, res) => json(res, state(false, false, false)))
    try {
      const p = f.run(['user', 'watch', '--team', 't', '--interval', '1'])
      await vi.waitFor(() => expect(f.requests.length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })
      p.child.kill('SIGTERM')
      const out = await p.ended
      expect(out.code).toBe(0)
      const lines = out.stdout.trim().split(String.fromCharCode(10))
      expect(lines).toHaveLength(2)
      expect(lines[0]).toMatch(/^NOTE idle-sweep-off /)
      expect(lines[1]).toBe('FREE a')
    } finally { await f.close() }
  }, 20_000)

  it('#924: emits NOTE idle-sweep-unreadable once while the host cannot read self-checks, then idle-sweep-on', async () => {
    const f = await fixture((n, _req, res) => {
      const s = state(false, false, true)
      return json(res, { ...s, executor: { ...s.executor, idleSweepReader: n > 3 } })
    })
    try {
      const p = f.run(['user', 'watch', '--team', 't', '--interval', '1', '--json'])
      await p.until(() => p.output.stdout.includes('idle-sweep-on'))
      p.child.kill('SIGTERM')
      const out = await p.ended
      expect(out.code).toBe(0)
      expect(out.stdout.trim().split(String.fromCharCode(10)).map(s => JSON.parse(s))).toMatchObject([
        { type: 'NOTE', reason: 'idle-sweep-unreadable' },
        { type: 'FREE', member: 'a' },
        { type: 'NOTE', reason: 'idle-sweep-on' },
      ])
    } finally { await f.close() }
  }, 25_000)

  it('#924 S2-b: retries transient 503s preserving previous state with no fake BACK/FREE or duplicate IDLE', async () => {
    const f = await fixture((n, _req, res) => {
      if (n === 1) return json(res, state(true, true, true))
      if (n === 2 || n === 3) return json(res, { error: 'PRIVATE_TRANSIENT_503' }, 503)
      if (n === 4) return json(res, state(true, true, true))
      return json(res, state(false, true, true))
    })
    try {
      const p = f.run(['user', 'watch', '--team', 't', '--interval', '1', '--max-retries', '2', '--json'], { A2A_RETRY_BASE_MS: '10' })
      await p.until(() => p.output.stdout.includes('BACK'))
      p.child.kill('SIGTERM')
      const out = await p.ended
      expect(out.code).toBe(0)
      const events = out.stdout.trim().split(String.fromCharCode(10)).map(s => JSON.parse(s))
      expect(events).toMatchObject([
        { type: 'IDLE', member: 'a', ticket: 't' },
        { type: 'BACK', member: 'a' },
      ])
      expect(out.stdout + out.stderr).not.toContain('PRIVATE_TRANSIENT_503')
      expect(f.requests.length).toBeGreaterThanOrEqual(5)
    } finally { await f.close() }
  }, 25_000)

  it('#924 S2-b: transient malformed snapshot preserves state and never emits spurious NOTE or fake FREE', async () => {
    const f = await fixture((n, _req, res) => {
      if (n === 1) return json(res, state(true, true, true))
      if (n === 2) return json(res, { settings: {}, error: 'PRIVATE_MALFORMED_BODY' }, 200)
      if (n === 3) return json(res, state(true, true, true))
      return json(res, state(false, true, true))
    })
    try {
      const p = f.run(['user', 'watch', '--team', 't', '--interval', '1', '--max-retries', '1', '--json'], { A2A_RETRY_BASE_MS: '10' })
      await p.until(() => p.output.stdout.includes('BACK'))
      p.child.kill('SIGTERM')
      const out = await p.ended
      expect(out.code).toBe(0)
      const events = out.stdout.trim().split(String.fromCharCode(10)).map(s => JSON.parse(s))
      expect(events).toMatchObject([
        { type: 'IDLE', member: 'a', ticket: 't' },
        { type: 'BACK', member: 'a' },
      ])
      expect(out.stdout).not.toContain('NOTE')
      expect(out.stdout + out.stderr).not.toContain('PRIVATE_MALFORMED_BODY')
    } finally { await f.close() }
  }, 25_000)

  it('#924 S2-b: --max-retries 0 exits on first 503; 403 and 302 redirects never retry', async () => {
    const f503 = await fixture((n, _req, res) => n === 1 ? json(res, state(true, true, true)) : json(res, { error: 'PRIVATE_FAIL' }, 503))
    try {
      const out = await f503.run(['user', 'watch', '--team', 't', '--interval', '1', '--max-retries', '0', '--json'], { A2A_RETRY_BASE_MS: '10' }).ended
      expect(out.code).toBe(1)
      expect(f503.requests).toHaveLength(2)
      expect(out.stderr).toContain('1 consecutive attempt')
      expect(out.stdout + out.stderr).not.toContain('PRIVATE_FAIL')
    } finally { await f503.close() }

    const f403 = await fixture((_n, _req, res) => json(res, { error: 'PRIVATE_SCOPE_REASON' }, 403))
    try {
      const out = await f403.run(['user', 'watch', '--team', 't', '--max-retries', '5', '--json'], { A2A_RETRY_BASE_MS: '10' }).ended
      expect(out.code).toBe(1)
      expect(f403.requests).toHaveLength(1)
      expect(out.stdout).toBe('')
      expect(out.stdout + out.stderr).not.toContain('PRIVATE_SCOPE_REASON')
    } finally { await f403.close() }

    const f302 = await fixture((_n, _req, res) => { res.writeHead(302, { Location: 'http://127.0.0.1:1/never' }); res.end() })
    try {
      const out = await f302.run(['user', 'watch', '--team', 't', '--max-retries', '5', '--json'], { A2A_RETRY_BASE_MS: '10' }).ended
      expect(out.code).toBe(1)
      expect(f302.requests).toHaveLength(1)
      expect(out.stdout).toBe('')
    } finally { await f302.close() }
  }, 25_000)

  it('#924 S2-b unit: userWatch applies exponential backoff, preserves state across failures, and resets counter on recovery', async () => {
    const { userWatch, watchOptions } = await import('../../cli/user-watch.mjs')
    const sleeps: number[] = []
    const emitted: string[] = []
    const controller = new AbortController()
    let calls = 0
    const read = async () => {
      calls += 1
      if (calls === 1) return state(true, true, true)
      if (calls === 2 || calls === 3) throw Error('transient blip')
      if (calls === 4) return state(true, true, true)
      if (calls === 5) throw Error('second blip after recovery')
      if (calls === 6) return state(false, true, true)
      controller.abort()
      return state(false, true, true)
    }
    const opts = watchOptions('t', '60', undefined, '2')
    await userWatch(read, opts, true, line => emitted.push(line), {
      signal: controller.signal,
      retryBaseMs: 1000,
      retryMaxDelayMs: 30_000,
      sleep: async (ms) => { sleeps.push(ms) },
    })
    expect(emitted.map(s => JSON.parse(s))).toMatchObject([
      { type: 'IDLE', member: 'a', ticket: 't' },
      { type: 'BACK', member: 'a' },
    ])
    // Poll 1 sleep (60s), retry 1 (1s), retry 2 (2s), recovery poll 4 sleep (60s), retry 1 after reset (1s), poll 6 sleep (60s)
    expect(sleeps).toEqual([60_000, 1000, 2000, 60_000, 1000, 60_000])
  })

  it('#924: reconnect deduplicates the same assignment and emits IDLE for a replacement on the same ticket', async () => {
    const { userWatch, watchOptions } = await import('../../cli/user-watch.mjs')
    const first = state(true, true)
    const replacement = state(true, true)
    replacement.executor.bindings[0]!.assignmentId = 'replacement'
    replacement.tickets[0]!.assignments[0]!.id = 'replacement'
    const polls = [first, null, first, null, replacement, replacement]
    const controller = new AbortController()
    const emitted: string[] = []
    await userWatch(async () => {
      if (polls.length === 0) {
        controller.abort()
        return replacement
      }
      const snapshot = polls.shift()
      if (snapshot === null) throw Error('transient read failure')
      return snapshot
    }, watchOptions('t'), true, line => emitted.push(line), {
      signal: controller.signal,
      sleep: async () => {},
    })
    const event = {
      type: 'IDLE', member: 'a', ticket: 't', title: 'Focus task', reason: 'session-orphan-stop', minutes: 5,
      report: { state: 'progress', summary: 'Only synthetic evidence' },
    }
    expect(emitted.map(line => JSON.parse(line))).toEqual([event, event])
  })

  it('#924 S2-b unit: caps exponential backoff at 30s, exits cleanly on abort during retry sleep, and sanitizes multiline failure reasons', async () => {
    const { userWatch, watchOptions } = await import('../../cli/user-watch.mjs')

    // W3 + W11: backoff caps at 30_000ms and multiline error reasons are collapsed to a single line.
    const cappedSleeps: number[] = []
    await expect(userWatch(
      async () => { throw Error('line1\r\nline2\nline3') },
      watchOptions('t', '60', undefined, '3'),
      true,
      () => {},
      {
        retryBaseMs: 10_000,
        sleep: async (ms) => { cappedSleeps.push(ms) },
      },
    )).rejects.toThrow('user watch: read failed after 4 consecutive attempts (line1 line2 line3)')
    expect(cappedSleeps).toEqual([10_000, 20_000, 30_000])

    // W10: aborting during retry backoff sleep resolves cleanly instead of throwing.
    const abortCtrl = new AbortController()
    await expect(userWatch(
      async () => { throw Error('transient') },
      watchOptions('t', '60', undefined, '3'),
      true,
      () => {},
      {
        signal: abortCtrl.signal,
        retryBaseMs: 1000,
        sleep: async (_ms, signal) => {
          abortCtrl.abort()
          expect(signal.aborted).toBe(true)
          throw Error('aborted during retry backoff')
        },
      },
    )).resolves.toBeUndefined()
  })
})
