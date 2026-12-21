// @vitest-environment node
/** #1477 3b-2 (L2 A): the relay grants book on disk — what each role holds, how a generation rises, tombstones, unreadable. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { RELAY_GRANTS_MAX, RelayGrants, type RelayGrantTerms } from '../../src/relay-grants.ts'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const pair = (n: number) => 'pair_' + n.toString(16).padStart(16, '0')
const GRANT = 'grant_00000000000000a1'
const AT = Date.parse('2026-12-21T00:00:00.000Z')
const DAY = 86_400_000
const period = { notBefore: new Date(AT).toISOString(), expiresAt: new Date(AT + 30 * DAY).toISOString() }
const relayTerms: RelayGrantTerms = { sourcePairId: pair(1), targetPairId: pair(2), scope: ['direct'], ...period }
const receiverTerms: RelayGrantTerms = { relayPairId: pair(3), sourcePairId: pair(1), scope: ['direct'], ...period }

function book(active: (id: string) => boolean = () => true) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-grants-'))
  dirs.push(dir)
  const path = join(dir, 'a2a', 'relay-grants.json')
  let at = AT
  const open = () => new RelayGrants(path, active, () => at)
  return { path, open, grants: open(), later: (ms: number) => { at += ms } }
}
const stored = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as { version: number; grants: Array<Record<string, unknown>> }

describe('#1477 3b-2 relay grants', () => {
  it('a host with no grant reads as empty, and nothing is written', () => {
    const { grants, path } = book()
    expect(grants.list()).toEqual([])
    expect(grants.lookup(GRANT)).toEqual({ state: 'none' })
    expect(() => statSync(path)).toThrow()
  })

  it('the relay approves a grant: a new id at generation 1, the owner review, mode 0600, and only the known fields', () => {
    const { grants, path } = book()
    const approved = grants.approve({ ...relayTerms, extra: 'dropped' } as RelayGrantTerms)
    expect(approved.ok).toBe(true)
    const grant = approved.ok ? approved.grant : undefined
    expect(grant).toEqual({
      id: expect.stringMatching(/^grant_[0-9a-f]{16}$/) as unknown as string, role: 'relay', sourcePairId: pair(1), targetPairId: pair(2),
      scope: ['direct'], ...period, generation: 1, review: { by: 'browser-owner', at: new Date(AT).toISOString() }, revokedAt: null,
    })
    expect(stored(path)).toEqual({ version: 1, grants: [grant] })
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(grants.lookup(grant!.id)).toEqual({ state: 'active', grant })
    const second = grants.approve(relayTerms)
    expect(second.ok && second.grant.id !== grant!.id).toBe(true)
  })

  it('terms name exactly the two other hosts by distinct pairings, a known face once, and a forward period', () => {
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
    ]) expect(grants.approve(bad as RelayGrantTerms)).toEqual({ ok: false, reason: 'input' })
    expect(grants.confirm({ ...receiverTerms, targetPairId: pair(2), id: GRANT, role: 'receiver', generation: 1 })).toEqual({ ok: false, reason: 'input' })
    expect(grants.confirm({ ...relayTerms, id: GRANT, role: 'receiver', generation: 1 })).toEqual({ ok: false, reason: 'input' })
    expect(() => statSync(path)).toThrow()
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
    expect(first).toEqual({ ok: true, grant: { id: GRANT, role: 'receiver', ...receiverTerms, generation: 1, review: { by: 'browser-owner', at: new Date(AT).toISOString() }, revokedAt: null } })
    expect(grants.confirm({ ...receiverTerms, id: GRANT, role: 'receiver', generation: 1 })).toEqual({ ok: false, reason: 'stale-generation' })
    later(DAY)
    const shorter = { ...receiverTerms, expiresAt: new Date(AT + 7 * DAY).toISOString() }
    const changed = grants.confirm({ ...shorter, id: GRANT, role: 'receiver', generation: 3 })
    expect(changed.ok && changed.grant).toMatchObject({ generation: 3, expiresAt: shorter.expiresAt, review: { at: new Date(AT + DAY).toISOString() } })
    expect(grants.confirm({ ...receiverTerms, id: GRANT, role: 'receiver', generation: 2 })).toEqual({ ok: false, reason: 'stale-generation' })
    expect(grants.confirm({ relayPairId: pair(3), targetPairId: pair(2), scope: ['direct'], ...period, id: GRANT, role: 'sender', generation: 4 }))
      .toEqual({ ok: false, reason: 'role' })
    expect(grants.lookup(GRANT)).toMatchObject({ state: 'active', grant: { generation: 3 } })
    for (const generation of [0, 1.5, Number.MAX_SAFE_INTEGER + 2]) {
      expect(grants.confirm({ ...receiverTerms, id: 'grant_00000000000000a2', role: 'receiver', generation })).toEqual({ ok: false, reason: 'input' })
    }
    expect(grants.confirm({ ...receiverTerms, id: 'grant_A1', role: 'receiver', generation: 1 })).toEqual({ ok: false, reason: 'input' })
  })

  it('the relay changes a grant it approved: the next generation, the same pairings; the others cannot change one', () => {
    const { grants } = book()
    const approved = grants.approve(relayTerms)
    const id = approved.ok ? approved.grant.id : ''
    const changed = grants.change(id, { scope: ['direct'], expiresAt: new Date(AT + DAY).toISOString() })
    expect(changed.ok && changed.grant).toMatchObject({ id, generation: 2, sourcePairId: pair(1), targetPairId: pair(2), expiresAt: new Date(AT + DAY).toISOString() })
    expect(grants.change(id, { expiresAt: relayTerms.notBefore })).toEqual({ ok: false, reason: 'input' })
    expect(grants.change(id, { scope: [] })).toEqual({ ok: false, reason: 'input' })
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

  it('a full book refuses a new grant but still takes a change of one it holds', () => {
    const { grants, path } = book()
    mkdirSync(join(path, '..'), { recursive: true })
    const rows = Array.from({ length: RELAY_GRANTS_MAX }, (_, n) => ({
      id: 'grant_' + n.toString(16).padStart(16, '0'), role: 'receiver', ...receiverTerms, generation: 1,
      review: { by: 'browser-owner', at: new Date(AT).toISOString() }, revokedAt: null,
    }))
    writeFileSync(path, JSON.stringify({ version: 1, grants: rows }))
    expect(grants.approve(relayTerms)).toEqual({ ok: false, reason: 'full' })
    expect(grants.confirm({ ...receiverTerms, id: GRANT, role: 'receiver', generation: 1 })).toEqual({ ok: false, reason: 'full' })
    expect(grants.confirm({ ...receiverTerms, id: rows[0]!.id, role: 'receiver', generation: 2 }).ok).toBe(true)
  })

  it('a file that cannot be trusted reads as unreadable, refuses every change, and is never overwritten', () => {
    const { grants, path } = book()
    mkdirSync(join(path, '..'), { recursive: true })
    const row = { id: GRANT, role: 'receiver', ...receiverTerms, generation: 1, review: { by: 'browser-owner', at: new Date(AT).toISOString() }, revokedAt: null }
    for (const text of [
      '{',
      JSON.stringify({ version: 2, grants: [] }),
      JSON.stringify({ version: 1, grants: [{ ...row, generation: 0 }] }),
      JSON.stringify({ version: 1, grants: [{ ...row, role: 'relay' }] }),
      JSON.stringify({ version: 1, grants: [{ ...row, review: { by: 'peer', at: row.review.at } }] }),
      JSON.stringify({ version: 1, grants: [row, row] }),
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
