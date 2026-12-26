/**
 * One ACP child process talking line-delimited JSON-RPC 2.0 over stdio, isolated so malformed output or broken pipes stay local.
 * @module @nelsonlongxiang/dsh-open-a2a-net/acp-process
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { delimiter, dirname, join } from 'node:path'
import { unattended } from './unattended.ts'

/** Maximum stdout line length before the process is killed to protect host memory. */
export const MAX_LINE_BYTES = 32 * 1024 * 1024
/** Max time to drain already-buffered stdout after the child exits (guards against grandchildren holding the pipe). */
const EXIT_DRAIN_MS = 250
const PASS_ENV = ['USER', 'LOGNAME', 'LANG', 'TMPDIR', 'SHELL', 'TERM'] as const
const IS_WIN = process.platform === 'win32'

export const clip = (text: string, max = 200): string => text.length > max ? `${text.slice(0, max)}…` : text
export class AcpRpcError extends Error {
  constructor(readonly code: number, message: string) { super(message); this.name = 'AcpRpcError' }
}
export interface AcpProcessOptions {
  readonly file: string; readonly args: readonly string[]; readonly cwd: string
  readonly home: string; readonly cliHome: string; readonly label: string
  readonly log: { warn(format: string, ...args: unknown[]): void }
  /** Return undefined to reply with JSON-RPC -32601 (method not found). */
  readonly onRequest: (method: string, params: unknown) => Promise<unknown> | unknown
  readonly onNotify: (method: string, params: unknown) => void
  readonly onExit: (error?: Error) => void
}

function buildEnv(home: string, cliHome: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { HOME: home, A2A_CLI_HOME: cliHome, A2A_ACP_SESSION: '1' }
  for (const key of PASS_ENV) if (process.env[key] !== undefined) env[key] = process.env[key]
  env.PATH = [...new Set([dirname(process.execPath), join(home, '.local', 'bin'), ...(process.env.PATH ?? '').split(delimiter)].filter(Boolean))].join(delimiter)
  return env
}

