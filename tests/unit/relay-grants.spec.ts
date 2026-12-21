// @vitest-environment node
/** #1477 3b-2 (L2 A): the relay grants book on disk — what each role holds, how a generation rises, tombstones, unreadable. */
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { RELAY_GRANT_TOMBSTONES_MAX, RELAY_GRANTS_MAX, RelayGrants, type RelayGrantPairing, type RelayGrantTerms } from '../../src/relay-grants.ts'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const pair = (n: number) => 'pair_' + n.toString(16).padStart(16, '0')
const GRANT = 'grant_00000000000000a1'
const AT = Date.parse('2026-12-21T00:00:00.000Z')
const DAY = 86_400_000
const period = { notBefore: new Date(AT).toISOString(), expiresAt: new Date(AT + 30 * DAY).toISOString() }
const relayTerms: RelayGrantTerms = { sourcePairId: pair(1), targetPairId: pair(2), scope: ['direct'], ...period }
const receiverTerms: RelayGrantTerms = { relayPairId: pair(3), sourcePairId: pair(1), scope: ['direct'], ...period }
/** A pairing as it stands here: a key fingerprint and a pairing time of its own. */
const standing = (id: string, key = id, at = AT): RelayGrantPairing => ({ keyFp: createHash('sha256').update(key).digest('hex'), pairedAt: new Date(at).toISOString() })
const pinnedOf = (...ids: string[]) => Object.fromEntries(ids.map(id => [id, standing(id)]))
const REVIEW = { by: 'browser-owner', at: new Date(AT).toISOString() }
const receiverRow = (id: string, revokedAt: string | null = null) => ({ id, role: 'receiver', ...receiverTerms, pinned: pinnedOf(pair(3), pair(1)), generation: 1, review: REVIEW, revokedAt })

function book(active: (id: string) => boolean = () => true) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-grants-'))
  dirs.push(dir)
  const path = join(dir, 'a2a', 'relay-grants.json')
  let at = AT
  /** Pairings undone and made again under the same id since. */
  const remade = new Map<string, RelayGrantPairing>()
  const open = () => new RelayGrants(path, id => (active(id) ? remade.get(id) ?? standing(id) : undefined), () => at)
  return { path, open, grants: open(), later: (ms: number) => { at += ms }, remake: (id: string, pairing: RelayGrantPairing) => { remade.set(id, pairing) } }
}
const stored = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as { version: number; grants: Array<Record<string, unknown>> }

