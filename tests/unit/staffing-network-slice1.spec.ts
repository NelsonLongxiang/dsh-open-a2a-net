// @vitest-environment node
/** #838 Slice 1 (E + the H/A tail): single-audience add/remove, a blueprint's targetHost, and how the diff says when a network key takes effect. */
import { mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { StaffingExecutor, applyNetworkOp, networkEffect, type NetworkSettings, type StaffingChange, type StaffingDeps } from '../../src/superagent/host/staffing.ts'
import { blueprintDiff } from '../../src/superagent/host/builder-tools.ts'

const A1 = 'http://self.tailnet:3081', A2 = 'http://self.lan:3081', A3 = 'http://self.public:3081'
const HOST = 'dsh@a1b2c3d4'
function world(start: Partial<NetworkSettings> = {}, hostId: (() => string) | null = () => HOST, failWrite?: (c: Partial<NetworkSettings>) => boolean) {
  let net: NetworkSettings = { peers: [], announce: false, teamScope: true, originClaimUrl: '', originClaimAudiences: [], originClaimByPeer: {}, ...start }
  const writes: Array<Partial<NetworkSettings>> = []
  const deps: StaffingDeps = {
    path: join(mkdtempSync(join(tmpdir(), 'staffing-slice1-')), 'staffing.json'), now: () => new Date().toISOString(), logger: { info: () => {}, warn: () => {} },
    team: () => undefined, teamOfCanvas: () => undefined, canvasExists: () => false, canvasCreate: () => ({ ok: true }), canvasRemove: () => true,
    canvasAddLocal: async () => ({ ok: true }), canvasRemoveLocal: () => true, teamAdd: () => ({ ok: false, error: 'x' }), teamUnbind: () => true,
    networkRead: () => net,
    networkWrite: changes => { if (failWrite?.(changes)) return { ok: false, error: 'write refused' }; writes.push(changes); net = { ...net, ...changes }; return { ok: true } },
    ...(hostId !== null ? { hostId } : {}),
  }
  return { x: new StaffingExecutor(deps), writes, net: () => net }
}
const sub = (w: ReturnType<typeof world>, id: string, ops: StaffingChange['ops'], extra: Partial<StaffingChange> = {}) => w.x.submit({ id, source: 'owner-local', by: {}, ops, ...extra })

describe('#838 E: audiences are added and removed one at a time', () => {
  it('network.audience.add writes the whole new list once and keeps every other audience; remove takes only its own', async () => {
    const w = world({ originClaimAudiences: [A1] })
    expect(await sub(w, 'a1', [{ op: 'network.audience.add', params: { url: A2 } }])).toMatchObject({ ok: true, entry: { state: 'awaiting' } })
    expect(w.writes).toEqual([])
    await w.x.agree('a1', 'test')
    expect(w.x.get('a1')!.state).toBe('done')
    expect(w.writes).toEqual([{ originClaimAudiences: [A1, A2] }])
    expect(w.x.get('a1')!.steps[0]!.result).toMatchObject({ keys: 'originClaimAudiences', takesEffect: 'at once' })
    await sub(w, 'a2', [{ op: 'network.audience.remove', params: { url: A1 } }])
    await w.x.agree('a2', 'test')
    expect(w.net().originClaimAudiences).toEqual([A2])
  })

  it('refuses a duplicate, a missing entry, a malformed URL, a 17th entry and any extra key; the market never writes it', async () => {
    const w = world({ originClaimAudiences: [A1] })
    expect(await sub(w, 'd', [{ op: 'network.audience.add', params: { url: A1 } }])).toMatchObject({ ok: false, code: 'invalid' })
    expect(await sub(w, 'm', [{ op: 'network.audience.remove', params: { url: A2 } }])).toMatchObject({ ok: false, code: 'invalid' })
    expect(await sub(w, 'u', [{ op: 'network.audience.add', params: { url: 'not a url' } }])).toMatchObject({ ok: false, code: 'invalid' })
    expect(await sub(w, 'x', [{ op: 'network.audience.add', params: { url: A2, extra: 1 } }])).toMatchObject({ ok: false, code: 'not-allowed' })
    const full = world({ originClaimAudiences: Array.from({ length: 16 }, (_, i) => 'http://a' + String(i) + '.example:1') })
    expect(await sub(full, 'f', [{ op: 'network.audience.add', params: { url: A1 } }])).toMatchObject({ ok: false, code: 'invalid' })
    expect(await w.x.submit({ id: 'k', source: 'market:market/0123456789abcdef', by: {}, ops: [{ op: 'network.audience.add', params: { url: A2 } }] })).toMatchObject({ ok: false, code: 'off' })
    expect(w.writes).toEqual([])
  })

  it('two adds in one blueprint are simulated in order, and a later failure puts the earlier list back', async () => {
    expect(await sub(world({ originClaimAudiences: [A1] }), 's', [{ op: 'network.audience.add', params: { url: A2 } }, { op: 'network.audience.add', params: { url: A2 } }])).toMatchObject({ ok: false, code: 'invalid' })
    const w = world({ originClaimAudiences: [A1] }, undefined, c => c.originClaimAudiences?.includes(A3) === true)
    await sub(w, 'u', [{ op: 'network.audience.add', params: { url: A2 } }, { op: 'network.audience.add', params: { url: A3 } }])
    await w.x.agree('u', 'test')
    expect(w.x.get('u')!.steps.map(s => s.state)).toEqual(['undone', 'failed'])
    expect(w.net().originClaimAudiences).toEqual([A1])
  })

  it('applyNetworkOp is pure and leaves the other keys alone', () => {
    const s: NetworkSettings = { peers: ['http://p.example:1'], announce: true, teamScope: true, originClaimUrl: A1, originClaimAudiences: [A1, A2], originClaimByPeer: {} }
    expect(applyNetworkOp('network.audience.remove', { url: A2 }, s)).toEqual({ ok: true, next: { ...s, originClaimAudiences: [A1] }, keys: ['originClaimAudiences'] })
    expect(s.originClaimAudiences).toEqual([A1, A2])
  })
})

describe('#838 H: the diff says when a key takes effect', () => {
  it('networkEffect: hot keys at once, announce after a restart, a mix says so', () => {
    expect(networkEffect(['peers', 'originClaimAudiences'])).toBe('at once')
    expect(networkEffect(['announce'])).toBe('after a restart')
    expect(networkEffect(['announce', 'teamScope'])).toBe('announce after a restart, the other keys at once')
  })
  it('audience lines say one entry only; the whole-list form carries the deprecation notice', () => {
    const lines = blueprintDiff([{ op: 'network.audience.add', params: { url: A1 } }, { op: 'network.audience.remove', params: { url: A2 } }, { op: 'network.set', params: { originClaimAudiences: [A1] } }, { op: 'network.peer.remove', params: { url: 'http://p.example:1' } }], () => undefined)
    expect(lines[0]).toContain('本机受众加 ' + A1)
    expect(lines[0]).toContain('其余受众不动')
    expect(lines[0]).toContain('热加载，立即生效')
    expect(lines[1]).toContain('本机受众去掉 ' + A2)
    expect(lines[2]).toContain('network.audience.add')
    expect(lines[2]).toContain('将在后续版本移除')
    expect(lines[3]).toContain('已缓存的名片与签名发现项一并清掉')
    expect(lines.join('\n')).not.toContain('重启后生效')
  })
})

describe('#838 E: a blueprint names the host it is for', () => {
  const ops: StaffingChange['ops'] = [{ op: 'network.audience.add', params: { url: A2 } }]
  it('runs on the named host, keeps targetHost on the entry and shows it as the diff\'s first line', async () => {
    const w = world()
    expect(await sub(w, 't1', ops, { targetHost: HOST })).toMatchObject({ ok: true, entry: { state: 'awaiting', targetHost: HOST } })
    await w.x.agree('t1', 'test')
    expect(w.x.get('t1')!.state).toBe('done')
    expect(w.writes).toEqual([{ originClaimAudiences: [A2] }])
    expect(blueprintDiff(ops, () => undefined, { targetHost: HOST })[0]).toBe('目标主机：' + HOST + '（不是这台主机就不会执行）')
    expect(blueprintDiff(ops, () => undefined)[0]).not.toContain('目标主机')
  })
  it('refuses wrong-host at proposal, writing nothing and recording nothing', async () => {
    const w = world()
    expect(await sub(w, 't2', ops, { targetHost: 'dsh@ffffffff' })).toMatchObject({ ok: false, code: 'wrong-host' })
    expect(w.x.list()).toHaveLength(0)
    expect(w.writes).toEqual([])
  })
  it('a host that cannot tell its own id refuses a named target (fail closed), and an empty or oversized one is invalid', async () => {
    expect(await sub(world({}, null), 't3', ops, { targetHost: HOST })).toMatchObject({ ok: false, code: 'not-yet' })
    expect(await sub(world(), 't4', ops, { targetHost: '' })).toMatchObject({ ok: false, code: 'invalid' })
    expect(await sub(world(), 't5', ops, { targetHost: 'x'.repeat(121) })).toMatchObject({ ok: false, code: 'invalid' })
    expect(await sub(world({}, null), 't6', ops)).toMatchObject({ ok: true })
  })
  it('the same id with another targetHost is a different body', async () => {
    const w = world()
    await sub(w, 't7', ops, { targetHost: HOST })
    expect(await sub(w, 't7', ops, { targetHost: HOST })).toMatchObject({ ok: true, duplicate: true })
    expect(await sub(w, 't7', ops)).toMatchObject({ ok: false, code: 'conflict' })
  })
  it('agreeing on a host that is no longer the target refuses the change and writes nothing', async () => {
    let id = HOST
    const w = world({}, () => id)
    await sub(w, 't8', ops, { targetHost: HOST })
    id = 'dsh@deadbeef'
    expect(await w.x.agree('t8', 'test')).toMatchObject({ ok: false, code: 'wrong-host' })
    expect(w.x.get('t8')).toMatchObject({ state: 'refused' })
    expect(w.writes).toEqual([])
  })
})
