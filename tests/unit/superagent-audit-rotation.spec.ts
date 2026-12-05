// @vitest-environment node
/** #1092 follow-up: retention for owner-delegates-audit.jsonl — roll at 50 MiB or 30 days, archive, never delete. */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { AUDIT_MAX_AGE_MS, AUDIT_MAX_BYTES, auditArchiveName, listAuditArchives, rotateAuditIfNeeded } from '../../src/superagent/host/audit-rotation.ts'
import { OwnerDelegates, readOwnerDelegateAudit } from '../../src/superagent/host/owner-delegate.ts'

const NOW = new Date('2026-12-05T20:00:00Z')
let dir = ''
let audit = ''

const line = (name: string, at = NOW.toISOString()): string =>
  JSON.stringify({ at, id: 'id-' + name, name, method: 'GET', path: '/__dsh_a2a/superagent', action: 'lesson.read' }) + '\n'
const write = (text: string): void => { writeFileSync(audit, text, 'utf8') }
const archives = (): string[] => readdirSync(dir).filter(name => name.startsWith('owner-delegates-audit.jsonl.')).sort()
const rows = (): string[] => readFileSync(audit, 'utf8').trim().split('\n').filter(Boolean)

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'audit-rotation-')); audit = join(dir, 'owner-delegates-audit.jsonl') })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('audit retention thresholds (#1092 follow-up)', () => {
  it('defaults are 50 MiB and 30 days', () => {
    expect(AUDIT_MAX_BYTES).toBe(50 * 1024 * 1024)
    expect(AUDIT_MAX_AGE_MS).toBe(30 * 86_400_000)
  })

  it('rolls the live file once it reaches the size threshold, and archives it byte for byte', () => {
    const text = line('a') + line('b')
    write(text)
    expect(rotateAuditIfNeeded(audit, NOW, { maxBytes: Buffer.byteLength(text) })).toMatchObject({ rotated: true })
    expect(existsSync(audit)).toBe(false) // replaced on the next append, not here
    const [segment] = archives()
    expect(segment).toBeDefined()
    expect(readFileSync(join(dir, segment!), 'utf8')).toBe(text)
  })

  it('rolls a stale live file, using its last write as the age', () => {
    write(line('old'))
    const stale = new Date(NOW.getTime() - 31 * 86_400_000)
    utimesSync(audit, stale, stale)
    expect(rotateAuditIfNeeded(audit, NOW)).toMatchObject({ rotated: true })
    expect(archives()).toHaveLength(1)
  })

  it('leaves a small, recent file alone', () => {
    write(line('fresh'))
    expect(rotateAuditIfNeeded(audit, NOW, { maxBytes: 10_000, maxAgeMs: AUDIT_MAX_AGE_MS })).toEqual({ rotated: false })
    expect(archives()).toHaveLength(0)
    expect(rows()).toHaveLength(1)
  })

  it('leaves an empty live file alone, however old', () => {
    write('')
    const stale = new Date(NOW.getTime() - 90 * 86_400_000)
    utimesSync(audit, stale, stale)
    expect(rotateAuditIfNeeded(audit, NOW, { maxBytes: 1 })).toEqual({ rotated: false })
    expect(archives()).toHaveLength(0)
  })

  it('does nothing when there is no live file yet', () => {
    expect(rotateAuditIfNeeded(audit, NOW)).toEqual({ rotated: false })
  })

  it('names the segment after the live file and keeps it in the same directory', () => {
    const at = new Date('2026-12-05T20:00:00.123Z')
    expect(auditArchiveName(audit, at)).toBe('owner-delegates-audit.jsonl.20261205T200000123Z.jsonl')
    write(line('a'))
    const out = rotateAuditIfNeeded(audit, at, { maxBytes: 1 })
    expect(out.rotated).toBe(true)
    expect(out.archivePath).toBe(join(dir, 'owner-delegates-audit.jsonl.20261205T200000123Z.jsonl'))
    expect(listAuditArchives(audit)).toEqual([out.archivePath])
  })

  it('never overwrites a segment: two rotations in the same instant keep both', () => {
    write(line('one'))
    const first = rotateAuditIfNeeded(audit, NOW, { maxBytes: 1 })
    write(line('two'))
    const second = rotateAuditIfNeeded(audit, NOW, { maxBytes: 1 })
    expect(first.rotated && second.rotated).toBe(true)
    expect(second.archivePath).not.toBe(first.archivePath)
    expect(archives()).toHaveLength(2)
    expect(readFileSync(first.archivePath!, 'utf8')).toBe(line('one'))
    expect(readFileSync(second.archivePath!, 'utf8')).toBe(line('two'))
  })
})

