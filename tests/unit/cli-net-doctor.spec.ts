// @vitest-environment node
/** #838 (optional step): the read-only `a2a-net doctor` prints the host's own net-doctor answer and nothing else. */
import { describe, expect, it } from 'vitest'
import { doctorLines, sanitizeDoctorReport, show } from '../../cli/net-doctor.mjs'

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

  it('prints a finding whole, because the advice is at its end, and still cuts one of absurd length', () => {
    const printed = (message: string): string => doctorLines({ ok: true, rows: [], findings: [{ code: 'c', severity: 'warn', about: 'this-host', message }] }, 'http://h').join('\n')
    expect(printed(`${'why '.repeat(150)}and what to do`)).toContain('and what to do')
    expect(printed('x'.repeat(50_000)).length).toBeLessThan(1_500)
  })

  it('#838 S2f: omits pairedHosts and verifiedUnadmitted sections when absent or empty', () => {
    const clean = doctorLines({ ok: true, rows: [], notes: [], findings: [], verifiedUnadmitted: [] }, 'http://h').join('\n')
    expect(clean).not.toContain('paired hosts')
    expect(clean).not.toContain('verified unadmitted callers')
  })

  it('#838 S2f: prints pairedHosts (none, active+revoked, and unreadable), projects valid origins, and replaces non-compliant URLs with fixed placeholder', () => {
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
        activeCount: 5,
        revokedCount: 2,
        peers: [
          {
            id: 'p1',
            name: 'peer-valid',
            team: 'beta',
            baseUrl: 'https://b.example:3082/internal?token=QUERYSECRET#frag',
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
          {
            id: 'p3',
            name: 'peer-userinfo',
            team: 'delta',
            baseUrl: 'https://ops:p@TOPSECRET@u.example:3084/secret',
            fingerprint: 'ee55ff66',
            pairedAt: '2026-12-14T10:00:00Z',
            revokedAt: null,
          },
          {
            id: 'p4',
            name: 'peer-noscheme',
            team: 'eps',
            baseUrl: 'b.example/secret-path?token=QS',
            fingerprint: '11223344',
            pairedAt: '2026-12-14T10:00:00Z',
            revokedAt: null,
          },
          {
            id: 'p5',
            name: 'peer-ftp',
            team: 'zeta',
            baseUrl: 'ftp://u:p@c.example/p?x=1',
            fingerprint: '55667788',
            pairedAt: '2026-12-14T10:00:00Z',
            revokedAt: null,
          },
          {
            id: 'p6',
            name: 'peer-empty',
            team: 'eta',
            baseUrl: '',
            fingerprint: '9900aabb',
            pairedAt: '2026-12-14T10:00:00Z',
            revokedAt: null,
          },
        ],
      },
    }, 'http://h').join('\n')
    // Honors server-reported counts (kills N7 when activeCount != peers.length).
    expect(populated).toContain('paired hosts (5 active, 2 revoked):')
    expect(populated).toContain('  https://b.example:3082  name=peer-valid  team=beta  key=aa11bb22  status=active')
    expect(populated).toContain('  http://old.example:3083  name=peer-old  team=gamma  key=cc33dd44  status=revoked(2026-12-12T12:00:00Z)')
    expect(populated).toContain('  (invalid origin)  name=peer-userinfo  team=delta  key=ee55ff66  status=active')
    expect(populated).toContain('  (invalid origin)  name=peer-noscheme  team=eps  key=11223344  status=active')
    expect(populated).toContain('  (invalid origin)  name=peer-ftp  team=zeta  key=55667788  status=active')
    expect(populated).toContain('  (invalid origin)  name=peer-empty  team=eta  key=9900aabb  status=active')
    for (const leaked of ['TOPSECRET', 'QUERYSECRET', '/internal', '#frag', 'secret-path', 'QS', 'ftp://', 'x=1', '***@', 'u.example', 'c.example', 'RAW_PUBLIC_KEY_SHOULD_NOT_APPEAR']) {
      expect(populated, leaked).not.toContain(leaked)
    }

    const unreadable = doctorLines({
      ok: true,
      rows: [],
      findings: [],
      pairedHosts: { ok: false, code: 'unreadable' },
    }, 'http://h').join('\n')
    expect(unreadable).toContain('paired hosts  unreadable (unreadable)')
  })

  it('#838 S2f: prints verifiedUnadmitted callers with verified/CLI tags, strict origin projection, and newline collapse', () => {
    const out = doctorLines({
      ok: true,
      rows: [],
      findings: [],
      verifiedUnadmitted: [
        {
          caller: 'alpha\nFAKE-LINE',
          callerOrigin: 'https://a.example:3081/secret-path?sig=ORIGSECRET#h',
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
        {
          caller: 'bad-origin',
          callerOrigin: 'd.example/p?k=V',
          signerFp8: '00001111',
          targetTeam: 'beta',
          isCli: false,
          count: -5,
          lastAt: 1_700_000_002_000,
        },
        {
          caller: 'userinfo-origin',
          callerOrigin: 'https://u:pw@e.example:3090/x',
          signerFp8: '22223333',
          targetTeam: 'beta',
          isCli: false,
          count: 2,
          lastAt: 1_700_000_003_000,
        },
      ],
    }, 'http://h')
    const joined = out.join('\n')
    expect(joined).toContain('verified unadmitted callers (4) — signature verified, missing canvas/team admission on this host (read-only; draft an owner-confirmed admission blueprint if intended):')
    expect(joined).toContain('[verified] alpha FAKE-LINE@deadbeef  origin=https://a.example:3081  target=beta  count=3x')
    expect(joined).toContain('[verified CLI] ops-cli@1234abcd  origin=http://cli.example:3089  target=beta  count=1x')
    // Non-compliant origin -> fixed placeholder; negative count -> ?x (kills N14).
    expect(joined).toContain('[verified] bad-origin@00001111  origin=(invalid origin)  target=beta  count=?x')
    expect(joined).toContain('[verified] userinfo-origin@22223333  origin=(invalid origin)  target=beta  count=2x')
    for (const leaked of ['ORIGSECRET', '/secret-path', 'd.example', 'k=V', 'u:pw@', '***@', 'e.example', 'count=-5x']) {
      expect(joined, leaked).not.toContain(leaked)
    }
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

  it('#838 S2f: sanitizeDoctorReport projects origins with fixed placeholder and strips raw key/secret fields for --json', () => {
    const clean = {
      ok: true,
      rows: [],
      findings: [],
      pairedHosts: {
        ok: true,
        activeCount: 1,
        revokedCount: 0,
        peers: [{ id: 'p1', name: 'peer-b', team: 'beta', baseUrl: 'https://b.example:3082', fingerprint: 'aa11bb22', pairedAt: '2026-12-14T10:00:00Z', revokedAt: null }],
      },
      verifiedUnadmitted: [
        { caller: 'cli-peer/11223344', callerOrigin: 'https://c.example:3083', signerFp8: 'cc33dd44', targetTeam: 'alpha', isCli: true, count: 2, lastAt: 1_700_000_000_000 },
      ],
    }
    expect(sanitizeDoctorReport(clean)).toEqual(clean)

    const dirty = sanitizeDoctorReport({
      ok: true,
      rows: [],
      findings: [],
      apiKey: 'TOP_SECRET_API_KEY',
      publicKey: 'TOP_LEVEL_PUBKEY',
      pairedHosts: {
        ok: true,
        activeCount: 2,
        revokedCount: 0,
        secret: 'PAIRED_SECRET',
        peers: [
          {
            id: 'p1',
            name: 'peer-path',
            team: 'beta',
            baseUrl: 'https://b.example:3082/secret-path?q=1#frag',
            fingerprint: 'aa11bb22',
            pairedAt: '2026-12-14T10:00:00Z',
            revokedAt: null,
            publicKey: 'MCowBQYDK2VwAyEA_RAW_PUB_1',
            apiKey: 'PEER_API_KEY',
          },
          {
            id: 'p2',
            name: 'peer-userinfo',
            team: 'gamma',
            baseUrl: 'https://user:pw@u.example:3082/internal?token=SECRET#frag',
            fingerprint: 'cc33dd44',
            pairedAt: '2026-12-14T10:00:00Z',
            revokedAt: null,
            privateKey: 'PEER_PRIV_KEY',
          },
          {
            id: 'p3',
            name: 'peer-ftp',
            team: 'delta',
            baseUrl: 'ftp://f.example:21/x',
            fingerprint: 'ee55ff66',
            pairedAt: '2026-12-14T10:00:00Z',
            revokedAt: null,
          },
        ],
      },
      verifiedUnadmitted: [
        {
          caller: 'cli-a/11223344',
          callerOrigin: 'https://c.example:3083/private?sig=LEAK#h',
          signerFp8: '11223344',
          targetTeam: 'alpha',
          isCli: true,
          count: 1,
          lastAt: 1_700_000_000_000,
          signerKey: 'MCowBQYDK2VwAyEA_SIGNER_KEY',
          secret: 'ROW_SECRET',
        },
        {
          caller: 'cli-b/55667788',
          callerOrigin: 'https://alice:hunter2@d.example:3084/p',
          signerFp8: '55667788',
          targetTeam: 'alpha',
          isCli: false,
          count: 2,
          lastAt: 1_700_000_001_000,
        },
      ],
    }) as Record<string, unknown>

    expect(dirty.pairedHosts).toEqual({
      ok: true,
      activeCount: 2,
      revokedCount: 0,
      peers: [
        { id: 'p1', name: 'peer-path', team: 'beta', baseUrl: 'https://b.example:3082', fingerprint: 'aa11bb22', pairedAt: '2026-12-14T10:00:00Z', revokedAt: null },
        { id: 'p2', name: 'peer-userinfo', team: 'gamma', baseUrl: '(invalid origin)', fingerprint: 'cc33dd44', pairedAt: '2026-12-14T10:00:00Z', revokedAt: null },
        { id: 'p3', name: 'peer-ftp', team: 'delta', baseUrl: '(invalid origin)', fingerprint: 'ee55ff66', pairedAt: '2026-12-14T10:00:00Z', revokedAt: null },
      ],
    })
    expect(dirty.verifiedUnadmitted).toEqual([
      { caller: 'cli-a/11223344', callerOrigin: 'https://c.example:3083', signerFp8: '11223344', targetTeam: 'alpha', isCli: true, count: 1, lastAt: 1_700_000_000_000 },
      { caller: 'cli-b/55667788', callerOrigin: '(invalid origin)', signerFp8: '55667788', targetTeam: 'alpha', isCli: false, count: 2, lastAt: 1_700_000_001_000 },
    ])
    const serialized = JSON.stringify(dirty)
    for (const leaked of ['TOP_SECRET_API_KEY', 'TOP_LEVEL_PUBKEY', 'PAIRED_SECRET', 'MCowBQYDK2VwAyEA', 'PEER_API_KEY', 'PEER_PRIV_KEY', 'ROW_SECRET', 'user:pw', 'alice:hunter2', 'token=SECRET', 'secret-path', 'sig=LEAK', 'ftp://', 'publicKey', 'privateKey', 'signerKey', 'apiKey', 'secret']) {
      expect(serialized, leaked).not.toContain(leaked)
    }

    expect(sanitizeDoctorReport({ ok: true, pairedHosts: { ok: false, code: 'unreadable', publicKey: 'LEAK', raw: 'bad' } })).toEqual({
      ok: true,
      pairedHosts: { ok: false, code: 'unreadable' },
    })
    expect(sanitizeDoctorReport({ ok: true, pairedHosts: { ok: 'weird', secret: 'LEAK' } })).toEqual({
      ok: true,
      pairedHosts: { ok: false, code: 'unreadable' },
    })
  })

  it('#57 S3: renders target CLI admission checks and unsupported peer hints while stripping secret/unlisted keys in JSON and text', () => {
    const rawReport = {
      ok: true,
      rows: [],
      findings: [],
      peerCheck: {
        peer: 'http://peer-b.example:3082',
        status: 'ok',
        cliChecksStatus: 'attention',
        cliChecks: [
          {
            handle: 'ops-ready/0123456789abcdef',
            status: 'ready',
            online: 'online',
            admitted: true,
            pin: 'matched',
            rule: 'remote-ref-cli',
            basis: ['beta/canvas/ops'],
            publicKey: 'LEAKED_PUBKEY',
            pinnedHome: 'http://other-host.example:9999',
          },
          {
            handle: 'ops-bad/fedcba9876543210',
            status: 'pin-mismatch',
            online: 'online',
            admitted: true,
            pin: 'mismatch',
            basis: ['beta/canvas/ops'],
            next: 'Re-pin ops-bad/fedcba9876543210 to http://home-a.example:3080\nsecond-line',
            secret: 'LEAKED_SECRET',
          },
        ],
        answer: {
          ok: true,
          you: { caller: 'alpha', inPeers: true },
          cliChecks: [
            { handle: 'ops-ready/0123456789abcdef', status: 'ready', online: 'online', admitted: true, pin: 'matched', apiKey: 'LEAKED_API_KEY' },
          ],
        },
      },
    }

    const sanitized = sanitizeDoctorReport(rawReport) as Record<string, any>
    expect(sanitized.peerCheck.cliChecks).toEqual([
      { handle: 'ops-ready/0123456789abcdef', status: 'ready', online: 'online', admitted: true, pin: 'matched', rule: 'remote-ref-cli', basis: ['beta/canvas/ops'] },
      { handle: 'ops-bad/fedcba9876543210', status: 'pin-mismatch', online: 'online', admitted: true, pin: 'mismatch', basis: ['beta/canvas/ops'], next: 'Re-pin ops-bad/fedcba9876543210 to http://home-a.example:3080 second-line' },
    ])
    for (const leaked of ['LEAKED_PUBKEY', 'LEAKED_SECRET', 'LEAKED_API_KEY', 'other-host.example', 'pinnedHome']) {
      expect(JSON.stringify(sanitized), leaked).not.toContain(leaked)
    }

    const text = doctorLines(rawReport, 'http://home-a.example:3080').join('\n')
    expect(text).toContain('target CLI admission checks (2 — read-only config snapshot; delivery still enforces live remote-ref-cli):')
    expect(text).toContain('ops-ready/0123456789abcdef  status=ready  online=online  admitted=true  pin=matched  rule=remote-ref-cli  basis=beta/canvas/ops')
    expect(text).toContain('ops-bad/fedcba9876543210  status=pin-mismatch  online=online  admitted=true  pin=mismatch  basis=beta/canvas/ops')
    expect(text).toContain('next: Re-pin ops-bad/fedcba9876543210 to http://home-a.example:3080 second-line')
    for (const leaked of ['LEAKED_PUBKEY', 'LEAKED_SECRET', 'LEAKED_API_KEY', 'other-host.example']) {
      expect(text, leaked).not.toContain(leaked)
    }

    const unsupported = doctorLines({
      ok: true,
      rows: [],
      findings: [],
      peerCheck: {
        peer: 'http://old-peer.example:3083',
        status: 'ok',
        cliChecksStatus: 'unsupported',
        cliChecksNote: 'Peer host predates #57 S3 target-side CLI admission checks (cliChecks).',
      },
    }, 'http://home-a.example:3080').join('\n')
    expect(unsupported).toContain('target CLI checks: unsupported (Peer host predates #57 S3 target-side CLI admission checks (cliChecks).)')
  })
})