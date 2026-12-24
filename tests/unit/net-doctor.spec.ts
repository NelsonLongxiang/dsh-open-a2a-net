// @vitest-environment node
/** #838 A: the effective network view and the offline checks. */
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { takesFrom } from '../../src/home-layer.ts'
import {
  effectiveNetView,
  evaluateTargetCliChecks,
  LINK_CHECK_CLI_MAX,
  localFindings,
  NET_KEY_DEFAULTS,
  parseCheckCliHandles,
  readHomeBlock,
  REJECT_HINTS,
  sanitizeTargetCliChecksFromPeer,
} from '../../src/net-doctor.ts'
import { callerAdmission, type AdmissionRecords } from '../../src/task-auth.ts'

const running = (extra: Record<string, unknown> = {}) => ({ peers: [] as string[], originClaimUrl: '', originClaimAudiences: [] as string[], originClaimByPeer: {} as Record<string, string>, ...extra }) as never
const base = { announce: true, claimRejects: [], boundMisses: [] }

describe('readHomeBlock', () => {
  const file = (yaml?: string): string => { const path = join(mkdtempSync(join(tmpdir(), 'net-doctor-')), 'cordis.patch.yml'); if (yaml !== undefined) writeFileSync(path, yaml); return path }
  it('is what the host takes from the file, whatever else stands there, and only the network keys', () => {
    const yaml = "- id: a2a\n  config: { originClaimUrl: 'http://old.example:3' }\n- id: a2a\n  config: { peers: ['http://a.example:1'], originClaimByPeer: { 'http://a.example:1': 'http://x.example:3' }, announce: true }\n"
      + "- id: a2a\n  disabled: false\n- id: a2a\n  name: another-plugin\n  config: { originClaimUrl: 'http://x.example:3' }\n- id: other\n  config: { originClaimUrl: 'http://x.example:3' }\n"
    expect(readHomeBlock(takesFrom(file(yaml)))).toStrictEqual({ blockPresent: true, values: { peers: ['http://a.example:1'], originClaimByPeer: { 'http://a.example:1': 'http://x.example:3' } }, unparsed: [] })
  })
  it('a value the host works out when it starts is named, not guessed', () => {
    expect(readHomeBlock(takesFrom(file('- id: a2a\n  config: { originClaimUrl: !!js process.env.URL, peers: [!!js process.env.PEER], originClaimPinnedKeys: true }\n'))))
      .toStrictEqual({ blockPresent: true, values: { originClaimPinnedKeys: true }, unparsed: ['peers', 'originClaimUrl'] })
  })
  it('no file, no a2a entry, or an entry without config, is no block', () => {
    for (const yaml of [undefined, '[]\n', '- id: a2a\n  disabled: false\n', '- id: other\n  config: { peers: [] }\n']) expect(readHomeBlock(takesFrom(file(yaml)))).toStrictEqual({ blockPresent: false, values: {}, unparsed: [] })
  })
  it.each([
    [Error('3:13'), 'The host cannot read its home settings file as it is now (it stops at 3:13, line:column), and will not start again before that is mended.'],
    [Error(''), 'The host cannot read its home settings file as it is now, and will not start again before that is mended.'],
    [undefined, 'The home settings file was not read: the host\'s own reader is not at hand. A standalone node (`a2a-net serve`) does not use that file: it has its settings in node.json.'],
  ])('a file that could not be read is said so in the notes, and no layer is named (%s)', (read, note) => {
    const view = effectiveNetView({ running: running({ peers: ['http://a'] }), defaults: NET_KEY_DEFAULTS, home: readHomeBlock(read) })
    expect(view.notes).toEqual([note])
    expect(view.rows.map(row => [row.key, row.source, row.fileState])).toEqual(Object.keys(NET_KEY_DEFAULTS).map(key => [key, 'unknown', 'unparsed']))
  })
})

