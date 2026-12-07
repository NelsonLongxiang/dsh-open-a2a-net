// @vitest-environment node
/**
 * #282 S2 (D1): owner-qualified canvas ids (`<zone>/canvas/<name>@<fp8>`) end-to-end
 * across `a2a_whoami` (`teams.canvasDetails`), bare multi-owner refusal candidates,
 * copy-and-route selection, and failure diagnostics on qualified canvas targets.
 */
import { generateKeyPairSync } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { encodePublicKey, signCard } from '../../src/card.ts'
import { qualifiedCanvasId } from '../../src/canvas-id.ts'
import { signOriginClaim } from '../../src/origin-claim.ts'
import { bootNode, ghostNode, reservePort, runContext, type MeshNode } from './harness.ts'

beforeEach(() => { vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') }) })
afterEach(() => { vi.unstubAllGlobals() })

const A_ID = 'session-aaaaaaaa11112222'
const B_ID = 'session-bbbbbbbb33334444'
const GROUP = 'dsh/canvas/跨机协作'
const LOCAL_GROUP = 'dsh/canvas/本地协作'
const base = (port: number): string => 'http://127.0.0.1:' + String(port)

async function post(node: MeshNode, path: string, body: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(node.baseUrl + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const payload = await response.json() as Record<string, unknown>
  if (!response.ok || payload.ok === false || payload.error !== undefined) throw new Error(JSON.stringify(payload))
  return payload
}

async function cardPublicKey(url: string): Promise<string> {
  const card = await fetch(url + '/.well-known/agent-card.json').then(r => r.json()) as { publicKey: string }
  return card.publicKey
}

type Route = { ok: boolean; error?: string; reply?: string }
type Whoami = {
  ok: boolean
  teams: {
    canvasDetails: Array<{ team: string; id?: string; name: string; owner: string; memberCount: number; local: boolean }>
  }
}

describe('#282 S2 owner-qualified canvas discovery and diagnostics', () => {
  it('exposes @fp8 ids in whoami and multi-owner refusals, routes by copied @fp8, and preserves owner diagnostics on failure', async () => {
    const otherKey = generateKeyPairSync('ed25519')
    const otherPub = encodePublicKey(otherKey.publicKey)
    const other = await ghostNode({
      ...signCard({ name: 'other', session: 'gh282-other-owner', team: 'dsh', capabilities: { route: true, async: true, roster: true }, expiresAt: Date.now() + 60_000 }, otherKey.privateKey),
      canvasOrg: [{ name: '跨机协作', team: GROUP, members: ['dsh/aaaaaaaa', 'dsh/cccccccc'] }],
    })
    const pa = await reservePort()
    const pb = await reservePort()
    const nativeFetch = globalThis.fetch
    const otherDeliveries: string[] = []
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input) === other.baseUrl + '/a2a/direct') {
        otherDeliveries.push(String(init?.body ?? ''))
        return new Response(JSON.stringify({ ok: false, error: 'simulated peer refusal', code: -32000 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return await nativeFetch(input, init)
    })
    const a = await bootNode({ name: 'A', session: 'gh282-s2-a', team: 'dsh', agentId: A_ID, sessionNodes: true, teamScopeInfo: true, teamScopeRouting: true, port: pa, peers: [other.baseUrl, base(pb)] })
    const b = await bootNode({ name: 'B', session: 'gh282-s2-b', team: 'dsh', agentId: B_ID, sessionNodes: true, teamScopeInfo: true, teamScopeRouting: true, port: pb, peers: [base(pa)] })
    try {
      await post(a, '/__dsh_a2a/join', { id: A_ID })
      await post(b, '/__dsh_a2a/join', { id: B_ID })
      await post(a, '/__dsh_a2a/canvas', { action: 'create', name: '本地协作' })
      await post(a, '/__dsh_a2a/canvas', { action: 'add-member', name: '本地协作', id: A_ID })
      await post(b, '/__dsh_a2a/canvas', { action: 'create', name: '跨机协作' })
      await post(b, '/__dsh_a2a/canvas', { action: 'add-member', name: '跨机协作', id: B_ID })
      await post(b, '/__dsh_a2a/canvas', { action: 'add-member', name: '跨机协作', id: 'dsh/aaaaaaaa' })

      const pubA = await cardPublicKey(a.baseUrl)
      const pubB = await cardPublicKey(b.baseUrl)
      const idLocal = qualifiedCanvasId(LOCAL_GROUP, pubA)
      const idB = qualifiedCanvasId(GROUP, pubB)
      const idOther = qualifiedCanvasId(GROUP, otherPub)
      expect(idB).not.toBe(idOther)

      // 1. a2a_whoami surfaces copyable @fp8 ids for local and remote canvas memberships.
      const who = await a.ctx.tools.get('a2a_whoami')!.execute({}, runContext(a.agents.agent)) as Whoami
      expect(who.teams.canvasDetails).toEqual(expect.arrayContaining([
        expect.objectContaining({ team: LOCAL_GROUP, id: idLocal, owner: a.baseUrl, local: true }),
        expect.objectContaining({ team: GROUP, id: idB, owner: b.baseUrl, local: false }),
        expect.objectContaining({ team: GROUP, id: idOther, owner: other.baseUrl, local: false }),
      ]))

      // 2. Bare multi-owner refusal names both copyable @fp8 candidate ids.
      const ambiguous = await a.ctx.tools.get('a2a_route')!.execute({ team: GROUP, message: 'bare ambiguous' }, runContext(a.agents.agent)) as Route
      expect(ambiguous.ok).toBe(false)
      expect(ambiguous.error).toContain('canvas-multiple-owners')
      expect(ambiguous.error).toContain(`${b.baseUrl} (${idB}, members=2)`)
      expect(ambiguous.error).toContain(`${other.baseUrl} (${idOther}, members=2)`)
      expect(otherDeliveries).toHaveLength(0)
      expect(b.steered).toHaveLength(0)

      // 3. Copying B's @fp8 id routes directly to B without hitting other.
      const routedB = await a.ctx.tools.get('a2a_route')!.execute({ team: idB, message: 'exact owner B' }, runContext(a.agents.agent)) as Route
      expect(routedB.ok, JSON.stringify(routedB)).toBe(true)
      expect(b.steered).toHaveLength(1)
      expect(otherDeliveries).toHaveLength(0)

      // 4. Failing route to other's @fp8 id diagnoses that exact owner (never canvas-not-found or canvas-multiple-owners).
      const failedOther = await a.ctx.tools.get('a2a_route')!.execute({ team: idOther, message: 'exact owner other fails' }, runContext(a.agents.agent)) as Route
      expect(failedOther.ok).toBe(false)
      expect(otherDeliveries).toHaveLength(1)
      expect(failedOther.error).toContain(`canvas-owner: ${other.baseUrl} (${idOther}, members=2)`)
      expect(failedOther.error).not.toContain('canvas-not-found')
      expect(failedOther.error).not.toContain('canvas-multiple-owners')
      expect(failedOther.error).not.toContain(b.baseUrl)

      // 5. Unknown @fp8 fails closed as canvas-not-found without leaking real owners.
      const unknownFp = await a.ctx.tools.get('a2a_route')!.execute({ team: `${GROUP}@00000000`, message: 'unknown owner fp' }, runContext(a.agents.agent)) as Route
      expect(unknownFp.ok).toBe(false)
      expect(unknownFp.error).toContain('canvas-not-found')
      expect(unknownFp.error).not.toContain('canvas-owner:')
      expect(unknownFp.error).not.toContain(b.baseUrl)
      expect(unknownFp.error).not.toContain(other.baseUrl)

      // 6. Local owner @fp8 failure diagnoses local canvas-owner (never canvas-not-found; kills X5).
      const failedLocal = await a.ctx.tools.get('a2a_route')!.execute({ team: idLocal, message: 'local solo member fails' }, runContext(a.agents.agent)) as Route
      expect(failedLocal.ok).toBe(false)
      expect(failedLocal.error).toContain(`canvas-owner: ${a.baseUrl} (${idLocal}, members=1)`)
      expect(failedLocal.error).not.toContain('canvas-not-found')

      // 7. Qualified @fp8 missing-prerequisites diagnostics filter by owner fingerprint only (kills X6).
      const cliKey = generateKeyPairSync('ed25519')
      const cliHandle = 'cli1166x6/a1b2c3d4e5f60718'
      const cliCard = signCard({ name: 'cli1166x6', session: 'cli-1166-x6', team: cliHandle, capabilities: { route: true, async: true }, expiresAt: Date.now() + 60_000 }, cliKey.privateKey)
      const depRes = await nativeFetch(`${a.baseUrl}/__dsh_a2a/cli-deposit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'publish', card: JSON.stringify(cliCard) }),
      }).then(r => r.json()) as { ok: boolean }
      expect(depRes.ok).toBe(true)
      const callerUrl = `${a.baseUrl}/a2a/cli/${encodeURIComponent(cliHandle)}`
      const cliBody = JSON.stringify({ team: idOther, message: 'cli route to qualified other fails', caller_session: cliHandle, wait: false })
      const cliFailedOther = await nativeFetch(`${a.baseUrl}/a2a/direct`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...signOriginClaim({ url: `${a.baseUrl}/a2a/direct`, method: 'POST', body: cliBody }, { caller: 'cli1166x6', callerUrl, privateKey: cliKey.privateKey, unbound: false, now: Date.now() }),
        },
        body: cliBody,
      }).then(r => r.json()) as { ok?: boolean; error?: string }
      expect(cliFailedOther.error).toContain(`canvas-owner: ${other.baseUrl} (${idOther}, members=2)`)
      expect(cliFailedOther.error).toContain(`${other.baseUrl}: caller is not an advertised canvas member`)
      expect(cliFailedOther.error).not.toContain(b.baseUrl)
    } finally {
      await a.dispose()
      await b.dispose()
      await other.close()
    }
  }, 30_000)
})
