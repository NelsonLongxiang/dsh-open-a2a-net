// @vitest-environment node
/** #1094: the owner-delegate audit file keeps the last 30 days or 50 MB and archives older rows without losing one. */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { OWNER_DELEGATE_AUDIT_MAX_AGE_DAYS, OWNER_DELEGATE_AUDIT_MAX_BYTES, OwnerDelegates, readOwnerDelegateAudit } from '../../src/superagent/host/owner-delegate.ts'
import { trimAuditFile, type AuditRetention } from '../../src/superagent/host/audit-retention.ts'

const DAY = 86_400_000
const NOW = Date.parse('2026-12-05T12:00:00Z')
let dir = ''
let audit = ''
let archive = ''
let clock = NOW
const book = (retention: ConstructorParameters<typeof OwnerDelegates>[3] = {}) =>
  new OwnerDelegates(join(dir, 'owner-delegates.json'), audit, () => new Date(clock), retention)
const who = { id: 'id-1', name: 'coach' }
const req = { method: 'GET', url: '/plugins/dsh-prompt-templates/lessons/summary?session_id=session-x' }
const row = (at: number, name = 'coach', n = 0) => JSON.stringify({ at: new Date(at).toISOString(), id: 'id-1', name, method: 'GET', path: `/p/${String(n)}` })
const seed = (rows: string[]) => writeFileSync(audit, rows.map(r => `${r}\n`).join(''), 'utf8')
const live = (): string[] => readFileSync(audit, 'utf8').split('\n').filter(Boolean)
const segments = (): string[] => (existsSync(archive) ? readdirSync(archive).sort() : [])
const archived = (): string[] => segments().flatMap(name => readFileSync(join(archive, name), 'utf8').split('\n').filter(Boolean))
const small = { maxBytes: 2000, lowWaterRatio: 0.5, maxAgeMs: 30 * DAY, chunkBytes: 64 }

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'audit-retention-'))
  audit = join(dir, 'owner-delegates-audit.jsonl')
  archive = join(dir, 'owner-delegates-audit-archive')
  clock = NOW
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('owner delegate audit retention (#1094)', () => {
  it('the limits are 30 days and 50 MB', () => {
    expect(OWNER_DELEGATE_AUDIT_MAX_AGE_DAYS).toBe(30)
    expect(OWNER_DELEGATE_AUDIT_MAX_BYTES).toBe(50 * 1024 * 1024)
  })

  it('a file inside both limits is left alone and no archive appears', () => {
    const rows = [row(NOW - 29 * DAY, 'a', 1), row(NOW - DAY, 'a', 2)]
    seed(rows)
    expect(book().audit(who, req)).toBe(true)
    expect(live()).toHaveLength(3)
    expect(live().slice(0, 2)).toEqual(rows)
    expect(existsSync(archive)).toBe(false)
  })

  it('over the size limit the oldest rows move to an archive segment: none lost, none doubled, order kept', () => {
    const rows = Array.from({ length: 40 }, (_, i) => row(NOW - (40 - i) * 60_000, 'coach', i))
    seed(rows)
    expect(statSync(audit).size).toBeGreaterThan(small.maxBytes)
    expect(book(small).audit(who, req)).toBe(true)
    const all = [...archived(), ...live()]
    expect(all).toHaveLength(41)
    expect(all.slice(0, 40)).toEqual(rows)
    expect(JSON.parse(all[40] ?? '{}')).toMatchObject({ id: 'id-1', name: 'coach', method: 'GET', path: '/plugins/dsh-prompt-templates/lessons/summary' })
    expect(statSync(audit).size).toBeLessThanOrEqual(small.maxBytes * small.lowWaterRatio + 200)
    expect(segments().length).toBeGreaterThan(0)
    expect(live().length).toBeGreaterThan(0)
    for (const line of live()) expect(() => JSON.parse(line)).not.toThrow()
  })

  it('after a trim the bounded tail reader still returns the newest rows first', () => {
    const rows = Array.from({ length: 40 }, (_, i) => row(NOW - (40 - i) * 60_000, 'coach', i))
    seed(rows)
    book(small).audit(who, req)
    const got = readOwnerDelegateAudit(audit, { limit: 5 })
    expect(got.map(r => r.path)).toEqual(['/plugins/dsh-prompt-templates/lessons/summary', '/p/39', '/p/38', '/p/37', '/p/36'])
    expect(got.map(r => r.at)).toEqual([...got.map(r => r.at)].sort().reverse())
  })

  it('rows older than 30 days are archived and the row exactly at the cutoff stays', () => {
    const old = [row(NOW - 40 * DAY, 'a', 1), row(NOW - 31 * DAY, 'a', 2)]
    const kept = [row(NOW - 30 * DAY, 'a', 3), row(NOW - 29 * DAY, 'a', 4), row(NOW - DAY, 'a', 5)]
    seed([...old, ...kept])
    book().audit(who, req)
    expect(archived()).toEqual(old)
    expect(live().slice(0, 3)).toEqual(kept)
    expect(live()).toHaveLength(4)
    expect(segments()[0]).toMatch(/^owner-delegates-audit\.2026-10-26T12-00-00Z_2026-11-04T12-00-00Z\.jsonl$/)
  })

  it('both limits at once: old by age first, then the rest down to the low-water mark', () => {
    const old = Array.from({ length: 5 }, (_, i) => row(NOW - (60 - i) * DAY, 'old', i))
    const recent = Array.from({ length: 40 }, (_, i) => row(NOW - (40 - i) * 60_000, 'new', i))
    seed([...old, ...recent])
    book(small).audit(who, req)
    expect([...archived(), ...live()].slice(0, 45)).toEqual([...old, ...recent])
    expect(archived().slice(0, 5)).toEqual(old)
    expect(statSync(audit).size).toBeLessThanOrEqual(small.maxBytes * small.lowWaterRatio + 200)
  })

  it('rows with multi-byte text crossing a chunk boundary are copied byte for byte', () => {
    const rows = Array.from({ length: 30 }, (_, i) => row(NOW - (30 - i) * 60_000, `属主代理🙂${String(i)}`, i))
    seed(rows)
    const before = readFileSync(audit)
    book({ ...small, chunkBytes: 7 }).audit(who, req)
    const joined = Buffer.concat([...segments().map(name => readFileSync(join(archive, name))), readFileSync(audit)])
    expect(joined.subarray(0, before.length).equals(before)).toBe(true)
    expect(archived().some(line => line.includes('属主代理🙂'))).toBe(true)
  })

  it('leading rows that are not audit rows go with the old part', () => {
    seed(['not json', '{"at":"nope"}', row(NOW - 40 * DAY, 'a', 1), row(NOW - DAY, 'a', 2)])
    book().audit(who, req)
    expect(archived()).toEqual(['not json', '{"at":"nope"}', row(NOW - 40 * DAY, 'a', 1)])
    expect(live()[0]).toBe(row(NOW - DAY, 'a', 2))
  })

  it('a segment is never overwritten: a second trim over the same span gets its own name', () => {
    const old = [row(NOW - 40 * DAY, 'a', 1), row(NOW - 39 * DAY, 'a', 2)]
    seed([...old, row(NOW - DAY, 'a', 3)])
    book().audit(who, req)
    const first = segments()
    seed([...old, row(NOW - DAY, 'a', 4)])
    book().audit(who, req) // a new book: its age check has not run yet
    expect(segments()).toHaveLength(2)
    expect(first).toHaveLength(1)
    for (const name of segments()) expect(readFileSync(join(archive, name), 'utf8').trim().split('\n')).toEqual(old)
  })

  it('a trim that fails never fails the use, leaves the file as it was, and is not retried for a while', () => {
    writeFileSync(archive, 'in the way', 'utf8') // the archive directory cannot be made
    const old = Array.from({ length: 5 }, (_, i) => row(NOW - (60 - i) * DAY, 'old', i))
    seed(old)
    const b = book({ ...small, retryBackoffMs: 3_600_000, checkEveryMs: 0 })
    expect(b.audit(who, req)).toBe(true)
    expect(live()).toHaveLength(6)
    expect(live().slice(0, 5)).toEqual(old)
    rmSync(archive) // the obstacle goes, but the backoff has not run out
    expect(b.audit(who, req)).toBe(true)
    expect(existsSync(archive)).toBe(false)
    expect(live()).toHaveLength(7)
    clock = NOW + 3_600_001
    expect(b.audit(who, req)).toBe(true)
    expect(archived()).toEqual(old)
  })

  it('a trim that fails after the archive segment is written takes the segment back, so no row is doubled', () => {
    const old = [row(NOW - 40 * DAY, 'a', 1), row(NOW - 39 * DAY, 'a', 2)]
    seed([...old, row(NOW - DAY, 'a', 3)])
    mkdirSync(`${audit}.${String(process.pid)}.trim.tmp`) // the replacement file cannot be created
    const before = readFileSync(audit, 'utf8')
    expect(() => trimAuditFile(audit, { ...small, maxBytes: 1_000_000, archiveDir: archive }, NOW)).toThrow()
    expect(readFileSync(audit, 'utf8')).toBe(before)
    expect(segments()).toEqual([])
  })

  it('the age limit is looked at about once an hour, not on every use', () => {
    const b = book({ checkEveryMs: 3_600_000 })
    seed([row(NOW - DAY, 'a', 1)])
    b.audit(who, req) // first use: looks, finds nothing old
    writeFileSync(audit, `${row(NOW - 50 * DAY, 'a', 2)}\n${readFileSync(audit, 'utf8')}`, 'utf8')
    b.audit(who, req)
    expect(existsSync(archive)).toBe(false)
    clock = NOW + 3_600_001
    b.audit(who, req)
    expect(archived()).toEqual([row(NOW - 50 * DAY, 'a', 2)])
  })

  it('default limits: 29 days stays, 31 days goes', () => {
    seed([row(NOW - 31 * DAY, 'a', 1), row(NOW - 29 * DAY, 'a', 2)])
    book().audit(who, req)
    expect(archived()).toEqual([row(NOW - 31 * DAY, 'a', 1)])
    expect(live()[0]).toBe(row(NOW - 29 * DAY, 'a', 2))
  })

  it('trimAuditFile on a missing or empty file does nothing', () => {
    const retention: AuditRetention = { ...small, archiveDir: archive }
    expect(trimAuditFile(join(dir, 'absent.jsonl'), retention, NOW)).toBeUndefined()
    writeFileSync(audit, '', 'utf8')
    expect(trimAuditFile(audit, retention, NOW)).toBeUndefined()
    expect(existsSync(archive)).toBe(false)
  })

  it('the archive and its segments are owner-only', () => {
    seed([row(NOW - 40 * DAY, 'a', 1), row(NOW - DAY, 'a', 2)])
    book().audit(who, req)
    if (process.platform !== 'win32') {
      expect(statSync(archive).mode & 0o077).toBe(0)
      expect(statSync(join(archive, segments()[0] ?? '')).mode & 0o077).toBe(0)
    }
  })
})
