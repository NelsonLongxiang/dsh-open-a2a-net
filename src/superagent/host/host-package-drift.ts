/**
 * #1442: Read-only detection of version drift between the running `@deepseek-ai/dsh` host process
 * and the global `@deepseek-ai/dsh` package on disk.
 *
 * When a host is running e.g. `0.2.2-rc.5` and an unpinned global install overwrites the global
 * `@deepseek-ai/dsh` package on disk with `0.3.0-rc.3`, subsequent `run_code` workers launch the
 * newer on-disk bootstrap against the older in-memory PTC Host and fail with
 * `bootstrap protocol mismatch`.
 *
 * Strictly read-only: never installs, uninstalls, rewrites files, spawns package managers, or
 * restarts the host. Captures the running host version once at startup and compares it against
 * on-disk global installations on demand.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/host-package-drift
 */

import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir as osHomedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'

/** The global host package whose version must match the running host process. */
export const HOST_PACKAGE = '@deepseek-ai/dsh'

/** The desktop host wrapper package that boots a bundled `@deepseek-ai/dsh` sibling. */
const DESKTOP_HOST_PACKAGE = '@deepseek-ai/dsh-desktop-host'

/** Safe package version token: prevents shell metacharacters in suggested reinstall commands. */
const SAFE_HOST_VERSION = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/

export type HostPackageManager = 'npm' | 'pnpm'

/** Frozen snapshot of the running host captured once at plugin startup. */
export interface RunningHostSnapshot {
  readonly package: typeof HOST_PACKAGE
  /** Version read once at boot (kept in memory even if the on-disk package is overwritten later). */
  readonly version: string
  /** Resolved package directory of `@deepseek-ai/dsh` at boot. */
  readonly root: string
  /** Unresolved entrypoint (`process.argv[1]`) at boot, used to detect symlink retargeting. */
  readonly entryPath?: string
}

/** Read-only check result exposed in `node status`, `/__dsh_a2a/state`, and superagent health. */
export interface HostPackageDriftReading {
  readonly ok: boolean
  readonly status: 'ok' | 'mismatch' | 'unavailable'
  readonly drift: boolean
  readonly package: typeof HOST_PACKAGE
  readonly runningVersion: string | null
  readonly diskVersion: string | null
  readonly diskPath?: string
  readonly packageManager?: HostPackageManager
  readonly reinstallCommand?: string
}

export interface CaptureRunningHostOptions {
  readonly argv1?: string | undefined
}

export interface CheckHostPackageDriftOptions {
  readonly execPath?: string
  readonly platform?: NodeJS.Platform
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly homedir?: string
  /** Optional extra global `node_modules` directories (for deterministic tests). */
  readonly extraGlobalNodeModules?: readonly string[]
}

const isSafeVersion = (version: string): boolean => SAFE_HOST_VERSION.test(version) && !version.includes('..')

const safeRealpath = (path: string): string | undefined => {
  try { return realpathSync(path) } catch { return undefined }
}

interface PackageIdentity {
  readonly root: string
  readonly name: string
  readonly version: string
}

function readPackageAt(dir: string): PackageIdentity | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: unknown; version?: unknown }
    if (typeof raw.name !== 'string' || typeof raw.version !== 'string') return undefined
    const version = raw.version.trim()
    if (version === '') return undefined
    return { root: dir, name: raw.name, version }
  } catch {
    return undefined
  }
}

function readHostPackageAt(dir: string): { readonly root: string; readonly version: string } | undefined {
  const pkg = readPackageAt(dir)
  if (pkg === undefined || pkg.name !== HOST_PACKAGE) return undefined
  return { root: pkg.root, version: pkg.version }
}

/**
 * Walk upward from `startPath` to locate `@deepseek-ai/dsh`.
 * Handles both direct `@deepseek-ai/dsh` entrypoints and `@deepseek-ai/dsh-desktop-host` wrappers
 * whose sibling `node_modules/@deepseek-ai/dsh` holds the host package.
 */
function findHostPackageUpward(startPath: string): { readonly root: string; readonly version: string } | undefined {
  let at = startPath
  try {
    if (!existsSync(join(at, 'package.json'))) at = dirname(at)
  } catch {
    at = dirname(at)
  }
  for (;;) {
    const pkg = readPackageAt(at)
    if (pkg !== undefined) {
      if (pkg.name === HOST_PACKAGE) return { root: pkg.root, version: pkg.version }
      if (pkg.name === DESKTOP_HOST_PACKAGE) {
        return readHostPackageAt(resolve(at, '..', 'dsh'))
          ?? readHostPackageAt(join(at, 'node_modules', '@deepseek-ai', 'dsh'))
      }
      // Stop at the nearest owning package: an unrelated script (e.g. vitest or a2a-net)
      // must never claim a parent repo's dependency as a running DSH host.
      return undefined
    }
    const up = dirname(at)
    if (up === at) return undefined
    at = up
  }
}