export class AcpProcess {
  private readonly child: ChildProcess
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer?: NodeJS.Timeout }>()
  private readonly warned = new Set<string>()
  private readonly exited: Promise<void>
  private resolveExited!: () => void
  private nextId = 1; private dead = false; private childExited = false; private stdoutClosed = false; private drainTimer?: NodeJS.Timeout; private chunks: Buffer[] = []; private buffered = 0

  constructor(private readonly options: AcpProcessOptions) {
    this.exited = new Promise<void>(resolve => { this.resolveExited = resolve })
    // `detached` creates a POSIX process group so stopping or reaping also clears spawned grandchildren.
    this.child = spawn(options.file, [...options.args], { cwd: options.cwd, env: buildEnv(options.home, options.cliHome), stdio: ['pipe', 'pipe', 'pipe'], detached: !IS_WIN })
    this.child.stderr?.on('error', err => { this.warnOnce('stderr', 'stderr error', err.message) })
    this.child.stderr?.resume()
    this.child.stdout?.on('error', err => { this.warnOnce('stdout', 'stdout error', err.message) })
    this.child.stdout?.on('data', (chunk: Buffer) => { this.onStdout(chunk) })
    const onStdoutDone = () => {
      this.stdoutClosed = true
      if (this.childExited) this.finish()
    }
    this.child.stdout?.on('end', onStdoutDone)
    this.child.stdout?.on('close', onStdoutDone)
    this.child.stdin?.on('error', err => { this.warnOnce('stdin', 'stdin error', err.message) })
    this.child.on('error', err => {
      // Post-spawn errors (e.g. failed kill) do not mean the child exited.
      if (this.child.pid !== undefined && this.child.exitCode === null && this.child.signalCode === null) { this.warnOnce('child', 'child error', err.message); return }
      this.finish(err)
    })
    this.child.on('exit', () => {
      this.childExited = true
      if (this.stdoutClosed || !this.child.stdout || this.child.stdout.readableEnded || this.child.stdout.destroyed) { this.finish(); return }
      this.drainTimer = setTimeout(() => { this.finish() }, EXIT_DRAIN_MS)
      this.drainTimer.unref?.()
    })
  }

  get alive(): boolean { return !this.dead && !this.childExited }
  get pid(): number | undefined { return this.child.pid }

  request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown> {
    if (this.dead || this.childExited) return Promise.reject(new Error('ACP process is not running'))
    const id = this.nextId++
    return new Promise<unknown>((resolve, reject) => {
      const timer = timeoutMs !== undefined ? setTimeout(() => { if (this.pending.delete(id)) reject(new Error(`ACP ${method} timed out after ${timeoutMs}ms`)) }, timeoutMs) : undefined
      this.pending.set(id, { resolve, reject, timer })
      if (!this.write({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) })) {
        this.pending.delete(id); if (timer) clearTimeout(timer); reject(new Error('ACP stdin is closed'))
      }
    })
  }

  notify(method: string, params?: unknown): void { this.write({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) }) }

  /** Close stdin and wait up to `graceMs` before signalling the process group (`graceMs = 0` kills promptly). */
  async close(graceMs = 5_000): Promise<void> {
    if (!this.dead) {
      try { this.child.stdin?.end() } catch { /* already closed */ }
      let force: NodeJS.Timeout | undefined
      const escalate = () => { if (!this.dead) { this.signal('SIGTERM'); force = setTimeout(() => { if (!this.dead) this.signal('SIGKILL') }, 500) } }
      const term = graceMs > 0 ? setTimeout(escalate, graceMs) : (escalate(), undefined)
      await this.exited; if (term) clearTimeout(term); if (force) clearTimeout(force)
    }
    const pid = this.child.pid
    if (IS_WIN || !pid) return
    const deadline = Date.now() + 500
    while (Date.now() < deadline) { try { process.kill(-pid, 0) } catch { return }; await new Promise(r => setTimeout(r, 15)) }
    try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ }
  }

  kill(): Promise<void> { return this.close(0) }

  private signal(sig: NodeJS.Signals): void {
    try { if (!IS_WIN && this.child.pid) process.kill(-this.child.pid, sig); else this.child.kill(sig) } catch { /* gone */ }
  }

  private write(payload: object): boolean {
    const stdin = this.child.stdin
    if (this.dead || this.childExited || !stdin || stdin.destroyed || !stdin.writable) return false
    try { stdin.write(`${JSON.stringify(payload)}\n`, err => { if (err) this.warnOnce('stdin-write', 'stdin write failed', err.message) }); return true }
    catch (err) { this.warnOnce('stdin-throw', 'stdin write threw', err instanceof Error ? err.message : String(err)); return false }
  }

  private onStdout(chunk: Buffer): void {
    if (this.dead) return
    for (let offset = 0; offset < chunk.length;) {
      const nl = chunk.indexOf(0x0a, offset), part = nl === -1 ? chunk.subarray(offset) : chunk.subarray(offset, nl)
      if (this.buffered + part.length > MAX_LINE_BYTES) {
        this.chunks = []; this.buffered = 0; this.warnOnce('overflow', 'stdout exceeded 32 MiB', 'terminating process')
        this.rejectAll(new Error('ACP stdout line exceeded 32 MiB')); this.signal('SIGKILL'); return
      }
      if (nl === -1) { this.chunks.push(part); this.buffered += part.length; return }
      const raw = this.chunks.length ? Buffer.concat([...this.chunks, part]) : part
      this.chunks = []; this.buffered = 0; offset = nl + 1
      const line = (raw.length > 0 && raw[raw.length - 1] === 0x0d ? raw.subarray(0, -1) : raw).toString('utf8')
      if (line.trim()) this.handleLine(line)
    }
  }

  private handleLine(line: string): void {
    let msg: unknown
    try { msg = JSON.parse(line) } catch { this.warnOnce('bad-json', 'malformed stdout', 'invalid json'); return }
    if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) { this.warnOnce('non-obj', 'malformed stdout', 'non-object frame'); return }
    const frame = msg as Record<string, unknown>, hasId = 'id' in frame && frame.id !== null && frame.id !== undefined
    if (hasId && !('method' in frame)) {
      const waiter = this.pending.get(Number(frame.id))
      if (!waiter) { this.warnOnce('bad-id', 'unexpected response', 'unknown or duplicate id'); return }
      this.pending.delete(Number(frame.id)); if (waiter.timer) clearTimeout(waiter.timer)
      if ('error' in frame && frame.error !== null && typeof frame.error === 'object') {
        const e = frame.error as { code?: unknown; message?: unknown }
        waiter.reject(new AcpRpcError(typeof e.code === 'number' ? e.code : -32603, typeof e.message === 'string' ? e.message : 'RPC error'))
      } else waiter.resolve(frame.result)
      return
    }
    if (typeof frame.method !== 'string') { this.warnOnce('no-method', 'malformed stdout', 'missing method'); return }
    if (hasId) {
      const reqId = frame.id, method = frame.method, params = frame.params
      unattended(this.options.log, `acp ${this.options.label} request`, async () => {
        let res: unknown
        try { res = await this.options.onRequest(method, params) }
        catch (err) { this.warnOnce('req-err', 'request handler failed', err instanceof Error ? err.message : String(err)); this.write({ jsonrpc: '2.0', id: reqId, error: { code: -32603, message: 'Internal error' } }); return }
        this.write(res === undefined ? { jsonrpc: '2.0', id: reqId, error: { code: -32601, message: 'Method not found' } } : { jsonrpc: '2.0', id: reqId, result: res })
      })
      return
    }
    try { this.options.onNotify(frame.method, frame.params) } catch (err) { this.warnOnce('notify-err', 'notify handler failed', err instanceof Error ? err.message : String(err)) }
  }

  private finish(error?: Error): void {
    if (this.dead) return
    if (this.drainTimer) { clearTimeout(this.drainTimer); this.drainTimer = undefined }
    if (!error && this.chunks.length > 0) {
      const tail = Buffer.concat(this.chunks).toString('utf8').replace(/\r$/, '')
      this.chunks = []; this.buffered = 0
      if (tail.trim()) this.handleLine(tail)
    }
    this.dead = true; this.chunks = []; this.buffered = 0
    try { this.child.stdout?.destroy() } catch { /* already closed */ }
    if (error) this.warnOnce('proc-err', 'process error', error.message)
    this.rejectAll(error ?? new Error('ACP process exited')); this.resolveExited()
    if (!IS_WIN && this.child.pid) try { process.kill(-this.child.pid, 'SIGTERM') } catch { /* group empty */ }
    try { this.options.onExit(error) } catch (err) { this.warnOnce('exit-err', 'exit handler failed', err instanceof Error ? err.message : String(err)) }
  }

  private rejectAll(error: Error): void { for (const w of this.pending.values()) { if (w.timer) clearTimeout(w.timer); w.reject(error) }; this.pending.clear() }
  private warnOnce(key: string, what: string, detail: string): void { if (!this.warned.has(key)) { this.warned.add(key); this.options.log.warn('acp %s: %s (%s)', this.options.label, what, clip(detail)) } }
}
