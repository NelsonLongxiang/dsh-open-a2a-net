// @vitest-environment node
/**
 * #64 S1: `a2a user window` against a real node's state face. The unit spec pins every verdict on fixtures; this pins that the
 * real `originClaimWindow` the host serves is read in the shape the judge expects, that a node that cannot answer stays a row
 * of its own, and that a listed host nobody read holds the fleet back. Nothing is written to the node and no switch is flipped.
 */
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bootNode, cliEnv, reservePort, tmpHome } from './harness.ts'

beforeEach(() => { vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') }) })
afterEach(() => { vi.unstubAllGlobals() })

function cli(home: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(process.cwd(), 'cli/a2a.mjs'), ...args], { env: cliEnv(home) })
    let stdout = '', stderr = ''
    child.stdout.on('data', d => { stdout += String(d) }); child.stderr.on('data', d => { stderr += String(d) })
    child.on('error', reject); child.on('close', code => resolve({ code, stdout, stderr }))
  })
}

const saveDelegates = (cliHome: string, bases: string[]) => {
  mkdirSync(cliHome, { recursive: true })
  writeFileSync(join(cliHome, 'owner-delegates.json'), JSON.stringify({ homes: Object.fromEntries(bases.map(b => [b, { token: 'fixture-delegate' }])) }))
}

describe('a2a user window on a real node', () => {
  it('reads the real measure, never calls a young node ZERO, keeps an unreachable node as a row and holds the fleet for an unread listed host', async () => {
    const a = await bootNode({ name: 'W', session: 'mesh-window-a', team: 'dsh', sessionNodes: true, port: await reservePort() })
    try {
      const dead = `http://127.0.0.1:${String(await reservePort())}`
      const absent = 'http://127.0.0.1:1'
      const cliHome = tmpHome()
      saveDelegates(cliHome, [a.baseUrl, dead])
      const list = join(cliHome, 'fleet.txt')
      writeFileSync(list, [a.baseUrl, dead, absent, ''].join('\n'))

      // One node: the real originClaimWindow is read in the shape the judge expects. A node that started today has measured no whole day,
      // so it is DRAINING (never ZERO), and with no host list the fleet is at best UNVERIFIED: the exit code is 1.
      const single = await cli(cliHome, ['user', 'window', '--home', a.baseUrl, '--json'])
      expect(single.code).toBe(1)
      const one = JSON.parse(single.stdout)
      expect(one).toMatchObject({ ok: false, verdict: 'NOT_READY', expected: null, summary: { hosts: 1, ZERO: 0, DRAINING: 1, UNKNOWN: 0 } })
      expect(one.hosts[0]).toMatchObject({ home: a.baseUrl, verdict: 'DRAINING', window: { zeroStreakDays: 0, persisted: true }, nonZero: [], sources: { totalSources: 0, offending: [], uncountable: [], dropped: 0 }, boundMissRecent: [] })
      expect(typeof one.hosts[0].sources.since).toBe('string')
      expect(typeof one.hosts[0].version).toBe('string')
      // A node that started today has no whole day yet: no day rows, and the sums are zero.
      expect(one.hosts[0]).toMatchObject({ days: [], totals: { legacy: 0, unbound: 0, boundMiss: 0 } })
      expect(single.stdout).not.toMatch(/fixture-delegate|apiKey/)

      // Two saved nodes and an owner list that names a third nobody read: the dead node and the one with no delegate are rows of their own, both UNKNOWN.
      const fleet = await cli(cliHome, ['user', 'window', '--expect', list, '--json'])
      expect(fleet.code).toBe(1)
      const all = JSON.parse(fleet.stdout)
      expect(all).toMatchObject({ ok: false, verdict: 'NOT_READY', expected: [a.baseUrl, dead, absent], missing: [], unlisted: [], summary: { hosts: 3, ZERO: 0, DRAINING: 1, UNKNOWN: 2 } })
      const by = Object.fromEntries(all.hosts.map((h: { home: string }) => [h.home, h]))
      expect(by[a.baseUrl].verdict).toBe('DRAINING')
      expect(by[dead]).toMatchObject({ verdict: 'UNKNOWN' })
      expect(by[dead].reasons[0]).toMatch(/^unreachable/)
      // A listed host with no saved delegate is read too, and answers no-delegate: a row, never a silent omission.
      expect(by[absent]).toMatchObject({ verdict: 'UNKNOWN', reasons: [expect.stringMatching(/^no-delegate/)] })

      // The owner's list may spell a saved host with a trailing slash: still one row for it, and the other saved host is named as unlisted.
      const slash = join(cliHome, 'fleet-slash.txt')
      writeFileSync(slash, a.baseUrl + '/\n')
      const dup = JSON.parse((await cli(cliHome, ['user', 'window', '--expect', slash, '--json'])).stdout)
      expect(dup.hosts.map((h: { home: string }) => h.home).sort()).toEqual([a.baseUrl, dead].sort())
      expect(dup).toMatchObject({ expected: [a.baseUrl], unlisted: [dead], missing: [] })

      // Human lines name each host and the fleet verdict.
      const text = await cli(cliHome, ['user', 'window', '--expect', list])
      expect(text.code).toBe(1)
      expect(text.stdout).toMatch(/fleet NOT_READY: 0 ZERO, 1 DRAINING, 2 UNKNOWN of 3 host\(s\)/)
    } finally { await a.dispose() }
  })

  it('reads a host saved with a trailing slash once, under its saved spelling, even when the owner\'s list spells it without one', async () => {
    const a = await bootNode({ name: 'S', session: 'mesh-window-slash', team: 'dsh', sessionNodes: true, port: await reservePort() })
    try {
      const cliHome = tmpHome()
      saveDelegates(cliHome, [a.baseUrl + '/'])
      const list = join(cliHome, 'fleet.txt')
      writeFileSync(list, a.baseUrl + '\n')
      const out = await cli(cliHome, ['user', 'window', '--expect', list, '--json'])
      const report = JSON.parse(out.stdout)
      expect(report.hosts).toHaveLength(1)
      expect(report.hosts[0]).toMatchObject({ home: a.baseUrl, verdict: 'DRAINING' })
      expect(report).toMatchObject({ expected: [a.baseUrl], unlisted: [], missing: [] })
    } finally { await a.dispose() }
  })

  it('refuses to run with no saved delegate, and reads nothing', async () => {
    const cliHome = tmpHome()
    const out = await cli(cliHome, ['user', 'window', '--all', '--json'])
    expect(out.code).not.toBe(0)
    expect(out.stdout).toBe('')
  })
})