/** Infer whether a global installation directory is managed by pnpm or npm. */
export function detectHostPackageManager(pkgRoot: string): HostPackageManager {
  const normalized = pkgRoot.replace(/\\/g, '/').toLowerCase()
  if (
    normalized.includes('/.pnpm/')
    || normalized.includes('/pnpm/global/')
    || normalized.includes('/pnpm-global/')
    || normalized.includes('/.local/share/pnpm/')
    || normalized.includes('/library/pnpm/')
  ) {
    return 'pnpm'
  }
  return 'npm'
}

/** Build a version-pinned global reinstall command for the running host version, or undefined if unsafe. */
export function hostReinstallCommand(runningVersion: string, packageManager: HostPackageManager): string | undefined {
  if (!isSafeVersion(runningVersion)) return undefined
  return packageManager === 'pnpm'
    ? `pnpm add -g ${HOST_PACKAGE}@${runningVersion}`
    : `npm install -g ${HOST_PACKAGE}@${runningVersion}`
}

/**
 * Snapshot the running `@deepseek-ai/dsh` host version once at startup.
 * Returns `undefined` when this process was not launched by `@deepseek-ai/dsh` (e.g. unit tests).
 */
export function captureRunningHost(options: CaptureRunningHostOptions = {}): RunningHostSnapshot | undefined {
  const argv1 = 'argv1' in options ? options.argv1 : process.argv[1]
  if (typeof argv1 !== 'string' || argv1.trim() === '') return undefined
  const absoluteEntry = isAbsolute(argv1) ? argv1 : resolve(argv1)
  const resolvedEntry = safeRealpath(absoluteEntry)
  const found = (resolvedEntry !== undefined ? findHostPackageUpward(resolvedEntry) : undefined)
    ?? findHostPackageUpward(absoluteEntry)
  if (found === undefined) return undefined
  return {
    package: HOST_PACKAGE,
    version: found.version,
    root: safeRealpath(found.root) ?? found.root,
    entryPath: absoluteEntry,
  }
}

function pnpmGlobalNodeModulesDirs(env: Readonly<Record<string, string | undefined>>, home: string, platform: NodeJS.Platform): string[] {
  const roots: string[] = []
  const addPnpmRoot = (dir: string | undefined): void => {
    if (typeof dir !== 'string' || dir.trim() === '') return
    roots.push(join(dir, 'node_modules'))
    const globalDir = join(dir, 'global')
    try {
      for (const entry of readdirSync(globalDir)) {
        roots.push(join(globalDir, entry, 'node_modules'))
      }
    } catch { /* no pnpm global dir here */ }
  }
  addPnpmRoot(env.PNPM_HOME)
  if (platform === 'darwin') addPnpmRoot(join(home, 'Library', 'pnpm'))
  else if (platform === 'win32') addPnpmRoot(env.LOCALAPPDATA !== undefined ? join(env.LOCALAPPDATA, 'pnpm') : undefined)
  else {
    addPnpmRoot(env.XDG_DATA_HOME !== undefined ? join(env.XDG_DATA_HOME, 'pnpm') : join(home, '.local', 'share', 'pnpm'))
  }
  return roots
}

function dshBinsInPath(env: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform): string[] {
  const rawPath = env.PATH ?? env.Path ?? ''
  if (rawPath === '') return []
  const names = platform === 'win32' ? ['dsh.cmd', 'dsh.ps1', 'dsh'] : ['dsh']
  const found: string[] = []
  for (const dir of rawPath.split(delimiter)) {
    const trimmed = dir.trim()
    if (trimmed === '') continue
    for (const name of names) {
      const candidate = join(trimmed, name)
      try {
        if (existsSync(candidate)) found.push(candidate)
      } catch { /* skip unreadable PATH dir */ }
    }
  }
  return found
}

