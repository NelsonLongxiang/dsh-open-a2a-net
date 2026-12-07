// @vitest-environment node
/**
 * #838 Slice 1 tail (issue comment 7466592452):
 *  T1 — the doctor derives a read-only blueprint fragment from what THIS host verified about itself, never from a peer's
 *       unverified reject rows, and never runs it;
 *  T2 — the fragment goes through the real staffing executor: proposed and agreed on its own host it fixes the finding
 *       ("doctor → suggested blueprint → fix" end to end), and carried to another host it is refused as wrong-host.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { localFindings, suggestFixes, SUGGEST_AUDIENCE_MAX, type DoctorMissRow } from '../../src/net-doctor.ts'
import { BLUEPRINT_OPS_MAX, StaffingExecutor, type NetworkSettings, type StaffingDeps } from '../../src/superagent/host/staffing.ts'

const HOST_A = 'dsh@a1b2c3d4', HOST_B = 'dsh@ffff0000'
const SELF_LAN = 'http://self.lan:3081', SELF_TAIL = 'http://self.tailnet:3081'
const miss = (audience: string, caller = 'zone-b'): DoctorMissRow => ({ caller, audience, count: 2, lastAt: 1 })
const running = (over: Partial<Record<string, unknown>> = {}) => ({ peers: [] as string[], originClaimUrl: '', originClaimAudiences: [] as string[], originClaimByPeer: {} as Record<string, string>, ...over })

describe('#838 T1 suggestFixes: only this host\'s verified findings, one unambiguous step each', () => {
  it('an audience a verified caller signed for becomes network.audience.add, bound to this host', () => {
    expect(suggestFixes({ running: running(), boundMisses: [miss(SELF_LAN)], hostId: HOST_A })).toEqual({
      targetHost: HOST_A, ops: [{ op: 'network.audience.add', params: { url: SELF_LAN } }], basis: [`audience-miss:${SELF_LAN}`],
    })
  })
  it('an audience already listed, a repeat, or a value that is not an http(s) URL gives no step', () => {
    expect(suggestFixes({ running: running({ originClaimAudiences: [SELF_LAN] }), boundMisses: [miss(SELF_LAN)], hostId: HOST_A })).toBeUndefined()
    const two = suggestFixes({ running: running(), boundMisses: [miss(SELF_LAN), miss(SELF_LAN, 'zone-c'), miss(SELF_TAIL)], hostId: HOST_A })
    expect(two?.ops.map(o => o.params.url)).toEqual([SELF_LAN, SELF_TAIL])
    for (const bad of ['', 'ftp://self.lan', 'not a url', 'javascript:alert(1)']) expect(suggestFixes({ running: running(), boundMisses: [miss(bad)], hostId: HOST_A })).toBeUndefined()
  })
  it('never suggests more audiences than the host may hold', () => {
    const fifteen = Array.from({ length: SUGGEST_AUDIENCE_MAX - 1 }, (_, i) => `http://a${String(i)}.example:1`)
    const fix = suggestFixes({ running: running({ originClaimAudiences: fifteen }), boundMisses: [miss(SELF_LAN), miss(SELF_TAIL)], hostId: HOST_A })
    expect(fix?.ops).toEqual([{ op: 'network.audience.add', params: { url: SELF_LAN } }])
  })
  it('one peer written two ways: remove the later spelling, unless an originClaimByPeer entry is keyed by it', () => {
    const peers = ['http://a.example:1', 'http://a.example:1/']
    expect(suggestFixes({ running: running({ peers }), boundMisses: [], hostId: HOST_A })?.ops).toEqual([{ op: 'network.peer.remove', params: { url: 'http://a.example:1/' } }])
    expect(suggestFixes({ running: running({ peers, originClaimByPeer: { 'http://a.example:1/': 'http://x.example:3' } }), boundMisses: [], hostId: HOST_A })).toBeUndefined()
    expect(suggestFixes({ running: running({ peers: ['http://a.example:1', 'http://b.example:1'] }), boundMisses: [], hostId: HOST_A })).toBeUndefined()
  })
  it('a finding with more than one right fix stays a finding only (loopback claim URL, a mapping for a host not in peers)', () => {
    const r = running({ peers: ['http://a.example:1'], originClaimByPeer: { 'http://typo.example:1': 'http://x.example:3' } })
    const codes = localFindings({ running: r, announce: true, boundHost: '127.0.0.1', claimRejects: [], boundMisses: [] }).map(f => f.code)
    expect(codes).toEqual(expect.arrayContaining(['claim-url-loopback', 'by-peer-not-in-peers']))
    expect(suggestFixes({ running: r, boundMisses: [], hostId: HOST_A })).toBeUndefined()
  })
  it('a peer\'s rejected-request rows never become a step, even when someone passes them in', () => {
    const rejects = [{ caller: 'zone-b', callerUrl: 'http://b.example:1', reason: 'wrong-audience', count: 9, lastAt: 1 }]
    expect(localFindings({ running: running(), announce: false, claimRejects: rejects, boundMisses: [] }).map(f => f.about)).toEqual(['peer-declared-unverified'])
    expect(suggestFixes({ running: running(), boundMisses: [], hostId: HOST_A, claimRejects: rejects } as never)).toBeUndefined()
  })
  it('without a host id there is no fragment: one that cannot name its host could run on the wrong one', () => {
    expect(suggestFixes({ running: running(), boundMisses: [miss(SELF_LAN)], hostId: undefined })).toBeUndefined()
    expect(suggestFixes({ running: running(), boundMisses: [miss(SELF_LAN)], hostId: '' })).toBeUndefined()
  })
})

/** A staffing executor over an in-memory network config, as tests/unit/staffing-network-slice1.spec.ts builds it. */
function host(id: string | null, start: Partial<NetworkSettings> = {}) {
  let net: NetworkSettings = { peers: [], announce: false, teamScope: true, originClaimUrl: '', originClaimAudiences: [], originClaimByPeer: {}, ...start }
  const writes: Array<Partial<NetworkSettings>> = []
  const deps: StaffingDeps = {
    path: join(mkdtempSync(join(tmpdir(), 'net-doctor-suggest-')), 'staffing.json'), now: () => new Date().toISOString(), logger: { info: () => {}, warn: () => {} },
    team: () => undefined, teamOfCanvas: () => undefined, canvasExists: () => false, canvasCreate: () => ({ ok: true }), canvasRemove: () => true,
    canvasAddLocal: async () => ({ ok: true }), canvasRemoveLocal: () => true, teamAdd: () => ({ ok: false, error: 'x' }), teamUnbind: () => true,
    networkRead: () => net,
    networkWrite: changes => { writes.push(changes); net = { ...net, ...changes }; return { ok: true } },
    ...(id !== null ? { hostId: () => id } : {}),
  }
  return { x: new StaffingExecutor(deps), writes, net: () => net }
}
const runningOf = (n: NetworkSettings) => ({ peers: n.peers, originClaimUrl: n.originClaimUrl, originClaimAudiences: n.originClaimAudiences, originClaimByPeer: n.originClaimByPeer })

