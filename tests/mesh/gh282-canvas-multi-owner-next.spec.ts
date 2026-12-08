// @vitest-environment node
/**
 * #282 S2, canvas by name: a bare name held by two owners is refused with one next step on both send paths (a2a_route and
 * a deposited CLI forwarded by its home host), and the owner-qualified id then reaches exactly that owner.
 */
import { spawn } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { encodePublicKey, signCard } from '../../src/card.ts'
import { ambiguousCanvasNext, qualifiedCanvasId } from '../../src/canvas-id.ts'
import { bootNode, cliEnv, ghostNode, reservePort, runContext, type MeshNode } from './harness.ts'

beforeEach(() => { vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') }) })
afterEach(() => { vi.unstubAllGlobals() })

const A_ID = 'session-aaaaaaaa11112222'
const B_ID = 'session-bbbbbbbb33334444'
const GROUP = 'dsh/canvas/跨机协作'
const handle = 'multi-cli/a1b2c3d4e5f60718'
const base = (port: number): string => 'http://127.0.0.1:' + String(port)

async function post(node: MeshNode, path: string, body: unknown): Promise<void> {
  const response = await fetch(node.baseUrl + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const payload = await response.json() as Record<string, unknown>
  if (!response.ok || payload.ok === false) throw new Error(JSON.stringify(payload))
}

function cli(home: string, args: string[]) {
  return new Promise<{ code: number | null; text: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [join(process.cwd(), 'cli/a2a.mjs'), ...args], { env: cliEnv(home) })
    let text = ''
    child.stdout.on('data', data => { text += String(data) }); child.stderr.on('data', data => { text += String(data) })
    child.on('error', reject); child.on('close', code => resolve({ code, text }))
  })
}

describe('#282 S2 a bare canvas name with two owners gives one next step', () => {
  it('a2a_route and the shipped CLI both say to pick the owner-qualified id, and the copied id reaches that owner only', async () => {
    const cliKey = generateKeyPairSync('ed25519')
    const otherKey = generateKeyPairSync('ed25519')
    const other = await ghostNode({
      ...signCard({ name: 'other', session: 'gh282-next-other', team: 'dsh', capabilities: { route: true, async: true, roster: true }, expiresAt: Date.now() + 120_000 }, otherKey.privateKey),
      canvasOrg: [{ name: '跨机协作', team: GROUP, members: ['dsh/aaaaaaaa', handle] }],
    })
    const nativeFetch = globalThis.fetch
    let otherDeliveries = 0
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input) === other.baseUrl + '/a2a/direct') otherDeliveries += 1
      return await nativeFetch(input, init)
    })
    const pa = await reservePort(), pb = await reservePort()
    const a = await bootNode({ name: 'A', session: 'gh282-next-a', team: 'dsh', agentId: A_ID, sessionNodes: true, teamScopeInfo: true, teamScopeRouting: false, port: pa, peers: [other.baseUrl, base(pb)] })
    const b = await bootNode({ name: 'B', session: 'gh282-next-b', team: 'dsh', agentId: B_ID, sessionNodes: true, teamScopeInfo: true, teamScopeRouting: true, port: pb, peers: [base(pa)] })
    try {
      await post(a, '/__dsh_a2a/join', { id: A_ID })
      await post(b, '/__dsh_a2a/join', { id: B_ID })
      const card = JSON.stringify(signCard({ name: 'multi-cli', session: 'cli-multi', team: handle, capabilities: { route: true, async: true }, expiresAt: Date.now() + 120_000 }, cliKey.privateKey))
      await post(a, '/__dsh_a2a/cli-deposit', { action: 'publish', card })
      await post(b, '/__dsh_a2a/canvas', { action: 'create', name: '跨机协作' })
      await post(b, '/__dsh_a2a/canvas', { action: 'add-member', name: '跨机协作', id: B_ID })
      await post(b, '/__dsh_a2a/canvas', { action: 'add-member', name: '跨机协作', id: 'dsh/aaaaaaaa' })
      await post(b, '/__dsh_a2a/canvas', { action: 'add-member', name: '跨机协作', id: handle, home: a.baseUrl })
      const home = mkdtempSync(join(tmpdir(), 'gh282-next-cli-'))
      writeFileSync(join(home, 'cli.json'), JSON.stringify({ name: 'multi-cli', uuid: 'a1b2c3d4e5f60718', handle, home: a.baseUrl, privateKeyPem: cliKey.privateKey.export({ format: 'pem', type: 'pkcs8' }) }), { mode: 0o600 })
      const publicKey = (await fetch(b.baseUrl + '/.well-known/agent-card.json').then(r => r.json()) as { publicKey: string }).publicKey
      const idB = qualifiedCanvasId(GROUP, publicKey)
      const idOther = qualifiedCanvasId(GROUP, encodePublicKey(otherKey.publicKey))
      const next = ambiguousCanvasNext(GROUP)

      const agent = await a.ctx.tools.get('a2a_route')!.execute({ team: GROUP, message: 'bare from a session' }, runContext(a.agents.agent)) as { ok: boolean; code?: number; next?: string; error?: string }
      expect(agent).toMatchObject({ ok: false, code: -32004, next })
      expect(agent.error).toContain(idB)
      expect(agent.error).toContain(idOther)

      const refused = await cli(home, ['route', GROUP, 'bare from a CLI', '--task', 'direct-multi-owner-bare'])
      expect(refused.code, refused.text).not.toBe(0)
      expect(refused.text).toContain('canvas-multiple-owners')
      expect(refused.text).toContain(next)
      expect(refused.text).toContain(idB)
      expect(b.steered).toHaveLength(0)
      expect(otherDeliveries).toBe(0)

      const sent = await cli(home, ['route', idB, 'to the owner I mean', '--task', 'direct-multi-owner-picked'])
      expect(sent.code, sent.text).toBe(0)
      expect(b.steered).toHaveLength(1)
      expect(otherDeliveries).toBe(0)
    } finally { await a.dispose(); await b.dispose(); await other.close() }
  }, 60_000)
})
