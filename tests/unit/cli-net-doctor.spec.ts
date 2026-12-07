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
})