describe('#838 T2 doctor → suggested blueprint → fix, end to end through the staffing executor', () => {
  it('proposed and agreed on its own host, the fragment fixes both findings and the next check suggests nothing', async () => {
    const a = host(HOST_A, { peers: ['http://b.example:1', 'http://b.example:1/'] })
    const misses = [miss(SELF_LAN)]
    const before = localFindings({ running: runningOf(a.net()), announce: false, claimRejects: [], boundMisses: misses }).map(f => f.code)
    expect(before).toEqual(expect.arrayContaining(['audience-miss', 'peer-duplicate-spelling']))
    const fix = suggestFixes({ running: runningOf(a.net()), boundMisses: misses, hostId: HOST_A })!
    expect(fix.targetHost).toBe(HOST_A)
    expect(await a.x.submit({ id: 'fix-1', source: 'owner-local', by: {}, ops: [...fix.ops], targetHost: fix.targetHost })).toMatchObject({ ok: true, entry: { state: 'awaiting', targetHost: HOST_A } })
    // Suggested, proposed and awaiting: nothing is written before the owner agrees.
    expect(a.writes).toEqual([])
    await a.x.agree('fix-1', 'test')
    expect(a.x.get('fix-1')!.state).toBe('done')
    expect(a.net()).toMatchObject({ originClaimAudiences: [SELF_LAN], peers: ['http://b.example:1'] })
    expect(suggestFixes({ running: runningOf(a.net()), boundMisses: misses, hostId: HOST_A })).toBeUndefined()
    expect(localFindings({ running: runningOf(a.net()), announce: false, claimRejects: [], boundMisses: [] }).map(f => f.code)).not.toContain('peer-duplicate-spelling')
  })
  it('a full suggestion is never refused for size: the cap matches what the executor accepts', async () => {
    const fifteen = Array.from({ length: SUGGEST_AUDIENCE_MAX - 1 }, (_, i) => `http://a${String(i)}.example:1`)
    const a = host(HOST_A, { originClaimAudiences: fifteen })
    const fix = suggestFixes({ running: runningOf(a.net()), boundMisses: [miss(SELF_LAN), miss(SELF_TAIL)], hostId: HOST_A })!
    await a.x.submit({ id: 'fix-2', source: 'owner-local', by: {}, ops: [...fix.ops], targetHost: fix.targetHost })
    await a.x.agree('fix-2', 'test')
    expect(a.x.get('fix-2')!.state).toBe('done')
    expect(a.net().originClaimAudiences).toHaveLength(SUGGEST_AUDIENCE_MAX)
    // One more is what the executor refuses, so the cap is the executor's own.
    expect(await a.x.submit({ id: 'over', source: 'owner-local', by: {}, ops: [{ op: 'network.audience.add', params: { url: SELF_TAIL } }] })).toMatchObject({ ok: false })
  })
  it('carried to another host, the same fragment is refused as wrong-host and that host writes nothing', async () => {
    const a = host(HOST_A)
    const b = host(HOST_B)
    const fix = suggestFixes({ running: runningOf(a.net()), boundMisses: [miss(SELF_LAN)], hostId: HOST_A })!
    expect(await b.x.submit({ id: 'misused', source: 'owner-local', by: {}, ops: [...fix.ops], targetHost: fix.targetHost })).toMatchObject({ ok: false, code: 'wrong-host' })
    expect(b.x.list()).toHaveLength(0)
    expect(b.writes).toEqual([])
    expect(b.net().originClaimAudiences).toEqual([])
  })
  it('a host that cannot tell its own id refuses the fragment rather than guessing it is the target', async () => {
    const fix = suggestFixes({ running: running(), boundMisses: [miss(SELF_LAN)], hostId: HOST_A })!
    const blind = host(null)
    expect(await blind.x.submit({ id: 'blind', source: 'owner-local', by: {}, ops: [...fix.ops], targetHost: fix.targetHost })).toMatchObject({ ok: false, code: 'not-yet' })
    expect(blind.writes).toEqual([])
  })
})

