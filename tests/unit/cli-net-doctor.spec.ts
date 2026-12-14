// @vitest-environment node
/** #838 (optional step): the read-only `a2a-net doctor` prints the host's own net-doctor answer and nothing else. */
import { describe, expect, it } from 'vitest'
import { doctorLines, show } from '../../cli/net-doctor.mjs'

const report = {
  ok: true,
  rows: [
    { key: 'peers', running: ['http://u:p@peer.example:1', 'http://peer.example:1/'], source: 'home', file: ['x'], fileState: 'same' },
    { key: 'originClaimUrl', running: '', source: 'default', fileState: 'none' },
  ],
  notes: ['A key whose file value differs from the running value takes effect on restart.'],
  pairing: { ownFingerprint: 'abcd1234', edges: [{ baseUrl: 'http://peer.example:1', alsoWrittenAs: [], cardState: 'cached', team: 'beta', fingerprint: 'deadbeef', netConfig: { liveNetConfig: 'unsupported', blueprintTargetHost: 'unknown' }, notes: ['older peer'] }] },
  findings: [
    { code: 'peer-duplicate-spelling', severity: 'warn', about: 'this-host', message: 'peers lists http://peer.example:1 and http://peer.example:1/: one peer written two ways.' },
    { code: 'peer-rejected:bad-sig', severity: 'info', about: 'peer-declared-unverified', message: 'A request that declared itself zeta was refused: the signature did not verify.' },
  ],
  suggestion: { targetHost: 'alpha@01234567', ops: [{ op: 'network.peer.remove', params: { url: 'http://peer.example:1/' } }], basis: ['peer-duplicate-spelling:http://peer.example:1/'] },
}

