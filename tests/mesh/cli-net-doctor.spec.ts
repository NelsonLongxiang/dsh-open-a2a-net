// @vitest-environment node
/** #838 (optional step): `a2a-net doctor` against real hosts — it reads the host's own face, adds no way in, and writes nothing. */
import { spawn } from 'node:child_process'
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
})
