/** A DSH terminal-bash launch specification and lifecycle observations. No PTY or general shell runner here. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { ProcessFamily, processSnapshot } from './processes.ts'
import type { End } from './ledger.ts'
import type { Binding } from './settings.ts'

export class Guard {
  readonly shellPath: string
  readonly shellArgs: string[]
  readonly nestedPty = process.platform === 'linux' && existsSync('/usr/bin/bwrap') && existsSync('/usr/bin/script')
  private readonly control?: string
  private readonly until: number
  private family?: ProcessFamily

  constructor(private readonly binding: Binding, directory: string, folder: string) {
    this.until = Date.now() + binding.lifetimeMs
    if (process.platform === 'linux' || process.platform === 'darwin') {
      // Do not read or append to the host user's interactive shell history. Keep DSH's prompt markers.
      this.shellPath = '/usr/bin/env'
      const env = ['-u', 'BASH_ENV', '-u', 'ENV', 'HISTFILE=/dev/null', 'HISTSIZE=0', 'INPUTRC=/dev/null',
        'SHELL=/bin/bash', 'HOME=' + folder]
      const bash = ['/bin/bash', '--noprofile', '--norc', '-i']
      // PID namespace only. The filesystem and network are still the user's, so the trust policy stays on.
      this.shellArgs = this.nestedPty
        ? [...env, '/usr/bin/bwrap', '--unshare-pid', '--die-with-parent', '--new-session', '--bind', '/', '/',
          '--dev-bind', '/dev', '/dev', '--proc', '/proc', '--', '/usr/bin/script', '-qfec', bash.join(' '), '/dev/null']
        : [...env, ...bash]
      return
    }
    if (process.platform !== 'win32' || !binding.python || !binding.gitBash) throw Error()
    const bash = realpathSync.native(binding.gitBash)
    if (!/[\\/]usr[\\/]bin[\\/]bash\.exe$/i.test(bash) || !existsSync(join(dirname(bash), 'msys-2.0.dll'))) throw Error()
    this.shellPath = realpathSync.native(binding.python)
    if (!/^python(?:3(?:\.\d+)?)?\.exe$/i.test(basename(this.shellPath))) throw Error()
    const script = fileURLToPath(new URL('../../cli/terminal-guard.py', import.meta.url))
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    this.control = mkdtempSync(join(directory, 'job-'))
    this.shellArgs = ['-I', '-S', '-B', script, bash, String(process.pid), this.control, String(binding.memoryMiB), String(binding.lifetimeMs)]
  }

  private state(): 'running' | End | undefined {
    const path = join(this.control!, 'state')
    if (!existsSync(path)) return
    const value = JSON.parse(readFileSync(path, 'utf8'))
    if (value.running === true) return 'running'
    if (value.running === false && ['memory', 'deadline', 'host-gone', 'shell-exit', 'closed', 'cleanup-unconfirmed'].includes(value.reason)
      && Number.isSafeInteger(value.exitCode)) {
      const leftovers = Array.isArray(value.leftovers) ? value.leftovers.slice(0, 64)
        .filter((p: { pid: number; name: string }) => Number.isSafeInteger(p?.pid) && typeof p?.name === 'string')
        .map((p: { pid: number; name: string }) => ({ pid: p.pid, name: basename(p.name).slice(0, 128) })) : []
      return { reason: value.reason, ...(value.reason === 'closed' ? {} : { exitCode: value.exitCode }),
        ...(leftovers.length ? { leftovers } : {}) }
    }
    throw Error()
  }

  async ready(pid: unknown): Promise<void> {
    if (!this.control) {
      if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 2) throw Error()
      this.family = new ProcessFamily(pid)
      this.family.observe(await processSnapshot())
      return
    }
    const until = Date.now() + 4000
    while (Date.now() < until) {
      const state = this.state()
      if (state === 'running') return
      if (state) break
      await wait(25)
    }
    throw Error()
  }

  async poll(): Promise<End | undefined> {
    if (this.control) {
      const state = this.state()
      if (!state) throw Error()
      if (state !== 'running') return state
    } else {
      if (this.family!.observe(await processSnapshot()).bytes > this.binding.memoryMiB * 1024 * 1024) return { reason: 'memory' }
    }
    if (Date.now() > this.until + (this.control ? 1000 : 0)) return { reason: 'deadline', exitCode: 124 }
  }

  /** Request cleanup by the supervisor before asking DSH to release ConPTY. No PID-based kill. */
  async stop(): Promise<End> {
    if (!this.control) {
      if (!this.family) throw Error()
      this.family.observe(await processSnapshot())
      return { reason: 'closed' }
    }
    const until = Date.now() + 2600
    writeFileSync(join(this.control, 'stop'), '', { flag: 'a' })
    do {
      const state = this.state()
      if (state && state !== 'running') return state
      await wait(25)
    } while (Date.now() < until)
    return { reason: 'cleanup-unconfirmed' }
  }

  async confirm(end: End): Promise<End> {
    if (!this.family) return end
    const until = Date.now() + 2500
    for (;;) {
      const { alive } = this.family.observe(await processSnapshot())
      if (!alive.length) return end
      if (Date.now() > until) return { reason: 'cleanup-unconfirmed', leftovers: alive.slice(0, 64) }
      await wait(80)
    }
  }

  release(): void {
    if (!this.control) return
    for (const name of ['pending', 'state', 'stop', 'ready']) {
      try { unlinkSync(join(this.control, name)) } catch { /* already gone */ }
    }
    try { rmdirSync(this.control) } catch { /* never remove unknown entries */ }
  }
}