describe('#1477 3b-2 relay grants', () => {
  it('a host with no grant reads as empty, and nothing is written', () => {
    const { grants, path } = book()
    expect(grants.list()).toEqual([])
    expect(grants.lookup(GRANT)).toEqual({ state: 'none' })
    expect(() => statSync(path)).toThrow()
  })

  it('knows the faces #1477 3b-5 adds: a book naming `pair` and `check`, tombstones too, reads here, and the owner may name them', () => {
    const { grants, path } = book()
    mkdirSync(join(path, '..'), { recursive: true })
    const faces = { ...receiverRow(GRANT), scope: ['direct', 'pair', 'check'] }
    const tombstone = { ...receiverRow('grant_00000000000000a2', new Date(AT).toISOString()), scope: ['check'] }
    writeFileSync(path, JSON.stringify({ version: 1, grants: [faces, tombstone] }))
    expect(grants.list()).toEqual([faces, tombstone])
    expect(grants.lookup(GRANT)).toEqual({ state: 'active', grant: faces })
    expect(grants.lookup('grant_00000000000000a2')).toEqual({ state: 'revoked', grant: tombstone })
    const approved = grants.approve({ ...relayTerms, scope: ['pair', 'check', 'direct'] })
    expect(approved.ok && approved.grant.scope).toEqual(['pair', 'check', 'direct'])
  })

  it('the relay approves a grant: a new id at generation 1, the owner review, mode 0600, and only the known fields', () => {
    const { grants, path } = book()
    const approved = grants.approve({ ...relayTerms, extra: 'dropped' } as RelayGrantTerms)
    expect(approved.ok).toBe(true)
    const grant = approved.ok ? approved.grant : undefined
    expect(grant).toEqual({
      id: expect.stringMatching(/^grant_[0-9a-f]{16}$/) as unknown as string, role: 'relay', sourcePairId: pair(1), targetPairId: pair(2),
      pinned: pinnedOf(pair(1), pair(2)), scope: ['direct'], ...period, generation: 1, review: { by: 'browser-owner', at: new Date(AT).toISOString() }, revokedAt: null,
    })
    expect(stored(path)).toEqual({ version: 1, grants: [grant] })
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(grants.lookup(grant!.id)).toEqual({ state: 'active', grant })
    const second = grants.approve(relayTerms)
    expect(second.ok && second.grant.id !== grant!.id).toBe(true)
  })

  it('3b-5: the relay approves an endpoint pair at once: the grant and the one back, on the same terms, each naming the other; each then changes and is revoked on its own', () => {
    const { grants, path } = book()
    const approved = grants.approvePair({ ...relayTerms, scope: ['direct', 'pair'], extra: 'dropped' } as RelayGrantTerms)
    if (!approved.ok) throw new Error(approved.reason)
    const { grant, reverse } = approved
    const id = expect.stringMatching(/^grant_[0-9a-f]{16}$/) as unknown as string
    const common = { role: 'relay', pinned: pinnedOf(pair(1), pair(2)), scope: ['direct', 'pair'], ...period, generation: 1, review: REVIEW, revokedAt: null }
    expect(grant).toEqual({ id, sourcePairId: pair(1), targetPairId: pair(2), reverseId: reverse.id, ...common })
    expect(reverse).toEqual({ id, sourcePairId: pair(2), targetPairId: pair(1), reverseId: grant.id, ...common })
    expect(grant.id).not.toBe(reverse.id)
    expect(stored(path)).toEqual({ version: 1, grants: [grant, reverse] })
    const changed = grants.change(grant.id, { scope: ['direct'] })
    expect(changed.ok && changed.grant).toEqual({ ...grant, scope: ['direct'], generation: 2 })
    expect(grants.revoke(reverse.id).ok).toBe(true)
    expect(grants.lookup(reverse.id)).toEqual({ state: 'revoked', grant: { ...reverse, revokedAt: new Date(AT).toISOString() } })
    expect(grants.lookup(grant.id)).toEqual({ state: 'active', grant: { ...grant, scope: ['direct'], generation: 2 } })
  })

  it('3b-5: a pair is refused where a single grant would be, and takes two places in force; a refusal writes nothing', () => {
    expect(book(id => id !== pair(2)).grants.approvePair(relayTerms)).toEqual({ ok: false, reason: 'unpaired' })
    const { grants, path } = book()
    expect(grants.approvePair({ ...relayTerms, targetPairId: pair(1) })).toEqual({ ok: false, reason: 'input' })
    mkdirSync(join(path, '..'), { recursive: true })
    const rows = Array.from({ length: RELAY_GRANTS_MAX - 1 }, (_, n) => receiverRow('grant_' + n.toString(16).padStart(16, '0')))
    writeFileSync(path, JSON.stringify({ version: 1, grants: rows }))
    const before = readFileSync(path, 'utf8')
    expect(grants.approvePair(relayTerms)).toEqual({ ok: false, reason: 'full' })
    expect(readFileSync(path, 'utf8')).toBe(before)
    expect(grants.approve(relayTerms).ok).toBe(true)
  })

  it('terms name exactly the two other hosts by distinct pairings, a known face once, and a forward period with a zone', () => {
    const { grants, path } = book()
    for (const bad of [
      { ...relayTerms, sourcePairId: 'pair_1' },
      { ...relayTerms, targetPairId: pair(1) },
      { ...relayTerms, relayPairId: pair(3) },
      { ...relayTerms, scope: [] },
      { ...relayTerms, scope: ['canvas-op'] },
      { ...relayTerms, scope: ['direct', 'direct'] },
      { ...relayTerms, expiresAt: relayTerms.notBefore },
      { ...relayTerms, notBefore: 'soon' },
      { ...relayTerms, notBefore: '1' },
      { ...relayTerms, notBefore: '2026-12-21T10:00' },
      { ...relayTerms, expiresAt: '2027-01-20' },
    ]) expect(grants.approve(bad as RelayGrantTerms)).toEqual({ ok: false, reason: 'input' })
    expect(grants.confirm({ ...receiverTerms, targetPairId: pair(2), id: GRANT, role: 'receiver', generation: 1 })).toEqual({ ok: false, reason: 'input' })
    expect(grants.confirm({ ...relayTerms, id: GRANT, role: 'receiver', generation: 1 })).toEqual({ ok: false, reason: 'input' })
    expect(grants.confirm({ ...receiverTerms, expiresAt: '2027-01-20T00:00', id: GRANT, role: 'receiver', generation: 1 })).toEqual({ ok: false, reason: 'input' })
    expect(() => statSync(path)).toThrow()
  })

  it('the owner may write the period with Z or an offset; the book stores one form', () => {
    const { grants } = book()
    const approved = grants.approve({ ...relayTerms, notBefore: '2026-12-21T01:00:00+01:00', expiresAt: '2027-01-20T00:00Z' })
    expect(approved.ok && [approved.grant.notBefore, approved.grant.expiresAt]).toEqual(['2026-12-21T00:00:00.000Z', '2027-01-20T00:00:00.000Z'])
  })

  it('every pairing a grant names must be active here when the owner approves or confirms it', () => {
    const { grants, path } = book(id => id !== pair(2))
    expect(grants.approve(relayTerms)).toEqual({ ok: false, reason: 'unpaired' })
    expect(grants.confirm({ ...receiverTerms, id: GRANT, role: 'receiver', generation: 1 }).ok).toBe(true)
    expect(grants.confirm({ relayPairId: pair(3), targetPairId: pair(2), scope: ['direct'], ...period, id: 'grant_00000000000000a2', role: 'sender', generation: 1 }))
      .toEqual({ ok: false, reason: 'unpaired' })
    expect(stored(path).grants.map(row => row.id)).toEqual([GRANT])
  })

  it('the receiver confirms the relay\'s grant, and a change only at a higher generation (L2 A)', () => {
    const { grants, later } = book()
    const first = grants.confirm({ ...receiverTerms, id: GRANT, role: 'receiver', generation: 1 })
    expect(first).toEqual({ ok: true, grant: receiverRow(GRANT) })
    expect(grants.confirm({ ...receiverTerms, id: GRANT, role: 'receiver', generation: 1 })).toEqual({ ok: false, reason: 'stale-generation' })
    later(DAY)
    const shorter = { ...receiverTerms, expiresAt: new Date(AT + 7 * DAY).toISOString() }
    const changed = grants.confirm({ ...shorter, id: GRANT, role: 'receiver', generation: 3 })
    expect(changed.ok && changed.grant).toMatchObject({ generation: 3, expiresAt: shorter.expiresAt, review: { at: new Date(AT + DAY).toISOString() } })
    expect(grants.confirm({ ...receiverTerms, id: GRANT, role: 'receiver', generation: 2 })).toEqual({ ok: false, reason: 'stale-generation' })
    expect(grants.confirm({ relayPairId: pair(3), targetPairId: pair(2), scope: ['direct'], ...period, id: GRANT, role: 'sender', generation: 4 }))
      .toEqual({ ok: false, reason: 'role' })
    // A higher generation never names other pairings.
    expect(grants.confirm({ ...receiverTerms, sourcePairId: pair(4), id: GRANT, role: 'receiver', generation: 5 })).toEqual({ ok: false, reason: 'input' })
    expect(grants.lookup(GRANT)).toMatchObject({ state: 'active', grant: { generation: 3, sourcePairId: pair(1) } })
    for (const generation of [0, 1.5, Number.MAX_SAFE_INTEGER + 2]) {
      expect(grants.confirm({ ...receiverTerms, id: 'grant_00000000000000a2', role: 'receiver', generation })).toEqual({ ok: false, reason: 'input' })
    }
    expect(grants.confirm({ ...receiverTerms, id: 'grant_A1', role: 'receiver', generation: 1 })).toEqual({ ok: false, reason: 'input' })
  })

  it('3b-5: B confirms the grant to it and the one back in one step, all or none, audited once', () => {
    const { grants, path } = book()
    const BACK = 'grant_00000000000000b1'
    const receiver = { ...receiverTerms, id: GRANT, role: 'receiver' as const, generation: 3 }
    const sender = { relayPairId: pair(3), targetPairId: pair(1), scope: ['direct', 'pair'] as const, ...period, id: BACK, role: 'sender' as const, generation: 1 }
    // Either one refused leaves the book as it was: a face it does not know, two of one id.
    expect(grants.confirmAll([receiver, { ...sender, scope: ['bogus'] as never }])).toEqual({ ok: false, reason: 'input' })
    expect(grants.confirmAll([receiver, { ...sender, id: GRANT }])).toEqual({ ok: false, reason: 'input' })
    expect(() => statSync(path)).toThrow()
    const audited: string[][] = []
    expect(grants.confirmAll([receiver, sender], rows => { audited.push(rows.map(row => row.id)); return true })).toEqual({ ok: true, grants: [
      { id: GRANT, role: 'receiver', relayPairId: pair(3), sourcePairId: pair(1), scope: ['direct'], ...period, pinned: pinnedOf(pair(3), pair(1)), generation: 3, review: REVIEW, revokedAt: null },
      { id: BACK, role: 'sender', relayPairId: pair(3), targetPairId: pair(1), scope: ['direct', 'pair'], ...period, pinned: pinnedOf(pair(3), pair(1)), generation: 1, review: REVIEW, revokedAt: null },
    ] })
    expect(audited).toEqual([[GRANT, BACK]])
    expect(stored(path).grants.map(row => row.id)).toEqual([GRANT, BACK])
    // One held at its generation refuses both.
    expect(grants.confirmAll([{ ...receiver, generation: 4 }, sender])).toEqual({ ok: false, reason: 'stale-generation' })
    expect(grants.lookup(GRANT)).toMatchObject({ state: 'active', grant: { generation: 3 } })
    // Two new rows take two places in force.
    const near = book()
    mkdirSync(join(near.path, '..'), { recursive: true })
    writeFileSync(near.path, JSON.stringify({ version: 1, grants: Array.from({ length: RELAY_GRANTS_MAX - 1 }, (_, i) => receiverRow('grant_' + (0x100 + i).toString(16).padStart(16, '0'))) }))
    expect(near.grants.confirmAll([receiver, sender])).toEqual({ ok: false, reason: 'full' })
    expect(near.grants.confirm(receiver).ok).toBe(true)
  })

  it('a change keeps a period 0.8.13 wrote without a zone, as this host reads it; only what the owner gives needs one (#1583 review)', () => {
    // A zone east of UTC, so a time read as local and one read as UTC come apart (#1586 review). Files run one at a time.
    const zone = process.env.TZ
    process.env.TZ = 'Asia/Shanghai'
    try {
      expect(new Date('2026-12-21T00:00:00').toISOString()).toBe('2026-12-20T16:00:00.000Z')
      const { grants, path, open } = book()
      const approved = grants.approve(relayTerms)
      const id = approved.ok ? approved.grant.id : ''
      const written = stored(path)
      const local = { notBefore: '2026-12-20T16:00:00.000Z', expiresAt: '2027-01-19T16:00:00.000Z' }
      // As 0.8.13 could write them: a local time with or without seconds, or a date alone, which is read as UTC.
      for (const [zoneless, asRead] of [
        [{ notBefore: '2026-12-21T00:00:00', expiresAt: '2027-01-20T00:00:00' }, local],
        [{ notBefore: '2026-12-21T00:00', expiresAt: '2027-01-20T00:00' }, local],
        [{ notBefore: '2026-12-21', expiresAt: '2027-01-20' }, { notBefore: '2026-12-21T00:00:00.000Z', expiresAt: '2027-01-20T00:00:00.000Z' }],
      ] as const) {
        const as0813 = () => { writeFileSync(path, JSON.stringify({ ...written, grants: [{ ...written.grants[0], ...zoneless }] })); return open() }
        expect(as0813().lookup(id)).toMatchObject({ state: 'active', grant: { generation: 1, ...zoneless } })
        // The faces alone, then one end alone: neither has to give the other end again.
        const faces = as0813().change(id, { scope: ['direct', 'pair'] })
        expect(faces.ok && faces.grant, zoneless.notBefore).toMatchObject({ generation: 2, ...asRead })
        const end = as0813().change(id, { expiresAt: '2027-02-01T00:00:00Z' })
        expect(end.ok && end.grant, zoneless.notBefore).toMatchObject({ generation: 2, notBefore: asRead.notBefore, expiresAt: '2027-02-01T00:00:00.000Z' })
        // What the owner gives this time is still an instant with a zone.
        expect(as0813().change(id, { expiresAt: '2027-02-01T00:00:00' })).toEqual({ ok: false, reason: 'input' })
      }
    } finally {
      if (zone === undefined) delete process.env.TZ
      else process.env.TZ = zone
    }
  })

  it('a change that leaves the terms as they are is refused, by value: the period given again, a null, the faces in another order (#1583 review)', () => {
    const { grants, path } = book()
    const approved = grants.approve({ ...relayTerms, scope: ['direct', 'pair'] })
    if (!approved.ok) throw new Error(approved.reason)
    const before = readFileSync(path, 'utf8')
    for (const change of [{}, { expiresAt: approved.grant.expiresAt }, { scope: null }, { scope: ['pair', 'direct'] }, { notBefore: '2026-12-21T08:00:00+08:00' }]) {
      expect(grants.change(approved.grant.id, change as never), JSON.stringify(change)).toEqual({ ok: false, reason: 'input' })
    }
    expect(readFileSync(path, 'utf8')).toBe(before)
  })

  it('an end past the year 9999 is refused as the owner gives it, and a change keeps one an older book holds (#1586, #1610 reviews)', () => {
    const { grants, path } = book()
    const far = '9999-12-31T23:00:00-05:00'
    const sixDigits = '+010000-01-01T04:00:00.000Z'
    expect(grants.approve({ ...relayTerms, expiresAt: far })).toEqual({ ok: false, reason: 'input' })
    expect(grants.approvePair({ ...relayTerms, expiresAt: far })).toEqual({ ok: false, reason: 'input' })
    for (const expiresAt of [far, sixDigits]) {
      expect(grants.confirm({ ...receiverTerms, expiresAt, id: GRANT, role: 'receiver', generation: 1 }), expiresAt).toEqual({ ok: false, reason: 'input' })
    }
    // 0.8.14 to 0.8.16 wrote such an end with six digits: a change keeps it, and refuses one given anew.
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, JSON.stringify({ version: 1, grants: [
      { id: GRANT, role: 'relay', ...relayTerms, expiresAt: sixDigits, pinned: pinnedOf(pair(1), pair(2)), generation: 1, review: REVIEW, revokedAt: null },
    ] }))
    const changed = grants.change(GRANT, { scope: ['direct', 'pair'] })
    expect(changed.ok && changed.grant).toMatchObject({ generation: 2, expiresAt: sixDigits })
    // Another end past 9999, with the faces changed too, so only the end can refuse it.
    expect(grants.change(GRANT, { scope: ['direct'], expiresAt: '9999-12-31T22:00:00-05:00' })).toEqual({ ok: false, reason: 'input' })
    // The last instant of UTC year 9999 is still one.
    expect(grants.change(GRANT, { expiresAt: '9999-12-31T23:59:59.999Z' })).toMatchObject({ ok: true, grant: { generation: 3, expiresAt: '9999-12-31T23:59:59.999Z' } })
  })

  it('the owner\'s audit runs once the book takes a change, with the rows it writes; a refusal there writes nothing (#1581 review)', () => {
    const { grants, path } = book()
    const seen: string[][] = []
    const approved = grants.approvePair(relayTerms, rows => { seen.push(rows.map(row => row.id)); return true })
    if (!approved.ok) throw new Error(approved.reason)
    expect(seen).toEqual([[approved.grant.id, approved.reverse.id]])
    const before = readFileSync(path, 'utf8')
    expect(grants.revoke(approved.grant.id, () => false)).toEqual({ ok: false, reason: 'audit' })
    expect(grants.change(approved.grant.id, { scope: ['pair'] }, () => false)).toEqual({ ok: false, reason: 'audit' })
    expect(grants.approve(relayTerms, () => false)).toEqual({ ok: false, reason: 'audit' })
    expect(readFileSync(path, 'utf8')).toBe(before)
    // An action the book refuses never reaches the audit.
    const never = () => { throw new Error('audited') }
    expect(grants.change('grant_00000000000000ff', { scope: ['pair'] }, never)).toEqual({ ok: false, reason: 'unknown' })
    expect(grants.approvePair({ ...relayTerms, targetPairId: pair(1) }, never)).toEqual({ ok: false, reason: 'input' })
  })

  it('the relay changes a grant it approved: the next generation, the same pairings; the others cannot change one', () => {
    const { grants } = book()
    const approved = grants.approve(relayTerms)
    const id = approved.ok ? approved.grant.id : ''
    const changed = grants.change(id, { scope: ['direct'], expiresAt: new Date(AT + DAY).toISOString() })
    expect(changed.ok && changed.grant).toMatchObject({ id, generation: 2, sourcePairId: pair(1), targetPairId: pair(2), expiresAt: new Date(AT + DAY).toISOString() })
    expect(grants.change(id, { expiresAt: relayTerms.notBefore })).toEqual({ ok: false, reason: 'input' })
    expect(grants.change(id, { scope: [] })).toEqual({ ok: false, reason: 'input' })
    expect(grants.change(id, {})).toEqual({ ok: false, reason: 'input' })
    expect(grants.change('grant_00000000000000ff', {})).toEqual({ ok: false, reason: 'unknown' })
    grants.confirm({ ...receiverTerms, id: GRANT, role: 'receiver', generation: 1 })
    expect(grants.change(GRANT, {})).toEqual({ ok: false, reason: 'role' })
    expect(grants.confirm({ ...receiverTerms, id, role: 'receiver', generation: 9 })).toEqual({ ok: false, reason: 'role' })
    expect(grants.lookup(id)).toMatchObject({ state: 'active', grant: { generation: 2 } })
  })

  it('a revoked grant is a tombstone: revoking again keeps the first time, and it is never confirmed or changed again', () => {
    const { grants, later } = book()
    grants.confirm({ ...receiverTerms, id: GRANT, role: 'receiver', generation: 1 })
    const revoked = grants.revoke(GRANT)
    expect(revoked.ok && revoked.grant.revokedAt).toBe(new Date(AT).toISOString())
    later(DAY)
    expect(grants.revoke(GRANT)).toEqual(revoked)
    expect(grants.lookup(GRANT)).toEqual({ state: 'revoked', grant: revoked.ok ? revoked.grant : undefined })
    expect(grants.confirm({ ...receiverTerms, id: GRANT, role: 'receiver', generation: 2 })).toEqual({ ok: false, reason: 'revoked' })
    const approved = grants.approve(relayTerms)
    const id = approved.ok ? approved.grant.id : ''
    grants.revoke(id)
    expect(grants.change(id, {})).toEqual({ ok: false, reason: 'revoked' })
    expect(grants.revoke('grant_00000000000000ff')).toEqual({ ok: false, reason: 'unknown' })
  })

  it('a grant pins the keys and pairing times it was confirmed with: a pairing remade under the same id leaves it unpaired (C-min §4.3 item 3)', () => {
    const { grants, remake } = book()
    const approved = grants.approve(relayTerms)
    const id = approved.ok ? approved.grant.id : ''
    grants.confirm({ ...receiverTerms, id: GRANT, role: 'receiver', generation: 1 })
    expect([grants.lookup(id).state, grants.lookup(GRANT).state]).toEqual(['active', 'active'])
    remake(pair(1), standing(pair(1), 'another host'))
    expect(grants.lookup(id)).toMatchObject({ state: 'unpaired', grant: { pinned: pinnedOf(pair(1), pair(2)) } })
    expect(grants.change(id, { expiresAt: new Date(AT + DAY).toISOString() })).toEqual({ ok: false, reason: 'unpaired' })
    expect(grants.lookup(GRANT).state).toBe('unpaired')
    remake(pair(1), standing(pair(1), pair(1), AT + DAY))
    expect([grants.lookup(id).state, grants.lookup(GRANT).state]).toEqual(['unpaired', 'unpaired'])
    remake(pair(1), standing(pair(1)))
    expect([grants.lookup(id).state, grants.lookup(GRANT).state]).toEqual(['active', 'active'])
  })

  it('a full book refuses a new grant but still takes a change of one it holds; revoking one frees its place, never its id', () => {
    const { grants, path } = book()
    mkdirSync(join(path, '..'), { recursive: true })
    const rows = Array.from({ length: RELAY_GRANTS_MAX }, (_, n) => receiverRow('grant_' + n.toString(16).padStart(16, '0')))
    writeFileSync(path, JSON.stringify({ version: 1, grants: [...rows, receiverRow('grant_00000000000000ff', new Date(AT).toISOString())] }))
    expect(grants.approve(relayTerms)).toEqual({ ok: false, reason: 'full' })
    expect(grants.confirm({ ...receiverTerms, id: GRANT, role: 'receiver', generation: 1 })).toEqual({ ok: false, reason: 'full' })
    expect(grants.confirm({ ...receiverTerms, id: rows[0]!.id, role: 'receiver', generation: 2 }).ok).toBe(true)
    expect(grants.revoke(rows[1]!.id).ok).toBe(true)
    expect(grants.confirm({ ...receiverTerms, id: GRANT, role: 'receiver', generation: 1 }).ok).toBe(true)
    expect(grants.approve(relayTerms)).toEqual({ ok: false, reason: 'full' })
    expect(grants.confirm({ ...receiverTerms, id: rows[1]!.id, role: 'receiver', generation: 2 })).toEqual({ ok: false, reason: 'revoked' })
  })

  it('the newest tombstones are kept: one past the most drops the oldest', () => {
    const { grants, path, later } = book()
    mkdirSync(join(path, '..'), { recursive: true })
    const dead = Array.from({ length: RELAY_GRANT_TOMBSTONES_MAX }, (_, n) => receiverRow('grant_' + n.toString(16).padStart(16, '0'), new Date(AT + (n + 1) * 1000).toISOString()))
    const live = 'grant_1000000000000000'
    writeFileSync(path, JSON.stringify({ version: 1, grants: [dead[1]!, dead[0]!, ...dead.slice(2), receiverRow(live)] }))
    later((RELAY_GRANT_TOMBSTONES_MAX + 1) * 1000)
    expect(grants.revoke(live).ok).toBe(true)
    const ids = stored(path).grants.map(row => row.id)
    expect(ids).toHaveLength(RELAY_GRANT_TOMBSTONES_MAX)
    expect(ids).not.toContain(dead[0]!.id)
    expect(ids).toContain(dead[1]!.id)
    expect(ids.at(-1)).toBe(live)
    expect(grants.lookup(dead[0]!.id)).toEqual({ state: 'none' })
  })

  it('a change past the largest safe generation is refused, so the book stays readable', () => {
    const { grants, path } = book()
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, JSON.stringify({ version: 1, grants: [{ id: GRANT, role: 'relay', ...relayTerms, pinned: pinnedOf(pair(1), pair(2)), generation: Number.MAX_SAFE_INTEGER, review: REVIEW, revokedAt: null }] }))
    expect(grants.change(GRANT, { expiresAt: new Date(AT + DAY).toISOString() })).toEqual({ ok: false, reason: 'input' })
    expect(grants.lookup(GRANT)).toMatchObject({ state: 'active', grant: { generation: Number.MAX_SAFE_INTEGER } })
  })

  it('a file that cannot be trusted reads as unreadable, refuses every change, and is never overwritten', () => {
    const { grants, path } = book()
    mkdirSync(join(path, '..'), { recursive: true })
    const row = receiverRow(GRANT)
    for (const text of [
      '{',
      JSON.stringify({ version: 2, grants: [] }),
      JSON.stringify({ version: 1, grants: [{ ...row, generation: 0 }] }),
      JSON.stringify({ version: 1, grants: [{ ...row, role: 'relay' }] }),
      JSON.stringify({ version: 1, grants: [{ ...row, review: { by: 'peer', at: row.review.at } }] }),
      JSON.stringify({ version: 1, grants: [{ ...row, scope: ['direct', 'canvas-op'] }] }),
      JSON.stringify({ version: 1, grants: [row, row] }),
      JSON.stringify({ version: 1, grants: [{ ...row, pinned: pinnedOf(pair(3)) }] }),
      JSON.stringify({ version: 1, grants: [{ ...row, pinned: pinnedOf(pair(3), pair(2)) }] }),
      JSON.stringify({ version: 1, grants: [{ ...row, pinned: { ...row.pinned, [pair(1)]: { keyFp: 'ab', pairedAt: REVIEW.at } } }] }),
    ]) {
      writeFileSync(path, text)
      expect(grants.list()).toBeUndefined()
      expect(grants.lookup(GRANT)).toEqual({ state: 'unreadable' })
      expect(grants.approve(relayTerms)).toEqual({ ok: false, reason: 'unreadable' })
      expect(grants.confirm({ ...receiverTerms, id: GRANT, role: 'receiver', generation: 2 })).toEqual({ ok: false, reason: 'unreadable' })
      expect(grants.change(GRANT, {})).toEqual({ ok: false, reason: 'unreadable' })
      expect(grants.revoke(GRANT)).toEqual({ ok: false, reason: 'unreadable' })
      expect(readFileSync(path, 'utf8')).toBe(text)
    }
  })
})
