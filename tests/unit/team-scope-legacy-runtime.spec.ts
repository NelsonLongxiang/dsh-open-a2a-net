// @vitest-environment node
/** #282 T1 runtime pin: a config that still carries the legacy per-half keys parses fine,
 *  defaults teamScope ON, and the boot warning names exactly the keys present —
 *  running the real schema, not string-matching the source (review 3166c1c4: 6 of 7
 *  mutations survived because the T1 cases only string-matched). */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Config, legacyTeamScopeKeys } from '../../src/config.ts'

describe('#282 T1 runtime: legacy per-half keys are ignored, warned, and teamScope defaults on', () => {
  it('a config carrying both legacy keys parses without throwing and teamScope defaults to true', () => {
    const parsed = Config({ teamScopeRouting: false, teamScopeInfo: false })
    expect(parsed.teamScope).toBe(true)
  })

  it('the warning list names exactly the legacy keys present — all, and only those', () => {
    expect(legacyTeamScopeKeys({ teamScopeRouting: false, teamScopeInfo: true })).toEqual(['teamScopeRouting', 'teamScopeInfo'])
    expect(legacyTeamScopeKeys({ teamScopeInfo: false })).toEqual(['teamScopeInfo'])
    expect(legacyTeamScopeKeys({ teamScopeRouting: true })).toEqual(['teamScopeRouting'])
    expect(legacyTeamScopeKeys({})).toEqual([])
    expect(legacyTeamScopeKeys(undefined)).toEqual([])
  })

  it('a legacy false no longer turns a half off: without teamScope the switch is ON (fallback removed)', () => {
    const parsed = Config({ teamScopeInfo: false })
    expect(parsed.teamScope).toBe(true)
    expect('teamScopeRouting' in parsed || 'teamScopeInfo' in parsed).toBe(true) // the raw keys ride along (schemastery keeps unknowns); the resolver ignores them
  })

  it('the resolver warns via legacyTeamScopeKeys(config) and reads teamScope only (source-level pin)', () => {
    const index = readFileSync(resolve(import.meta.dirname, '../../src/index.ts'), 'utf8')
    expect(index).toContain('legacyTeamScopeKeys(config)')
    expect(index).toContain('config.teamScope === true')
  })

  it('owner-settings shadow write does not carry a stale legacy line into a new config block', () => {
    const shadow = readFileSync(resolve(import.meta.dirname, '../../src/owner-settings.ts'), 'utf8')
    expect(shadow).toMatch(/key === 'teamScopeInfo'[^\n]*changes\.teamScope !== undefined/)
  })
})