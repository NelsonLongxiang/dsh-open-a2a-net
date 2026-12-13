// @vitest-environment node
/**
 * #838 S2a-4 real two-host E2E mesh test:
 * Two freshly booted plugin hosts with empty `peers` link each other via
 * `invite -> propose -> accept` with zero restarts and zero manual config edits,
 * pass live bilateral `net-doctor?peer=...` (`link-check`), persist `paired-peers.json` (0600),
 * and enforce browser-owner proof, invite single-use, fingerprint pinning, tombstones, and fail-closed corruption handling.
 */
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { PairInvite } from '../../src/pair-intake.ts'
import { OWNER_DELEGATE_HEADER } from '../../src/superagent/host/owner-delegate.ts'
import { bootNode, mockApiLogin, MockGuiConnection, mockGuiLogin, reservePort } from './harness.ts'

const ownerHeaders = (): Record<string, string> => ({ 'Content-Type': 'application/json', ...mockGuiLogin() })

const postPair = async (base: string, body: Record<string, unknown>, headers: Record<string, string> = ownerHeaders()) => {
  const res = await fetch(`${base}/__dsh_a2a/pair`, { method: 'POST', headers, body: JSON.stringify(body) })
  return { status: res.status, headers: res.headers, body: await res.json() as Record<string, unknown> }
}

const getPair = async (base: string, headers: Record<string, string> = mockGuiLogin()) => {
  const res = await fetch(`${base}/__dsh_a2a/pair`, { method: 'GET', headers })
  return { status: res.status, body: await res.json() as Record<string, unknown> }
}

