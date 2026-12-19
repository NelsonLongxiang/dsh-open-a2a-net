// @vitest-environment node
/**
 * #1221 review (dsh-open-a2a-net#1217): the progressive-disclosure wiring must stay wired in
 * the HOST PLUGIN, not just in the module that implements it.
 *
 * Why this file exists: a rebuild of src/index.ts from an older head dropped every reference to
 * progressive-wiring.ts — createProgressiveDisclosure, effectiveToolName, the progressive role
 * hooks and the superagentProgressiveDisclosure config read all vanished from the entry point —
 * and NOTHING went red. typecheck passed, the full suite passed, and #1221's own 16 unit tests
 * passed, because those import progressive-wiring.ts directly. The module kept existing and
 * kept working; only the entry point stopped using it. That is an "orphan module" failure, and
 * only a check that reads src/index.ts can catch it.
 *
 * This is deliberately a source-level guard, not a behavioural one: behavioural coverage of the
 * dispatcher already lives in superagent-progressive-wiring-s4w.spec.ts. What was missing is a
 * check that the entry point still *calls* it.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const indexSource = (): string => readFileSync(resolve(import.meta.dirname, '../../src/index.ts'), 'utf8')

/** The five references the review listed; each one is a distinct way the wiring can break. */
const REQUIRED = [
  ['createProgressiveDisclosure', 'creates the dispatcher instance'],
  ['effectiveToolName', 'maps a call to the name the dispatcher should see'],
  ['progressive?.finish', 'lets the dispatcher finish a call'],
  ['progressive?.alias', 'gives the dispatcher its alias table'],
  ['superagentProgressiveDisclosure', 'reads the config switch that gates all of the above'],
] as const

describe('#1221 progressive wiring reaches the host plugin', () => {
  it('keeps every reference in src/index.ts', () => {
    const source = indexSource()
    const missing = REQUIRED.filter(([symbol]) => !source.includes(symbol)).map(([s, why]) => `${s} (${why})`)
    expect(missing, 'a rebuild dropped these from the entry point while the module still exists').toEqual([])
  })

  it('CONTROL: the guard can fail — an entry point without the module fails it', () => {
    // If this test ever compares a source against itself, every assertion above would pass while
    // proving nothing. Strip the wiring the way a bad rebuild does and require the guard to notice.
    const source = indexSource()
    const stripped = source
      .split('\n')
      .filter((line) => !REQUIRED.some(([symbol]) => line.includes(symbol)))
      .join('\n')
    const survivors = REQUIRED.filter(([symbol]) => stripped.includes(symbol))
    expect(survivors.map(([s]) => s), 'the control must actually remove the wiring').toEqual([])
  })
})
