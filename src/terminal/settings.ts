/** Machine-local opt-in, re-read before each action. Neither CLI nor MCP can change host policy. */
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { CLI_HANDLE_RE } from '../cli-deposit.ts'
import type { MachineTerminals } from './rules.ts'

export interface Binding {
  agent: string
  root: string
  /** Absolute, operator-provided paths. The host's already installed terminal-bash is also auto-resolved. */
  backend?: string
  python?: string
  gitBash?: string
  memoryMiB: number
  lifetimeMs: number
}
export interface Policy extends MachineTerminals {
  owner?: string
  binding?: Binding
  handIdleMs?: number
}
export const DEFAULT_HAND_IDLE_MS = 10 * 60_000
const closed: Policy = { on: false, sandboxed: false, trusted: new Set() }
const bounded = (n: unknown, min: number, max: number) => typeof n === 'number' && Number.isSafeInteger(n) && n >= min && n <= max

export function localPolicy(path: string, team: string, invalid?: () => void): Policy {
  try {
    if (statSync(path).size > 64 * 1024) throw Error()
    const raw = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
    if (typeof raw.teams !== 'object' || Array.isArray(raw.teams)
      || (raw.on !== undefined && typeof raw.on !== 'boolean')) throw Error()
    if (!Object.hasOwn(raw.teams, team)) return closed
    const entry = raw.teams[team]
    const { agent, root, trusted, owner } = entry
    const { backend, python, gitBash, memoryMiB = 512, lifetimeMs = 3_600_000, handIdleMs = DEFAULT_HAND_IDLE_MS } = raw
    if ((entry.on !== undefined && typeof entry.on !== 'boolean') || typeof agent !== 'string' || !agent || typeof root !== 'string' || !isAbsolute(root)
      || !Array.isArray(trusted) || !trusted.every(v => typeof v === 'string' && CLI_HANDLE_RE.test(v))
      || (owner !== undefined && (typeof owner !== 'string' || !CLI_HANDLE_RE.test(owner)))
      || ![backend, python, gitBash].every(v => v === undefined || (typeof v === 'string' && isAbsolute(v)))
      || !bounded(memoryMiB, 64, 65_536) || !bounded(lifetimeMs, 1_000, 86_400_000)
      || !bounded(handIdleMs, 1, 86_400_000)) throw Error()
    return {
      on: raw.on === true && (entry.on === undefined || entry.on === true), sandboxed: false, trusted: new Set<string>(trusted), owner,
      handIdleMs, binding: { agent, root, backend, python, gitBash, memoryMiB, lifetimeMs },
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') invalid?.()
    return closed
  }
}

/** Resolve links on both sides. This restricts the starting directory, not the shell's subsequent activity. */
export function initialFolder(root: string, folder: string): string | undefined {
  try {
    const base = realpathSync.native(root)
    const cwd = realpathSync.native(resolve(base, folder))
    const rel = relative(base, cwd)
    if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep) && statSync(cwd).isDirectory()) return cwd
  } catch { /* missing, inaccessible, or an invalid path */ }
}
