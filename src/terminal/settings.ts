/** Machine-local opt-in, re-read before each action. Neither CLI nor MCP can change host policy. */
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { CLI_HANDLE_RE } from '../cli-deposit.ts'
import { cliHomeOrigin } from '../cli-home.ts'
import { hostKeyFingerprint } from '../pair-intake.ts'
import type { MachineTerminals } from './rules.ts'

export interface Binding {
  agent: string
  root?: string
  /** The workspace service supplies the directory for disk teams. Never accept a drive from the caller. */
  disk?: boolean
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
  /** Host-pinned public keys of remote CLIs. A handle and a carrier's signature alone are not proof. */
  remoteKeys?: ReadonlyMap<string, string>
}
export const DEFAULT_HAND_IDLE_MS = 10 * 60_000
const closed: Policy = { on: false, sandboxed: false, trusted: new Set() }
const bounded = (n: unknown, min: number, max: number) => typeof n === 'number' && Number.isSafeInteger(n) && n >= min && n <= max

function settings(path: string) {
  if (statSync(path).size > 64 * 1024) throw Error()
  const raw = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
  if (typeof raw.teams !== 'object' || Array.isArray(raw.teams)
    || (raw.on !== undefined && typeof raw.on !== 'boolean')) throw Error()
  return raw
}

/** Web viewing is opt-in even on a host that already shares Bash with its team. */
export function ownerReadEnabled(path: string): boolean {
  try {
    const raw = settings(path)
    return raw.on === true && raw.ownerRead === true && !!raw.teams
  } catch { return false }
}

/** An explicit one-hop destination per team. The URL in a client request can only confirm it. */
export function terminalDestination(path: string, team: string, invalid?: () => void): string | undefined {
  try {
    const raw = settings(path)
    if (raw.on !== true || !Object.hasOwn(raw.teams, team)) return
    const row = raw.teams[team]
    if (row.peer === undefined || row.on === false) return
    const peer = cliHomeOrigin(row.peer)
    if (!peer || (row.on !== undefined && row.on !== true) || !Object.keys(row).every(k => k === 'peer' || k === 'on')) throw Error()
    return peer
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') invalid?.()
  }
}

export function localPolicy(path: string, team: string, invalid?: () => void): Policy {
  try {
    const raw = settings(path)
    if (!Object.hasOwn(raw.teams, team)) return closed
    const entry = raw.teams[team]
    const { agent, root, disk, trusted, owner, remoteKeys = {} } = entry
    if (entry.peer !== undefined) return closed
    if (!remoteKeys || typeof remoteKeys !== 'object' || Array.isArray(remoteKeys)) throw Error()
    const keys = new Map<string, string>()
    for (const [handle, key] of Object.entries(remoteKeys)) {
      if (!CLI_HANDLE_RE.test(handle) || typeof key !== 'string' || key.length > 200 || !hostKeyFingerprint(key)) throw Error()
      keys.set(handle, key)
    }
    const { backend, python, gitBash, memoryMiB = 512, lifetimeMs = 3_600_000, handIdleMs = DEFAULT_HAND_IDLE_MS } = raw
    if ((entry.on !== undefined && typeof entry.on !== 'boolean') || typeof agent !== 'string' || !agent
      || (disk !== undefined && typeof disk !== 'boolean')
      || (disk ? root !== undefined : typeof root !== 'string' || !isAbsolute(root))
      || !Array.isArray(trusted) || !trusted.every(v => typeof v === 'string' && CLI_HANDLE_RE.test(v))
      || (owner !== undefined && (typeof owner !== 'string' || !CLI_HANDLE_RE.test(owner)))
      || ![backend, python, gitBash].every(v => v === undefined || (typeof v === 'string' && isAbsolute(v)))
      || !bounded(memoryMiB, 64, 65_536) || !bounded(lifetimeMs, 1_000, 86_400_000)
      || !bounded(handIdleMs, 1, 86_400_000)) throw Error()
    return {
      on: raw.on === true && (entry.on === undefined || entry.on === true), sandboxed: false, trusted: new Set<string>(trusted), owner,
      handIdleMs, remoteKeys: keys, binding: { agent, root, ...(disk && { disk: true }), backend, python, gitBash, memoryMiB, lifetimeMs },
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

/** Only called on a root acquired from the disk. WinFsp supports realpathSync but can reject .native().
 * Reject both Windows and POSIX absolute, drive-relative, traversal, stream and link components. */
export function initialDiskFolder(root: string, folder: string): string | undefined {
  if (!root || !isAbsolute(root) || !folder || isAbsolute(folder)) return
  try {
    const checked = (dir: string) => {
      const info = lstatSync(dir)
      if (!info.isDirectory() || info.isSymbolicLink()) throw Error()
      const canonical = realpathSync(dir)
      if (relative(dir, canonical) !== '') throw Error()
      return canonical
    }
    let cwd = checked(root)
    if (folder === '.') return cwd
    for (const part of folder.split(/[\\/]/)) {
      if (!part || /[:*?"<>|\x00-\x1f\x7f]|[. ]$/u.test(part) ||
        /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(part)) return
      cwd = checked(resolve(cwd, part))
    }
    const rel = relative(root, cwd)
    if (rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) return cwd
  } catch { /* directory removed, inaccessible or a link */ }
}
