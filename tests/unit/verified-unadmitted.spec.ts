// @vitest-environment node
/**
 * #838 S2f: unit tests for VerifiedUnadmittedRing, pairedHostsSummary, and net-doctor localFindings integration.
 */
import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { canvasOwnerFingerprint } from '../../src/canvas-id.ts'
import { encodePublicKey } from '../../src/card.ts'
import { localFindings, pairedHostsSummary, suggestFixes } from '../../src/net-doctor.ts'
import type { PairedPeer } from '../../src/paired-peers.ts'
import { VERIFIED_UNADMITTED_MAX, VerifiedUnadmittedRing } from '../../src/verified-unadmitted.ts'

const genKey = () => encodePublicKey(generateKeyPairSync('ed25519').publicKey)

describe('#838 S2f VerifiedUnadmittedRing & net-doctor facts', () => {
  it('deduplicates, orders newest-first, enforces bounded eviction, and rejects malformed inputs', () => {
    let clock = 1_000
    const ring = new VerifiedUnadmittedRing({ max: 3, now: () => (clock += 100) })
    const keyA = genKey()
    const keyB = genKey()
    const keyC = genKey()
    const keyD = genKey()

    expect(ring.record({ caller: '', callerOrigin: 'http://10.0.0.2:3080', signerKey: keyA, targetTeam: 'dsh/canvas/ops', isCli: false })).toBe(false)
    expect(ring.record({ caller: 'beta/11112222', callerOrigin: 'http://user:pw@10.0.0.2:3080', signerKey: keyA, targetTeam: 'dsh/canvas/ops', isCli: false })).toBe(false)
    expect(ring.record({ caller: 'beta/11112222', callerOrigin: 'ftp://10.0.0.2', signerKey: keyA, targetTeam: 'dsh/canvas/ops', isCli: false })).toBe(false)
    expect(ring.record({ caller: 'beta/11112222', callerOrigin: 'http://10.0.0.2:3080', signerKey: '', targetTeam: 'dsh/canvas/ops', isCli: false })).toBe(false)
    expect(ring.list()).toEqual([])

    expect(ring.record({ caller: 'beta/11112222', callerOrigin: 'http://10.0.0.2:3080/card', signerKey: keyA, targetTeam: 'dsh/canvas/ops', isCli: false })).toBe(true)
    expect(ring.record({ caller: 'gamma/33334444', callerOrigin: 'http://10.0.0.3:3080', signerKey: keyB, targetTeam: 'dsh/canvas/ops', isCli: true })).toBe(true)
    // Repeating keyA bumps count and promotes to front.
    expect(ring.record({ caller: 'beta/11112222', callerOrigin: 'http://10.0.0.2:3080', signerKey: keyA, targetTeam: 'dsh/canvas/ops', isCli: false })).toBe(true)
    expect(ring.list()[0]).toMatchObject({
      caller: 'beta/11112222',
      callerOrigin: 'http://10.0.0.2:3080',
      signerFp8: canvasOwnerFingerprint(keyA),
      targetTeam: 'dsh/canvas/ops',
      isCli: false,
      count: 2,
    })

    expect(ring.record({ caller: 'delta/55556666', callerOrigin: 'http://10.0.0.4:3080', signerKey: keyC, targetTeam: 'dsh/canvas/dev', isCli: false })).toBe(true)
    expect(ring.record({ caller: 'eps/77778888', callerOrigin: 'http://10.0.0.5:3080', signerKey: keyD, targetTeam: 'dsh/canvas/dev', isCli: false })).toBe(true)
    expect(ring.list().map(r => r.caller)).toEqual(['eps/77778888', 'delta/55556666', 'beta/11112222'])
    expect(VERIFIED_UNADMITTED_MAX).toBe(16)
  })

  it('pairedHostsSummary reports active/revoked counts without leaking publicKey, and fails closed on unreadable', () => {
    expect(pairedHostsSummary(undefined)).toEqual({ ok: false, code: 'unreadable' })
    const key1 = genKey()
    const key2 = genKey()
    const rows: PairedPeer[] = [
      { id: 'pair_0123456789abcdef', name: 'peer-a', baseUrl: 'http://10.0.0.2:3080', team: 'beta', publicKey: key1, fingerprint: '11112222', audiences: [], pairedAt: '2026-12-14T00:00:00.000Z', revokedAt: null },
      { id: 'pair_fedcba9876543210', name: 'peer-b', baseUrl: 'http://10.0.0.3:3080', team: 'gamma', publicKey: key2, fingerprint: '33334444', audiences: [], pairedAt: '2026-12-13T00:00:00.000Z', revokedAt: '2026-12-14T01:00:00.000Z' },
    ]
    const summary = pairedHostsSummary(rows)
    expect(summary).toEqual({
      ok: true,
      activeCount: 1,
      revokedCount: 1,
      peers: [
        { id: 'pair_0123456789abcdef', name: 'peer-a', team: 'beta', baseUrl: 'http://10.0.0.2:3080', fingerprint: '11112222', pairedAt: '2026-12-14T00:00:00.000Z', revokedAt: null },
        { id: 'pair_fedcba9876543210', name: 'peer-b', team: 'gamma', baseUrl: 'http://10.0.0.3:3080', fingerprint: '33334444', pairedAt: '2026-12-13T00:00:00.000Z', revokedAt: '2026-12-14T01:00:00.000Z' },
      ],
    })
    expect(JSON.stringify(summary)).not.toContain(key1)
    expect(JSON.stringify(summary)).not.toContain(key2)
  })

  it('pairedHostsSummary projects baseUrl to origin only (strips path, query, fragment, and refuses credentials/non-http)', () => {
    const key = genKey()
    const rows: PairedPeer[] = [
      { id: 'pair_1111111111111111', name: 'peer-q', baseUrl: 'https://10.0.0.2:3080/internal/path?api_key=SECRET123&sig=xyz#frag', team: 'beta', publicKey: key, fingerprint: '11112222', audiences: [], pairedAt: '2026-12-14T00:00:00.000Z', revokedAt: null },
      { id: 'pair_2222222222222222', name: 'peer-r', baseUrl: 'http://10.0.0.3:3080/?token=TOPSECRET', team: 'gamma', publicKey: key, fingerprint: '33334444', audiences: [], pairedAt: '2026-12-14T00:00:00.000Z', revokedAt: null },
      { id: 'pair_3333333333333333', name: 'peer-u', baseUrl: 'http://user:PASS@10.0.0.4:3080/x', team: 'delta', publicKey: key, fingerprint: '55556666', audiences: [], pairedAt: '2026-12-14T00:00:00.000Z', revokedAt: null },
      { id: 'pair_4444444444444444', name: 'peer-f', baseUrl: 'ftp://10.0.0.5/x', team: 'eps', publicKey: key, fingerprint: '77778888', audiences: [], pairedAt: '2026-12-14T00:00:00.000Z', revokedAt: null },
    ]
    const summary = pairedHostsSummary(rows)
    expect(summary.ok).toBe(true)
    if (summary.ok) {
      expect(summary.peers.map(p => p.baseUrl)).toEqual([
        'https://10.0.0.2:3080',
        'http://10.0.0.3:3080',
        '',
        '',
      ])
    }
    const serialized = JSON.stringify(summary)
    for (const leaked of ['/internal/path', 'SECRET123', 'sig=xyz', '#frag', 'TOPSECRET', 'PASS', 'ftp://']) {
      expect(serialized, leaked).not.toContain(leaked)
    }
  })

  it('localFindings surfaces verified-caller-unadmitted as this-host info, keeping claimRejects unverified and suggestFixes untouched', () => {
    const running = { peers: [], originClaimUrl: '', originClaimAudiences: [], originClaimByPeer: {} }
    const findings = localFindings({
      running,
      announce: false,
      claimRejects: [{ caller: 'spoof/12345678', callerUrl: 'http://spoof.test', reason: 'bad-sig', count: 3, lastAt: 100 }],
      boundMisses: [],
      verifiedUnadmitted: [{ caller: 'cli-a/1234567890abcdef', callerOrigin: 'http://10.0.0.2:3080', signerFp8: 'aabbccdd', targetTeam: 'dsh/canvas/ops', isCli: true, count: 2, lastAt: 200 }],
    })
    const verified = findings.find(f => f.code === 'verified-caller-unadmitted')
    expect(verified).toMatchObject({ code: 'verified-caller-unadmitted', severity: 'info', about: 'this-host' })
    expect(verified!.message).toContain('cli-a/1234567890abcdef@aabbccdd')
    expect(verified!.message).toContain('http://10.0.0.2:3080')
    expect(verified!.message).toContain('dsh/canvas/ops')
    const unverified = findings.find(f => f.code === 'peer-rejected:bad-sig')
    expect(unverified?.about).toBe('peer-declared-unverified')
    // Verified-unadmitted facts never auto-generate network ops in suggestFixes.
    expect(suggestFixes({ running, boundMisses: [], hostId: 'dsh@11112222' })).toBeUndefined()
  })
})
