// @vitest-environment node
/**
 * #838 S2f mesh verification:
 * - A cryptographically verified peer refused by admission on /a2a/direct is recorded in net-doctor's
 *   `verifiedUnadmitted` list and `findings` (`verified-caller-unadmitted`).
 * - An unverified / forged OriginClaim request NEVER enters `verifiedUnadmitted`.
 * - `net-doctor` exposes read-only `pairedHosts` summary without raw publicKey, and fails closed on corrupt paired-peers.json.
 */
import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { encodePublicKey } from '../../src/card.ts'
import { PairedPeers } from '../../src/paired-peers.ts'
import { bootNode, reservePort } from './harness.ts'

describe('#838 S2f net-doctor verified-unadmitted and pairedHosts on real hosts', () => {
  it('records verified unadmitted peer attempts, ignores forged claims, and summarizes paired-peers.json fail-closed', async () => {
    const portA = await reservePort()
    const portB = await reservePort()
    const urlA = `http://127.0.0.1:${String(portA)}`
    const urlB = `http://127.0.0.1:${String(portB)}`

    const a = await bootNode({ name: 'A', session: 's2f-a', team: 'alpha', port: portA, sessionNodes: true, peers: [urlB] })
    const b = await bootNode({ name: 'B', session: 's2f-b', team: 'beta', port: portB, sessionNodes: true, peers: [urlA] })
    try {
      // Seed one paired peer record on A (no publicKey should leak via net-doctor).
      const pinnedKey = encodePublicKey(generateKeyPairSync('ed25519').publicKey)
      const book = new PairedPeers(join(a.home, 'a2a', 'paired-peers.json'))
      expect(book.add({
        id: 'pair_0123456789abcdef',
        name: 'peer-b',
        baseUrl: urlB,
        team: 'beta',
        publicKey: pinnedKey,
        audiences: [urlA],
      }).ok).toBe(true)

      // 1. Send an unverified / forged request directly to A's /a2a/direct: must NEVER enter verifiedUnadmitted.
      const forged = await fetch(`${urlA}/a2a/direct`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-A2A-Caller': 'forged/11223344',
          'X-A2A-Caller-URL': urlB,
          'X-A2A-Ts': String(Date.now()),
          'X-A2A-Sig': 'not-a-valid-signature',
        },
        body: JSON.stringify({ team: 'alpha/canvas/ops', caller_session: 'forged/11223344', message: 'hello', task_id: 'forged-1', async: true }),
      })
      expect(forged.status).toBe(200)
      const forgedBody = await forged.json() as { error?: string }
      expect(forgedBody.error).toBeDefined()

      // 2. Send a real cryptographically verified request from B to A's unadmitted canvas via B's quick dispatch.
      // Create canvas `ops` on A (not admitting B), wait for B to cache A's card, then dispatch from B to alpha/canvas/ops.
      await fetch(`${urlA}/__dsh_a2a/canvas`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'create', name: 'ops' }),
      })
      for (let i = 0; i < 60; i++) {
        const s = await (await fetch(`${urlB}/__dsh_a2a/state`)).json() as { peers: Array<{ url: string; name?: string }> }
        if (s.peers.some(p => p.url === urlA && p.name !== undefined)) break
        await new Promise(r => setTimeout(r, 50))
      }
      const dispatched = await (await fetch(`${urlB}/__dsh_a2a/dispatch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ team: 'alpha/canvas/ops', message: 'verified hello without admission' }),
      })).json() as { ok?: boolean }
      expect(dispatched.ok).toBe(false)

      // 3. Inspect A's net-doctor: contains verified B, does NOT contain forged caller, and exposes pairedHosts without publicKey.
      const doctor = await (await fetch(`${urlA}/__dsh_a2a/net-doctor`)).json() as {
        pairedHosts: { ok: boolean; activeCount?: number; revokedCount?: number; peers?: Array<Record<string, unknown>>; code?: string }
        verifiedUnadmitted: Array<{ caller: string; callerOrigin: string; signerFp8: string; targetTeam: string; count: number }>
        findings: Array<{ code: string; about: string; message: string }>
      }
      expect(doctor.verifiedUnadmitted).toHaveLength(1)
      expect(doctor.verifiedUnadmitted[0]).toMatchObject({
        callerOrigin: urlB,
        targetTeam: 'alpha/canvas/ops',
        count: 1,
      })
      expect(doctor.verifiedUnadmitted[0]!.caller).toMatch(/^beta/)
      expect(doctor.verifiedUnadmitted[0]!.signerFp8).toMatch(/^[0-9a-f]{8}$/)
      expect(doctor.verifiedUnadmitted.some(r => r.caller.includes('forged'))).toBe(false)
      expect(doctor.findings.some(f => f.code === 'verified-caller-unadmitted' && f.about === 'this-host')).toBe(true)

      expect(doctor.pairedHosts).toMatchObject({ ok: true, activeCount: 1, revokedCount: 0 })
      expect(doctor.pairedHosts.peers).toHaveLength(1)
      expect(JSON.stringify(doctor.pairedHosts)).not.toContain(pinnedKey)

      // 4. Corrupt paired-peers.json -> net-doctor reports pairedHosts fail-closed as unreadable.
      mkdirSync(join(a.home, 'a2a'), { recursive: true })
      writeFileSync(join(a.home, 'a2a', 'paired-peers.json'), '{not-valid-json')
      const corruptDoctor = await (await fetch(`${urlA}/__dsh_a2a/net-doctor`)).json() as { pairedHosts: unknown }
      expect(corruptDoctor.pairedHosts).toEqual({ ok: false, code: 'unreadable' })
    } finally {
      await a.dispose()
      await b.dispose()
    }
  })
})
