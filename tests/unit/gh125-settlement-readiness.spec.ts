// @vitest-environment node
/** #125: the read-only readiness reading — what one state snapshot can and cannot say. */
import { describe, expect, it } from 'vitest'
// @ts-expect-error plain ESM module of the CLI, no declarations
import { GUARDS_SINCE, LEGACY_WINDOW_MS, readinessLines, REFUSAL_WINDOW_MS, settlementReadiness } from '../../cli/settlement-readiness.mjs'

const NOW = 1_800_000_000_000
const clean = (over: Record<string, unknown> = {}, settlement: Record<string, unknown> = {}) => ({
  version: '0.8.9',
  archived: [] as unknown[],
  settlement: { mode: 'observe', enforceBlockers: [] as string[], refusals: [] as unknown[], ...settlement },
  ...over,
})
const read = (state: unknown) => settlementReadiness(state, NOW) as { verdict: string; version?: string; mode?: string; enforcedRefusals7d?: number; items: Array<{ id: string; name: string; status: string; detail: string }> }
const status = (state: unknown) => Object.fromEntries(read(state).items.map(row => [row.id, row.status]))
const detail = (state: unknown, id: string) => read(state).items.find(row => row.id === id)!.detail
const refusal = (taskId: string, ago: number, enforced = false) => ({ taskId, at: NOW - ago, enforced, count: 1 })
const settled = (taskId: string, role: string, ago: number) => ({ taskId, resolvedAt: NOW - ago, settledBy: { caller: 'x', chain_role: role } })

describe('#125 enforce readiness', () => {
  it('a clean reading is unproven, never ready', () => {
    expect(read(clean()).verdict).toBe('unproven')
    expect(status(clean())).toEqual({ C2: 'UNKNOWN', mode: 'PASS', C5: 'PASS', C3: 'UNKNOWN', C4: 'UNKNOWN' })
    expect([REFUSAL_WINDOW_MS, LEGACY_WINDOW_MS, GUARDS_SINCE]).toEqual([7 * 86_400_000, 86_400_000, '0.6.38'])
  })

  it('a version older than the guards fails; at or after it stays unknown', () => {
    for (const old of ['0.6.37', '0.5.99', '0.6.9']) expect(status(clean({ version: old })).C2, old).toBe('FAIL')
    for (const fine of ['0.6.38', '0.6.100', '0.7.0', '1.0.0', '0.8.1-preview.27']) expect(status(clean({ version: fine })).C2, fine).toBe('UNKNOWN')
    for (const none of [undefined, '', 'next']) expect(detail(clean({ version: none }), 'C2'), String(none)).toBe('the host reports no version')
    expect(read(clean({ version: '0.6.37' })).verdict).toBe('blocked')
  })

  it('mode off fails: its zero counts show nothing', () => {
    expect(status(clean({}, { mode: 'off' })).mode).toBe('FAIL')
    expect(read(clean({}, { mode: 'off' })).verdict).toBe('blocked')
    expect(status(clean({}, { mode: undefined })).mode).toBe('UNKNOWN')
  })

  it('blockers fail and are named, five at most', () => {
    const state = clean({}, { enforceBlockers: ['t1', 't2', 't3', 't4', 't5', 't6', 't7'] })
    expect(status(state).C5).toBe('FAIL')
    expect(detail(state, 'C5')).toBe('7 forwarded canvas debt(s) lack receiver facts: t1, t2, t3, t4, t5, and 2 more')
    expect(read(state).verdict).toBe('blocked')
  })

  it('a boot-time refusal fails even after the blockers are gone, and says a restart is needed', () => {
    const cleared = clean({}, { enforceRefused: { reason: 'r', blockers: ['old'] } })
    expect(status(cleared).C5).toBe('FAIL')
    expect(detail(cleared, 'C5')).toContain('needs a restart')
    const still = clean({}, { enforceRefused: { reason: 'r', blockers: ['old'] }, enforceBlockers: ['old'] })
    expect(detail(still, 'C5')).toContain('still blocked by old')
  })

  it('a would-be refusal or an off-chain settlement inside 7 days fails C3; at 7 days or older it does not', () => {
    const inside = REFUSAL_WINDOW_MS - 1
    expect(status(clean({}, { refusals: [refusal('a', inside)] })).C3).toBe('FAIL')
    expect(status(clean({ archived: [settled('b', 'off-chain', inside)] })).C3).toBe('FAIL')
    const both = clean({ archived: [settled('a', 'off-chain', 5), settled('b', 'off-chain', 5)] }, { refusals: [refusal('a', 5)] })
    expect(detail(both, 'C3')).toBe('1 would-be refusal(s) and 2 off-chain settlement(s) in the last 7 days: a, b')
    const old = clean({ archived: [settled('b', 'off-chain', REFUSAL_WINDOW_MS)] }, { refusals: [refusal('a', REFUSAL_WINDOW_MS)] })
    expect(status(old).C3).toBe('UNKNOWN')
    // A refusal that was enforced did not settle anything off the chain.
    expect(status(clean({}, { refusals: [refusal('a', 5, true)] })).C3).toBe('UNKNOWN')
    expect(status(clean({ archived: [settled('b', 'target', 5)] })).C3).toBe('UNKNOWN')
  })

  it('a legacy settlement inside 24 hours fails C4; older ones do not', () => {
    expect(status(clean({ archived: [settled('a', 'legacy', LEGACY_WINDOW_MS - 1)] })).C4).toBe('FAIL')
    expect(status(clean({ archived: [settled('a', 'legacy', LEGACY_WINDOW_MS)] })).C4).toBe('UNKNOWN')
    expect(status(clean({ archived: [settled('a', 'compat', 5)] })).C4).toBe('UNKNOWN')
  })

  it('what a host does not report is unknown, never a pass', () => {
    for (const state of [{}, undefined, { version: '0.8.9' }]) {
      expect(read(state).items.map(row => row.status), JSON.stringify(state)).not.toContain('PASS')
      expect(read(state).verdict).toBe('unproven')
    }
    expect(detail(clean({ archived: undefined }), 'C3')).toContain('does not report')
    expect(detail(clean({ archived: undefined }), 'C4')).toContain('does not report')
    expect(detail(clean({}, { refusals: undefined }), 'C3')).toContain('does not report')
    expect(status(clean({}, { enforceBlockers: undefined })).C5).toBe('UNKNOWN')
  })

  it('a host already enforcing reads switched and counts what it refused, not as proof of readiness', () => {
    const state = clean({}, { mode: 'enforce', refusals: [refusal('a', 5, true), refusal('b', REFUSAL_WINDOW_MS, true)] })
    expect(read(state)).toMatchObject({ verdict: 'switched', mode: 'enforce', enforcedRefusals7d: 1 })
    expect(detail(state, 'C3')).toContain('no longer show anything')
    expect(read(clean()).enforcedRefusals7d).toBeUndefined()
    // Enforce reported together with a boot refusal is not switched.
    expect(read(clean({}, { mode: 'enforce', enforceRefused: { reason: 'r', blockers: [] } })).verdict).toBe('blocked')
  })

  it('the text names the host, every item and what it does not read', () => {
    const text = (readinessLines(read(clean()), 'http://host.example.invalid') as string[]).join('\n')
    expect(text).toContain('enforce readiness: unproven')
    expect(text).toContain('host http://host.example.invalid  version=0.8.9  mode=observe')
    for (const id of ['C2', 'mode', 'C5', 'C3', 'C4']) expect(text).toMatch(new RegExp(`(PASS|FAIL|UNKNOWN)\\s+${id}\\s`))
    expect(text).toContain('run it on each')
  })
})