describe('#838 the three known gaps of #1133 (credential URLs first)', () => {
  it('gap 1: a URL with a user name or password, or longer than the executor takes, is never suggested', () => {
    const long = 'http://self.lan:3081/' + 'a'.repeat(200)
    for (const bad of ['http://user:pw@self.lan:3081', 'http://user@self.lan:3081', long]) {
      const fix = suggestFixes({ running: running(), boundMisses: [miss(bad)], hostId: HOST_A })
      expect(fix, bad.slice(0, 40)).toBeUndefined()
    }
    const mixed = suggestFixes({ running: running(), boundMisses: [miss('http://user:pw@self.lan:3081'), miss(SELF_LAN)], hostId: HOST_A })!
    expect(mixed.ops).toEqual([{ op: 'network.audience.add', params: { url: SELF_LAN } }])
    expect(JSON.stringify(mixed)).not.toContain('pw@')
  })
  it('gap 1: a duplicate peer spelling that carries credentials is not suggested for removal either', () => {
    expect(suggestFixes({ running: running({ peers: ['http://a.example:1', 'http://u:p@a.example:1'] }), boundMisses: [], hostId: HOST_A })).toBeUndefined()
  })
  it('gap 2: one spelling repeated twice is removed once, and the executor applies the whole fragment', async () => {
    const peers = ['http://a.example:1', 'http://a.example:1/', 'http://a.example:1/']
    const fix = suggestFixes({ running: running({ peers }), boundMisses: [], hostId: HOST_A })!
    expect(fix.ops).toEqual([{ op: 'network.peer.remove', params: { url: 'http://a.example:1/' } }])
    const a = host(HOST_A, { peers })
    expect(await a.x.submit({ id: 'dups', source: 'owner-local', by: {}, ops: [...fix.ops], targetHost: fix.targetHost })).toMatchObject({ ok: true })
    await a.x.agree('dups', 'test')
    expect(a.x.get('dups')!.state).toBe('done')
    expect(a.net().peers).toEqual(['http://a.example:1'])
  })
  it('gap 3: never more ops than one blueprint carries; the executor accepts it and the next check suggests the rest', async () => {
    const peers = Array.from({ length: 40 }, (_, i) => [`http://p${String(i)}.example:1`, `http://p${String(i)}.example:1/`]).flat()
    const misses = Array.from({ length: 10 }, (_, i) => miss(`http://alias${String(i)}.example:9`))
    const a = host(HOST_A, { peers })
    const first = suggestFixes({ running: runningOf(a.net()), boundMisses: misses, hostId: HOST_A })!
    expect(first.ops).toHaveLength(BLUEPRINT_OPS_MAX)
    expect(first.basis).toHaveLength(BLUEPRINT_OPS_MAX)
    expect(await a.x.submit({ id: 'cap-1', source: 'owner-local', by: {}, ops: [...first.ops], targetHost: first.targetHost })).toMatchObject({ ok: true })
    await a.x.agree('cap-1', 'test')
    expect(a.x.get('cap-1')!.state).toBe('done')
    const second = suggestFixes({ running: runningOf(a.net()), boundMisses: misses, hostId: HOST_A })!
    expect(second.ops.length).toBeGreaterThan(0)
    expect(second.ops.length).toBeLessThanOrEqual(BLUEPRINT_OPS_MAX)
    expect(second.ops.every(o => o.op === 'network.peer.remove')).toBe(true)
  })
  it('gap 3: the limit is the executor\'s 32, and the executor refuses a 33rd op', async () => {
    expect(BLUEPRINT_OPS_MAX).toBe(32)
    const ops = Array.from({ length: 33 }, (_, i) => ({ op: 'network.peer.add' as const, params: { url: `http://n${String(i)}.example:1` } }))
    expect(await host(HOST_A).x.submit({ id: 'too-many', source: 'owner-local', by: {}, ops })).toMatchObject({ ok: false, code: 'invalid' })
  })
  it('gap 3: audiences alone also stop at the cap together with the audience limit', () => {
    const misses = Array.from({ length: 40 }, (_, i) => miss(`http://alias${String(i)}.example:9`))
    expect(suggestFixes({ running: running(), boundMisses: misses, hostId: HOST_A })!.ops.length).toBeLessThanOrEqual(Math.min(BLUEPRINT_OPS_MAX, SUGGEST_AUDIENCE_MAX))
  })
})
