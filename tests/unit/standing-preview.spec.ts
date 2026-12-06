// @vitest-environment node
/** #852 B0: the read-only preview of a standing authorization. It is a comparison; it never writes, counts or runs anything. */
import { describe, expect, it } from 'vitest'
import { PREVIEWED_ACTION, STANDING_PREVIEW_NOTICE, parseHypotheticalAuthorization, previewStandingAuthorization, type HypotheticalAuthorization, type PreviewBlueprint, type PreviewHost, type PreviewRecordState } from '../../src/superagent/host/standing-preview.ts'

const NOW = 1_800_000_000_000
const HASH = 'a'.repeat(64)
const bp = (over: Partial<PreviewBlueprint> = {}): PreviewBlueprint => ({ id: 'bp-1', hash: HASH, state: 'awaiting', by: { session: 'b1' }, ops: [{ op: PREVIEWED_ACTION, params: { session: 'session-m1', name: 'Docs seat' } }], ...over })
const auth = (over: Partial<HypotheticalAuthorization> = {}): HypotheticalAuthorization => ({
  version: 1, id: 'auth-1', proposalDigest: HASH, host: { id: 'dsh@a1b2c3d4', generation: 'g1' }, builder: { session: 'b1', generation: 'bg1' },
  action: PREVIEWED_ACTION, target: { session: 'session-m1', sessionGeneration: 'sg1', resourceRevision: 'r1' }, params: { name: 'Docs seat' },
  notBefore: NOW - 1000, expiresAt: NOW + 60_000, maxUses: 1, rate: { max: 1, windowMs: 60_000 },
  confirmation: { by: 'browser-owner', challenge: 'ch-1', digest: HASH }, ...over,
})
const FULL_HOST: PreviewHost = { id: 'dsh@a1b2c3d4', generation: 'g1', builderBinding: { session: 'b1', generation: 'bg1' }, target: { session: 'session-m1', generation: 'sg1', resourceRevision: 'r1' } }
const FRESH: PreviewRecordState = { revoked: false, uses: 0, usesInWindow: 0, consumedChallenges: [] }
const run = (o: { a?: HypotheticalAuthorization | undefined; b?: PreviewBlueprint; host?: PreviewHost; state?: PreviewRecordState | undefined; nowMs?: number } = {}) =>
  previewStandingAuthorization({ authorization: 'a' in o ? o.a : auth(), blueprint: o.b ?? bp(), host: o.host ?? FULL_HOST, nowMs: o.nowMs ?? NOW, ...('state' in o ? (o.state !== undefined ? { state: o.state } : {}) : { state: FRESH }) })
const failing = (p: ReturnType<typeof run>) => p.checks.filter(c => c.status === 'fail').map(c => c.id)
const unprov = (p: ReturnType<typeof run>) => p.checks.filter(c => c.status === 'unprovable').map(c => c.id)