function collectDiskInstallations(
  running: RunningHostSnapshot,
  options: CheckHostPackageDriftOptions,
): Array<{ readonly root: string; readonly version: string; readonly sourcePath: string }> {
  const platform = options.platform ?? process.platform
  const execPath = options.execPath ?? process.execPath
  const env = options.env ?? process.env
  const home = options.homedir ?? osHomedir()
  const out: Array<{ readonly root: string; readonly version: string; readonly sourcePath: string }> = []
  const seen = new Set<string>()

  const record = (pkg: { readonly root: string; readonly version: string } | undefined, sourcePath: string): void => {
    if (pkg === undefined) return
    const key = safeRealpath(pkg.root) ?? resolve(pkg.root)
    if (seen.has(key)) return
    seen.add(key)
    out.push({ root: pkg.root, version: pkg.version, sourcePath })
  }

  // 1. In-place overwrite at the running host's own package root (exact npm -g overwrite case).
  record(readHostPackageAt(running.root), running.root)

  // 2. Symlink retargeting at the boot entrypoint (exact pnpm -g / bin symlink swap case).
  if (running.entryPath !== undefined) {
    const resolved = safeRealpath(running.entryPath)
    if (resolved !== undefined) record(findHostPackageUpward(resolved), running.entryPath)
  }

  // 3. Global node_modules roots (extra test roots, Node's own prefix, NPM_CONFIG_PREFIX, PNPM_HOME).
  const globalNodeModules: string[] = []
  if (options.extraGlobalNodeModules !== undefined) globalNodeModules.push(...options.extraGlobalNodeModules)
  if (execPath !== '') {
    const binDir = dirname(execPath)
    globalNodeModules.push(
      platform === 'win32' ? join(binDir, 'node_modules') : resolve(binDir, '..', 'lib', 'node_modules'),
    )
  }
  const npmPrefix = env.NPM_CONFIG_PREFIX ?? env.npm_config_prefix
  if (typeof npmPrefix === 'string' && npmPrefix.trim() !== '') {
    globalNodeModules.push(join(npmPrefix, 'lib', 'node_modules'), join(npmPrefix, 'node_modules'))
  }
  globalNodeModules.push(...pnpmGlobalNodeModulesDirs(env, home, platform))

  for (const nm of globalNodeModules) {
    const pkgDir = join(nm, '@deepseek-ai', 'dsh')
    record(readHostPackageAt(pkgDir), pkgDir)
  }

  // 4. Active `dsh` executables on PATH (symlink or Windows shim sibling node_modules).
  for (const binPath of dshBinsInPath(env, platform)) {
    const resolved = safeRealpath(binPath)
    if (resolved !== undefined) {
      const fromBin = findHostPackageUpward(resolved)
      if (fromBin !== undefined) record(fromBin, binPath)
    }
    const siblingDir = join(dirname(binPath), 'node_modules', '@deepseek-ai', 'dsh')
    record(readHostPackageAt(siblingDir), siblingDir)
  }

  return out
}

/**
 * Compare the running host snapshot against global `@deepseek-ai/dsh` installations on disk.
 * Strictly read-only; never throws and never modifies disk state.
 */
export function checkHostPackageDrift(
  running: RunningHostSnapshot | undefined,
  options: CheckHostPackageDriftOptions = {},
): HostPackageDriftReading {
  if (running === undefined) {
    return {
      ok: true,
      status: 'unavailable',
      drift: false,
      package: HOST_PACKAGE,
      runningVersion: null,
      diskVersion: null,
    }
  }
  try {
    const found = collectDiskInstallations(running, options)
    const mismatch = found.find(item => item.version !== running.version)
    if (mismatch !== undefined) {
      const packageManager = detectHostPackageManager(mismatch.sourcePath) === 'pnpm' || detectHostPackageManager(mismatch.root) === 'pnpm'
        ? 'pnpm'
        : 'npm'
      const reinstallCommand = hostReinstallCommand(running.version, packageManager)
      return {
        ok: false,
        status: 'mismatch',
        drift: true,
        package: HOST_PACKAGE,
        runningVersion: running.version,
        diskVersion: mismatch.version,
        diskPath: mismatch.root,
        packageManager,
        ...(reinstallCommand !== undefined ? { reinstallCommand } : {}),
      }
    }
    const matched = found[0]
    if (matched !== undefined) {
      const packageManager = detectHostPackageManager(matched.sourcePath) === 'pnpm' || detectHostPackageManager(matched.root) === 'pnpm'
        ? 'pnpm'
        : 'npm'
      return {
        ok: true,
        status: 'ok',
        drift: false,
        package: HOST_PACKAGE,
        runningVersion: running.version,
        diskVersion: matched.version,
        diskPath: matched.root,
        packageManager,
      }
    }
    return {
      ok: true,
      status: 'unavailable',
      drift: false,
      package: HOST_PACKAGE,
      runningVersion: running.version,
      diskVersion: null,
    }
  } catch {
    return {
      ok: true,
      status: 'unavailable',
      drift: false,
      package: HOST_PACKAGE,
      runningVersion: running.version,
      diskVersion: null,
    }
  }
}

/** Concise Chinese detail string shared by health() problems and health reminders. */
export function hostPackageDriftDetail(reading: HostPackageDriftReading): string {
  const parts = [`运行中 ${reading.runningVersion ?? '未知'}，磁盘全局包 ${reading.diskVersion ?? '未知'}`]
  if (reading.reinstallCommand !== undefined) parts.push(`回装命令：${reading.reinstallCommand}`)
  return parts.join('；')
}
