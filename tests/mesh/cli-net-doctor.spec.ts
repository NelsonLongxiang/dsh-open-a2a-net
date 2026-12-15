// @vitest-environment node
/** #838 (optional step): `a2a-net doctor` against real hosts — it reads the host's own face, adds no way in, and writes nothing. */
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bootNode, cliEnv, reservePort, tmpHome } from './harness.ts'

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
    const dup = await bootNode({ name: 'S', session: 'cli-doc-s', team: 'alpha', port: await reservePort(), sessionNodes: true, peers: ['http://peer.example:1', 'http://peer.example:1/'] })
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

  it('a keyed host refuses a CLI that has no key, and answers one that has it; extra words and a bare --peer are usage errors', async () => {
    const keyed = await bootNode({ name: 'K', session: 'cli-doc-k', team: 'beta', port: await reservePort(), sessionNodes: true, apiKey: 'doctor-test-key' } as never)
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
})