describe('previewStandingAuthorization', () => {
  it('matches only when every check is proved, and even then says it is a preview that runs nothing', () => {
    const p = run()
    expect(p).toMatchObject({ preview: true, verdict: 'match', standingAuthorization: 'off', wouldExecute: false, notice: STANDING_PREVIEW_NOTICE, reasons: [] })
    expect(p.checks.every(c => c.status === 'pass')).toBe(true)
  })

  it('is unprovable, never a match, for what this host cannot read: no store, no builder binding, no generation, no per-key revision', () => {
    const p = run({ host: { id: 'dsh@a1b2c3d4' }, state: undefined })
    expect(p.verdict).toBe('unprovable')
    expect(unprov(p).sort()).toEqual(['builder-binding', 'host-binding', 'record-state', 'target-version'])
    expect(failing(p)).toEqual([])
    expect(run({ host: {} }).checks.find(c => c.id === 'host-binding')).toMatchObject({ status: 'unprovable' })
  })

  it('a missing, malformed or expiry-less record is a mismatch and nothing else is read', () => {
    expect(run({ a: undefined })).toMatchObject({ verdict: 'mismatch', checks: [{ id: 'record-shape', status: 'fail' }] })
    const noExpiry = run({ a: auth({ expiresAt: undefined }) })
    expect(noExpiry.verdict).toBe('mismatch')
    expect(noExpiry.reasons.join(' ')).toContain('expiresAt (required)')
    expect(run({ a: auth({ version: 2 }) }).reasons.join(' ')).toContain('version')
    expect(run({ a: auth({ maxUses: 0 }) }).reasons.join(' ')).toContain('maxUses')
    expect(run({ a: auth({ rate: { max: 1 } }) }).reasons.join(' ')).toContain('rate')
  })

  it('refuses a digest of another proposal, and another name or session than the record allows', () => {
    expect(failing(run({ a: auth({ proposalDigest: 'b'.repeat(64) }) }))).toContain('proposal-digest')
    expect(failing(run({ b: bp({ hash: 'c'.repeat(64) }) }))).toContain('proposal-digest')
    expect(failing(run({ b: bp({ ops: [{ op: PREVIEWED_ACTION, params: { session: 'session-m1', name: 'Another name' } }] }) }))).toEqual(['exact-target'])
    expect(failing(run({ b: bp({ ops: [{ op: PREVIEWED_ACTION, params: { session: 'session-m2', name: 'Docs seat' } }] }) }))).toEqual(['exact-target'])
  })

  it('one authorization covers the whole ordered blueprint: several ops, another action or a category kept with the owner is a mismatch, and authorizations are never combined', () => {
    const two = bp({ ops: [{ op: PREVIEWED_ACTION, params: { session: 'session-m1', name: 'Docs seat' } }, { op: PREVIEWED_ACTION, params: { session: 'session-m2', name: 'Other' } }] })
    expect(failing(run({ b: two }))).toContain('covers-whole-blueprint')
    expect(failing(run({ b: two, a: auth({ params: { name: 'Other' }, target: { session: 'session-m2', sessionGeneration: 'sg1', resourceRevision: 'r1' } }) }))).toContain('covers-whole-blueprint')
    for (const op of ['network.peer.add', 'canvas.member.add', 'team.rules.set', 'member.add', 'session.join', 'team.settings.set']) {
      const p = run({ b: bp({ ops: [{ op, params: {} }] }) })
      expect(p.verdict, op).toBe('mismatch')
      expect(p.checks.find(c => c.id === 'covers-whole-blueprint')!.detail, op).toContain('stays with the owner')
    }
    expect(failing(run({ a: auth({ action: 'session.title.set' }) }))).toContain('covers-whole-blueprint')
  })

  it('only the owner in person confirms: a delegate, approver or agent, or a confirmation of another digest, does not count', () => {
    for (const by of ['delegate', 'approver', 'agent', 'builder']) expect(failing(run({ a: auth({ confirmation: { by, challenge: 'ch-1', digest: HASH } }) })), by).toEqual(['owner-confirmation'])
    expect(failing(run({ a: auth({ confirmation: { by: 'browser-owner', challenge: 'ch-1', digest: 'd'.repeat(64) } }) }))).toEqual(['owner-confirmation'])
  })

  it('a changed host, builder, builder generation, target generation or resource revision is a mismatch', () => {
    expect(failing(run({ host: { ...FULL_HOST, id: 'dsh@ffffffff' } }))).toEqual(['host-binding'])
    expect(failing(run({ host: { ...FULL_HOST, generation: 'g2' } }))).toEqual(['host-binding'])
    expect(failing(run({ host: { ...FULL_HOST, builderBinding: { session: 'b2', generation: 'bg1' } } }))).toEqual(['builder-binding'])
    expect(failing(run({ host: { ...FULL_HOST, builderBinding: { session: 'b1', generation: 'bg2' } } }))).toEqual(['builder-binding'])
    expect(failing(run({ b: bp({ by: { session: 'b2' } }) }))).toEqual(['builder-binding'])
    expect(failing(run({ host: { ...FULL_HOST, target: { session: 'session-m1', generation: 'sg2', resourceRevision: 'r1' } } }))).toEqual(['target-version'])
    expect(failing(run({ host: { ...FULL_HOST, target: { session: 'session-m1', generation: 'sg1', resourceRevision: 'r2' } } }))).toEqual(['target-version'])
  })

  it('refuses before the window, at and after expiry, and an untrusted clock is unprovable', () => {
    expect(failing(run({ nowMs: NOW - 5000 }))).toEqual(['time-window'])
    expect(failing(run({ nowMs: NOW + 60_000 }))).toEqual(['time-window'])
    expect(failing(run({ nowMs: NOW + 59_999 }))).toEqual([])
    expect(unprov(run({ nowMs: Number.NaN }))).toEqual(['time-window'])
  })

  it('refuses a revoked record, a spent quota or rate, and a challenge that was already used', () => {
    expect(failing(run({ state: { ...FRESH, revoked: true } }))).toEqual(['record-state'])
    expect(failing(run({ state: { ...FRESH, uses: 1 } }))).toEqual(['record-state'])
    expect(failing(run({ a: auth({ maxUses: 5 }), state: { ...FRESH, uses: 1, usesInWindow: 1 } }))).toEqual(['record-state'])
    expect(run({ a: auth({ maxUses: 5, rate: { max: 2, windowMs: 1000 } }), state: { ...FRESH, uses: 1, usesInWindow: 1 } }).verdict).toBe('match')
    expect(failing(run({ state: { ...FRESH, consumedChallenges: ['ch-1'] } }))).toEqual(['record-state'])
  })

  it('a blueprint that is not awaiting is a mismatch; the input is not changed', () => {
    for (const state of ['done', 'running', 'withdrawn', 'refused']) expect(failing(run({ b: bp({ state }) })), state).toEqual(['blueprint-state'])
    const a = auth(), b = bp(), before = JSON.stringify([a, b])
    previewStandingAuthorization({ authorization: a, blueprint: b, host: FULL_HOST, nowMs: NOW, state: FRESH })
    expect(JSON.stringify([a, b])).toBe(before)
  })
})

describe('parseHypotheticalAuthorization', () => {
  it('reads a JSON object and nothing else, and caps its size', () => {
    expect(parseHypotheticalAuthorization('{"version":1}')).toEqual({ version: 1 })
    for (const bad of [null, undefined, '', 'x', '[]', '1', 'null', '{"a":' , '{"pad":"' + 'x'.repeat(4000) + '"}']) expect(parseHypotheticalAuthorization(bad), String(bad).slice(0, 12)).toBeUndefined()
  })
})
