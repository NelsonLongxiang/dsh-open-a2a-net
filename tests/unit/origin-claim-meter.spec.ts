// @vitest-environment node
/** #64: inbound OriginClaim forms by source (src/origin-claim-meter.ts). Measurement only. */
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
        { source: 'bravo', team: 'bravo', verified: false, bound: 0, unbound: 0, noEnvelope: 1, lastAt: '2026-12-07T00:00:01.000Z' },
        { source: 'http://alpha.example.invalid', team: 'alpha', verified: true, bound: 1, unbound: 2, noEnvelope: 0, lastAt: '2026-12-07T00:00:02.000Z' },
      ],
      uncountable: [],
      dropped: 0,
    })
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