describe('segment order inside one millisecond (#1093 review)', () => {
  const stamp = '20261205T200000000Z'
  const segment = (suffix: string): string => join(dir, `owner-delegates-audit.jsonl.${stamp}${suffix}.jsonl`)

  it('lists newest first by stamp, then by sequence as a number: -10 > -3 > -2 > the first', () => {
    for (const suffix of ['', '-2', '-3', '-10']) writeFileSync(segment(suffix), line(suffix || 'first'), 'utf8')
    writeFileSync(join(dir, `owner-delegates-audit.jsonl.20261205T190000000Z.jsonl`), line('earlier'), 'utf8')
    expect(listAuditArchives(audit)).toEqual([segment('-10'), segment('-3'), segment('-2'), segment(''), join(dir, 'owner-delegates-audit.jsonl.20261205T190000000Z.jsonl')])
  })

  it('does not list files that are not segments of this audit file', () => {
    writeFileSync(segment(''), line('mine'), 'utf8')
    writeFileSync(join(dir, 'owner-delegates-audit.jsonl.bak.jsonl'), 'x', 'utf8')
    writeFileSync(join(dir, 'owner-delegates-audit.jsonl.20261205T200000000Z-2-3.jsonl'), 'x', 'utf8')
    writeFileSync(join(dir, 'other-audit.jsonl.20261205T200000000Z.jsonl'), 'x', 'utf8')
    expect(listAuditArchives(audit)).toEqual([segment('')])
  })

  it('a rotation in the same millisecond takes the next sequence, never a chained suffix', () => {
    const paths: string[] = []
    for (let i = 0; i < 4; i += 1) {
      write(line('r' + String(i)))
      const out = rotateAuditIfNeeded(audit, new Date('2026-12-05T20:00:00.000Z'), { maxBytes: 1 })
      paths.push(out.archivePath!)
    }
    expect(paths.map(path => path.slice(dir.length + 1))).toEqual([
      `owner-delegates-audit.jsonl.${stamp}.jsonl`,
      `owner-delegates-audit.jsonl.${stamp}-2.jsonl`,
      `owner-delegates-audit.jsonl.${stamp}-3.jsonl`,
      `owner-delegates-audit.jsonl.${stamp}-4.jsonl`,
    ])
  })

  it('out of sequence numbers inside one millisecond: keeps the live file and overwrites no segment', () => {
    const at = new Date('2026-12-05T20:00:00.000Z')
    const names = [auditArchiveName(audit, at), ...Array.from({ length: 998 }, (_, i) => auditArchiveName(audit, at, i + 2))]
    for (const name of names) writeFileSync(join(dir, name), 'segment ' + name + '\n', 'utf8')
    write(line('live'))
    expect(rotateAuditIfNeeded(audit, at, { maxBytes: 1 })).toEqual({ rotated: false })
    expect(rows()).toHaveLength(1) // still the live file
    for (const name of names) expect(readFileSync(join(dir, name), 'utf8')).toBe('segment ' + name + '\n')
    expect(archives()).toHaveLength(999)
    // The next millisecond has all of its sequence numbers again.
    expect(rotateAuditIfNeeded(audit, new Date(at.getTime() + 1), { maxBytes: 1 })).toMatchObject({ rotated: true })
  })

  it('reads the newest rows first across segments rotated inside one millisecond', () => {
    // Fixed clock and a 1-byte limit: every append rotates the previous row, so 12 rows are 11 segments of one stamp plus the live file.
    const b = new OwnerDelegates(join(dir, 'owner-delegates.json'), audit, () => NOW, { maxBytes: 1 })
    for (let i = 0; i < 12; i += 1) b.audit({ id: 'id-6', name: 'n' + String(i) }, { method: 'GET', url: '/x' })
    expect(archives()).toHaveLength(11)
    const newest = Array.from({ length: 12 }, (_, i) => 'n' + String(11 - i))
    expect(readOwnerDelegateAudit(audit, { limit: 3 }).map(row => row.name)).toEqual(newest.slice(0, 3))
    expect(readOwnerDelegateAudit(audit, { limit: 200 }).map(row => row.name)).toEqual(newest)
  })
})

