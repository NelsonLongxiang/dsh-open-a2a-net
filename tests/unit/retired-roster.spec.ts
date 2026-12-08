// @vitest-environment node
/** #282: roster teams are removed. A host still carrying their inputs is told once at boot; nothing else reads them. */
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { retiredRosterWarnings } from '../../src/retired-roster.ts'
import { canvasNameReserved } from '../../src/canvas-store.ts'
import { Config } from '../../src/config.ts'
import { mkdtempSync } from '../temp-dirs.ts'

const teamsFile = (text: string): string => {
  const path = join(mkdtempSync(join(tmpdir(), 'a2a-retired-roster-')), 'teams.json')
  writeFileSync(path, text, 'utf8')
  return path
}
const absent = (): string => join(mkdtempSync(join(tmpdir(), 'a2a-retired-roster-')), 'teams.json')

describe('retired roster inputs', () => {
  it('says nothing on a host without them, including an empty list and an empty roster file', () => {
    expect(retiredRosterWarnings({}, absent())).toEqual([])
    expect(retiredRosterWarnings({ teamJoinAllowlist: [] }, teamsFile('{"memberships":[]}'))).toEqual([])
  })

  it('an old config key still loads, and the warning names the key and the next step', () => {
    const loaded = Config({ teamJoinAllowlist: ['dsh/ops'] } as never) as unknown as Record<string, unknown>
    const [line, ...rest] = retiredRosterWarnings(loaded, absent())
    expect(rest).toEqual([])
    expect(line).toMatch(/teamJoinAllowlist is ignored/)
    expect(line).toContain('one canvas team')
    expect(line).not.toContain('dsh/ops')
  })

  it('a roster file is counted, not silently dropped; an unreadable one is said to be unreadable', () => {
    const path = teamsFile(JSON.stringify({ memberships: [{ session: 'session-a', teams: ['dsh/ops'] }, { session: 'session-b', teams: ['dsh/ops'] }] }))
    const [line] = retiredRosterWarnings({}, path)
    expect(line).toContain(path)
    expect(line).toContain('2 session(s)')
    expect(line).toContain('one canvas team')
    expect(retiredRosterWarnings({}, teamsFile('not json'))[0]).toContain('could not be read as a roster')
    expect(retiredRosterWarnings({}, teamsFile('{"other":1}'))[0]).toContain('could not be read as a roster')
  })

  it('both inputs give one warning each', () => {
    expect(retiredRosterWarnings({ teamJoinAllowlist: ['dsh/ops'] }, teamsFile('{"memberships":[{"session":"s","teams":["t"]}]}'))).toHaveLength(2)
  })

  it('the roster: prefix stays out of canvas names; any other name is free', () => {
    expect(canvasNameReserved(' roster:ops ')).toBe(true)
    expect(canvasNameReserved('ops')).toBe(false)
  })
})
