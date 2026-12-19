import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'

const host = '/home/jf_serve_prod/.npm-global/lib/node_modules/@deepseek-ai/dsh'
const repo = resolve(__dirname, '../..')

describe('idle unload real host', () => {
  it('drops RSS after lifecycle release and accepts the next assignment', async () => {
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
