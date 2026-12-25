/**
 * #1442: Read-only detection of version drift between the running `@deepseek-ai/dsh` host process
 * and the `@deepseek-ai/dsh` package on disk at its own launch path.
 *
 * When a host is running e.g. `0.2.2-rc.5` and an install overwrites that launch directory or
 * retargets its boot symlink to `0.3.0-rc.3`, subsequent `run_code` workers launch the newer
 * on-disk bootstrap against the older in-memory PTC Host and fail with
 * `bootstrap protocol mismatch`. Unrelated installations elsewhere on the machine are ignored.
 *
 * Strictly read-only: never installs, uninstalls, rewrites files, spawns package managers, or
 * restarts the host. Captures the running host version once at startup and compares it against
 * its own launch location on disk on demand.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/host-package-drift
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'

/** The host package whose on-disk version at the launch path must match the running host process. */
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

/** Infer whether an installation directory is managed by pnpm or npm. */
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

/** Build a version-pinned reinstall command for the running host version, or undefined if unsafe. */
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

function collectDiskInstallations(
  running: RunningHostSnapshot,
): Array<{ readonly root: string; readonly version: string; readonly sourcePath: string }> {
  const out: Array<{ readonly root: string; readonly version: string; readonly sourcePath: string }> = []
  const seen = new Set<string>()

  const record = (pkg: { readonly root: string; readonly version: string } | undefined, sourcePath: string): void => {
    if (pkg === undefined) return
    const key = safeRealpath(pkg.root) ?? resolve(pkg.root)
    if (seen.has(key)) return
    seen.add(key)
    out.push({ root: pkg.root, version: pkg.version, sourcePath })
  }

  // 1. In-place overwrite at the running host's own package root.
  record(readHostPackageAt(running.root), running.root)

  // 2. Symlink retargeting at the boot entrypoint.
  if (running.entryPath !== undefined) {
    const resolved = safeRealpath(running.entryPath)
    if (resolved !== undefined) record(findHostPackageUpward(resolved), running.entryPath)
  }

  return out
}

/**
 * Compare the running host snapshot against the `@deepseek-ai/dsh` installation at its own launch path on disk.
 * Strictly read-only; never throws and never modifies disk state.
 */
export function checkHostPackageDrift(
  running: RunningHostSnapshot | undefined,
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
    const found = collectDiskInstallations(running)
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
  const parts = [`运行中 ${reading.runningVersion ?? '未知'}，启动位置磁盘版本 ${reading.diskVersion ?? '未知'}`]
  if (reading.reinstallCommand !== undefined) parts.push(`回装命令：${reading.reinstallCommand}`)
  return parts.join('；')
}
