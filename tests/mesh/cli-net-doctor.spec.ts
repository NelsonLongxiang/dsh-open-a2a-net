// @vitest-environment node
/** #838 (optional step): `a2a-net doctor` against real hosts — it reads the host's own face, adds no way in, and writes nothing. */
import { spawn } from 'node:child_process'
import { createPrivateKey, generateKeyPairSync } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { signCard } from '../../src/card.ts'
import { signOriginClaim } from '../../src/origin-claim.ts'
import { bootNode, bootWithRetry, cliEnv, postJson, reservePort, reservePorts, tmpHome } from './harness.ts'

beforeEach(() => { vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') }) })
afterEach(() => { vi.unstubAllGlobals() })

function cli(args: string[], extraEnv: Record<string, string> = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(process.cwd(), 'cli/a2a.mjs'), ...args], { env: cliEnv(tmpHome(), extraEnv) })
    let stdout = '', stderr = ''
    child.stdout.on('data', d => { stdout += String(d) }); child.stderr.on('data', d => { stderr += String(d) })
    child.on('error', reject); child.on('close', code => resolve({ code, stdout, stderr }))
  })
}
const face = async (base: string, query = '') => await (await fetch(`${base}/__dsh_a2a/net-doctor${query}`)).json() as Record<string, unknown>

