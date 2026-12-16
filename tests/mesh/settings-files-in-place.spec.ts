// @vitest-environment node
/**
 * A host watches its settings files: about two seconds after a write it hands the plugin the new configuration, which
 * restarts a plugin that does not take the change itself. The restart dropped the invites and the pairing proposals waiting
 * in memory (#1477: the invite made right after accepting another pairing was refused as unknown).
 */
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { signCard } from '../../src/card.ts'
import { admissionQueryPayload } from '../../src/cli-deposit.ts'
import { selectLanIPv4 } from '../../src/lan-ip.ts'
import { signOriginClaim } from '../../src/origin-claim.ts'
import type { PairInvite } from '../../src/pair-intake.ts'
import { bootNode, MockGuiConnection, mockGuiLogin, postJson, runContext, tmpHome, type MeshNode } from './harness.ts'

const pairing = async (node: MeshNode, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, any> }> => {
  const answer = await fetch(`${node.baseUrl}/__dsh_a2a/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...mockGuiLogin() }, body: JSON.stringify(body) })
  return { status: answer.status, body: await answer.json() as Record<string, any> }
}
const face = async (node: MeshNode, path: string): Promise<Record<string, any>> => await (await fetch(`${node.baseUrl}/__dsh_a2a/${path}`, { headers: mockGuiLogin() })).json() as Record<string, any>
const boot = async (name: string, team: string, extra: Record<string, unknown> = {}): Promise<MeshNode> => {
  const node = await bootNode({ name, session: `settings-${name.toLowerCase()}`, team, sessionNodes: true, peers: [], asPlugin: true, ...extra })
  node.ctx.plugin(MockGuiConnection)
  return node
}

describe('changed settings files reach a running plugin', () => {
  it('an invite and a proposal waiting for the owner are still there after settings that apply at once', async () => {
    const a = await boot('A', 'alpha'); const b = await boot('B', 'beta')
    try {
      const invite = (await pairing(b, { action: 'invite' })).body.invite as PairInvite
      await b.configure({ peers: ['http://another.example:1'] })
      const proposed = await pairing(a, { action: 'propose', invite, targetUrl: b.baseUrl })
      expect(proposed).toMatchObject({ status: 200, body: { ok: true, state: 'proposed' } })
      await b.configure({
        peers: ['http://another.example:1'], originClaimPinnedKeys: true, originClaimUrl: b.baseUrl, originClaimAudiences: ['http://alias.example:1'],
        originClaimByPeer: { 'http://another.example:1': 'http://alias.example:1' }, teamScope: false, seatNames: { 'session-0123456789abcdef': 'Front desk' },
      })
      expect((await face(b, 'pair')).pending).toMatchObject([{ pairId: proposed.body.pairId }])
      expect(await pairing(b, { action: 'accept', pairId: proposed.body.pairId })).toMatchObject({ status: 200, body: { state: 'accepted' } })
    } finally { await a.dispose(); await b.dispose() }
  })

  it('takes the network, scope and seat-name settings as they are in the files, and restarts for any other', async () => {
    const seat = 'session-0123456789abcdef'
    const b = await boot('B', 'beta')
    try {
      const running = async (): Promise<Record<string, unknown>> => {
        const card = await (await fetch(`${b.baseUrl}/.well-known/agent-card.json`)).json() as { name: string }
        const settings = await face(b, 'owner-settings')
        return { name: card.name, audiences: (await face(b, 'state')).host.originClaimAudiences, scope: settings.teamScope, seats: settings.seatNames }
      }
      expect(await running()).toEqual({ name: 'B', audiences: [], scope: true, seats: {} })
      await b.configure({ originClaimAudiences: ['http://alias.example:1'], teamScope: false, seatNames: { [seat]: 'Front desk' } })
      expect(await running()).toEqual({ name: 'B', audiences: ['http://alias.example:1'], scope: false, seats: { [seat]: 'Front desk' } })
      await b.configure({ originClaimAudiences: [], seatNames: {} })
      expect(await running()).toEqual({ name: 'B', audiences: [], scope: false, seats: {} })
      // A name is read when the plugin starts: it comes with a restart, and so does the way back to the first one.
      await b.configure({ agentName: 'Renamed' })
      expect(await running()).toEqual({ name: 'Renamed', audiences: [], scope: false, seats: {} })
      await b.configure({ agentName: 'B' })
      expect(await running()).toEqual({ name: 'B', audiences: [], scope: false, seats: {} })
    } finally { await b.dispose() }
  })

  it('a peer added to the files by hand is kept by the next write from the page', async () => {
    const b = await boot('B', 'beta')
    const add = async (url: string): Promise<unknown> => {
      const answer = await fetch(`${b.baseUrl}/__dsh_a2a/owner-settings`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...mockGuiLogin() }, body: JSON.stringify({ network: { peers: { add: url } } }) })
      return (await answer.json() as { network?: { peers: string[] } }).network?.peers
    }
    try {
      expect(await add('http://one.example:1')).toEqual(['http://one.example:1'])
      await b.configure({ peers: ['http://one.example:1', 'http://by-hand.example:1'] })
      expect(await add('http://two.example:1')).toEqual(['http://one.example:1', 'http://by-hand.example:1', 'http://two.example:1'])
      await b.configure({ peers: ['http://by-hand.example:1'], agentName: 'Renamed' })
      expect(await add('http://three.example:1')).toEqual(['http://by-hand.example:1', 'http://three.example:1'])
    } finally { await b.dispose() }
  })

  it('the first write from the page keeps a scope and seat names changed in the files by hand', async () => {
    const b = await boot('B', 'beta', { teamScope: false })
    try {
      await b.configure({ teamScope: true, seatNames: { 'session-0123456789abcdef': 'Front desk' } })
      await fetch(`${b.baseUrl}/__dsh_a2a/owner-settings`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...mockGuiLogin() }, body: JSON.stringify({ network: { peers: { add: 'http://one.example:1' } } }) })
      const written = readFileSync(join(b.home, 'cordis.patch.yml'), 'utf8')
      expect([written.includes('http://one.example:1'), written.includes('Front desk'), written.includes('teamScope: false')]).toEqual([true, true, false])
    } finally { await b.dispose() }
  })

  it('settings changed in the files while the plugin is off are shown once it is on again, and kept by the next write from the page', async () => {
    const home = tmpHome(), before = await boot('B', 'beta', { home, originClaimPinnedKeys: true, teamScope: true })
    await before.configure({ peers: ['http://one.example:1'] })
    await before.dispose()
    const b = await boot('B', 'beta', { home, originClaimPinnedKeys: false, teamScope: false, peers: ['http://one.example:1', 'http://by-hand.example:1'] })
    try {
      expect((await face(b, 'owner-settings')).network).toMatchObject({ originClaimPinnedKeys: false, peers: ['http://one.example:1', 'http://by-hand.example:1'] })
      await fetch(`${b.baseUrl}/__dsh_a2a/owner-settings`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...mockGuiLogin() }, body: JSON.stringify({ network: { peers: { add: 'http://two.example:1' } } }) })
      const written = readFileSync(join(home, 'cordis.patch.yml'), 'utf8')
      expect(['http://two.example:1', 'http://by-hand.example:1', 'originClaimPinnedKeys: true', 'teamScope: true'].map(text => written.includes(text))).toEqual([true, true, false, false])
    } finally { await b.dispose() }
  })

  it('a team asks before it answers under the scope there is now', async () => {
    const b = await boot('B', 'beta', { teamScope: false })
    const { privateKey: key } = generateKeyPairSync('ed25519'), handle = 'team-box/a1b2c3d4e5f60910'
    const asked = async (): Promise<unknown> => {
      const caller = 'other/0a1b2c3d', ts = Date.now()
      return await (await postJson(b.baseUrl, '/__dsh_a2a/cli-deposit', { action: 'admission', handle, caller, ingress: 'wire', ts, sig: sign(null, Buffer.from(admissionQueryPayload(handle, caller, 'wire', ts)), key).toString('base64') })).json()
    }
    try {
      const card = signCard({ name: 'team-box', session: 'cli-team-box', team: handle, capabilities: { harness: 'script', route: true, async: true }, expiresAt: Date.now() + 60_000 }, key)
      expect(await (await postJson(b.baseUrl, '/__dsh_a2a/cli-deposit', { action: 'publish', card: JSON.stringify(card) })).json()).toMatchObject({ ok: true })
      expect(await asked()).toEqual({ ok: true, admitted: true, rule: 'scope-off' })
      await b.configure({ teamScope: true })
      expect(await asked()).toEqual({ ok: true, admitted: false })
    } finally { await b.dispose() }
  })

  it('requests go out as soon as a wrong address of this host is put right', async () => {
    const b = await boot('B', 'beta', { teamScope: false })
    const a = await boot('A', 'alpha', { teamScope: false, peers: [b.baseUrl] })
    await b.configure({ peers: [a.baseUrl] })
    const ask = async (): Promise<unknown> => await a.ctx.tools.get('a2a_route')!.execute({ team: 'beta', message: 'ping' }, runContext())
    try {
      await a.configure({ originClaimUrl: b.baseUrl })
      await face(a, `net-doctor?peer=${encodeURIComponent(b.baseUrl)}`)
      expect(await ask()).toMatchObject({ ok: false })
      await a.configure({ originClaimUrl: a.baseUrl })
      expect(await ask()).toMatchObject({ ok: true })
    } finally { await a.dispose(); await b.dispose() }
  })

  it('without an address of its own in the settings any more, a host goes by the one it listens at', async () => {
    const b = await boot('B', 'beta', { host: '0.0.0.0', originClaimUrl: 'http://beta.example:1' })
    try {
      expect((await face(b, 'state')).ownerHost).toBe('http://beta.example:1')
      await b.configure({ originClaimUrl: '' })
      expect((await face(b, 'state')).ownerHost).toBe(`http://${selectLanIPv4(networkInterfaces()) || '127.0.0.1'}:${String(b.port)}`)
    } finally { await b.dispose() }
  })

  it('an address a caller dialled is not reported as missing once it is listed', async () => {
    const b = await boot('B', 'beta', { originClaimUnboundWindow: true })
    const a = await boot('A', 'alpha', { peers: [b.baseUrl] })
    await b.configure({ peers: [a.baseUrl] })
    const reported = async (): Promise<unknown> => {
      const { findings, suggestion } = await face(b, 'net-doctor') as { findings: Array<{ code: string }>; suggestion?: { basis: string[] } }
      const asked = (await face(a, `net-doctor?peer=${encodeURIComponent(b.baseUrl)}`)).peerCheck as { status: string }
      return [findings.some(row => row.code === 'audience-miss'), suggestion?.basis ?? [], asked.status]
    }
    try {
      expect(await reported()).toEqual([false, [], 'ok'])
      const claim = signOriginClaim({ url: 'http://alias.example:1/a2a/direct', method: 'POST' }, { caller: 'alpha', callerUrl: a.baseUrl, privateKey: createPrivateKey(readFileSync(join(a.home, 'a2a', 'node-key.pem'), 'utf8')), unbound: true, now: Date.now() })
      await fetch(`${b.baseUrl}/a2a/direct`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...claim }, body: JSON.stringify({ team: 'beta', caller_session: 'alpha/01234567', task_id: 'through-the-alias', message: 'ping', wait: false }) })
      expect(await reported()).toEqual([true, ['audience-miss:http://alias.example:1'], 'degraded'])
      await b.configure({ originClaimAudiences: ['http://alias.example:1/'] })
      expect(await reported()).toEqual([false, [], 'ok'])
    } finally { await a.dispose(); await b.dispose() }
  })
})
