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

describe('idle unload hold (real host)', () => {
  it.skipIf(skipReason !== undefined)('stays released when nobody waited, and a delivery during the release is refused and runs once on the woken runtime' + (skipReason !== undefined ? ` [SKIP: ${skipReason}]` : ''), async () => {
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
      // node is handed to the delivery — it is refused, and nothing runs behind the team's back.
      expect(report.b.during.resident).toBe(true)
      expect(report.b.during.inFlight).toBe(true)
      expect(report.b.during.nodeHandedOut).toBe(false)
      expect(report.b.takenDuring).toBe(false)
      expect(report.b.outcome).toBe('ok')
      expect(report.b.afterRelease).toEqual({ resident: false, resumes: 0, modelRequests: 0 })
      // The team's resend wakes the member and the turn runs exactly once, on the woken runtime.
      expect(report.b.resendCold).toBe(false)
      expect(report.b.wakes).toBe(1)
      expect(report.b.resendWokenOk).toBe(true)
      expect(report.b.modelRequestsTotal).toBe(1)
      expect(report.b.runsOnWokenRuntime).toBe(true)
      expect(report.b.followupWarnings).toEqual([])
      expect(report.ok).toBe(true)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }, 70000)
})
