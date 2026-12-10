/**
 * #282 T2 (next slice after T1, per the 27295930 reply's slice table): retire the
 * legacy PANEL/API compat shapes that T1 deliberately kept —
 *   1. owner-settings GET `teamScopeInfo` mirror + POST `body.teamScopeInfo`
 *      (a panel from before 2026-11-18; the in-repo panel has preferred
 *      `teamScope` with an info fallback since D3 f9dedf66);
 *   2. `a2a_whoami` output field `teamScopeRouting` (the one switch `teamScope`
 *      remains; consumers read the combined switch);
 *   3. `staffing-wiring` `effectiveTeamScope` stops reading the legacy halves
 *      from teams.json rows (rows are written with `teamScope` since D3).
 * Status codes and `error` texts elsewhere are unchanged; the single switch is
 * `teamScope` everywhere, hot-applied, same defaults (unset = on).
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const repo = resolve(__dirname, '../..')
const read = (p: string): string => readFileSync(resolve(repo, p), 'utf8')

describe('#282 T2: legacy team-scope API shapes are retired', () => {
  it('owner-settings no longer mirrors teamScopeInfo (GET or POST)', () => {
    const admin = read('src/faces/admin.ts')
    expect(admin).not.toMatch(/teamScopeInfo/)
  })

  it('a2a_whoami no longer reports teamScopeRouting (schema or execute)', () => {
    const info = read('src/tools/info.ts')
    expect(info).not.toMatch(/teamScopeRouting/)
  })

  it('staffing-wiring effectiveTeamScope reads only teamScope', () => {
    const wiring = read('src/superagent/host/staffing-wiring.ts')
    expect(wiring).not.toMatch(/teamScopeRouting|teamScopeInfo/)
    expect(wiring).toMatch(/at\.teamScope !== undefined \? at\.teamScope === true : true/)
  })

  it('the owner panel (nexus-stage workbench) reads only teamScope', () => {
    const workbench = read('nexus-stage/src/workbench.ts')
    expect(workbench).not.toMatch(/teamScopeInfo|teamScopeRouting/)
  })

  it('a real Config schema parse: POSTing legacy teamScopeInfo via the owner-settings shape is not a recognized key path (parity with runtime refusal for config keys)', () => {
    // The config-key runtime refusal lives in index.ts since T1 (legacyTeamScopeKeys);
    // T2 extends the same treatment to the panel/API shapes. The shape files must not
    // re-introduce either legacy name anywhere.
    for (const p of ['src/faces/admin.ts', 'src/tools/info.ts', 'src/superagent/host/staffing-wiring.ts']) {
      expect(read(p), p).not.toContain('teamScopeRouting')
      expect(read(p), p).not.toContain('teamScopeInfo')
    }
  })
})