describe('effectiveNetView', () => {
  const none = { blockPresent: false, values: {}, unparsed: [] as never[] }
  it('without a home block a value equal to the default is default and any other is the profile layer', () => {
    const view = effectiveNetView({ running: running({ peers: ['http://a'] }), defaults: NET_KEY_DEFAULTS, home: none })
    expect(view.rows.find(r => r.key === 'peers')).toMatchObject({ source: 'profile', fileState: 'none' })
    expect(view.rows.find(r => r.key === 'originClaimUrl')).toMatchObject({ source: 'default' })
    expect(view.notes).toEqual([])
  })
  it('a key the home file names is home, and a file value that differs from the running one is reported (#812/#814 shape)', () => {
    const view = effectiveNetView({ running: running({ peers: ['http://a'] }), defaults: NET_KEY_DEFAULTS, home: { blockPresent: true, values: { peers: ['http://b'], originClaimUrl: '' }, unparsed: [] } })
    expect(view.rows.find(r => r.key === 'peers')).toMatchObject({ source: 'home', fileState: 'differs', file: ['http://b'] })
    expect(view.rows.find(r => r.key === 'originClaimUrl')).toMatchObject({ source: 'home', fileState: 'same' })
    expect(view.notes.join(' ')).toContain('falls back to the schema default')
    expect(view.notes.join(' ')).toContain('differs from the running value')
  })
  it('with a home block, a key it does not name is the default, whatever the running value claims to be', () => {
    const view = effectiveNetView({ running: running(), defaults: NET_KEY_DEFAULTS, home: { blockPresent: true, values: { peers: [] }, unparsed: [] } })
    expect(view.rows.find(r => r.key === 'originClaimAudiences')).toMatchObject({ source: 'default', fileState: 'none' })
  })
  it('a key present but not parsed is home with an unparsed state', () => {
    const view = effectiveNetView({ running: running(), defaults: NET_KEY_DEFAULTS, home: { blockPresent: true, values: {}, unparsed: ['originClaimByPeer'] } })
    expect(view.rows.find(r => r.key === 'originClaimByPeer')).toMatchObject({ source: 'home', fileState: 'unparsed' })
  })
})

