// @vitest-environment node
/** #838 S2a-3 / #952 P1: the paired-hosts book on disk — shape, tombstones, pinned keys, and what an unreadable file says. */
import { generateKeyPairSync } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { canvasOwnerFingerprint } from '../../src/canvas-id.ts'
import { encodePublicKey } from '../../src/card.ts'
import { PendingPairs } from '../../src/pair-intake.ts'
import { PairedPeers, PAIRED_AUDIENCES_MAX, PAIRED_PEERS_MAX, PAIRED_TEXT_MAX, type PairedInput } from '../../src/paired-peers.ts'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const key = () => encodePublicKey(generateKeyPairSync('ed25519').publicKey)
const id = (n: number) => 'pair_' + n.toString(16).padStart(16, '0')
const peer = (n: number, over: Partial<PairedInput> = {}): PairedInput => ({
  id: id(n), name: 'peer-' + String(n), baseUrl: `https://host-${String(n)}.example.invalid`, team: 'zone-' + String(n),
  publicKey: key(), audiences: [`https://host-${String(n)}.example.invalid`], ...over,
})
const AT = Date.parse('2026-12-08T00:00:00.000Z')

function book() {
  const dir = mkdtempSync(join(tmpdir(), 'paired-peers-'))
  dirs.push(dir)
  const path = join(dir, 'a2a', 'paired-peers.json')
  let at = AT
  const open = () => new PairedPeers(path, () => at)
  return { dir, path, open, peers: open(), later: (ms: number) => { at += ms } }
}
const stored = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as { version: number; peers: Array<Record<string, unknown>> }

