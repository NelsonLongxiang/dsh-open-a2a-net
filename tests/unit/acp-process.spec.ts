// @vitest-environment node
/** One ACP child process over stdio: clean environment, malformed output isolation, timeouts, draining on exit, and process-group cleanup. */
import type { ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AcpProcess } from '../../src/acp-process.ts'
import { AGENT, isAlive, makeEnv } from './acp-bench.ts'

const INIT = { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 't', version: '1' } }
const WAIT = { timeout: 6_000, interval: 20 }
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => { while (cleanups.length) await cleanups.pop()!() })

describe('an ACP child process', () => {
  it('runs with a cleaned environment and its own A2A home', async () => {
    const e = makeEnv('acp-proc-env-', cleanups)
    const prev = process.env.A2A_TEST_SECRET_LEAK
    process.env.A2A_TEST_SECRET_LEAK = 'must-not-appear'
    try {
      const cliHome = join(e.dir, 'cli-home-1')
      const proc = new AcpProcess({
        file: process.execPath, args: [AGENT, '--log', e.logFile], cwd: e.work, home: e.home, cliHome,
        label: 'env', log: e.log, onRequest: () => undefined, onNotify: () => {}, onExit: () => {},
      })
      cleanups.push(() => proc.kill())
      await proc.request('initialize', INIT, 5_000)

      const boot = await vi.waitFor(() => {
        const found = e.readLog().find(r => r.event === 'boot')
        expect(found).toBeDefined()
        return found!
      }, WAIT)
      const env = boot.env as Record<string, string>
      const allowed = new Set(['HOME', 'USER', 'LOGNAME', 'LANG', 'TMPDIR', 'SHELL', 'TERM', 'PATH', 'A2A_CLI_HOME', 'A2A_ACP_SESSION'])
      for (const k of Object.keys(env).filter(k => k !== '__CF_USER_TEXT_ENCODING')) expect(allowed.has(k)).toBe(true)
      expect(env.A2A_TEST_SECRET_LEAK).toBeUndefined()
      expect(env.HOME).toBe(e.home)
      expect(env.A2A_CLI_HOME).toBe(cliHome)
      expect(env.A2A_ACP_SESSION).toBe('1')
      expect(env.PATH.split(':')).toContain(dirname(process.execPath))
      expect(env.PATH.split(':')).toContain(join(e.home, '.local', 'bin'))
      await proc.close(500)
    } finally {
      if (prev === undefined) delete process.env.A2A_TEST_SECRET_LEAK
      else process.env.A2A_TEST_SECRET_LEAK = prev
    }
  })

  it('refuses unknown requests from the harness and answers when a request handler throws', async () => {
    const e = makeEnv('acp-proc-req-', cleanups)
    const script = join(e.root, 'ask-host.mjs')
    writeFileSync(script, `import { createInterface } from 'node:readline'
const seen = new Map()
createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line)
  if ('id' in m && !('method' in m)) {
    const fn = seen.get(m.id); if (fn) { seen.delete(m.id); fn(m) }
    return
  }
  if (m.method === 'probe') {
    const ask = (id, method) => new Promise(resolve => {
      seen.set(id, resolve)
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: {} }) + '\\n')
    })
    Promise.all([ask(10, 'fs/read_text_file'), ask(11, 'explode/me')]).then(([r1, r2]) => {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { r1, r2 } }) + '\\n')
    })
  }
})`)
    const proc = new AcpProcess({
      file: process.execPath, args: [script], cwd: e.work, home: e.home, cliHome: e.dir, label: 'req', log: e.log,
      onRequest: method => { if (method === 'explode/me') throw new Error('handler boom'); return undefined },
      onNotify: () => {}, onExit: () => {},
    })
    cleanups.push(() => proc.kill())
    const out = await proc.request('probe', undefined, 5_000) as {
      r1: { error?: { code?: number } }
      r2: { error?: { code?: number } }
    }
    expect(out.r1.error?.code).toBe(-32601)
    expect(out.r2.error?.code).toBe(-32603)
    expect(e.warnings.some(w => w.includes('request handler failed'))).toBe(true)
    await proc.close(500)
  })

  it('isolates bad JSON, unknown response ids, throwing notify listeners, and broken pipes, logging each kind once and in short', async () => {
    const e = makeEnv('acp-proc-bad-', cleanups)
    let exited = false
    const proc = new AcpProcess({
      file: process.execPath, args: [AGENT, '--log', e.logFile, '--bad-lines', '--spam-bad-lines', '10'],
      cwd: e.work, home: e.home, cliHome: e.dir, label: 'bad', log: e.log,
      onRequest: () => undefined,
      onNotify: () => { throw new Error('N'.repeat(400)) },
      onExit: () => { exited = true },
    })
    cleanups.push(() => proc.kill())
    await proc.request('initialize', INIT, 5_000)

    await vi.waitFor(() => {
      expect(e.warnings.some(w => w.includes('invalid json'))).toBe(true)
      expect(e.warnings.some(w => w.includes('unexpected response'))).toBe(true)
      expect(e.warnings.some(w => w.includes('notify handler failed'))).toBe(true)
    }, WAIT)
    // Each warning key is logged only once per process, and long detail is clipped.
    expect(e.warnings.filter(w => w.includes('invalid json'))).toHaveLength(1)
    const notifyWarn = e.warnings.find(w => w.includes('notify handler failed'))!
    expect(notifyWarn).toContain('…')
    expect(notifyWarn).not.toContain('N'.repeat(250))

    // Errors on stdin/stdout/stderr or post-spawn child errors stay contained.
    const child = (proc as unknown as { child: ChildProcess }).child
    child.stdin?.emit('error', new Error('S'.repeat(400)))
    child.stdout?.emit('error', new Error('synthetic stdout err'))
    child.stderr?.emit('error', new Error('synthetic stderr err'))
    child.emit('error', new Error('synthetic post-spawn err'))
    expect(proc.alive).toBe(true)
    expect(exited).toBe(false)
    const stdinWarn = e.warnings.find(w => w.includes('stdin error'))!
    expect(stdinWarn).not.toContain('S'.repeat(250))
    await expect(proc.request('session/new', { cwd: e.work, mcpServers: [] }, 5_000)).resolves.toBeTruthy()
    await proc.close(500)
  })

  it('kills a process whose stdout line exceeds 32 MiB and rejects a binary that cannot start', async () => {
    const e = makeEnv('acp-proc-fail-', cleanups)
    let spawnErr: Error | undefined
    const broken = new AcpProcess({
      file: '/nonexistent/acp-binary-xyz', args: [], cwd: e.work, home: e.home, cliHome: e.dir,
      label: 'broken', log: e.log, onRequest: () => undefined, onNotify: () => {}, onExit: err => { spawnErr = err },
    })
    await expect(broken.request('initialize', INIT, 5_000)).rejects.toThrow()
    await vi.waitFor(() => { expect(spawnErr).toBeDefined() }, WAIT)
    expect(broken.alive).toBe(false)

    const proc = new AcpProcess({
      file: process.execPath, args: [AGENT, '--log', e.logFile], cwd: e.work, home: e.home, cliHome: e.dir,
      label: 'huge', log: e.log, onRequest: () => undefined, onNotify: () => {}, onExit: () => {},
    })
    cleanups.push(() => proc.kill())
    await proc.request('initialize', INIT, 5_000)
    const { sessionId } = await proc.request('session/new', { cwd: e.work, mcpServers: [] }, 5_000) as { sessionId: string }
    await expect(proc.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: '[[huge]]' }] }, 5_000)).rejects.toThrow(/32 MiB/)
    await vi.waitFor(() => { expect(proc.alive).toBe(false) }, WAIT)
    expect(e.warnings.some(w => w.includes('32 MiB'))).toBe(true)
  })

  it('times out a hanging request, force-kills a process that ignores SIGTERM, and reaps grandchildren that ignore SIGTERM', async () => {
    if (process.platform === 'win32') return
    const e = makeEnv('acp-proc-kill-', cleanups)

    // 1. Request timeout
    const hang = new AcpProcess({
      file: process.execPath, args: [AGENT, '--log', e.logFile, '--hang-method', 'initialize'],
      cwd: e.work, home: e.home, cliHome: e.dir, label: 'hang', log: e.log,
      onRequest: () => undefined, onNotify: () => {}, onExit: () => {},
    })
    cleanups.push(() => hang.kill())
    await expect(hang.request('initialize', INIT, 80)).rejects.toThrow(/timed out/)
    await hang.kill()

    // 2. Child that ignores stdin EOF and SIGTERM is escalated to SIGKILL by close()
    const stubborn = join(e.root, 'stubborn.mjs')
    writeFileSync(stubborn, `process.on('SIGTERM', () => {}); process.stdout.write('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}\\n'); setInterval(() => {}, 60000)`)
    const sp = new AcpProcess({
      file: process.execPath, args: [stubborn], cwd: e.work, home: e.home, cliHome: e.dir, label: 'stubborn', log: e.log,
      onRequest: () => undefined, onNotify: () => {}, onExit: () => {},
    })
    cleanups.push(() => sp.kill())
    const spPid = sp.pid!
    await sp.request('initialize', INIT, 5_000)
    await sp.close(50)
    expect(isAlive(spPid)).toBe(false)

    // 3. Grandchild that ignores SIGTERM is killed with SIGKILL on close(), and an ordinary grandchild ends when its parent exits
    const gcProc = new AcpProcess({
      file: process.execPath, args: [AGENT, '--log', e.logFile, '--spawn-grandchild', '--grandchild-ignore-term'],
      cwd: e.work, home: e.home, cliHome: e.dir, label: 'gc-stubborn', log: e.log,
      onRequest: () => undefined, onNotify: () => {}, onExit: () => {},
    })
    cleanups.push(() => gcProc.kill())
    await gcProc.request('initialize', INIT, 5_000)
    const gcPid = await vi.waitFor(() => {
      const row = e.readLog().find(r => r.event === 'grandchild')
      expect(row).toBeDefined()
      return Number(row!.grandchildPid)
    }, WAIT)
    expect(isAlive(gcPid)).toBe(true)
    await gcProc.close(50)
    await vi.waitFor(() => { expect(isAlive(gcPid)).toBe(false) }, WAIT)

    // 4. Child exiting on its own still sends SIGTERM to its process group (killing ordinary grandchild)
    const selfExit = join(e.root, 'self-exit.mjs')
    const marker = join(e.root, 'gc.pid')
    writeFileSync(selfExit, `import { spawn } from 'node:child_process'; import { writeFileSync } from 'node:fs'
const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' }); g.unref()
writeFileSync(${JSON.stringify(marker)}, String(g.pid)); process.exit(0)`)
    let ended = false
    const se = new AcpProcess({
      file: process.execPath, args: [selfExit], cwd: e.work, home: e.home, cliHome: e.dir, label: 'self-exit', log: e.log,
      onRequest: () => undefined, onNotify: () => {}, onExit: () => { ended = true },
    })
    cleanups.push(() => se.kill())
    await vi.waitFor(() => { expect(ended).toBe(true); expect(existsSync(marker)).toBe(true) }, WAIT)
    const childGc = Number(await vi.waitFor(() => {
      const text = readFileSync(marker, 'utf8').trim()
      expect(text).not.toBe('')
      return text
    }, WAIT))
    await vi.waitFor(() => { expect(isAlive(childGc)).toBe(false) }, WAIT)
  })

  it('drains a multi-megabyte reply and a trailing line without newline before exit, without stalling on a grandchild holding stdout', async () => {
    const e = makeEnv('acp-proc-drain-', cleanups)

    // 1. Multi-megabyte reply written right before process.exit(0) (pipe still holds unread bytes on exit)
    const bigExit = join(e.root, 'big-exit.mjs')
    writeFileSync(bigExit, `import { createInterface } from 'node:readline'
const pad = 'x'.repeat(2 * 1024 * 1024)
createInterface({ input: process.stdin }).on('line', l => {
  const m = JSON.parse(l)
  if (m.method === 'session/prompt') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', echo: m.params?.n, size: pad.length, pad } }) + '\\n', () => process.exit(0))
  }
})`)
    for (let i = 0; i < 5; i++) {
      const p = new AcpProcess({
        file: process.execPath, args: [bigExit], cwd: e.work, home: e.home, cliHome: e.dir, label: `big-${i}`,
        log: e.log, onRequest: () => undefined, onNotify: () => {}, onExit: () => {},
      })
      const res = await p.request('session/prompt', { n: i }, 5_000) as { stopReason?: string; echo?: number; size?: number }
      expect(res.stopReason).toBe('end_turn')
      expect(res.echo).toBe(i)
      expect(res.size).toBe(2 * 1024 * 1024)
      await p.close(0)
    }

    // 2. Final JSON-RPC reply without a trailing newline before exit
    const noNl = join(e.root, 'no-nl.mjs')
    writeFileSync(noNl, `import { createInterface } from 'node:readline'
createInterface({ input: process.stdin }).on('line', l => {
  const m = JSON.parse(l)
  if (m.method === 'session/prompt') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', noNewline: true } }), () => process.exit(0))
  }
})`)
    const pNoNl = new AcpProcess({
      file: process.execPath, args: [noNl], cwd: e.work, home: e.home, cliHome: e.dir, label: 'no-nl',
      log: e.log, onRequest: () => undefined, onNotify: () => {}, onExit: () => {},
    })
    await expect(pNoNl.request('session/prompt', {}, 5_000)).resolves.toEqual({ stopReason: 'end_turn', noNewline: true })
    await pNoNl.close(0)

    // 3. Grandchild holding stdout open (and ignoring SIGTERM) must not prevent onExit from firing before the grandchild exits
    const leakPipe = join(e.root, 'leak-pipe.mjs')
    const gcPidFile = join(e.root, 'leak-gc.pid')
    writeFileSync(leakPipe, `import { spawn } from 'node:child_process'; import { writeFileSync } from 'node:fs'
const g = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 60000)'], { stdio: ['ignore', 'inherit', 'ignore'] })
g.unref(); writeFileSync(${JSON.stringify(gcPidFile)}, String(g.pid)); process.exit(0)`)
    let exited = false
    const lp = new AcpProcess({
      file: process.execPath, args: [leakPipe], cwd: e.work, home: e.home, cliHome: e.dir, label: 'leak',
      log: e.log, onRequest: () => undefined, onNotify: () => {}, onExit: () => { exited = true },
    })
    cleanups.push(() => lp.close(0))
    // Order check (no wall-clock comparison): onExit fires while the pipe-holding grandchild is still alive.
    await vi.waitFor(() => { expect(exited).toBe(true) }, WAIT)
    const leakGc = Number(readFileSync(gcPidFile, 'utf8').trim())
    expect(isAlive(leakGc)).toBe(true)
    await lp.close(0)
    await vi.waitFor(() => { expect(isAlive(leakGc)).toBe(false) }, WAIT)
  })
})
