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

  it('#838 S2f: doctor --json and text modes surface pairedHosts and verifiedUnadmitted with origin-only addresses and no raw keys/secrets', async () => {
    const payload = {
      ok: true,
      rows: [],
      notes: [],
      findings: [],
      pairedHosts: {
        ok: true,
        activeCount: 1,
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
        ],
      },
      verifiedUnadmitted: [
        {
          caller: 'cli-peer/11223344',
          callerOrigin: 'https://peer-c.example:3083',
          signerFp8: 'cc33dd44',
          targetTeam: 'alpha',
          isCli: true,
          count: 2,
          lastAt: 1_700_000_000_000,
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
      expect(parsed.pairedHosts).toEqual(payload.pairedHosts)
      expect(parsed.verifiedUnadmitted).toEqual(payload.verifiedUnadmitted)
      // Origin-only projection and absence of raw keys/secrets in the serialized CLI --json output.
      expect((parsed.pairedHosts as { peers: Array<Record<string, unknown>> }).peers[0]?.baseUrl).toBe('https://peer-b.example:3082')
      expect((parsed.verifiedUnadmitted as Array<Record<string, unknown>>)[0]?.callerOrigin).toBe('https://peer-c.example:3083')
      for (const forbidden of ['publicKey', 'privateKey', 'apiKey', 'secret']) {
        expect(json.stdout, forbidden).not.toContain(forbidden)
      }

      const text = await cli(['doctor', '--home', baseUrl])
      expect(text.code, text.stderr).toBe(0)
      expect(text.stdout).toContain('paired hosts (1 active, 0 revoked):')
      expect(text.stdout).toContain('https://peer-b.example:3082  name=peer-b  team=beta  key=aa11bb22  status=active')
      expect(text.stdout).toContain('[verified CLI] cli-peer/11223344@cc33dd44  origin=https://peer-c.example:3083  target=alpha  count=2x')
    } finally {
      await new Promise<void>(r => server.close(() => r()))
    }
  })
})
