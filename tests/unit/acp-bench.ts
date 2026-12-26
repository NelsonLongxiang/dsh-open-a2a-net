/** Shared helpers for ACP unit tests: isolated temp dirs, fake harness factory, process liveness check, and log reader. */
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { format } from 'node:util'
import type { AcpHarness } from '../../src/acp-harnesses.ts'
import type { AcpSession, AcpSessions } from '../../src/acp-sessions.ts'
import { mkdtempSync } from '../temp-dirs.ts'

export const AGENT = resolve('tests/fixtures/acp-agent.mjs')

export interface AcpTestEnv {
  readonly root: string
  readonly dir: string
  readonly home: string
  readonly work: string
  readonly logFile: string
  readonly warnings: string[]
  readonly log: { warn(fmt: string, ...args: unknown[]): void }
  harness(id: string, extraArgs?: readonly string[], overrides?: Partial<AcpHarness>): AcpHarness
  readLog(): Record<string, unknown>[]
}

export function makeEnv(prefix: string, cleanups: Array<() => Promise<void> | void>): AcpTestEnv {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'acp'), home = join(root, 'home'), work = join(root, 'work'), logFile = join(root, 'agent.jsonl')
  mkdirSync(home, { recursive: true }); mkdirSync(work, { recursive: true })
  const warnings: string[] = []
  const log = { warn(fmt: string, ...args: unknown[]) { warnings.push(format(fmt, ...args)) } }
  const harness = (id: string, extraArgs: readonly string[] = [], overrides: Partial<AcpHarness> = {}): AcpHarness => ({
    id,
    file: () => process.execPath,
    args: own => [AGENT, '--log', logFile, '--gemini-dir', own, ...extraArgs],
    ...overrides,
  })
  const readLog = () => existsSync(logFile)
    ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
    : []
  return { root, dir, home, work, logFile, warnings, log, harness, readLog }
}

export function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

export function sessionOf(acp: AcpSessions, id: string): AcpSession | undefined {
  return acp.list().find(row => row.id === id)
}
