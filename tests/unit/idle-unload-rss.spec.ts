import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'

// The installed host — its `@deepseek-ai/dsh` package directory — is named by A2A_IDLE_UNLOAD_HOST: the real-host probe
// is opt-in, as tests/unit/gh356-real-loop.spec.ts is. It runs in an isolated home and never touches a running host. The RSS
// checks are measured on the production host (Linux); an older host checkout or macOS can keep the freed pages and fail them.
const host = process.env.A2A_IDLE_UNLOAD_HOST ?? ''
const skipReason = host === '' ? 'A2A_IDLE_UNLOAD_HOST not set; the real-host probe is opt-in'
  : !existsSync(resolve(host, 'package.json')) ? `A2A_IDLE_UNLOAD_HOST=${host} is not an installed host package` : undefined
const repo = resolve(__dirname, '../..')

describe('idle unload real host', () => {
  it.skipIf(skipReason !== undefined)('drops RSS after lifecycle release and accepts the next assignment' + (skipReason !== undefined ? ` [SKIP: ${skipReason}]` : ''), async () => {
    const home = mkdtempSync(join(tmpdir(), 'idle-unload-rss-'))
    try {
      const result = await promisify(execFile)(process.execPath, ['--expose-gc', '--experimental-transform-types', 'tests/fixtures/idle-unload-rss.mjs', host, home], {
        cwd: repo, timeout: 60000, encoding: 'utf8',
      })
      const report = JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '')
      expect(report.ok).toBe(true)
      expect(report.rssBefore).toBeGreaterThan(report.rssAfter)
      expect(report.rssBefore - report.rssAfter).toBeGreaterThan(16 * 1024 * 1024)
      expect(report.accepted).toBe(true)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }, 70000)
})