describe('a2a-net doctor on a real host', () => {
  it('prints the host\'s own report, JSON equal to the face, and changes nothing', async () => {
    const dup = await bootNode({ name: 'S', session: 'cli-doc-s', team: 'alpha', sessionNodes: true, peers: ['http://peer.example:1', 'http://peer.example:1/'] })
    try {
      const before = await face(dup.baseUrl)
      const text = await cli(['doctor', '--home', dup.baseUrl])
      expect(text.code, text.stderr).toBe(0)
      expect(text.stdout).toContain('peer-duplicate-spelling')
      expect(text.stdout).toMatch(/\[this host\] peer-duplicate-spelling/)
      expect(text.stdout).toContain('network.peer.remove')
      expect(text.stdout).toContain('nothing here runs it')
      const json = await cli(['doctor', '--home', dup.baseUrl, '--json'])
      expect(json.code, json.stderr).toBe(0)
      expect(JSON.parse(json.stdout)).toEqual(await face(dup.baseUrl))
      // read-only: the peers, rows and findings are what they were
      expect(await face(dup.baseUrl)).toEqual(before)
    } finally { await dup.dispose() }
  })

  it('--peer runs the host\'s own signed link check against one of its peers; any other URL is refused by the host', async () => {
    const portA = await reservePort(); const portC = await reservePort()
    const a = await bootNode({ name: 'A', session: 'cli-doc-a', team: 'alpha', port: portA, sessionNodes: true, peers: [`http://127.0.0.1:${String(portC)}`] })
    const c = await bootNode({ name: 'C', session: 'cli-doc-c', team: 'gamma', port: portC, sessionNodes: true, peers: [a.baseUrl] })
    try {
      const ok = await cli(['doctor', '--home', a.baseUrl, '--peer', c.baseUrl, '--json'])
      expect(ok.code, ok.stderr).toBe(0)
      expect(JSON.parse(ok.stdout).peerCheck).toMatchObject({ status: 'ok' })
      const shown = await cli(['doctor', '--home', a.baseUrl, '--peer', c.baseUrl])
      expect(shown.stdout).toMatch(/peer check\s+\S+\s+status=ok/)
      const other = await cli(['doctor', '--home', a.baseUrl, '--peer', 'http://elsewhere.example:9'])
      expect(other.code).not.toBe(0)
      expect(other.stderr).toMatch(/400/)
      expect(other.stderr).toContain('peer must be one of this host peers')
    } finally { await a.dispose(); await c.dispose() }
  })

  it('a host sends its own key on its check to a peer it lists that shares it; only a peer met through a relay goes without (#1618 review)', async () => {
    const portA = await reservePort(); const portC = await reservePort()
    const a = await bootNode({ name: 'A', session: 'cli-doc-fa', team: 'alpha', port: portA, sessionNodes: true, apiKey: 'fleet-key', peers: [`http://127.0.0.1:${String(portC)}`] } as never)
    const c = await bootNode({ name: 'C', session: 'cli-doc-fc', team: 'gamma', port: portC, sessionNodes: true, apiKey: 'fleet-key', peers: [a.baseUrl] } as never)
    try {
      const ok = await cli(['doctor', '--home', a.baseUrl, '--key', 'fleet-key', '--peer', c.baseUrl, '--json'])
      expect(ok.code, ok.stderr).toBe(0)
      expect(JSON.parse(ok.stdout).peerCheck).toMatchObject({ status: 'ok' })
    } finally { await a.dispose(); await c.dispose() }
  })

  it('a keyed host refuses a CLI that has no key, and answers one that has it; extra words and a bare --peer are usage errors', async () => {
    const keyed = await bootNode({ name: 'K', session: 'cli-doc-k', team: 'beta', sessionNodes: true, apiKey: 'doctor-test-key' } as never)
    try {
      const bare = await cli(['doctor', '--home', keyed.baseUrl])
      expect(bare.code).not.toBe(0)
      expect(bare.stderr).toMatch(/keyed|refused|40[13]/)
      expect(bare.stdout).not.toContain('doctor-test-key')
      const withKey = await cli(['doctor', '--home', keyed.baseUrl, '--key', 'doctor-test-key', '--json'])
      expect(withKey.code, withKey.stderr).toBe(0)
      expect(JSON.parse(withKey.stdout)).toMatchObject({ ok: true })
      expect((await cli(['doctor', 'extra', '--home', keyed.baseUrl, '--key', 'doctor-test-key'])).code).not.toBe(0)
      expect((await cli(['doctor', '--home', keyed.baseUrl, '--key', 'doctor-test-key', '--peer'])).code).not.toBe(0)
    } finally { await keyed.dispose() }
  })

  it('#838 S2f: doctor --json and text modes project dirty URLs to origin/placeholder and strip raw keys/secrets', async () => {
    const payload = {
      ok: true,
      rows: [],
      notes: [],
      findings: [],
      apiKey: 'TOP_LEVEL_API_KEY_LEAK',
      publicKey: 'TOP_LEVEL_PUBLIC_KEY_LEAK',
      pairedHosts: {
        ok: true,
        activeCount: 2,
        revokedCount: 0,
        secret: 'PAIRED_HOSTS_SECRET_LEAK',
        peers: [
          {
            id: 'pair_0123456789abcdef',
            name: 'peer-b',
            team: 'beta',
            baseUrl: 'https://peer-b.example:3082/secret-path?q=1#frag',
            fingerprint: 'aa11bb22',
            pairedAt: '2026-12-14T10:00:00.000Z',
            revokedAt: null,
            publicKey: 'MCowBQYDK2VwAyEA_FULL_PEER_PUBLIC_KEY',
            apiKey: 'PEER_ROW_API_KEY_LEAK',
          },
          {
            id: 'pair_fedcba9876543210',
            name: 'peer-dirty',
            team: 'gamma',
            baseUrl: 'https://user:pw@dirty.example:3084/internal?token=SECRET#frag',
            fingerprint: 'bb22cc33',
            pairedAt: '2026-12-14T10:05:00.000Z',
            revokedAt: null,
            privateKey: 'PEER_ROW_PRIVATE_KEY_LEAK',
          },
        ],
      },
      verifiedUnadmitted: [
        {
          caller: 'cli-peer/11223344',
          callerOrigin: 'https://peer-c.example:3083/private/ep?sig=QUERYLEAK#frag',
          signerFp8: 'cc33dd44',
          targetTeam: 'alpha',
          isCli: true,
          count: 2,
          lastAt: 1_700_000_000_000,
          signerKey: 'MCowBQYDK2VwAyEA_FULL_SIGNER_KEY',
          secret: 'UNADMITTED_ROW_SECRET_LEAK',
        },
        {
          caller: 'cli-bad/55667788',
          callerOrigin: 'https://alice:hunter2@bad.example:3085/p?k=v',
          signerFp8: 'ee55ff66',
          targetTeam: 'alpha',
          isCli: false,
          count: 1,
          lastAt: 1_700_000_001_000,
          publicKey: 'MCowBQYDK2VwAyEA_UNADMITTED_PUBKEY',
        },
      ],
    }
    const server = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        if (req.url !== '/__dsh_a2a/net-doctor') { res.writeHead(404); res.end(); return }
        const body = JSON.stringify(payload)
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) })
        res.end(body)
      })
    })
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
    const baseUrl = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`
    try {
      const json = await cli(['doctor', '--home', baseUrl, '--json'])
      expect(json.code, json.stderr).toBe(0)
      const parsed = JSON.parse(json.stdout) as Record<string, unknown>
      expect(parsed.pairedHosts).toEqual({
        ok: true,
        activeCount: 2,
        revokedCount: 0,
        peers: [
          {
            id: 'pair_0123456789abcdef',
            name: 'peer-b',
            team: 'beta',
            baseUrl: 'https://peer-b.example:3082',
            fingerprint: 'aa11bb22',
            pairedAt: '2026-12-14T10:00:00.000Z',
            revokedAt: null,
          },
          {
            id: 'pair_fedcba9876543210',
            name: 'peer-dirty',
            team: 'gamma',
            baseUrl: '(invalid origin)',
            fingerprint: 'bb22cc33',
            pairedAt: '2026-12-14T10:05:00.000Z',
            revokedAt: null,
          },
        ],
      })
      expect(parsed.verifiedUnadmitted).toEqual([
        {
          caller: 'cli-peer/11223344',
          callerOrigin: 'https://peer-c.example:3083',
          signerFp8: 'cc33dd44',
          targetTeam: 'alpha',
          isCli: true,
          count: 2,
          lastAt: 1_700_000_000_000,
        },
        {
          caller: 'cli-bad/55667788',
          callerOrigin: '(invalid origin)',
          signerFp8: 'ee55ff66',
          targetTeam: 'alpha',
          isCli: false,
          count: 1,
          lastAt: 1_700_000_001_000,
        },
      ])
      for (const forbidden of [
        'publicKey', 'privateKey', 'signerKey', 'apiKey', 'secret',
        'MCowBQYDK2VwAyEA', 'TOP_LEVEL_API_KEY_LEAK', 'PEER_ROW_API_KEY_LEAK', 'PEER_ROW_PRIVATE_KEY_LEAK',
        'user:pw', 'alice:hunter2', 'token=SECRET', 'secret-path', 'QUERYLEAK', '/internal', '/private/ep', '#frag',
      ]) {
        expect(json.stdout, forbidden).not.toContain(forbidden)
      }

      const text = await cli(['doctor', '--home', baseUrl])
      expect(text.code, text.stderr).toBe(0)
      expect(text.stdout).toContain('paired hosts (2 active, 0 revoked):')
      expect(text.stdout).toContain('https://peer-b.example:3082  name=peer-b  team=beta  key=aa11bb22  status=active')
      expect(text.stdout).toContain('(invalid origin)  name=peer-dirty  team=gamma  key=bb22cc33  status=active')
      expect(text.stdout).toContain('[verified CLI] cli-peer/11223344@cc33dd44  origin=https://peer-c.example:3083  target=alpha  count=2x')
      expect(text.stdout).toContain('[verified] cli-bad/55667788@ee55ff66  origin=(invalid origin)  target=alpha  count=1x')
      for (const forbidden of ['user:pw', 'alice:hunter2', 'token=SECRET', 'secret-path', 'QUERYLEAK', 'MCowBQYDK2VwAyEA']) {
        expect(text.stdout, forbidden).not.toContain(forbidden)
      }
    } finally {
      await new Promise<void>(r => server.close(() => r()))
    }
  })

  it('#57 S3: doctor --peer verifies target CLI admission and home pin (missing-admission -> ready -> pin-mismatch) read-only with zero deliveries or cross-peer leakage', async () => {
    const { a, b, c } = await bootWithRetry(async () => {
      const [pA, pB, pC] = await reservePorts(3)
      const uA = `http://127.0.0.1:${String(pA)}`
      const uB = `http://127.0.0.1:${String(pB)}`
      const uC = `http://127.0.0.1:${String(pC)}`
      const nodeA = await bootNode({ name: 'A', session: 's3-a', team: 'alpha', port: pA, sessionNodes: true, peers: [uB], teamScope: true })
      try {
        const nodeB = await bootNode({ name: 'B', session: 's3-b', team: 'beta', port: pB, sessionNodes: true, peers: [uA, uC], teamScope: true, silent: true })
        try {
          const nodeC = await bootNode({ name: 'C', session: 's3-c', team: 'gamma', port: pC, sessionNodes: true, peers: [uB], teamScope: true })
          return { a: nodeA, b: nodeB, c: nodeC }
        } catch (error) {
          await nodeB.dispose().catch(() => {})
          throw error
        }
      } catch (error) {
        await nodeA.dispose().catch(() => {})
        throw error
      }
    })

    const publishCli = async (baseUrl: string, handle: string) => {
      const key = generateKeyPairSync('ed25519').privateKey
      const card = JSON.stringify(signCard({
        name: handle.split('/')[0]!,
        session: `cli-${handle}`,
        team: handle,
        capabilities: { route: true, async: true },
        expiresAt: Date.now() + 172_800_000,
      }, key))
      const out = await (await postJson(baseUrl, '/__dsh_a2a/cli-deposit', { action: 'publish', card })).json() as { ok?: boolean }
      expect(out.ok).toBe(true)
    }
    const stateOf = async (baseUrl: string) => await (await fetch(`${baseUrl}/__dsh_a2a/state`)).json() as Record<string, unknown>

    try {
      const readyHandle = 's3-ready/0123456789abcdef'
      const mismatchHandle = 's3-mismatch/1122334455667788'
      await publishCli(a.baseUrl, readyHandle)

      // 1) Before admission on B: missing-admission + actionable next, zero deliveries and zero state writes on B.
      const beforeState = await stateOf(b.baseUrl)
      const missingRes = await cli(['doctor', '--home', a.baseUrl, '--peer', b.baseUrl, '--json'])
      expect(missingRes.code, missingRes.stderr).toBe(0)
      const missingJson = JSON.parse(missingRes.stdout) as Record<string, any>
      expect(missingJson.peerCheck).toMatchObject({
        status: 'ok',
        cliChecksStatus: 'attention',
        cliChecks: [
          {
            handle: readyHandle,
            status: 'missing-admission',
            online: 'online',
            admitted: false,
            pin: 'missing',
            next: expect.stringContaining(readyHandle),
          },
        ],
      })
      expect(b.steered).toHaveLength(0)
      expect((await stateOf(b.baseUrl)).canvas).toEqual(beforeState.canvas)
      expect((await stateOf(b.baseUrl)).tasks).toEqual(beforeState.tasks)

      // 2) Admit readyHandle on B pinned to A -> status=ready, pin=matched, rule=remote-ref-cli.
      const admitted = await (await postJson(b.baseUrl, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: readyHandle, home: a.baseUrl })).json() as { ok?: boolean }
      expect(admitted.ok).toBe(true)

      const readyJsonRes = await cli(['doctor', '--home', a.baseUrl, '--peer', b.baseUrl, '--json'])
      expect(readyJsonRes.code, readyJsonRes.stderr).toBe(0)
      const readyJson = JSON.parse(readyJsonRes.stdout) as Record<string, any>
      expect(readyJson.peerCheck).toMatchObject({
        status: 'ok',
        cliChecksStatus: 'ready',
        cliChecks: [
          {
            handle: readyHandle,
            status: 'ready',
            online: 'online',
            admitted: true,
            pin: 'matched',
            rule: 'remote-ref-cli',
            basis: ['beta/canvas/ops'],
          },
        ],
      })
      const readyTextRes = await cli(['doctor', '--home', a.baseUrl, '--peer', b.baseUrl])
      expect(readyTextRes.code, readyTextRes.stderr).toBe(0)
      expect(readyTextRes.stdout).toContain('read-only config snapshot')
      expect(readyTextRes.stdout).toContain(`${readyHandle}  status=ready  online=online  admitted=true  pin=matched`)
      expect(b.steered).toHaveLength(0)

      // 3) Pin mismatch: mismatchHandle is online on both A and C, admitted on B pinned to C -> pin-mismatch WITHOUT leaking C's URL.
      await publishCli(c.baseUrl, mismatchHandle)
      await publishCli(a.baseUrl, mismatchHandle)
      const pinC = await (await postJson(b.baseUrl, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: mismatchHandle, home: c.baseUrl })).json() as { ok?: boolean }
      expect(pinC.ok).toBe(true)

      const mismatchJsonRes = await cli(['doctor', '--home', a.baseUrl, '--peer', b.baseUrl, '--json'])
      expect(mismatchJsonRes.code, mismatchJsonRes.stderr).toBe(0)
      const mismatchJson = JSON.parse(mismatchJsonRes.stdout) as Record<string, any>
      expect(mismatchJson.peerCheck.cliChecksStatus).toBe('attention')
      expect(mismatchJson.peerCheck.cliChecks).toEqual(expect.arrayContaining([
        expect.objectContaining({ handle: readyHandle, status: 'ready', pin: 'matched' }),
        expect.objectContaining({ handle: mismatchHandle, status: 'pin-mismatch', online: 'online', admitted: true, pin: 'mismatch', basis: ['beta/canvas/ops'] }),
      ]))
      // C's URL must NEVER be disclosed to A in either JSON or text mode.
      expect(mismatchJsonRes.stdout).not.toContain(c.baseUrl)
      const mismatchTextRes = await cli(['doctor', '--home', a.baseUrl, '--peer', b.baseUrl])
      expect(mismatchTextRes.code, mismatchTextRes.stderr).toBe(0)
      expect(mismatchTextRes.stdout).toContain(`${mismatchHandle}  status=pin-mismatch`)
      expect(mismatchTextRes.stdout).not.toContain(c.baseUrl)
      expect(b.steered).toHaveLength(0)

      // 4) Authorization boundary: C owns cOnlyHandle admitted & pinned to C on B; if A explicitly probes cOnlyHandle via signed /a2a/link-check, B refuses to disclose admission or pin state (returns unknown).
      const cOnlyHandle = 's3-conly/9988776655443322'
      await publishCli(c.baseUrl, cOnlyHandle)
      expect(((await (await postJson(b.baseUrl, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: cOnlyHandle, home: c.baseUrl })).json()) as { ok?: boolean }).ok).toBe(true)
      const aKey = createPrivateKey(readFileSync(join(a.home, 'a2a', 'node-key.pem'), 'utf8'))
      const probeUrl = `${b.baseUrl}/a2a/link-check`
      const probeBody = JSON.stringify({ checkCli: [cOnlyHandle] })
      const probeHeaders = signOriginClaim(
        { url: probeUrl, method: 'POST', body: probeBody },
        { caller: 'alpha', callerUrl: a.baseUrl, privateKey: aKey, unbound: false, now: Date.now() },
      )
      const probeRes = await fetch(probeUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', ...probeHeaders }, body: probeBody })
      expect(probeRes.status).toBe(200)
      const probeJson = await probeRes.json() as { cliChecks?: unknown[] }
      expect(probeJson.cliChecks).toEqual([
        expect.objectContaining({
          handle: cOnlyHandle,
          status: 'unknown',
          online: 'unknown',
          admitted: 'unknown',
          pin: 'unknown',
        }),
      ])
      expect(JSON.stringify(probeJson)).not.toContain(c.baseUrl)
      expect(b.steered).toHaveLength(0)
    } finally {
      await Promise.all([a.dispose(), b.dispose(), c.dispose()])
    }
  }, 30_000)

  it('#57 S3: doctor --peer degrades cleanly to cliChecksStatus=unsupported against an older peer host without cliChecks', async () => {
    const oldPeer = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        if (req.url === '/a2a/link-check' && req.method === 'POST') {
          const body = JSON.stringify({
            ok: true,
            you: { caller: 'alpha', callerUrl: 'http://127.0.0.1:0/', inPeers: true, dialledHost: String(req.headers.host ?? ''), audienceMisses: [], pinnedCliHomes: [] },
          })
          res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) })
          res.end(body)
          return
        }
        res.writeHead(404).end()
      })
    })
    await new Promise<void>(resolve => oldPeer.listen(0, '127.0.0.1', () => resolve()))
    const oldPeerUrl = `http://127.0.0.1:${String((oldPeer.address() as { port: number }).port)}`
    const a = await bootNode({ name: 'A-old', session: 's3-a-old', team: 'alpha', sessionNodes: true, peers: [oldPeerUrl], teamScope: true })
    try {
      const key = generateKeyPairSync('ed25519').privateKey
      const handle = 's3-oldpeer/abcdef0123456789'
      const card = JSON.stringify(signCard({ name: 's3-oldpeer', session: 'cli-old', team: handle, capabilities: { route: true, async: true }, expiresAt: Date.now() + 172_800_000 }, key))
      expect(((await (await postJson(a.baseUrl, '/__dsh_a2a/cli-deposit', { action: 'publish', card })).json()) as { ok?: boolean }).ok).toBe(true)

      const jsonRes = await cli(['doctor', '--home', a.baseUrl, '--peer', oldPeerUrl, '--json'])
      expect(jsonRes.code, jsonRes.stderr).toBe(0)
      expect(JSON.parse(jsonRes.stdout).peerCheck).toMatchObject({
        status: 'ok',
        cliChecksStatus: 'unsupported',
      })
      const textRes = await cli(['doctor', '--home', a.baseUrl, '--peer', oldPeerUrl])
      expect(textRes.code, textRes.stderr).toBe(0)
      expect(textRes.stdout).toContain('target CLI checks: unsupported')
    } finally {
      await a.dispose()
      await new Promise<void>(resolve => oldPeer.close(() => resolve()))
    }
  })
})