describe('doctorLines', () => {
  const text = doctorLines(report, 'http://127.0.0.1:3081').join('\n')

  it('prints every network key with its source and whether the home file agrees', () => {
    expect(text).toContain('peers')
    expect(text).toMatch(/originClaimUrl\s+default\s+file=none/)
    expect(text).toContain('note: A key whose file value differs')
  })

  it('never lets a URL user name or password reach the terminal, from any field', () => {
    const leaky = { ...report, findings: [{ ...report.findings[0], message: 'saw https://admin:hunter2@host.example/x' }], suggestion: { ...report.suggestion, ops: [{ op: 'network.audience.add', params: { url: 'http://a:b@c.example:1' } }] }, peerCheck: { peer: 'http://q:r@peer.example:2', status: 'unreachable', error: 'connect http://q:r@peer.example:2 failed' } }
    const out = doctorLines(leaky, 'http://k:l@127.0.0.1:3081').join('\n')
    for (const secret of ['hunter2', 'admin:', 'a:b@', 'q:r@', 'k:l@', 'u:p@']) expect(out, secret).not.toContain(secret)
    expect(out).toContain('***@')
    expect(text).not.toContain('u:p@')
  })

  it('F1: a password that holds an @ is hidden whole, in show and in every line (the user info runs to the last @ of the authority)', () => {
    const url = 'https://ops:p@SECRET@peer.example:8080/a2a'
    expect(new URL(url).password).toBe('p%40SECRET')
    expect(show(url)).not.toContain('SECRET')
    expect(show(url)).toContain('peer.example:8080/a2a')
    const leaky = { ok: true, rows: [{ key: 'peers', running: [url], source: 'home', fileState: 'same' }], pairing: { edges: [{ baseUrl: url, cardState: 'cached', fingerprint: 'x' }] }, findings: [{ code: 'c', severity: 'warn', about: 'this-host', message: 'saw ' + url }], peerCheck: { peer: url, status: 'ok' } }
    const lines = doctorLines(leaky, url)
    expect(lines.filter(l => l.includes('SECRET'))).toEqual([])
    expect(lines.filter(l => l.includes('***@peer.example:8080')).length).toBeGreaterThanOrEqual(4)
    // a URL without user info, and a path or query holding an @, are not mangled
    expect(show('http://peer.example:1/a')).toBe('"http://peer.example:1/a"')
    expect(show('http://peer.example:1/a@b')).toBe('"http://peer.example:1/a@b"')
    expect(show('http://peer.example:1/?mail=x@y')).toBe('"http://peer.example:1/?mail=x@y"')
  })

  it('labels a finding a peer declared about itself as unverified and never offers it as a fix', () => {
    expect(text).toMatch(/\[peer-declared, unverified\] peer-rejected:bad-sig/)
    expect(text).toMatch(/\[this host\] peer-duplicate-spelling/)
    // the only fragment named is the host's own suggestion, and the text says nothing here runs it
    expect(text).toContain('nothing here runs it')
    expect(text.match(/network\.peer\.remove/g)).toHaveLength(1)
  })

  it('shows what each peer link says about live network changes when the host reports it', () => {
    expect(text).toContain('live=unsupported target-host=unknown')
    expect(text).toContain('- older peer')
  })

  it('a clean host says none, and carries no suggestion section', () => {
    const clean = doctorLines({ ok: true, rows: [], notes: [], findings: [] }, 'http://h').join('\n')
    expect(clean).toContain('findings    none')
    expect(clean).not.toContain('suggestion')
    expect(clean).toContain('(the host reported no rows)')
  })

  it('a peer check shows the status as the host gave it, and a refusal is not explained', () => {
    const refused = doctorLines({ ...report, peerCheck: { status: 'refused', peer: 'http://peer.example:1', httpStatus: 404, note: 'A refusal never says why.' } }, 'http://h').join('\n')
    expect(refused).toMatch(/peer check\s+http:\/\/peer\.example:1\s+status=refused\s+http=404/)
    expect(refused).toContain('A refusal never says why.')
  })

  it('survives shapes it does not know: a missing field, a non-object row, a value that cannot be printed', () => {
    const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic
    expect(() => doctorLines({ ok: true, rows: [null, 7, { key: 'peers', running: cyclic }], findings: [null, 'x'], pairing: { edges: [null] }, peerCheck: 'odd' } as never, 'http://h')).not.toThrow()
    expect(show(cyclic)).toBe('(unprintable)')
    expect(show(undefined)).toBe('undefined')
  })

  it('cuts a very long value instead of flooding the terminal', () => {
    expect(show('x'.repeat(5000)).length).toBeLessThanOrEqual(240)
  })

  it('#838 S2f: omits pairedHosts and verifiedUnadmitted sections when absent or empty', () => {
    const clean = doctorLines({ ok: true, rows: [], notes: [], findings: [], verifiedUnadmitted: [] }, 'http://h').join('\n')
    expect(clean).not.toContain('paired hosts')
    expect(clean).not.toContain('verified unadmitted callers')
  })

  it('#838 S2f: prints pairedHosts (none, active+revoked, and unreadable) without leaking userinfo or raw keys', () => {
    const none = doctorLines({
      ok: true,
      rows: [],
      findings: [],
      pairedHosts: { ok: true, activeCount: 0, revokedCount: 0, peers: [] },
    }, 'http://h').join('\n')
    expect(none).toContain('paired hosts  none')

    const populated = doctorLines({
      ok: true,
      rows: [],
      findings: [],
      pairedHosts: {
        ok: true,
        activeCount: 1,
        revokedCount: 1,
        peers: [
          {
            id: 'p1',
            name: 'peer-b',
            team: 'beta',
            baseUrl: 'https://ops:p@TOPSECRET@b.example:3082/internal?token=QUERYSECRET#frag',
            fingerprint: 'aa11bb22',
            pairedAt: '2026-12-14T10:00:00Z',
            revokedAt: null,
            publicKey: 'RAW_PUBLIC_KEY_SHOULD_NOT_APPEAR',
          },
          {
            id: 'p2',
            name: 'peer-old',
            team: 'gamma',
            baseUrl: 'http://old.example:3083',
            fingerprint: 'cc33dd44',
            pairedAt: '2026-12-10T10:00:00Z',
            revokedAt: '2026-12-12T12:00:00Z',
          },
        ],
      },
    }, 'http://h').join('\n')
    expect(populated).toContain('paired hosts (1 active, 1 revoked):')
    expect(populated).toContain('***@b.example:3082')
    expect(populated).toContain('name=peer-b')
    expect(populated).toContain('team=beta')
    expect(populated).toContain('key=aa11bb22')
    expect(populated).toContain('status=active')
    expect(populated).toContain('status=revoked(2026-12-12T12:00:00Z)')
    expect(populated).not.toContain('TOPSECRET')
    expect(populated).not.toContain('QUERYSECRET')
    expect(populated).not.toContain('/internal')
    expect(populated).not.toContain('#frag')
    expect(populated).not.toContain('RAW_PUBLIC_KEY_SHOULD_NOT_APPEAR')

    const unreadable = doctorLines({
      ok: true,
      rows: [],
      findings: [],
      pairedHosts: { ok: false, code: 'unreadable' },
    }, 'http://h').join('\n')
    expect(unreadable).toContain('paired hosts  unreadable (unreadable)')
  })

  it('#838 S2f: prints verifiedUnadmitted callers with verified/CLI tags, redacts userinfo, and collapses newlines', () => {
    const out = doctorLines({
      ok: true,
      rows: [],
      findings: [],
      verifiedUnadmitted: [
        {
          caller: 'alpha\nFAKE-LINE',
          callerOrigin: 'https://u:pw@a.example:3081/secret-path?sig=ORIGSECRET#h',
          signerFp8: 'deadbeef',
          targetTeam: 'beta',
          isCli: false,
          count: 3,
          lastAt: 1_700_000_000_000,
        },
        {
          caller: 'ops-cli',
          callerOrigin: 'http://cli.example:3089',
          signerFp8: '1234abcd',
          targetTeam: 'beta',
          isCli: true,
          count: 1,
          lastAt: 1_700_000_001_000,
        },
      ],
    }, 'http://h')
    const joined = out.join('\n')
    expect(joined).toContain('verified unadmitted callers (2) — signature verified, missing canvas/team admission on this host (read-only; draft an owner-confirmed admission blueprint if intended):')
    expect(joined).toContain('[verified] alpha FAKE-LINE@deadbeef')
    expect(joined).toContain('origin=https://***@a.example:3081')
    expect(joined).toContain('target=beta')
    expect(joined).toContain('count=3x')
    expect(joined).toContain('[verified CLI] ops-cli@1234abcd')
    expect(joined).toContain('count=1x')
    expect(joined).not.toContain('u:pw@')
    expect(joined).not.toContain('ORIGSECRET')
    expect(joined).not.toContain('/secret-path')
    expect(out.some(l => l === 'FAKE-LINE')).toBe(false)
  })

  it('#838 S2f: survives malformed pairedHosts and verifiedUnadmitted shapes without throwing', () => {
    const unprintable = Object.create(null)
    expect(() => doctorLines({
      ok: true,
      rows: [],
      findings: [],
      pairedHosts: { ok: true, activeCount: -1, revokedCount: 'x', peers: [null, 42, { baseUrl: unprintable, name: unprintable }] },
      verifiedUnadmitted: [null, 'bad', { caller: unprintable, signerFp8: unprintable, count: -5 }],
    } as never, 'http://h')).not.toThrow()
    expect(() => doctorLines({
      ok: true,
      rows: [],
      findings: [],
      pairedHosts: { ok: 'odd' },
      verifiedUnadmitted: 'not-an-array',
    } as never, 'http://h')).not.toThrow()
  })
})