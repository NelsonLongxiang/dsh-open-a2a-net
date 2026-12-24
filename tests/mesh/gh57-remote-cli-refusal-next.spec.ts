// @vitest-environment node
/**
 * #57 target-side `remote-ref-cli` admission refusal guidance via real booted hosts + shipped `cli/a2a.mjs`:
 * When home host A forwards a deposited CLI request to target host B and B refuses `remote-ref-cli` admission
 * (missing canvas link, unpinned home, or mismatched pinned home), A returns local, closed-set `next` guidance
 * naming the target-host operator remediation without echoing raw peer prose, without stamping `delivery: 'not-sent'`,
 * without delivering to B, and without leaving an owed row on A.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { signCard } from '../../src/card.ts'
import { bootNode, cliEnv, reservePort, type MeshNode } from './harness.ts'

beforeEach(() => vi.stubGlobal('WebSocket', function noSocket() { throw Error('no socket') }))
afterEach(() => vi.unstubAllGlobals())

const cliHandle = 'next57-cli/aabbccddeeff0011'
const cliKey = generateKeyPairSync('ed25519').privateKey
const memberSessionId = 'session-5757abcd11223344'

const post = async (node: MeshNode, path: string, body: unknown): Promise<any> =>
  await fetch(node.baseUrl + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async r => await r.json())

async function runCli(cliHome: string, args: string[]) {
  return await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [join(process.cwd(), 'cli/a2a.mjs'), ...args], { env: cliEnv(cliHome) })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += String(chunk) })
    child.stderr.on('data', chunk => { stderr += String(chunk) })
    child.on('error', reject)
    child.on('close', code => resolve({ code, stdout, stderr }))
  })
}

function readLedgerRows(home: string): Array<{ taskId?: string; status?: string }> {
  const file = join(home, 'a2a', 'tasks.json')
  if (!existsSync(file)) return []
  const raw = JSON.parse(readFileSync(file, 'utf8')) as { tasks?: Array<{ taskId?: string; status?: string }> } | Array<{ taskId?: string; status?: string }>
  return Array.isArray(raw) ? raw : (raw.tasks ?? [])
}

function makeCliHome(homeUrl: string): { cliHome: string; card: string } {
  const cliHome = mkdtempSync(join(tmpdir(), 'gh57-next-cli-'))
  writeFileSync(
    join(cliHome, 'cli.json'),
    JSON.stringify({
      name: 'next57-cli',
      uuid: 'aabbccddeeff0011',
      handle: cliHandle,
      home: homeUrl,
      privateKeyPem: cliKey.export({ type: 'pkcs8', format: 'pem' }),
    }),
    { mode: 0o600 },
  )
  const card = JSON.stringify(signCard({
    name: 'next57-cli',
    session: 'cli-next57',
    team: cliHandle,
    capabilities: { harness: 'script', route: true, async: true },
    expiresAt: Date.now() + 172_800_000,
  }, cliKey))
  return { cliHome, card }
}

describe('#57 remote-ref-cli refusal guidance on real hosts', () => {
  it('surfaces local add+pin next guidance when target host B has no canvas link for the CLI', async () => {
    const portA = await reservePort()
    const portB = await reservePort()
    const common = { sessionNodes: true, teamScope: true, settlementAuth: 'enforce' as const, cardCacheTtlMs: 0 }
    const a = await bootNode({ name: 'A', session: 'gh57-next-a', team: 'alpha', port: portA, peers: [`http://127.0.0.1:${String(portB)}`], ...common })
    const b = await bootNode({ name: 'B', session: 'gh57-next-b', team: 'beta', agentId: memberSessionId, port: portB, peers: [a.baseUrl], ...common })
    try {
      const memberHandle = `beta/${memberSessionId.replace(/^session-/, '').slice(0, 8)}`
      const { cliHome, card } = makeCliHome(a.baseUrl)
      expect((await post(a, '/__dsh_a2a/cli-deposit', { action: 'publish', card })).ok).toBe(true)
      await post(b, '/__dsh_a2a/join', { id: memberSessionId })
      // Home A puts CLI and remote member in sender scope, while target host B has no canvas link for cliHandle.
      await post(a, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: cliHandle })
      expect((await post(a, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: memberHandle })).ok).toBe(true)

      const textRes = await runCli(cliHome, ['route', memberHandle, '--task', 'gh57-next-nolink-text', 'hello'])
      expect(textRes.code).not.toBe(0)
      expect(textRes.stderr).toContain('[route] next:')
      expect(textRes.stderr).toContain(`add ${cliHandle} to a canvas team with ${memberHandle} and pin its home host`)

      const jsonRes = await runCli(cliHome, ['route', memberHandle, '--task', 'gh57-next-nolink-json', '--json', 'hello'])
      expect(jsonRes.code).not.toBe(0)
      const parsed = JSON.parse(jsonRes.stdout) as { code?: number; delivery?: string; next?: string; error?: string }
      expect(parsed.code).toBe(-32004)
      expect(parsed.delivery).toBeUndefined()
      expect(parsed.next).toContain(`ask the target host's operator to add ${cliHandle} to a canvas team with ${memberHandle} and pin its home host`)

      expect(b.steered).toHaveLength(0)
      expect(readLedgerRows(a.home)).toEqual([])
    } finally {
      await a.dispose()
      await b.dispose()
    }
  }, 30_000)

  it('surfaces local pin-home and wrong-pinned-home guidance when B leaves home unpinned or pinned to another host', async () => {
    const portA = await reservePort()
    const portA2 = await reservePort()
    const portB = await reservePort()
    const common = { sessionNodes: true, teamScope: true, settlementAuth: 'enforce' as const, cardCacheTtlMs: 0 }
    const a = await bootNode({ name: 'A', session: 'gh57-next-a1', team: 'alpha', port: portA, peers: [`http://127.0.0.1:${String(portB)}`], ...common })
    const a2 = await bootNode({ name: 'A2', session: 'gh57-next-a2', team: 'gamma', port: portA2, peers: [`http://127.0.0.1:${String(portB)}`], ...common })
    const b = await bootNode({ name: 'B', session: 'gh57-next-b2', team: 'beta', agentId: memberSessionId, port: portB, peers: [a.baseUrl, a2.baseUrl], ...common })
    try {
      const { cliHome, card } = makeCliHome(a.baseUrl)
      // Both A and A2 hold deposits for cliHandle, so adding cliHandle on B without `home` leaves the pin unset.
      expect((await post(a, '/__dsh_a2a/cli-deposit', { action: 'publish', card })).ok).toBe(true)
      expect((await post(a2, '/__dsh_a2a/cli-deposit', { action: 'publish', card })).ok).toBe(true)

      await post(b, '/__dsh_a2a/join', { id: memberSessionId })
      await post(b, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: memberSessionId })
      expect((await post(b, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: cliHandle })).ok).toBe(true)

      await post(a, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: cliHandle })
      await post(a, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: 'beta/canvas/ops' })

      // 1) Home not pinned on B
      const unpinned = await runCli(cliHome, ['route', 'beta/canvas/ops', '--task', 'gh57-next-unpinned', '--json', 'hello'])
      expect(unpinned.code).not.toBe(0)
      const unpinnedJson = JSON.parse(unpinned.stdout) as { code?: number; delivery?: string; next?: string }
      expect(unpinnedJson.code).toBe(-32004)
      expect(unpinnedJson.delivery).toBeUndefined()
      expect(unpinnedJson.next).toContain(`pin ${cliHandle}'s home host on its canvas membership`)

      // 2) Home pinned to A2 on B, while CLI routes through A -> signer does not match pinned home
      expect((await post(b, '/__dsh_a2a/canvas', { action: 'remove-member', name: 'ops', id: cliHandle })).ok).toBe(true)
      expect((await post(b, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: cliHandle, home: a2.baseUrl })).ok).toBe(true)

      const wrongHome = await runCli(cliHome, ['route', 'beta/canvas/ops', '--task', 'gh57-next-wronghome', '--json', 'hello'])
      expect(wrongHome.code).not.toBe(0)
      const wrongHomeJson = JSON.parse(wrongHome.stdout) as { code?: number; delivery?: string; next?: string }
      expect(wrongHomeJson.code).toBe(-32004)
      expect(wrongHomeJson.delivery).toBeUndefined()
      expect(wrongHomeJson.next).toContain(`send through ${cliHandle}'s pinned home host`)
      expect(wrongHomeJson.next).toContain('pinned home origin')

      expect(b.steered).toHaveLength(0)
      expect(readLedgerRows(a.home)).toEqual([])
    } finally {
      await a.dispose()
      await a2.dispose()
      await b.dispose()
    }
  }, 30_000)
})
