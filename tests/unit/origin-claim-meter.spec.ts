// @vitest-environment node
/** #64: inbound OriginClaim forms by source (src/origin-claim-meter.ts). Measurement only. */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { METER_SOURCES, OriginClaimMeter } from '../../src/origin-claim-meter.ts'

const T0 = Date.parse('2026-12-07T00:00:00.000Z')
const verified = (n: string) => ({ source: `http://${n}.example.invalid`, team: n, verified: true as const })

describe('OriginClaimMeter (#64)', () => {
  it('counts each form by source from the moment it was made, one request once', () => {
    let now = T0
    const meter = new OriginClaimMeter(() => now)
    const first = {}
    now = T0 + 1_000
    meter.note(first, 'bound', verified('alpha'))
    meter.note(first, 'bound', verified('alpha')) // the same request verified again
    meter.note({}, 'unbound', verified('alpha'))
    meter.note({}, 'noEnvelope', { source: 'bravo', team: 'bravo', verified: false })
    now = T0 + 2_000
    meter.note({}, 'unbound', verified('alpha'))
    expect(meter.reading('dsh', [])).toEqual({
      since: '2026-12-07T00:00:00.000Z',
      sources: [
        { source: 'bravo', team: 'bravo', verified: false, bound: 0, unbound: 0, noEnvelope: 1, lastAt: '2026-12-07T00:00:01.000Z', lastNoEnvelopeAt: '2026-12-07T00:00:01.000Z' },
        { source: 'http://alpha.example.invalid', team: 'alpha', verified: true, bound: 1, unbound: 2, noEnvelope: 0, lastAt: '2026-12-07T00:00:02.000Z', lastUnboundAt: '2026-12-07T00:00:02.000Z' },
      ],
      uncountable: [],
      dropped: 0,
    })
  })

  it('keeps lastUnboundAt and lastNoEnvelopeAt distinct from subsequent bound traffic, and omits them for clean bound-only sources', () => {
    let now = T0
    const meter = new OriginClaimMeter(() => now)
    now = T0 + 1_000
    meter.note({}, 'bound', verified('clean'))
    meter.note({}, 'unbound', verified('migrated'))
    now = T0 + 8 * 86_400_000
    meter.note({}, 'bound', verified('migrated'))
    expect(meter.reading('dsh', []).sources).toEqual([
      { source: 'http://clean.example.invalid', team: 'clean', verified: true, bound: 1, unbound: 0, noEnvelope: 0, lastAt: new Date(T0 + 1_000).toISOString() },
      { source: 'http://migrated.example.invalid', team: 'migrated', verified: true, bound: 1, unbound: 1, noEnvelope: 0, lastAt: new Date(T0 + 8 * 86_400_000).toISOString(), lastUnboundAt: new Date(T0 + 1_000).toISOString() },
    ])
  })

  it('lists apart every host whose team name cannot carry a verifiable envelope: this one, peers by card, claimed senders', () => {
    const meter = new OriginClaimMeter(() => T0)
    meter.note({}, 'noEnvelope', { source: '示例队', team: '示例队', verified: false })
    meter.note({}, 'noEnvelope', { source: 'under_score', team: 'under_score', verified: false })
    const reading = meter.reading('本机队', [{ url: 'http://p.example.invalid', team: '对端队' }, { url: 'http://q.example.invalid', team: 'ascii-ok' }])
    expect(reading.sources).toEqual([])
    expect(reading.uncountable).toEqual([
      { source: 'this host', team: '本机队' },
      { source: 'http://p.example.invalid', team: '对端队' },
      { source: 'under_score', team: 'under_score', noEnvelope: 1 },
      { source: '示例队', team: '示例队', noEnvelope: 1 },
    ])
  })

  // Node takes the collation locale once at start-up, and on Windows the LANG variables above do not reach ICU, so
  // each locale is applied explicitly: the reading must come out the same whichever collation the host would have used.
  it.each(['en-US', 'zh-CN', 'de-DE-u-co-phonebk', 'sv-SE'])('orders readings the same under the %s collation', (locale) => {
    const source = readFileSync(new URL('../../src/origin-claim-meter.ts', import.meta.url), 'utf8')
    const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } })
    const names = ['under_score', '示例队', 'Zulu', 'alpha', 'aardvark', 'älf', 'zulu', '九号', 'ascii-ok', 'alpha-2']
    const script = [outputText,
      'const locale = ' + JSON.stringify(locale) + ', names = ' + JSON.stringify(names),
      'const hostCompare = String.prototype.localeCompare',
      // Stand in for a host started under this locale: every localeCompare without a locale of its own uses it.
      'String.prototype.localeCompare = function (other, locales, options) { return hostCompare.call(this, other, locales ?? locale, options) }',
      'const meter = new OriginClaimMeter(() => 0)',
      'for (const team of names) meter.note({}, "noEnvelope", { source: team, team, verified: false })',
      'const peers = names.slice().reverse().map(team => ({ url: "http://" + team + ".example.invalid", team }))',
      'const reading = meter.reading("本机队", peers)',
      'console.log(JSON.stringify([reading.sources.map(row => row.team), reading.uncountable.map(row => row.team)]))',
    ].join('\n')
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 5000 })
    expect(run.error).toBeUndefined()
    expect(run.status, run.stderr).toBe(0)
    // Sources sort by code point whatever the collation: under_score before the CJK name, and älf after zulu.
    // Under zh-CN a default localeCompare puts 示例队 first; under sv-SE it puts älf first.
    expect(JSON.parse(run.stdout)).toEqual([
      ['Zulu', 'aardvark', 'alpha', 'alpha-2', 'ascii-ok', 'zulu'],
      ['本机队', '九号', 'älf', '示例队', 'under_score', 'under_score', 'älf', '九号', '示例队'],
    ])
  })


  it('keeps a bounded number of sources, says what it could not attribute, and claimed names never crowd out verified ones', () => {
    const meter = new OriginClaimMeter(() => T0)
    for (let i = 0; i < METER_SOURCES + 3; i++) meter.note({}, 'noEnvelope', { source: `claimed-${String(i)}`, team: `claimed-${String(i)}`, verified: false })
    meter.note({}, 'unbound', verified('real'))
    meter.note({}, 'noEnvelope', { source: 'claimed-0', team: 'claimed-0', verified: false })
    const reading = meter.reading('dsh', [])
    expect(reading.dropped).toBe(3)
    expect(reading.sources).toHaveLength(METER_SOURCES + 1)
    expect(reading.sources.find(row => row.team === 'real')).toMatchObject({ unbound: 1 })
    expect(reading.sources.find(row => row.team === 'claimed-0')).toMatchObject({ noEnvelope: 2 })
  })

  it('cuts oversized names and hands out copies', () => {
    const meter = new OriginClaimMeter(() => T0)
    meter.note({}, 'bound', { source: 's'.repeat(500), team: 'a'.repeat(500), verified: true })
    const [row] = meter.reading('dsh', []).sources
    expect([row!.source.length, row!.team.length]).toEqual([200, 200])
    ;(row as { bound: number }).bound = 99
    expect(meter.reading('dsh', []).sources[0]!.bound).toBe(1)
  })
})