describe('#838 S2a-3 paired hosts', () => {
  it('a host never paired reads as empty and nothing is written', () => {
    const { peers, path } = book()
    expect(peers.list()).toEqual([])
    expect(peers.lookup('https://host-1.example.invalid')).toEqual({ state: 'none' })
    expect(existsSync(path)).toBe(false)
  })

  it('writes the record in the shape of the #952 design, mode 0600, readable by another instance, with no temp file left', () => {
    const { peers, path, open, dir } = book()
    const input = peer(1)
    const out = peers.add(input)
    expect(out.ok).toBe(true)
    expect(stored(path)).toEqual({ version: 1, peers: [{ ...input, fingerprint: canvasOwnerFingerprint(input.publicKey), pairedAt: '2026-12-08T00:00:00.000Z', revokedAt: null }] })
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(readdirSync(join(dir, 'a2a'))).toEqual(['paired-peers.json'])
    expect(open().lookup('https://HOST-1.example.invalid/')).toMatchObject({ state: 'active', peer: { id: id(1) } })
    expect(open().lookup('https://host-1.example.invalid/other')).toEqual({ state: 'none' })
  })

  it('keeps only the fields of the record, whatever else the caller passes', () => {
    const { peers, path } = book()
    peers.add({ ...peer(1), revokedAt: '2026-01-01T00:00:00.000Z', fingerprint: '00000000', apiKey: 'secret' } as PairedInput)
    expect(Object.keys(stored(path).peers[0]!).sort()).toEqual(['audiences', 'baseUrl', 'fingerprint', 'id', 'name', 'pairedAt', 'publicKey', 'revokedAt', 'team'])
    expect(stored(path).peers[0]).toMatchObject({ revokedAt: null })
    expect(stored(path).peers[0]!.fingerprint).not.toBe('00000000')
  })

  it('takes its id from the pending proposal, which gains no field', () => {
    const pending = new PendingPairs<{ team: string }>(() => AT)
    pending.add(id(7), '192.0.2.7', { team: 'zone-7' })
    const entry = pending.take(id(7))!
    expect(Object.keys(entry).sort()).toEqual(['expires', 'pairId', 'proposal', 'receivedAt', 'source'])
    expect(book().peers.add(peer(7, { id: entry.pairId })).ok).toBe(true)
  })

  it('refuses a record it could not read back', () => {
    const { peers, path } = book()
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
    const long = 'x'.repeat(PAIRED_TEXT_MAX + 1)
    const bad: Array<Partial<PairedInput>> = [
      { id: 'pair_1' }, { id: 'pair_' + 'g'.repeat(16) }, { name: '' }, { name: '  ' }, { name: long }, { team: '' }, { team: long },
      { baseUrl: 'ftp://host.example.invalid' }, { baseUrl: 'https://u:p@host.example.invalid' }, { publicKey: 'nope' }, { publicKey: rsa },
      { audiences: ['nonsense'] }, { audiences: Array.from({ length: PAIRED_AUDIENCES_MAX + 1 }, () => 'https://a.example.invalid') },
    ]
    for (const over of bad) expect(peers.add(peer(1, over)), JSON.stringify(over).slice(0, 60)).toEqual({ ok: false, reason: 'input' })
    expect(existsSync(path)).toBe(false)
    expect(peers.add(peer(1, { name: 'x'.repeat(PAIRED_TEXT_MAX), audiences: [] })).ok).toBe(true)
  })

  it('never replaces a pinned key in place, and knows a host by address or by key', () => {
    const { peers, path } = book()
    const first = peer(1)
    peers.add(first)
    const before = readFileSync(path, 'utf8')
    expect(peers.add(peer(2, { baseUrl: first.baseUrl + '/' }))).toEqual({ ok: false, reason: 'exists' })
    expect(peers.add(peer(2, { publicKey: first.publicKey }))).toEqual({ ok: false, reason: 'exists' })
    expect(peers.add(peer(2, { publicKey: first.publicKey.replace(/=+$/, '') }))).toEqual({ ok: false, reason: 'exists' })
    expect(peers.add(peer(1))).toEqual({ ok: false, reason: 'exists' })
    expect(peers.add(peer(2, { baseUrl: first.baseUrl }), { replaceRevoked: true })).toEqual({ ok: false, reason: 'exists' })
    expect(readFileSync(path, 'utf8')).toBe(before)
  })

  it('revoke leaves a tombstone that unpair will not remove, and keeps the first revocation time', () => {
    const { peers, path, open, later } = book()
    peers.add(peer(1))
    later(1000)
    expect(peers.revoke(id(1))).toMatchObject({ ok: true, peer: { revokedAt: '2026-12-08T00:00:01.000Z' } })
    later(1000)
    expect(peers.revoke(id(1))).toMatchObject({ ok: true, peer: { revokedAt: '2026-12-08T00:00:01.000Z' } })
    expect(open().lookup('https://host-1.example.invalid')).toMatchObject({ state: 'revoked' })
    expect(peers.unpair(id(1))).toEqual({ ok: false, reason: 'revoked' })
    expect(stored(path).peers).toHaveLength(1)
  })

  it('only a pairing confirmed anew replaces a tombstone, matched by address or by key', () => {
    for (const same of ['address', 'key'] as const) {
      const { peers, path } = book()
      const first = peer(1)
      peers.add(first)
      peers.revoke(first.id)
      const again = peer(2, same === 'address' ? { baseUrl: first.baseUrl } : { publicKey: first.publicKey })
      expect(peers.add(again), same).toEqual({ ok: false, reason: 'revoked' })
      expect(peers.add(first, { replaceRevoked: true }), same).toEqual({ ok: false, reason: 'exists' })
      expect(peers.add(again, { replaceRevoked: true }).ok, same).toBe(true)
      expect(stored(path).peers.map(row => [row.id, row.revokedAt]), same).toEqual([[again.id, null]])
    }
  })

  it('unpair removes an active record only, so the host reads as never paired', () => {
    const { peers } = book()
    peers.add(peer(1))
    peers.add(peer(2))
    expect(peers.unpair(id(1))).toMatchObject({ ok: true, peer: { id: id(1) } })
    expect(peers.lookup('https://host-1.example.invalid')).toEqual({ state: 'none' })
    expect(peers.list()!.map(row => row.id)).toEqual([id(2)])
    expect(peers.unpair(id(1))).toEqual({ ok: false, reason: 'unknown' })
    expect(peers.revoke(id(1))).toEqual({ ok: false, reason: 'unknown' })
  })

  it('a file it cannot trust reads as unreadable, refuses every change and is left as it is', () => {
    const good = book()
    good.peers.add(peer(1))
    const row = stored(good.path).peers[0]!
    const file = (peers: unknown[], version: unknown = 1) => JSON.stringify({ version, peers })
    const bad = [
      '', '{', 'null', '[]', '{}', file([row], 2), JSON.stringify({ version: 1 }), file([null]),
      file([{ ...row, fingerprint: '00000000' }]), file([{ ...row, publicKey: 'nope' }]), file([{ ...row, revokedAt: 'yes' }]),
      file([{ ...row, revokedAt: undefined }]), file([{ ...row, pairedAt: 1 }]), file([row, { ...row, id: 'x' }]),
    ]
    for (const content of bad) {
      writeFileSync(good.path, content)
      const label = content.slice(0, 80)
      expect(good.peers.list(), label).toBeUndefined()
      expect(good.peers.lookup('https://host-1.example.invalid'), label).toEqual({ state: 'unreadable' })
      for (const out of [good.peers.add(peer(2)), good.peers.revoke(id(1)), good.peers.unpair(id(1))]) expect(out, label).toEqual({ ok: false, reason: 'unreadable' })
      expect(readFileSync(good.path, 'utf8'), label).toBe(content)
    }
  })

  it('a read failure other than a missing file is unreadable', () => {
    const { peers, path } = book()
    mkdirSync(path, { recursive: true })
    expect(peers.list()).toBeUndefined()
    expect(peers.lookup('https://host-1.example.invalid')).toEqual({ state: 'unreadable' })
  })

  it('a tombstone wins over another row for the same address', () => {
    const { peers, path } = book()
    peers.add(peer(1))
    const row = stored(path).peers[0]!
    writeFileSync(path, JSON.stringify({ version: 1, peers: [row, { ...row, id: id(2), revokedAt: row.pairedAt }] }))
    expect(peers.lookup('https://host-1.example.invalid')).toMatchObject({ state: 'revoked', peer: { id: id(2) } })
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a disk failure throws and leaves the book as it was', () => {
    const { peers, path, dir } = book()
    peers.add(peer(1))
    const before = readFileSync(path, 'utf8')
    chmodSync(join(dir, 'a2a'), 0o500)
    try {
      expect(() => peers.add(peer(2))).toThrow()
      expect(() => peers.revoke(id(1))).toThrow()
      expect(readFileSync(path, 'utf8')).toBe(before)
    } finally { chmodSync(join(dir, 'a2a'), 0o700) }
  })

  it('a full book refuses a newcomer and drops no row, while a tombstone can still be replaced', () => {
    const { peers, path } = book()
    const first = peer(0)
    peers.add(first)
    const row = stored(path).peers[0]!
    const rows = Array.from({ length: PAIRED_PEERS_MAX }, (_, n) => n === 0 ? row : { ...peer(n), fingerprint: '', pairedAt: row.pairedAt, revokedAt: null })
      .map(r => ({ ...r, fingerprint: canvasOwnerFingerprint(r.publicKey as string) }))
    writeFileSync(path, JSON.stringify({ version: 1, peers: rows }))
    expect(peers.add(peer(1000))).toEqual({ ok: false, reason: 'full' })
    expect(peers.list()).toHaveLength(PAIRED_PEERS_MAX)
    peers.revoke(first.id)
    expect(peers.add(peer(1000, { baseUrl: first.baseUrl }), { replaceRevoked: true }).ok).toBe(true)
    expect(peers.list()).toHaveLength(PAIRED_PEERS_MAX)
  })
})