describe('localFindings', () => {
  it('flags an empty originClaimUrl on a loopback-bound announcing host (#814), and stays quiet when it is set, bound to the LAN, or not announcing', () => {
    expect(localFindings({ ...base, running: running(), boundHost: '127.0.0.1' }).map(f => f.code)).toContain('claim-url-loopback')
    expect(localFindings({ ...base, running: running({ originClaimUrl: 'http://self.example:3' }), boundHost: '127.0.0.1' })).toEqual([])
    expect(localFindings({ ...base, running: running(), boundHost: '0.0.0.0' })).toEqual([])
    expect(localFindings({ ...base, announce: false, running: running(), boundHost: '127.0.0.1' })).toEqual([])
  })
  it('flags an originClaimByPeer key that is not a peer, and not one that is', () => {
    const peers = ['http://a.example:1']
    expect(localFindings({ ...base, running: running({ peers, originClaimByPeer: { 'http://typo.example:1': 'http://x.example:3' } }) }).map(f => f.code)).toContain('by-peer-not-in-peers')
    expect(localFindings({ ...base, running: running({ peers, originClaimByPeer: { 'http://a.example:1': 'http://x.example:3' } }) }).map(f => f.code)).not.toContain('by-peer-not-in-peers')
  })
  it('flags a per-peer claim that gives a peer\'s address for ours, except on loopback, where a tunnel may end on the same port at both ends', () => {
    const a = 'http://a.example:1', b = 'http://b.example:1', self = 'http://self.example:3'
    const found = (originClaimByPeer: Record<string, string>): string[] => localFindings({ ...base, running: running({ peers: Object.keys(originClaimByPeer), originClaimByPeer }) })
      .filter(f => f.code === 'by-peer-claims-peer').map(f => f.message)
    expect(found({ [a]: a, [b]: self })).toEqual([`originClaimByPeer tells ${a} this host is at ${a}, which the table names as a peer. If ${a} refuses us as bad-sig, set our card URL as it reaches us, or remove the entry.`])
    // The table names a peer by its key, however that is spelled and whatever its own entry holds.
    expect(found({ [a]: b, [`${b}/`]: '' })).toEqual([expect.stringContaining(`tells ${a} this host is at ${b}`)])
    expect(found({ [a]: self, [b]: self })).toEqual([])
    for (const tunnel of ['http://localhost:9', 'http://b.localhost:9', 'http://127.0.0.1:9', 'http://[::1]:9']) expect(found({ [tunnel]: tunnel }), tunnel).toEqual([])
  })
  it('flags one peer written two ways, not two different peers', () => {
    expect(localFindings({ ...base, running: running({ peers: ['http://a.example:1', 'http://a.example:1/'] }) }).map(f => f.code)).toContain('peer-duplicate-spelling')
    expect(localFindings({ ...base, running: running({ peers: ['http://a.example:1', 'http://b.example:1'] }) }).map(f => f.code)).not.toContain('peer-duplicate-spelling')
  })
  it('an audience miss is reported against THIS host', () => {
    const rows = localFindings({ ...base, running: running(), boundMisses: [{ caller: 'zone-b', audience: 'http://x.example:9', count: 3, lastAt: 1 }] })
    expect(rows).toEqual([expect.objectContaining({ code: 'audience-miss', about: 'this-host' })])
    expect(rows[0]!.message).toContain('originClaimAudiences on THIS host')
  })
  it('a refused inbound request becomes an UNVERIFIED hint about the peer, never a change for this host', () => {
    const rows = localFindings({ ...base, running: running(), claimRejects: [{ caller: 'zone-b', callerUrl: 'http://b.example:1', reason: 'bad-sig', count: 2, lastAt: 1 }] })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ code: 'peer-rejected:bad-sig', about: 'peer-declared-unverified', severity: 'info' })
    expect(rows[0]!.message).toContain('UNVERIFIED')
    expect(rows[0]!.message).toContain(REJECT_HINTS['bad-sig']!)
    expect(REJECT_HINTS['bad-sig']).toContain('its originClaimByPeer giving this host an address that is not its own')
  })
  it('a host that is not known here is a matter for this host: its signature held', () => {
    const rows = localFindings({ ...base, running: running(), claimRejects: [{ caller: 'zone-b', callerUrl: 'http://b.example:1', reason: 'unknown-host', count: 2, lastAt: 1 }] })
    expect(rows).toEqual([{ code: 'peer-rejected:unknown-host', severity: 'info', about: 'this-host', message: expect.stringMatching(/2x and got nothing: zone-b at http:\/\/b\.example:1\. Its signature holds, .*`peers` here or pair the two hosts\.$/) }])
  })
  it('#1477 C-min O4: a key conflict on the pinned path is a warning about this host', () => {
    const rows = localFindings({ ...base, running: running(), pairedPinKeyConflict: 1 })
    expect(rows).toEqual([expect.objectContaining({ code: 'paired-key-conflict', severity: 'warn', about: 'this-host' })])
    expect(rows[0]!.message).toContain('1 request(s)')
    expect(localFindings({ ...base, running: running(), pairedPinKeyConflict: 0 })).toEqual([])
  })
  it('an own port that is not open, and an address that turns other hosts away, are faults of this host', () => {
    const said = (more: object): string[] => localFindings({ ...base, running: running(), boundHost: '0.0.0.0', ...more }).map(f => `${f.code} ${f.severity} ${f.about}: ${f.message}`)
    const own = { port: 7000, host: '0.0.0.0' }
    expect(said({ peerDoor: { ...own, open: true } })).toEqual([])
    expect(said({ peerDoor: { ...own, open: false, why: 'EADDRINUSE' } })).toEqual([expect.stringMatching(/^peer-port-shut warn this-host: .*peerPort 7000 on 0\.0\.0\.0\) is not open: EADDRINUSE, so nobody/)])
    expect(said({ addressShut: { url: 'http://self.example', status: 401 } })).toEqual([expect.stringMatching(/^own-address-shut warn this-host: Other hosts are turned away at http:\/\/self\.example, .*HTTP 401, as a login in front of DSH does\. .*peerPort/)])
    // One step for each: to give A2A a port, to have the login leave its number, to lead the address there, to follow a move, to look.
    const step = (more: object, door?: object): string => said({ addressShut: { url: 'http://self.example:7000', status: 401, ...more }, ...(door !== undefined ? { peerDoor: door } : {}) }).map(line => line.split('cannot check its signature. ')[1]!).join('|')
    expect(step({})).toMatch(/^Give A2A a port of its own \(peerPort\) and let that address lead to it/)
    expect(step({}, { ...own, open: true })).toBe('The own port has that number as well (peerPort 7000), and at that address the login still holds it: give the login another one.')
    expect(step({ url: 'http://self.example' }, { ...own, open: true })).toBe('The own port is 7000: let that address lead to it, or set originClaimUrl to the one they reach it at.')
    expect(step({ status: 308, moved: 'https://self.example' })).toBe('Set originClaimUrl to that address, and have the other hosts name it in their peers.')
    expect(said({ addressShut: { url: 'http://self.example', status: 308, moved: 'https://self.example' } })[0]).toContain('HTTP 308, leading on to https://self.example. They cannot')
    expect(step({ status: 502 })).toBe('Look at what stands in front of this host there.')
    expect(said({ addressShut: { url: 'http://self.example', status: 502 } })).toEqual([expect.not.stringContaining('as a login')])
  })
  it('every refusal code the verifier can give has a hint', () => {
    for (const code of ['absent', 'bad-caller-shape', 'bad-ts', 'no-card', 'bad-sig', 'not-derivable', 'wrong-audience', 'unbound-closed', 'body-mismatch', 'verification-timeout',
      'paired-store-unreadable', 'paired-revoked', 'paired-ambiguous', 'paired-unreviewed', 'paired-url-not-allowed', 'paired-bad-sig', 'paired-sig-version', 'paired-key-conflict']) expect(REJECT_HINTS[code], code).toBeTruthy()
  })
  it('the output never names a credential field', () => {
    const rows = localFindings({ ...base, running: running({ peers: ['http://a'] }), boundHost: '127.0.0.1', claimRejects: [{ caller: 'c', callerUrl: 'u', reason: 'bad-sig', count: 1, lastAt: 1 }] })
    expect(JSON.stringify(rows)).not.toMatch(/apiKey|linkKeys/)
  })
})

