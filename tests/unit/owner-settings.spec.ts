/**
 * Owner-settings unit tests (gh#34): the conservative patch-layer editor —
 * appends when absent, rewrites exactly the three keys, keeps foreign
 * lines verbatim, flags restart when announce changes.
 */
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HOME_FILES } from '../../src/home-layer.ts'
import { parseSeatNames, loadSeatNames, writeHomeA2a, type OwnerSettings } from '../../src/owner-settings.ts'
import { Config } from '../../src/index.ts'

/** What the writer makes of a settings file. */
function applyOwnerSettings(yaml: string, changes: OwnerSettings): { yaml: string; restartNeeded: boolean } {
  const home = mkdtempSync(join(tmpdir(), 'owner-settings-')), file = join(home, 'cordis.patch.yml'), config = Config({} as never) as unknown as Record<string, unknown>
  HOME_FILES.write(file, yaml)
  const out = writeHomeA2a(home, changes, config, config, HOME_FILES)
  expect(out).toMatchObject({ ok: true })
  return { yaml: HOME_FILES.read(file), restartNeeded: out.ok && out.restartNeeded }
}

const EXISTING = `# top comment
- id: session-persistence-jsonl
  disabled: false
- id: a2a
  config:
    announce: true
    wakeJoinedOnBoot: true
    peers: [ 'http://10.20.30.11:13080' ]
`

describe('owner settings', () => {
  it.each(['a\u0085b', 'a\u200bb', 'a\u202eb', 'a\u2028b', 'a\u2029b', '\u200b', '\u0301', '\u3000'])('refuses invisible/control-only or format-bearing labels %j', name => {
    expect(parseSeatNames({ 'session-0123456789abcdef': name })).toBeUndefined()
  })
  it.each(['dsh/66abc2cf', 'dsh/canvas/基础建设项目组', 'review-seat/e6733904011a44ed', ' zone/x '])('refuses address-shaped labels %j (they would pass for another session)', name => {
    expect(parseSeatNames({ 'session-0123456789abcdef': name })).toBeUndefined()
  })
  it.each(['开发席', '前端/设计', 'dev seat / review', 'A2A 评审席'])('keeps ordinary labels with a slash or spaces %j', name => {
    expect(parseSeatNames({ 'session-0123456789abcdef': name })).toEqual({ 'session-0123456789abcdef': name })
  })
  it('requires visible content and retains only valid boot entries while warning without echoing values', () => {
    const warn = vi.fn()
    const names = { 'session-0123456789abcdef': '开发席', 'session-1111222233334444': 'hidden\u200bname', 'session-5555666677778888': 'e\u0301' }
    expect(Config({ seatNames: { 'session-1111222233334444': 123 } } as never).seatNames).toEqual({ 'session-1111222233334444': 123 })
    expect(loadSeatNames(names, warn)).toEqual({ 'session-0123456789abcdef': '开发席', 'session-5555666677778888': 'e\u0301' })
    expect(warn).toHaveBeenCalledOnce()
    expect(JSON.stringify(warn.mock.calls)).not.toContain('hidden')
  })
  it('rewrites its keys inside the existing a2a config block, foreign lines verbatim', () => {
    const { yaml, restartNeeded } = applyOwnerSettings(EXISTING, {
      teamScope: false,
    })
    expect(yaml).toContain('teamScope: false')
    expect(yaml).toContain('wakeJoinedOnBoot: true')
    expect(yaml).toContain("peers: [ 'http://10.20.30.11:13080' ]")
    expect(yaml).toContain('- id: session-persistence-jsonl')
    expect(restartNeeded).toBe(false)
  })

  it('persists session label maps as quoted flow YAML and replaces block-form old maps without touching other keys', () => {
    const patch = '- id: a2a\n  config:\n    seatNames:\n      session-0123456789abcdef: old\n      session-1111222233334444: stale\n    announce: true\n'
    const names = { 'session-0123456789abcdef': '开发席 \"quoted\" : # name' }
    const first = applyOwnerSettings(patch, { seatNames: names })
    expect(first.yaml).toContain('seatNames: ' + JSON.stringify(names))
    expect(first.yaml).not.toContain('stale')
    expect(first.yaml).toContain('announce: true')
    expect(first.restartNeeded).toBe(false)
    const cleared = applyOwnerSettings(first.yaml, { seatNames: {} }).yaml
    expect(cleared).toContain('seatNames: {}')
    expect(cleared).not.toContain('开发席')
  })

  it('announce changes flag a restart', () => {
    const { restartNeeded } = applyOwnerSettings(EXISTING, { announce: false })
    expect(restartNeeded).toBe(true)
  })

  it('appends a canonical entry when the patch has no a2a block', () => {
    const { yaml } = applyOwnerSettings('# empty patch\n', { announce: true, teamScope: true })
    expect(yaml).toContain('- id: a2a')
    expect(yaml).toContain('  config:')
    expect(yaml).toContain('announce: true')
    expect(yaml).toContain('teamScope: true')
  })

  it('the retired teamJoinAllowlist is no settings key: a line an old host still has stays as it was (#282)', () => {
    const old = "- id: a2a\n  config:\n    teamJoinAllowlist: ['dsh/old']\n    announce: false\n"
    const { yaml } = applyOwnerSettings(old, { announce: true, teamJoinAllowlist: ['dsh/new'] } as never)
    expect(yaml).toContain("teamJoinAllowlist: ['dsh/old']")
    expect(yaml).not.toContain('dsh/new')
    expect(yaml).toContain('announce: true')
  })

  it('a quoted-id entry form is found too', () => {
    const quoted = "- id: 'a2a'\n  config:\n    announce: false\n"
    const { yaml } = applyOwnerSettings(quoted, { announce: true })
    expect(yaml).toContain('announce: true')
    expect(yaml).not.toContain('announce: false')
  })
})