describe('#838 S2a-4 cross-host pairing on two real hosts', () => {
  it('links Host A and Host B with zero restarts, passes bilateral net-doctor link-check, and writes 0600 paired-peers.json', async () => {
    const portA = await reservePort()
    const portB = await reservePort()
    const a = await bootNode({ name: 'HostA', session: 'pair-a', team: 'alpha', port: portA, sessionNodes: true, peers: [] })
    const b = await bootNode({ name: 'HostB', session: 'pair-b', team: 'beta', port: portB, sessionNodes: true, peers: [] })
    a.ctx.plugin(MockGuiConnection)
    b.ctx.plugin(MockGuiConnection)
    try {
      // Non-owner callers are refused on the real host.
      expect((await getPair(a.baseUrl, {})).status).toBe(401)
      expect((await getPair(a.baseUrl, mockApiLogin())).status).toBe(403)
      expect((await postPair(b.baseUrl, { action: 'invite' }, { 'Content-Type': 'application/json', [OWNER_DELEGATE_HEADER]: 'dshod_fake' })).status).toBe(403)

      // 1. Host B's browser owner issues a 15-minute single-use invite.
      const invRes = await postPair(b.baseUrl, { action: 'invite' })
      expect(invRes.status).toBe(200)
      expect(invRes.headers.get('cache-control')).toBe('no-store')
      const invite = invRes.body.invite as PairInvite
      expect(invite.addresses).toContain(b.baseUrl)
      expect(invite.fingerprint).toMatch(/^[0-9a-f]{64}$/)

      // Fingerprint tampering is caught by Host A on first-contact card fetch before touching config.
      const tampered = await postPair(a.baseUrl, { action: 'propose', invite: { ...invite, fingerprint: '0'.repeat(64) }, targetUrl: b.baseUrl })
      expect(tampered).toMatchObject({ status: 409, body: { ok: false, code: 'key-mismatch' } })

      // 2. Host A's browser owner proposes pairing with Host B using the real invite.
      const propRes = await postPair(a.baseUrl, { action: 'propose', invite, targetUrl: b.baseUrl })
      expect(propRes.status).toBe(200)
      expect(propRes.body).toMatchObject({ ok: true, state: 'proposed', takesEffect: 'at once' })
      const pairId = propRes.body.pairId as string

      // Host A hot-reloaded peers immediately; Host B still has peers: [] and NO paired-peers.json until B's owner accepts.
      const docA1 = await (await fetch(`${a.baseUrl}/__dsh_a2a/net-doctor`)).json() as { rows: Array<{ key: string; running: unknown }> }
      const docB1 = await (await fetch(`${b.baseUrl}/__dsh_a2a/net-doctor`)).json() as { rows: Array<{ key: string; running: unknown }> }
      expect(docA1.rows.find(r => r.key === 'peers')?.running).toEqual([b.baseUrl])
      expect(docB1.rows.find(r => r.key === 'peers')?.running).toEqual([])
      expect(existsSync(join(b.home, 'a2a', 'paired-peers.json'))).toBe(false)

      // Replaying the spent invite on Host B's wire intake returns opaque 404.
      const replayRes = await fetch(`${b.baseUrl}/a2a/pair/propose`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ invite: { nonce: invite.nonce, fingerprint: invite.fingerprint }, fromUrl: a.baseUrl, blueprint: {} }),
      })
      expect(replayRes.status).toBe(404)
      expect(await replayRes.json()).toEqual({ ok: false, error: 'not found' })

      // 3. Host B's browser owner sees the pending proposal and accepts it locally.
      const listB = await getPair(b.baseUrl)
      expect(listB.status).toBe(200)
      expect(listB.body.pending).toEqual([
        expect.objectContaining({
          pairId,
          fromUrl: a.baseUrl,
          peer: expect.objectContaining({ team: 'alpha' }),
          ops: [{ op: 'network.peer.add', params: { url: a.baseUrl } }],
        }),
      ])
      const accRes = await postPair(b.baseUrl, { action: 'accept', pairId })
      expect(accRes.status).toBe(200)
      expect(accRes.body).toMatchObject({ ok: true, pairId, state: 'accepted', takesEffect: 'at once' })

      // 4. Zero restart: bilateral net-doctor?peer=... (double-sided link-check) succeeds in BOTH directions!
      const checkAB = await (await fetch(`${a.baseUrl}/__dsh_a2a/net-doctor?peer=${encodeURIComponent(b.baseUrl)}`)).json() as {
        peerCheck?: { status?: string; answer?: { ok?: boolean; you?: { caller: string; callerUrl: string; inPeers: boolean } } }
      }
      const checkBA = await (await fetch(`${b.baseUrl}/__dsh_a2a/net-doctor?peer=${encodeURIComponent(a.baseUrl)}`)).json() as {
        peerCheck?: { status?: string; answer?: { ok?: boolean; you?: { caller: string; callerUrl: string; inPeers: boolean } } }
      }
      expect(checkAB.peerCheck).toMatchObject({ status: 'ok', answer: { ok: true, you: { caller: 'alpha', callerUrl: a.baseUrl, inPeers: true } } })
      expect(checkBA.peerCheck).toMatchObject({ status: 'ok', answer: { ok: true, you: { caller: 'beta', callerUrl: b.baseUrl, inPeers: true } } })

      // 5. Both hosts persisted paired-peers.json with mode 0600 (on POSIX) and matching pairId.
      const pathA = join(a.home, 'a2a', 'paired-peers.json')
      const pathB = join(b.home, 'a2a', 'paired-peers.json')
      expect(existsSync(pathA)).toBe(true)
      expect(existsSync(pathB)).toBe(true)
      if (process.platform !== 'win32') {
        expect(statSync(pathA).mode & 0o777).toBe(0o600)
        expect(statSync(pathB).mode & 0o777).toBe(0o600)
      }
      const bookA = JSON.parse(readFileSync(pathA, 'utf8')) as { version: number; peers: Array<{ id: string; baseUrl: string; revokedAt: string | null }> }
      const bookB = JSON.parse(readFileSync(pathB, 'utf8')) as { version: number; peers: Array<{ id: string; baseUrl: string; revokedAt: string | null }> }
      expect(bookA).toMatchObject({ version: 1, peers: [expect.objectContaining({ id: pairId, baseUrl: b.baseUrl, revokedAt: null })] })
      expect(bookB).toMatchObject({ version: 1, peers: [expect.objectContaining({ id: pairId, baseUrl: a.baseUrl, revokedAt: null })] })

      // 6. Revoke leaves a tombstone that unpair refuses; corrupt file surfaces unreadable and fails closed.
      const revA = await postPair(a.baseUrl, { action: 'revoke', id: pairId })
      expect(revA.status).toBe(200)
      expect((revA.body.peer as { revokedAt: string | null }).revokedAt).not.toBeNull()
      expect((await postPair(a.baseUrl, { action: 'unpair', id: pairId }))).toMatchObject({ status: 409, body: { ok: false, code: 'revoked' } })

      writeFileSync(pathB, '{not-json', { mode: 0o600 })
      const badB = await getPair(b.baseUrl)
      expect(badB.body.paired).toEqual({ ok: false, code: 'unreadable' })
      expect((await postPair(b.baseUrl, { action: 'revoke', id: pairId }))).toMatchObject({ status: 503, body: { ok: false, code: 'unreadable' } })
      expect(readFileSync(pathB, 'utf8')).toBe('{not-json')
    } finally {
      await a.dispose()
      await b.dispose()
    }
  })

  it('reject on Host B dismisses the pending proposal with zero config or paired-peers writes', async () => {
    const portA = await reservePort()
    const portB = await reservePort()
    const a = await bootNode({ name: 'HostA2', session: 'pair-a2', team: 'alpha', port: portA, sessionNodes: true, peers: [] })
    const b = await bootNode({ name: 'HostB2', session: 'pair-b2', team: 'beta', port: portB, sessionNodes: true, peers: [] })
    a.ctx.plugin(MockGuiConnection)
    b.ctx.plugin(MockGuiConnection)
    try {
      const invite = (await postPair(b.baseUrl, { action: 'invite' })).body.invite as PairInvite
      const prop = await postPair(a.baseUrl, { action: 'propose', invite, targetUrl: b.baseUrl })
      expect(prop.status).toBe(200)
      const pairId = prop.body.pairId as string

      const rej = await postPair(b.baseUrl, { action: 'reject', pairId })
      expect(rej).toMatchObject({ status: 200, body: { ok: true, pairId, state: 'rejected' } })
      expect((await getPair(b.baseUrl)).body.pending).toEqual([])
      const docB = await (await fetch(`${b.baseUrl}/__dsh_a2a/net-doctor`)).json() as { rows: Array<{ key: string; running: unknown }> }
      expect(docB.rows.find(r => r.key === 'peers')?.running).toEqual([])
      expect(existsSync(join(b.home, 'a2a', 'paired-peers.json'))).toBe(false)
    } finally {
      await a.dispose()
      await b.dispose()
    }
  })

  it('refuses out-of-scope custom ops targeting an existing third-party peer or audience on real hosts', async () => {
    const portA = await reservePort()
    const portB = await reservePort()
    const thirdPeer = 'http://third.example:9'
    const thirdAud = 'http://third-aud.example:9'
    const aGlobalAud = 'http://alpha-global-aud.example:9'
    const a = await bootNode({ name: 'HostA3', session: 'pair-a3', team: 'alpha', port: portA, sessionNodes: true, peers: [], originClaimAudiences: [aGlobalAud] })
    const b = await bootNode({ name: 'HostB3', session: 'pair-b3', team: 'beta', port: portB, sessionNodes: true, peers: [thirdPeer], originClaimAudiences: [thirdAud] })
    a.ctx.plugin(MockGuiConnection)
    b.ctx.plugin(MockGuiConnection)
    try {
      const invite = (await postPair(b.baseUrl, { action: 'invite' })).body.invite as PairInvite
      expect(invite.addresses).toEqual([b.baseUrl])
      // Attempt to pass an unconfirmed ownAddress or global originClaimAudiences entry -> refused with 400 address / ops-scope.
      const spoofedOwn = await postPair(a.baseUrl, {
        action: 'propose', invite, targetUrl: b.baseUrl, ownAddress: 'http://spoofed-own.example:9',
      })
      expect(spoofedOwn).toMatchObject({ status: 400, body: { ok: false, code: 'address' } })
      const globalOwn = await postPair(a.baseUrl, {
        action: 'propose', invite, targetUrl: b.baseUrl, ownAddress: aGlobalAud,
      })
      expect(globalOwn).toMatchObject({ status: 400, body: { ok: false, code: 'address' } })
      const globalOwnOp = await postPair(a.baseUrl, {
        action: 'propose', invite, targetUrl: b.baseUrl,
        ops: {
          own: [
            { op: 'network.peer.add', params: { url: b.baseUrl } },
            { op: 'network.originClaimByPeer.set', params: { peer: b.baseUrl, url: aGlobalAud } },
          ],
          peer: [{ op: 'network.peer.add', params: { url: a.baseUrl } }],
        },
      })
      expect(globalOwnOp).toMatchObject({ status: 400, body: { ok: false, code: 'ops-scope' } })
      // Attempt to remove Host B's existing third-party peer or audience via custom ops.peer -> refused with ops-scope.
      const rmPeer = await postPair(a.baseUrl, {
        action: 'propose', invite, targetUrl: b.baseUrl,
        ops: { own: [{ op: 'network.peer.add', params: { url: b.baseUrl } }], peer: [{ op: 'network.peer.remove', params: { url: thirdPeer } }] },
      })
      expect(rmPeer).toMatchObject({ status: 400, body: { ok: false, code: 'ops-scope' } })
      const rmAud = await postPair(a.baseUrl, {
        action: 'propose', invite, targetUrl: b.baseUrl,
        ops: { own: [{ op: 'network.peer.add', params: { url: b.baseUrl } }], peer: [{ op: 'network.audience.remove', params: { url: thirdAud } }] },
      })
      expect(rmAud).toMatchObject({ status: 400, body: { ok: false, code: 'ops-scope' } })
      const docB = await (await fetch(`${b.baseUrl}/__dsh_a2a/net-doctor`)).json() as { rows: Array<{ key: string; running: unknown }> }
      expect(docB.rows.find(r => r.key === 'peers')?.running).toEqual([thirdPeer])
      expect(docB.rows.find(r => r.key === 'originClaimAudiences')?.running).toEqual([thirdAud])
      expect((await getPair(b.baseUrl)).body.pending).toEqual([])
    } finally {
      await a.dispose()
      await b.dispose()
    }
  })

  it('#838 S2b: receiver auto-admission is off by default and when enabled admits ONLY the paired blueprint named host member', async () => {
    const portA = await reservePort()
    const portBOff = await reservePort()
    const portBOn = await reservePort()
    const a = await bootNode({ name: 'HostA4', session: 'pair-a4', team: 'alpha', port: portA, sessionNodes: true, peers: [] })
    const bOff = await bootNode({ name: 'HostB4Off', session: 'pair-b4-off', team: 'beta', port: portBOff, sessionNodes: true, peers: [] })
    const bOn = await bootNode({ name: 'HostB4On', session: 'pair-b4-on', team: 'beta', port: portBOn, sessionNodes: true, peers: [], pairReceiverAutoAdmit: true } as never)
    a.ctx.plugin(MockGuiConnection)
    bOff.ctx.plugin(MockGuiConnection)
    bOn.ctx.plugin(MockGuiConnection)
    try {
      const stateA = await getPair(a.baseUrl)
      const fpA = (stateA.body.own as { fp8: string }).fp8
      const memberA = `alpha/a0000001@${fpA}`

      // Create existing canvases on both receiving hosts.
      expect((await fetch(`${bOff.baseUrl}/__dsh_a2a/canvas`, { method: 'POST', headers: ownerHeaders(), body: JSON.stringify({ action: 'create', name: 'shared' }) })).status).toBe(200)
      expect((await fetch(`${bOn.baseUrl}/__dsh_a2a/canvas`, { method: 'POST', headers: ownerHeaders(), body: JSON.stringify({ action: 'create', name: 'shared' }) })).status).toBe(200)

      // 1. Default OFF host reports autoAdmit: false and refuses accept with admit.
      expect((await getPair(bOff.baseUrl)).body.autoAdmit).toBe(false)
      const invOff = (await postPair(bOff.baseUrl, { action: 'invite' })).body.invite as PairInvite
      const propOff = await postPair(a.baseUrl, { action: 'propose', invite: invOff, targetUrl: bOff.baseUrl })
      expect(propOff.status).toBe(200)
      const deniedOff = await postPair(bOff.baseUrl, { action: 'accept', pairId: propOff.body.pairId, admit: { canvas: 'shared', member: memberA } })
      expect(deniedOff).toMatchObject({ status: 403, body: { ok: false, code: 'auto-admit-disabled' } })

      // 2. Opt-in ON host reports autoAdmit: true, refuses third-party member & extra fields, and admits ONLY Host A's member.
      expect((await getPair(bOn.baseUrl)).body.autoAdmit).toBe(true)
      const invOn = (await postPair(bOn.baseUrl, { action: 'invite' })).body.invite as PairInvite
      const propOn = await postPair(a.baseUrl, { action: 'propose', invite: invOn, targetUrl: bOn.baseUrl })
      expect(propOn.status).toBe(200)
      const pairId = propOn.body.pairId as string

      expect(await postPair(bOn.baseUrl, {
        action: 'accept', pairId, admit: { canvas: 'shared', member: 'alpha/a0000001@deadbeef' },
      })).toMatchObject({ status: 400, body: { ok: false, code: 'admit-scope' } })
      expect(await postPair(bOn.baseUrl, {
        action: 'accept', pairId, admit: { canvas: 'shared', member: memberA, home: 'http://spoof.example:9' },
      })).toMatchObject({ status: 400, body: { ok: false, code: 'admit' } })

      const accepted = await postPair(bOn.baseUrl, {
        action: 'accept', pairId, admit: { canvas: 'shared', member: memberA },
      })
      expect(accepted).toMatchObject({
        status: 200,
        body: {
          ok: true,
          pairId,
          state: 'accepted',
          admitted: { canvas: 'shared', member: memberA, ownerFingerprint: fpA, observedHome: a.baseUrl },
        },
      })
      const canvasBook = JSON.parse(readFileSync(join(bOn.home, 'a2a', 'canvas.json'), 'utf8')) as {
        teams: Array<{ name: string; members: string[] }>
        memberOwners: Record<string, string>
      }
      expect(canvasBook.teams.find(t => t.name === 'shared')?.members).toEqual([memberA])
      expect(typeof canvasBook.memberOwners[memberA]).toBe('string')
      expect(canvasBook.memberOwners[memberA]!.length).toBeGreaterThan(20)
    } finally {
      await a.dispose()
      await bOff.dispose()
      await bOn.dispose()
    }
  })
})
