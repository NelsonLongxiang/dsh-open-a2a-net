import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'

// The installed host, as the sibling RSS spec finds it. The probe runs in an isolated home and
// never touches a running production host.
const host = '/home/jf_serve_prod/.npm-global/lib/node_modules/@deepseek-ai/dsh'
const repo = resolve(__dirname, '../..')

describe('idle unload hold (real host)', () => {
  it('stays released when nobody waited, and a delivery during the release runs on the resumed runtime', async () => {
    const home = mkdtempSync(join(tmpdir(), 'idle-unload-hold-'))
    try {
      const result = await promisify(execFile)(process.execPath, ['--expose-gc', '--experimental-transform-types', 'tests/fixtures/idle-unload-hold.mjs', host, home], {
        cwd: repo, timeout: 60000, encoding: 'utf8',
      })
      const report = JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '')
      // A. nobody waited: the member is not put back.
      expect(report.a.released).toBe(true)
      expect(report.a.resumes).toBe(0)
      expect(report.a.residentAfter).toBe(false)
      expect(report.a.registryClear).toBe(true)
      expect(report.a.unloadingCleared).toBe(true)
      // No resume event: the idle clock is not restarted by the unload itself.
      expect(report.a.seqAfter).toBeUndefined()
      expect(report.a.markerKept).toBe(true)
      // RSS drops, and stays down: nothing reloaded the history.
      expect(report.a.rssDrop).toBeGreaterThan(16 * 1024 * 1024)
      expect(report.a.rssHeld).toBeLessThan(report.a.rssBefore)
      // B. a delivery during the release: the host still answers with the disposing agent, and no
      // node is handed to the delivery — it is refused synchronously and kept, not accepted.
      expect(report.b.during.resident).toBe(true)
      expect(report.b.during.inFlight).toBe(true)
      expect(report.b.during.nodeHandedOut).toBe(false)
      expect(report.b.takenSync).toBe(false)
      expect(report.b.outcome).toBe('ok')
      // The kept turn then runs on the resumed runtime: a real model request, not a swallowed one.
      expect(report.b.modelRequestsAfter).toBeGreaterThanOrEqual(1)
      expect(report.b.runsOnResumedRuntime).toBe(true)
      expect(report.b.followupWarnings).toEqual([])
      expect(report.ok).toBe(true)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }, 70000)
})