describe('#57 S3: target-side CLI admission & home-pin checks', () => {
  const mkRecords = (over: Partial<AdmissionRecords> = {}): AdmissionRecords => ({
    zone: 'beta',
    teamScope: true,
    id8: id => id.slice(-8),
    canvasTeamOf: name => `beta/canvas/${name}`,
    joined: () => [],
    canvasNames: () => ['ops'],
    canvasTeamsOf: () => [],
    canvasMembersOf: () => [],
    canvasRemoteMembersOf: () => [],
    canvasRequestersOf: () => [],
    peerOrgs: () => [],
    liveNodeIds: () => [],
    cliDeposited: () => false,
    cliHomeOf: () => undefined,
    ...over,
  })

  it('parseCheckCliHandles filters invalid strings, deduplicates, and caps at LINK_CHECK_CLI_MAX', () => {
    expect(parseCheckCliHandles('not-an-array')).toEqual([])
    const many = Array.from({ length: LINK_CHECK_CLI_MAX + 5 }, (_, i) => `cli-${String(i)}/${String(i).padStart(16, 'a')}`)
    const parsed = parseCheckCliHandles(['not-a-cli', 'alpha/12345678', many[0], many[0], ...many])
    expect(parsed).toHaveLength(LINK_CHECK_CLI_MAX)
    expect(parsed[0]).toBe(many[0])
    expect(new Set(parsed).size).toBe(LINK_CHECK_CLI_MAX)
  })

  it('evaluates ready, missing-admission, missing-pin, pin-mismatch, local-conflict, scope-off, and unknown without leaking other peer URLs', () => {
    const callerUrl = 'http://home-a.example:3080/'
    const callerOrigin = 'http://home-a.example:3080'
    const otherOrigin = 'http://secret-peer-c.example:3999'

    const hReadyMember = 'ops-member/0123456789abcdef'
    const hReadyRequester = 'ops-req/1122334455667788'
    const hMissingAdm = 'unadmitted/2233445566778899'
    const hMissingPin = 'unpinned/33445566778899aa'
    const hMismatch = 'wrong-pin/445566778899aabb'
    const hLocal = 'local-dup/5566778899aabbcc'
    const hUnknown = 'unconfirmed/66778899aabbccdd'

    const pins = new Map<string, string>([
      [hReadyMember, callerOrigin],
      [hReadyRequester, callerOrigin],
      [hMismatch, otherOrigin],
      [hUnknown, otherOrigin],
    ])
    const records = mkRecords({
      canvasRemoteMembersOf: name => (name === 'ops' ? [hReadyMember, hMissingPin, hMismatch, hUnknown] : []),
      canvasRequestersOf: name => (name === 'ops' ? [hReadyRequester] : []),
      cliDeposited: h => h === hLocal,
      cliHomeOf: h => pins.get(h),
    })

    const rows = evaluateTargetCliChecks({
      callerUrl,
      records,
      probes: [
        { handle: hReadyMember, online: 'online' },
        { handle: hReadyRequester, online: 'online' },
        { handle: hMissingAdm, online: 'online' },
        { handle: hMissingPin, online: 'online' },
        { handle: hMismatch, online: 'online' },
        { handle: hLocal, online: 'online' },
        { handle: hUnknown, online: 'unknown' },
      ],
    })

    expect(rows).toEqual([
      { handle: hReadyMember, status: 'ready', online: 'online', admitted: true, pin: 'matched', rule: 'remote-ref-cli', basis: ['beta/canvas/ops'] },
      { handle: hReadyRequester, status: 'ready', online: 'online', admitted: true, pin: 'matched', rule: 'remote-ref-cli', basis: ['beta/canvas/ops'] },
      expect.objectContaining({ handle: hMissingAdm, status: 'missing-admission', online: 'online', admitted: false, pin: 'missing', next: expect.stringContaining(hMissingAdm) }),
      expect.objectContaining({ handle: hMissingPin, status: 'missing-pin', online: 'online', admitted: true, pin: 'missing', basis: ['beta/canvas/ops'], next: expect.stringContaining(callerOrigin) }),
      expect.objectContaining({ handle: hMismatch, status: 'pin-mismatch', online: 'online', admitted: true, pin: 'mismatch', basis: ['beta/canvas/ops'], next: expect.stringContaining(callerOrigin) }),
      expect.objectContaining({ handle: hLocal, status: 'local-conflict', online: 'online', admitted: false, pin: 'mismatch', next: expect.stringContaining('revoke') }),
      // Unconfirmed online / unowned handle must disclose neither admission nor pin state.
      expect.objectContaining({ handle: hUnknown, status: 'unknown', online: 'unknown', admitted: 'unknown', pin: 'unknown', next: expect.stringContaining('a2a-net publish') }),
    ])
    // Minimal disclosure: another peer's pinned origin MUST NEVER appear anywhere in the output.
    expect(JSON.stringify(rows)).not.toContain(otherOrigin)
    expect(JSON.stringify(rows)).not.toContain('secret-peer-c')

    // Scope-off host reports ready with rule='scope-off'.
    const scopeOffRows = evaluateTargetCliChecks({
      callerUrl,
      records: mkRecords({ teamScope: false }),
      probes: [{ handle: hMissingAdm, online: 'online' }],
    })
    expect(scopeOffRows).toEqual([
      { handle: hMissingAdm, status: 'ready', online: 'online', admitted: true, pin: 'missing', rule: 'scope-off' },
    ])
  })

  it('differential check: evaluateTargetCliChecks matches live callerAdmission across remote-ref-cli truth table', () => {
    const callerOrigin = 'http://home-a.example:3080'
    const handle = 'diff-cli/abcdef0123456789'
    const cases: Array<{
      readonly label: string
      readonly teamScope: boolean
      readonly admittedVia: 'none' | 'member' | 'requester'
      readonly pinnedHome: string | undefined
      readonly online: 'online' | 'unknown'
    }> = [
      { label: 'ready-member', teamScope: true, admittedVia: 'member', pinnedHome: callerOrigin, online: 'online' },
      { label: 'ready-requester', teamScope: true, admittedVia: 'requester', pinnedHome: callerOrigin, online: 'online' },
      { label: 'missing-admission', teamScope: true, admittedVia: 'none', pinnedHome: undefined, online: 'online' },
      { label: 'missing-pin', teamScope: true, admittedVia: 'member', pinnedHome: undefined, online: 'online' },
      { label: 'pin-mismatch', teamScope: true, admittedVia: 'member', pinnedHome: 'http://other.example:3099', online: 'online' },
      { label: 'offline-unconfirmed', teamScope: true, admittedVia: 'member', pinnedHome: callerOrigin, online: 'unknown' },
      { label: 'scope-off', teamScope: false, admittedVia: 'none', pinnedHome: undefined, online: 'online' },
    ]
    for (const tc of cases) {
      const records = mkRecords({
        teamScope: tc.teamScope,
        canvasRemoteMembersOf: name => (name === 'ops' && tc.admittedVia === 'member' ? [handle] : []),
        canvasRequestersOf: name => (name === 'ops' && tc.admittedVia === 'requester' ? [handle] : []),
        cliHomeOf: h => (h === handle ? tc.pinnedHome : undefined),
      })
      const [row] = evaluateTargetCliChecks({ callerUrl: callerOrigin, records, probes: [{ handle, online: tc.online }] })
      const live = callerAdmission(records, handle, undefined, {
        origin: callerOrigin,
        viaUrl: callerOrigin,
        bound: true,
        online: tc.online === 'online',
      })
      expect(row!.status === 'ready', tc.label).toBe(live.ok)
      if (live.ok) {
        expect(row!.rule, tc.label).toBe(live.rule)
        if (live.basis.length > 0) expect(row!.basis, tc.label).toEqual(live.basis)
      }
    }
  })

  it('sanitizeTargetCliChecksFromPeer allowlists fields, drops unsolicited handles, and marks omitted handles unknown', () => {
    const h1 = 'cli-one/0123456789abcdef'
    const h2 = 'cli-two/fedcba9876543210'
    const unsolicited = 'stranger/1111222233334444'
    const sanitized = sanitizeTargetCliChecksFromPeer(
      [
        { handle: h1, status: 'ready', online: 'online', admitted: true, pin: 'matched', rule: 'remote-ref-cli', basis: ['beta/canvas/ops'], publicKey: 'SECRET_KEY', pinnedHome: 'http://leak.example' },
        { handle: unsolicited, status: 'ready', online: 'online', admitted: true, pin: 'matched' },
      ],
      [h1, h2],
    )
    expect(sanitized).toHaveLength(2)
    expect(sanitized[0]).toEqual({ handle: h1, status: 'ready', online: 'online', admitted: true, pin: 'matched', rule: 'remote-ref-cli', basis: ['beta/canvas/ops'] })
    expect(sanitized[1]).toMatchObject({ handle: h2, status: 'unknown', online: 'unknown', admitted: 'unknown', pin: 'unknown' })
    expect(JSON.stringify(sanitized)).not.toContain('SECRET_KEY')
    expect(JSON.stringify(sanitized)).not.toContain('leak.example')
    expect(JSON.stringify(sanitized)).not.toContain(unsolicited)
  })
})