describe('the audit writer rolls by itself and history stays readable (#1092 follow-up)', () => {
  const book = (limits = { maxBytes: 400 }) => new OwnerDelegates(join(dir, 'owner-delegates.json'), audit, () => NOW, limits)

  it('appends to a new file after crossing the threshold, and the archive keeps the older rows', () => {
    const b = book()
    for (let i = 0; i < 12; i += 1) expect(b.audit({ id: 'id-1', name: 'coach' }, { method: 'GET', url: '/__dsh_a2a/superagent' }, { action: 'lesson.read' })).toBe(true)
    expect(archives().length).toBeGreaterThanOrEqual(1)
    const all = readOwnerDelegateAudit(audit, { limit: 200 })
    expect(all).toHaveLength(12)
    expect(all.every(row => row.name === 'coach')).toBe(true)
    // newest first across the boundary
    expect(all[0]!.at >= all.at(-1)!.at).toBe(true)
  })

  it('reads across more than one archive segment and honours the limit', () => {
    const b = book({ maxBytes: 200 })
    for (let i = 0; i < 30; i += 1) b.audit({ id: 'id-2', name: 'reader' }, { method: 'GET', url: '/x' })
    expect(archives().length).toBeGreaterThanOrEqual(2)
    expect(readOwnerDelegateAudit(audit, { limit: 5 })).toHaveLength(5)
    expect(readOwnerDelegateAudit(audit, { limit: 200 })).toHaveLength(30)
  })

  it('returns the newest rows first across segments: limit N is exactly the latest N, strictly newest to oldest', () => {
    // A clock that moves on every write, so the rows differ in time and the order is checkable (a fixed clock proves nothing).
    let t = NOW.getTime()
    const b = new OwnerDelegates(join(dir, 'owner-delegates.json'), audit, () => new Date(t), { maxBytes: 200 })
    for (let i = 0; i < 30; i += 1) { t += 1000; b.audit({ id: 'id-5', name: 'n' + String(i) }, { method: 'GET', url: '/x' }) }
    expect(archives().length).toBeGreaterThanOrEqual(3)
    const names = (limit: number) => readOwnerDelegateAudit(audit, { limit }).map(row => row.name)
    const newest = Array.from({ length: 30 }, (_, i) => 'n' + String(29 - i))
    expect(names(5)).toEqual(newest.slice(0, 5))
    expect(names(12)).toEqual(newest.slice(0, 12)) // reaches back over a segment boundary
    expect(names(200)).toEqual(newest)
    const times = readOwnerDelegateAudit(audit, { limit: 200 }).map(row => row.at)
    for (let i = 1; i < times.length; i += 1) expect(times[i - 1]! > times[i]!).toBe(true)
  })

  it('reads the live file and the 11 newest segments only: older segments stay on disk, unread', () => {
    const b = new OwnerDelegates(join(dir, 'owner-delegates.json'), audit, () => NOW, { maxBytes: 1 })
    for (let i = 0; i < 15; i += 1) b.audit({ id: 'id-7', name: 'n' + String(i) }, { method: 'GET', url: '/x' })
    expect(archives()).toHaveLength(14) // nothing is deleted
    const names = readOwnerDelegateAudit(audit, { limit: 200 }).map(row => row.name)
    expect(names).toEqual(Array.from({ length: 12 }, (_, i) => 'n' + String(14 - i)))
    expect(readOwnerDelegateAudit(audit, { limit: 200, maxSegments: 15 })).toHaveLength(15)
  })

  it('filters by delegate across segments', () => {
    const b = book({ maxBytes: 200 })
    for (let i = 0; i < 10; i += 1) b.audit({ id: 'id-a', name: 'a' }, { method: 'GET', url: '/x' })
    for (let i = 0; i < 10; i += 1) b.audit({ id: 'id-b', name: 'b' }, { method: 'GET', url: '/x' })
    const onlyB = readOwnerDelegateAudit(audit, { delegateId: 'id-b', limit: 200 })
    expect(onlyB).toHaveLength(10)
    expect(onlyB.every(row => row.id === 'id-b')).toBe(true)
  })

  it('deletes nothing: the segment count grows and every segment stays readable', () => {
    const b = book({ maxBytes: 120 })
    for (let i = 0; i < 40; i += 1) b.audit({ id: 'id-3', name: 'n' + i }, { method: 'GET', url: '/x' })
    const segs = archives()
    expect(segs.length).toBeGreaterThanOrEqual(3)
    for (const seg of segs) expect(statSync(join(dir, seg)).size).toBeGreaterThan(0)
  })

  it('a rotation that fails keeps the write working', () => {
    // A directory where the live file should be: statSync succeeds, renameSync fails.
    mkdirSync(audit)
    const b = book({ maxBytes: 1 })
    expect(b.audit({ id: 'id-4', name: 'x' }, { method: 'GET', url: '/x' })).toBe(false)
    rmSync(audit, { recursive: true, force: true })
    expect(b.audit({ id: 'id-4', name: 'x' }, { method: 'GET', url: '/x' })).toBe(true)
  })
})
