// @vitest-environment node
/**
 * #838 S2a-4 real two-host E2E mesh test:
 * Two freshly booted plugin hosts with empty `peers` link each other via
 * `invite -> propose -> accept` with zero restarts and zero manual config edits,
 * pass live bilateral `net-doctor?peer=...` (`link-check`), persist `paired-peers.json` (0600),
 * and enforce browser-owner proof, invite single-use, fingerprint pinning, tombstones, and fail-closed corruption handling.
 */
import { createPrivateKey, generateKeyPairSync } from 'node:crypto'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { signCard } from '../../src/card.ts'
import { signOriginClaim } from '../../src/origin-claim.ts'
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
        pairGrants?: Record<string, Record<string, string>>
      }
      expect(canvasBook.teams.find(t => t.name === 'shared')?.members).toEqual([memberA])
      expect(typeof canvasBook.memberOwners[memberA]).toBe('string')
      expect(canvasBook.memberOwners[memberA]!.length).toBeGreaterThan(20)
      expect(canvasBook.pairGrants?.shared?.[memberA]).toBe(pairId)
    } finally {
      await a.dispose()
      await bOff.dispose()
      await bOn.dispose()
    }
  })

  it('#838 S2b: revoking or unpairing immediately refuses pair-granted inbound canvas admission', async () => {
    const portA = await reservePort()
    const portB = await reservePort()
    const sessionA = 'session-a000000111112222'
    const sessionB = 'session-b000000111112222'
    const a = await bootNode({ name: 'HostA5', session: 'pair-a5', team: 'alpha', agentId: sessionA, port: portA, sessionNodes: true, peers: [], teamScope: true })
    const b = await bootNode({ name: 'HostB5', session: 'pair-b5', team: 'beta', agentId: sessionB, port: portB, sessionNodes: true, peers: [], teamScope: true, pairReceiverAutoAdmit: true } as never)
    a.ctx.plugin(MockGuiConnection)
    b.ctx.plugin(MockGuiConnection)
    try {
      expect((await fetch(`${a.baseUrl}/__dsh_a2a/join`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: sessionA }) })).status).toBe(200)
      expect((await fetch(`${b.baseUrl}/__dsh_a2a/join`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: sessionB }) })).status).toBe(200)

      const postCanvas = async (body: Record<string, unknown>) =>
        await (await fetch(`${b.baseUrl}/__dsh_a2a/canvas`, { method: 'POST', headers: ownerHeaders(), body: JSON.stringify(body) })).json() as Record<string, unknown>
      expect((await postCanvas({ action: 'create', name: 'shared' })).ok).toBe(true)
      expect((await postCanvas({ action: 'add-member', name: 'shared', id: sessionB })).ok).toBe(true)

      const fpA = ((await getPair(a.baseUrl)).body.own as { fp8: string }).fp8
      const memberA = `alpha/a0000001@${fpA}`
      const keyA = createPrivateKey(readFileSync(join(a.home, 'a2a', 'node-key.pem'), 'utf8'))
      const deliver = async (canvas: string, taskId: string) => {
        const target = `${b.baseUrl}/a2a/direct`
        const body = JSON.stringify({ team: `beta/canvas/${canvas}`, caller_session: 'alpha/a0000001', task_id: taskId, message: `probe ${taskId}`, wait: false })
        const res = await fetch(target, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...signOriginClaim({ url: target, method: 'POST', body }, { caller: 'alpha', callerUrl: a.baseUrl, privateKey: keyA, unbound: false, now: Date.now() }),
          },
          body,
        })
        return await res.json() as Record<string, unknown>
      }

      // 1. Pair A <-> B with auto-admission onto `shared` -> admitted before revoke.
      const inv1 = (await postPair(b.baseUrl, { action: 'invite' })).body.invite as PairInvite
      const prop1 = await postPair(a.baseUrl, { action: 'propose', invite: inv1, targetUrl: b.baseUrl })
      expect(prop1.status).toBe(200)
      const pairId1 = prop1.body.pairId as string
      const acc1 = await postPair(b.baseUrl, { action: 'accept', pairId: pairId1, admit: { canvas: 'shared', member: memberA } })
      expect(acc1).toMatchObject({ status: 200, body: { ok: true, admitted: { canvas: 'shared', member: memberA, grantedByPair: true } } })

      const beforeRevoke = await deliver('shared', 'direct-s2b-before-revoke')
      expect(beforeRevoke.routed, JSON.stringify(beforeRevoke)).toBe(true)
      expect(b.steered).toHaveLength(1)

      // 2. REVOKE -> pair-granted canvas admission is IMMEDIATELY refused!
      const rev1 = await postPair(b.baseUrl, { action: 'revoke', id: pairId1 })
      expect(rev1).toMatchObject({ status: 200, body: { ok: true, revokedAdmissions: [{ canvas: 'shared', member: memberA }] } })

      const afterRevokeDenied = await deliver('shared', 'direct-s2b-after-revoke-denied')
      expect(afterRevokeDenied.routed).not.toBe(true)
      expect(afterRevokeDenied.task_status).toBe('TASK_STATE_FAILED')
      expect(String(afterRevokeDenied.error ?? '')).toContain('no operator-established link')
      expect(b.steered).toHaveLength(1)

      const canvasAfterRevoke = JSON.parse(readFileSync(join(b.home, 'a2a', 'canvas.json'), 'utf8')) as {
        teams: Array<{ name: string; members: string[] }>
        memberOwners?: Record<string, string>
        pairGrants?: Record<string, Record<string, string>>
      }
      expect(canvasAfterRevoke.teams.find(t => t.name === 'shared')?.members).toEqual([sessionB])
      expect(canvasAfterRevoke.memberOwners?.[memberA]).toBeUndefined()
      expect(canvasAfterRevoke.pairGrants).toBeUndefined()

      // 3. Re-pair onto `shared` -> admitted, then UNPAIR -> IMMEDIATELY refused!
      expect((await postPair(a.baseUrl, { action: 'unpair', id: pairId1 })).status).toBe(200)
      const inv2 = (await postPair(b.baseUrl, { action: 'invite' })).body.invite as PairInvite
      const prop2 = await postPair(a.baseUrl, {
        action: 'propose', invite: inv2, targetUrl: b.baseUrl,
        ops: { own: [{ op: 'network.originClaimByPeer.set', params: { peer: b.baseUrl, url: a.baseUrl } }], peer: [{ op: 'network.originClaimByPeer.set', params: { peer: a.baseUrl, url: b.baseUrl } }] },
      })
      expect(prop2.status).toBe(200)
      const pairId2 = prop2.body.pairId as string
      expect((await postPair(b.baseUrl, { action: 'accept', pairId: pairId2, replaceRevoked: true, admit: { canvas: 'shared', member: memberA } })).status).toBe(200)
      expect((await deliver('shared', 'direct-s2b-before-unpair')).routed).toBe(true)
      expect(b.steered).toHaveLength(2)

      const unp2 = await postPair(b.baseUrl, { action: 'unpair', id: pairId2 })
      expect(unp2).toMatchObject({ status: 200, body: { ok: true, revokedAdmissions: [{ canvas: 'shared', member: memberA }] } })
      const afterUnpairDenied = await deliver('shared', 'direct-s2b-after-unpair-denied')
      expect(afterUnpairDenied.routed).not.toBe(true)
      expect(afterUnpairDenied.task_status).toBe('TASK_STATE_FAILED')
      expect(String(afterUnpairDenied.error ?? '')).toContain('no operator-established link')
      expect(b.steered).toHaveLength(2)
    } finally {
      await a.dispose()
      await b.dispose()
    }
  })

  it('#838 S2b: revoking or unpairing preserves independent authorization for the same member (separate canvas, pre-existing, and promoted)', async () => {
    const portA = await reservePort()
    const portB = await reservePort()
    const sessionA = 'session-a000000111112222'
    const sessionB = 'session-b000000111112222'
    const a = await bootNode({ name: 'HostA6', session: 'pair-a6', team: 'alpha', agentId: sessionA, port: portA, sessionNodes: true, peers: [], teamScope: true })
    const b = await bootNode({ name: 'HostB6', session: 'pair-b6', team: 'beta', agentId: sessionB, port: portB, sessionNodes: true, peers: [], teamScope: true, pairReceiverAutoAdmit: true } as never)
    a.ctx.plugin(MockGuiConnection)
    b.ctx.plugin(MockGuiConnection)
    try {
      expect((await fetch(`${a.baseUrl}/__dsh_a2a/join`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: sessionA }) })).status).toBe(200)
      expect((await fetch(`${b.baseUrl}/__dsh_a2a/join`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: sessionB }) })).status).toBe(200)

      const postCanvas = async (body: Record<string, unknown>) =>
        await (await fetch(`${b.baseUrl}/__dsh_a2a/canvas`, { method: 'POST', headers: ownerHeaders(), body: JSON.stringify(body) })).json() as Record<string, unknown>
      for (const name of ['shared', 'manual', 'preexisting', 'promoted']) {
        expect((await postCanvas({ action: 'create', name })).ok).toBe(true)
        expect((await postCanvas({ action: 'add-member', name, id: sessionB })).ok).toBe(true)
      }

      const fpA = ((await getPair(a.baseUrl)).body.own as { fp8: string }).fp8
      const memberA = `alpha/a0000001@${fpA}`
      const keyA = createPrivateKey(readFileSync(join(a.home, 'a2a', 'node-key.pem'), 'utf8'))
      const deliver = async (canvas: string, taskId: string) => {
        const target = `${b.baseUrl}/a2a/direct`
        const body = JSON.stringify({ team: `beta/canvas/${canvas}`, caller_session: 'alpha/a0000001', task_id: taskId, message: `probe ${taskId}`, wait: false })
        const res = await fetch(target, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...signOriginClaim({ url: target, method: 'POST', body }, { caller: 'alpha', callerUrl: a.baseUrl, privateKey: keyA, unbound: false, now: Date.now() }),
          },
          body,
        })
        return await res.json() as Record<string, unknown>
      }
      const taskAuthBasis = async (taskId: string) => {
        const st = await (await fetch(`${b.baseUrl}/__dsh_a2a/state`)).json() as { tasks: Array<{ taskId: string; auth?: { basis?: string[] } }> }
        return st.tasks.find(t => t.taskId === taskId)?.auth?.basis
      }

      // 1. Pair A <-> B with auto-admission onto `shared`, and independently authorize the SAME member on `manual`.
      const inv1 = (await postPair(b.baseUrl, { action: 'invite' })).body.invite as PairInvite
      const prop1 = await postPair(a.baseUrl, { action: 'propose', invite: inv1, targetUrl: b.baseUrl })
      expect(prop1.status).toBe(200)
      const pairId1 = prop1.body.pairId as string
      expect((await postPair(b.baseUrl, { action: 'accept', pairId: pairId1, admit: { canvas: 'shared', member: memberA } })).status).toBe(200)
      expect((await postCanvas({ action: 'add-member', name: 'manual', id: 'alpha/a0000001', peer: a.baseUrl })).ok).toBe(true)

      // Revoke pairId1 -> `shared` is removed from canvas and from admission basis, while independent `manual` still admits!
      const rev1 = await postPair(b.baseUrl, { action: 'revoke', id: pairId1 })
      expect(rev1).toMatchObject({ status: 200, body: { ok: true, revokedAdmissions: [{ canvas: 'shared', member: memberA }] } })

      const okManual = await deliver('manual', 'direct-s2b-indep-manual')
      expect(okManual.routed, JSON.stringify(okManual)).toBe(true)
      expect(await taskAuthBasis('direct-s2b-indep-manual')).toEqual(['beta/canvas/manual'])
      expect(b.steered).toHaveLength(1)

      // 2. Pre-existing independent authorization on `preexisting` BEFORE accept -> grantedByPair: false, survives revoke!
      expect((await postPair(a.baseUrl, { action: 'unpair', id: pairId1 })).status).toBe(200)
      expect((await postCanvas({ action: 'remove-member', name: 'manual', id: memberA })).ok).toBe(true)
      expect((await postCanvas({ action: 'add-member', name: 'preexisting', id: 'alpha/a0000001', peer: a.baseUrl })).ok).toBe(true)
      const inv2 = (await postPair(b.baseUrl, { action: 'invite' })).body.invite as PairInvite
      const prop2 = await postPair(a.baseUrl, {
        action: 'propose', invite: inv2, targetUrl: b.baseUrl,
        ops: { own: [{ op: 'network.originClaimByPeer.set', params: { peer: b.baseUrl, url: a.baseUrl } }], peer: [{ op: 'network.originClaimByPeer.set', params: { peer: a.baseUrl, url: b.baseUrl } }] },
      })
      expect(prop2.status).toBe(200)
      const pairId2 = prop2.body.pairId as string
      const acc2 = await postPair(b.baseUrl, { action: 'accept', pairId: pairId2, replaceRevoked: true, admit: { canvas: 'preexisting', member: memberA } })
      expect(acc2).toMatchObject({ status: 200, body: { ok: true, admitted: { canvas: 'preexisting', member: memberA, grantedByPair: false } } })
      const rev2 = await postPair(b.baseUrl, { action: 'revoke', id: pairId2 })
      expect(rev2.status).toBe(200)
      expect(rev2.body.revokedAdmissions).toBeUndefined()

      const okPreexisting = await deliver('preexisting', 'direct-s2b-indep-preexisting')
      expect(okPreexisting.routed, JSON.stringify(okPreexisting)).toBe(true)
      expect(await taskAuthBasis('direct-s2b-indep-preexisting')).toEqual(['beta/canvas/preexisting'])
      expect(b.steered).toHaveLength(2)

      // 3. Pair-granted on `promoted`, then independently re-added by owner -> promoted to independent, survives unpair!
      expect((await postPair(a.baseUrl, { action: 'unpair', id: pairId2 })).status).toBe(200)
      expect((await postCanvas({ action: 'remove-member', name: 'preexisting', id: memberA })).ok).toBe(true)
      const inv3 = (await postPair(b.baseUrl, { action: 'invite' })).body.invite as PairInvite
      const prop3 = await postPair(a.baseUrl, {
        action: 'propose', invite: inv3, targetUrl: b.baseUrl,
        ops: { own: [{ op: 'network.originClaimByPeer.set', params: { peer: b.baseUrl, url: '' } }], peer: [{ op: 'network.originClaimByPeer.set', params: { peer: a.baseUrl, url: '' } }] },
      })
      expect(prop3.status).toBe(200)
      const pairId3 = prop3.body.pairId as string
      expect((await postPair(b.baseUrl, { action: 'accept', pairId: pairId3, replaceRevoked: true, admit: { canvas: 'promoted', member: memberA } })).status).toBe(200)
      expect((await postCanvas({ action: 'add-member', name: 'promoted', id: 'alpha/a0000001', peer: a.baseUrl })).ok).toBe(true)
      const unp3 = await postPair(b.baseUrl, { action: 'unpair', id: pairId3 })
      expect(unp3.status).toBe(200)
      expect(unp3.body.revokedAdmissions).toBeUndefined()

      const okPromoted = await deliver('promoted', 'direct-s2b-indep-promoted')
      expect(okPromoted.routed, JSON.stringify(okPromoted)).toBe(true)
      expect(await taskAuthBasis('direct-s2b-indep-promoted')).toEqual(['beta/canvas/promoted'])
      expect(b.steered).toHaveLength(3)
    } finally {
      await a.dispose()
      await b.dispose()
    }
  })

  it('#838 S2c: real two-host superagent CLI requester auto-admission is default-off, verifies paired host CLI deposit, pins observedHome, and revokes immediately on revoke/unpair while preserving independent authorization', async () => {
    const portA = await reservePort()
    const portB = await reservePort()
    const portC = await reservePort()
    const sessionA = 'session-a000000111112222'
    const sessionB = 'session-b000000111112222'
    const a = await bootNode({ name: 'HostA7', session: 'pair-a7', team: 'alpha', agentId: sessionA, port: portA, sessionNodes: true, peers: [], teamScope: true })
    const b = await bootNode({ name: 'HostB7', session: 'pair-b7', team: 'beta', agentId: sessionB, port: portB, sessionNodes: true, peers: [], teamScope: true, superagent: true, pairReceiverAutoAdmit: true } as never)
    const c = await bootNode({ name: 'HostC7', session: 'pair-c7', team: 'gamma', agentId: 'session-c000000111112222', port: portC, sessionNodes: true, peers: [], teamScope: true })
    a.ctx.plugin(MockGuiConnection)
    b.ctx.plugin(MockGuiConnection)
    c.ctx.plugin(MockGuiConnection)
    try {
      expect((await fetch(`${b.baseUrl}/__dsh_a2a/join`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: sessionB }) })).status).toBe(200)
      const postCanvas = async (body: Record<string, unknown>) =>
        await (await fetch(`${b.baseUrl}/__dsh_a2a/canvas`, { method: 'POST', headers: ownerHeaders(), body: JSON.stringify(body) })).json() as Record<string, unknown>
      expect((await postCanvas({ action: 'create', name: 'plain' })).ok).toBe(true)
      expect((await postCanvas({ action: 'create', name: 'sa-team' })).ok).toBe(true)
      expect((await postCanvas({ action: 'add-member', name: 'sa-team', id: sessionB })).ok).toBe(true)
      expect((await fetch(`${b.baseUrl}/__dsh_a2a/superagent`, {
        method: 'POST', headers: ownerHeaders(),
        body: JSON.stringify({ action: 'settings', settings: { canvas: 'sa-team', router: sessionB } }),
      })).status).toBe(200)

      // Publish a REAL signed CLI identity on Host A and a DIFFERENT CLI identity on third-party Host C.
      const cliHandleA = 'cli-alpha/0123456789abcdef'
      const cliHandleC = 'cli-gamma/fedcba9876543210'
      const cliKeyA = generateKeyPairSync('ed25519').privateKey
      const cliKeyC = generateKeyPairSync('ed25519').privateKey
      const cliCardA = signCard({ name: 'cli-alpha', session: 'cli-alpha', team: cliHandleA, capabilities: {}, expiresAt: Date.now() + 3_600_000 }, cliKeyA)
      const cliCardC = signCard({ name: 'cli-gamma', session: 'cli-gamma', team: cliHandleC, capabilities: {}, expiresAt: Date.now() + 3_600_000 }, cliKeyC)
      expect((await (await fetch(`${a.baseUrl}/__dsh_a2a/cli-deposit`, { method: 'POST', headers: ownerHeaders(), body: JSON.stringify({ action: 'publish', card: JSON.stringify(cliCardA) }) })).json()).ok).toBe(true)
      expect((await (await fetch(`${c.baseUrl}/__dsh_a2a/cli-deposit`, { method: 'POST', headers: ownerHeaders(), body: JSON.stringify({ action: 'publish', card: JSON.stringify(cliCardC) }) })).json()).ok).toBe(true)

      const keyA = createPrivateKey(readFileSync(join(a.home, 'a2a', 'node-key.pem'), 'utf8'))
      const deliverAsCli = async (canvas: string, taskId: string) => {
        const target = `${b.baseUrl}/a2a/direct`
        const body = JSON.stringify({ team: `beta/canvas/${canvas}`, caller_session: cliHandleA, task_id: taskId, message: `cli probe ${taskId}`, wait: false })
        const res = await fetch(target, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...signOriginClaim({ url: target, method: 'POST', body }, { caller: 'alpha', callerUrl: a.baseUrl, privateKey: keyA, unbound: false, now: Date.now() }),
          },
          body,
        })
        return await res.json() as Record<string, unknown>
      }

      // 1. Pair A <-> B; refuse plain non-superagent canvas and refuse third-party Host C's CLI before admitting Host A's CLI.
      const inv1 = (await postPair(b.baseUrl, { action: 'invite' })).body.invite as PairInvite
      const prop1 = await postPair(a.baseUrl, { action: 'propose', invite: inv1, targetUrl: b.baseUrl })
      expect(prop1.status).toBe(200)
      const pairId1 = prop1.body.pairId as string

      expect(await postPair(b.baseUrl, { action: 'accept', pairId: pairId1, admit: { canvas: 'plain', requester: cliHandleA } }))
        .toMatchObject({ status: 409, body: { ok: false, code: 'admit-target' } })
      expect(await postPair(b.baseUrl, { action: 'accept', pairId: pairId1, admit: { canvas: 'sa-team', requester: cliHandleC } }))
        .toMatchObject({ status: 400, body: { ok: false, code: 'admit-scope' } })

      const acc1 = await postPair(b.baseUrl, { action: 'accept', pairId: pairId1, admit: { canvas: 'sa-team', requester: cliHandleA } })
      expect(acc1).toMatchObject({
        status: 200,
        body: { ok: true, pairId: pairId1, state: 'accepted', admitted: { canvas: 'sa-team', requester: cliHandleA, observedHome: a.baseUrl, grantedByPair: true } },
      })

      const bookAfterAccept = JSON.parse(readFileSync(join(b.home, 'a2a', 'canvas.json'), 'utf8')) as {
        requesters?: Record<string, string[]>
        cliHome?: Record<string, string>
        requesterPairGrants?: Record<string, Record<string, string>>
      }
      expect(bookAfterAccept.requesters?.['sa-team']).toEqual([cliHandleA])
      expect(bookAfterAccept.cliHome?.[cliHandleA]).toBe(a.baseUrl)
      expect(bookAfterAccept.requesterPairGrants?.['sa-team']?.[cliHandleA]).toBe(pairId1)

      // 2. Signed cross-host delivery as Host A's CLI requester is ADMITTED before revoke.
      const beforeRevoke = await deliverAsCli('sa-team', 'direct-s2c-before-revoke')
      expect(beforeRevoke.routed, JSON.stringify(beforeRevoke)).toBe(true)

      // 3. REVOKE pairId1 -> pair-granted CLI requester link & cliHome are IMMEDIATELY removed, and inbound delivery is IMMEDIATELY REFUSED!
      const rev1 = await postPair(b.baseUrl, { action: 'revoke', id: pairId1 })
      expect(rev1).toMatchObject({ status: 200, body: { ok: true, revokedAdmissions: [{ canvas: 'sa-team', requester: cliHandleA }] } })

      const afterRevokeDenied = await deliverAsCli('sa-team', 'direct-s2c-after-revoke-denied')
      expect(afterRevokeDenied.routed).not.toBe(true)
      expect(afterRevokeDenied.task_status).toBe('TASK_STATE_FAILED')
      expect(String(afterRevokeDenied.error ?? '')).toContain('no operator-established canvas link')

      const bookAfterRevoke = JSON.parse(readFileSync(join(b.home, 'a2a', 'canvas.json'), 'utf8')) as {
        requesters?: Record<string, string[]>
        cliHome?: Record<string, string>
        requesterPairGrants?: Record<string, Record<string, string>>
      }
      expect(bookAfterRevoke.requesters?.['sa-team']).toBeUndefined()
      expect(bookAfterRevoke.cliHome?.[cliHandleA]).toBeUndefined()
      expect(bookAfterRevoke.requesterPairGrants).toBeUndefined()

      // 4. Independent authorization preservation: re-pair onto `sa-team`, independently add the SAME CLI onto another canvas `plain` as member,
      //    then UNPAIR -> `sa-team` requester link is removed, while independent authorization on `plain` keeps cliHome & admission alive!
      expect((await postPair(a.baseUrl, { action: 'unpair', id: pairId1 })).status).toBe(200)
      const inv2 = (await postPair(b.baseUrl, { action: 'invite' })).body.invite as PairInvite
      const prop2 = await postPair(a.baseUrl, {
        action: 'propose', invite: inv2, targetUrl: b.baseUrl,
        ops: { own: [{ op: 'network.originClaimByPeer.set', params: { peer: b.baseUrl, url: a.baseUrl } }], peer: [{ op: 'network.originClaimByPeer.set', params: { peer: a.baseUrl, url: b.baseUrl } }] },
      })
      expect(prop2.status).toBe(200)
      const pairId2 = prop2.body.pairId as string
      expect((await postPair(b.baseUrl, { action: 'accept', pairId: pairId2, replaceRevoked: true, admit: { canvas: 'sa-team', requester: cliHandleA } })).status).toBe(200)
      expect((await postCanvas({ action: 'add-member', name: 'plain', id: cliHandleA, home: a.baseUrl })).ok).toBe(true)

      const unp2 = await postPair(b.baseUrl, { action: 'unpair', id: pairId2 })
      expect(unp2).toMatchObject({ status: 200, body: { ok: true, revokedAdmissions: [{ canvas: 'sa-team', requester: cliHandleA }] } })
      const stillAdmitted = await deliverAsCli('sa-team', 'direct-s2c-after-unpair-indep-ok')
      expect(stillAdmitted.routed, JSON.stringify(stillAdmitted)).toBe(true)
      const st = await (await fetch(`${b.baseUrl}/__dsh_a2a/state`)).json() as { tasks: Array<{ taskId: string; auth?: { basis?: string[] } }> }
      expect(st.tasks.find(t => t.taskId === 'direct-s2c-after-unpair-indep-ok')?.auth?.basis).toEqual(['beta/canvas/plain'])
    } finally {
      await a.dispose()
      await b.dispose()
      await c.dispose()
    }
  }, 30_000)

  it('#838 S2d: single accept({ verifyLink: true }) verifies both directions live without restart, degrades on real audienceMisses, and unilateral reject + rollbackNetwork restores initiator peers', async () => {
    const portA = await reservePort()
    const portB = await reservePort()
    const a = await bootNode({ name: 'HostA8', session: 'pair-a8', team: 'alpha', agentId: 'session-a8', port: portA, sessionNodes: false, peers: ['https://preexisting-peer.example'], originClaimUnboundWindow: true } as never)
    const b = await bootNode({ name: 'HostB8', session: 'pair-b8', team: 'beta', agentId: 'session-b8', port: portB, sessionNodes: false, peers: [] })
    a.ctx.plugin(MockGuiConnection)
    b.ctx.plugin(MockGuiConnection)
    try {
      expect((await getPair(a.baseUrl)).body.canLinkCheck).toBe(true)
      expect((await getPair(b.baseUrl)).body.canLinkCheck).toBe(true)

      // 1. Unilateral rejection + one-click rollbackNetwork restores Host A's live peers while keeping preexisting peer.
      const invReject = (await postPair(b.baseUrl, { action: 'invite' })).body.invite as PairInvite
      const propReject = await postPair(a.baseUrl, { action: 'propose', invite: invReject, targetUrl: b.baseUrl })
      expect(propReject.status).toBe(200)
      const rejectedPairId = propReject.body.pairId as string

      const docBeforeRollback = await (await fetch(`${a.baseUrl}/__dsh_a2a/net-doctor`)).json() as { rows: Array<{ key: string; running: unknown }> }
      expect(docBeforeRollback.rows.find(r => r.key === 'peers')?.running).toEqual(['https://preexisting-peer.example', b.baseUrl])

      expect((await postPair(b.baseUrl, { action: 'reject', pairId: rejectedPairId })).status).toBe(200)

      const unpairRolled = await postPair(a.baseUrl, { action: 'unpair', id: rejectedPairId, rollbackNetwork: true })
      expect(unpairRolled).toMatchObject({
        status: 200,
        body: {
          ok: true,
          takesEffect: 'at once',
          networkRolledBack: {
            removedPeers: [b.baseUrl],
            removedAudiences: [],
            restoredClaimByPeer: [],
            skipped: [],
          },
        },
      })
      const docAfterRollback = await (await fetch(`${a.baseUrl}/__dsh_a2a/net-doctor`)).json() as { rows: Array<{ key: string; running: unknown }> }
      expect(docAfterRollback.rows.find(r => r.key === 'peers')?.running).toEqual(['https://preexisting-peer.example'])

      // 2. Fresh pair with ONE single switch `accept({ pairId, verifyLink: true })`:
      //    returns true bilateral verdict verifying BOTH outbound (B -> A) AND inbound (A -> B) in one call, zero restart!
      const inv2 = (await postPair(b.baseUrl, { action: 'invite' })).body.invite as PairInvite
      const prop2 = await postPair(a.baseUrl, { action: 'propose', invite: inv2, targetUrl: b.baseUrl })
      expect(prop2.status).toBe(200)
      const pairId2 = prop2.body.pairId as string

      const acc2 = await postPair(b.baseUrl, { action: 'accept', pairId: pairId2, verifyLink: true })
      expect(acc2).toMatchObject({
        status: 200,
        body: {
          ok: true,
          pairId: pairId2,
          state: 'accepted',
          linkCheck: {
            ok: true,
            status: 'ok',
            bilateral: true,
            peer: a.baseUrl,
            outbound: { ok: true, status: 'ok', peer: a.baseUrl, answer: { ok: true, you: { caller: 'beta', inPeers: true, audienceMisses: [] } } },
            inbound: { ok: true, status: 'ok', peer: b.baseUrl, answer: { ok: true, you: { caller: 'alpha', inPeers: true, audienceMisses: [] } } },
            reasons: [],
          },
        },
      })

      // 3. Real audience-miss degradation: sign a request from Host B to Host A with a wrong audience so Host A records a real
      //    boundMiss for `beta`; bilateral link-check MUST degrade (`ok: false, status: 'degraded'`) and surface `audienceMisses`.
      const keyB = createPrivateKey(readFileSync(join(b.home, 'a2a', 'node-key.pem'), 'utf8'))
      const missTarget = `${a.baseUrl}/a2a/direct`
      const missBody = JSON.stringify({ team: 'alpha/canvas/missing', caller_session: 'beta/b0000001', task_id: 'aud-miss-probe', message: 'probe', wait: false })
      await fetch(missTarget, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...signOriginClaim({ url: 'https://wrong-audience.example/a2a/direct', method: 'POST' }, { caller: 'beta', callerUrl: b.baseUrl, privateKey: keyB, unbound: true, now: Date.now() }),
        },
        body: missBody,
      })

      const degraded = await postPair(b.baseUrl, { action: 'link-check', id: pairId2 })
      expect(degraded).toMatchObject({
        status: 200,
        body: {
          ok: true,
          id: pairId2,
          peer: a.baseUrl,
          linkCheck: {
            ok: false,
            status: 'degraded',
            bilateral: true,
            outbound: {
              ok: false,
              status: 'degraded',
              reason: 'audience-miss',
              audienceMisses: [expect.objectContaining({ audience: 'https://wrong-audience.example' })],
            },
            inbound: { ok: true, status: 'ok' },
            reasons: ['outbound:audience-miss'],
          },
        },
      })
    } finally {
      await a.dispose()
      await b.dispose()
    }
  }, 30_000)
})
