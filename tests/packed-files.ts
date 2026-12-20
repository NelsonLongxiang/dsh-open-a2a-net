/**
 * The paths `npm pack` puts in this package (review of #1559, N1): a moved, renamed, ignored or excluded document is caught
 * here as npm decides it, without a copy of npm's rules. Read once per test file; `--ignore-scripts` runs no pack hooks.
 */
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

let packed: ReadonlySet<string> | undefined

export function packedFiles(): ReadonlySet<string> {
  if (packed !== undefined) return packed
  const out = execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32',
    env: { ...process.env, npm_config_update_notifier: 'false' }, maxBuffer: 64 * 1024 * 1024,
  })
  packed = new Set((JSON.parse(out) as Array<{ files: Array<{ path: string }> }>)[0]!.files.map(file => file.path))
  return packed
}
