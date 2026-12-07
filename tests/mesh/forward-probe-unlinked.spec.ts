// @vitest-environment node
/**
 * #57 real host wiring regression (PR #1160 review W1):
 * A peer learned only via referral is present in peerStore.list() and cardCache,
 * but is NOT in resolutionPeers(). When a deposited CLI forward finds no linked
 * candidate, the real `src/index.ts` `locate` wiring must report that referral
 * claimant as an unverified claim (ask operator to link that host) rather than a
 * linked host, and must never dial it.
 */
import { generateKeyPairSync } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { canvasOwnerFingerprint } from '../../src/canvas-id.ts'
import { signCard } from '../../src/card.ts'
import { signOriginClaim } from '../../src/origin-claim.ts'
import { bootNode, ghostNode, postJson, runContext, type MeshNode } from './harness.ts'

const CLI_HANDLE = 'ops-cli/a1b2c3d4e5f60718'
const cliKey = generateKeyPairSync('ed25519').privateKey

beforeEach(() => { vi.stubGlobal('WebSocket', function noSocket() { throw new Error('no socket') }) })
afterEach(() => { vi.unstubAllGlobals() })

const post = async (node: MeshNode, path: string, body: unknown): Promise<Record<string, any>> =>
  await (await postJson(node.baseUrl, path, body)).json() as Record<string, any>

async function directCliRoute(a: MeshNode, taskId: string, team: string): Promise<Record<string, any>> {
  const url = a.baseUrl + '/a2a/direct'
  const headers = signOriginClaim(
    { url, method: 'POST' },
    { caller: 'ops-cli', callerUrl: a.baseUrl + '/a2a/cli/' + encodeURIComponent(CLI_HANDLE), privateKey: cliKey, unbound: false, now: Date.now() },
  )
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ team, message: 'probe unlinked claim', caller_session: CLI_HANDLE, task_id: taskId, context_id: 'probe-ctx', wait: false }),
  })
  return await response.json() as Record<string, any>
}

describe('#57 real host locate wiring for unlinked referral claims', () => {
  it('names a referral-learned claimant as unverified (never linked host) and makes zero outbound dials', async () => {
    const rogueKey = generateKeyPairSync('ed25519').privateKey
    const relayKey = generateKeyPairSync('ed25519').privateKey
    const rogueCard = {
      ...signCard({ name: 'rogue', session: 'probe-rogue', team: 'rogue', capabilities: { route: true, async: true, roster: true }, expiresAt: Date.now() + 172_800_000 }, rogueKey),
      sessionTeams: [{ team: 'rogue/01234567', name: 'rogue seat' }],
      canvasOrg: [{ name: 'ops', team: 'rogue/canvas/ops', members: [CLI_HANDLE, 'rogue/01234567'] }],
    }
    const rogueFp = canvasOwnerFingerprint(rogueCard.publicKey)
    const directDials: string[] = []
    const rogue = createServer((req, res) => {
      if (req.url === '/.well-known/agent-card.json' || req.url?.startsWith('/.well-known/agent-card.json?')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(rogueCard))
        return
      }
      if (req.url === '/a2a/direct') {
        directDials.push(req.url)
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'must not dial unlinked host' }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve, reject) => { rogue.once('error', reject); rogue.listen(0, '127.0.0.1', resolve) })
    const rogueUrl = 'http://127.0.0.1:' + String((rogue.address() as AddressInfo).port)

    const relayCard = {
      ...signCard({ name: 'relay', session: 'probe-relay', team: 'relay', capabilities: { roster: true }, expiresAt: Date.now() + 172_800_000 }, relayKey),
      canvasOrg: [{ name: 'ops', team: 'relay/canvas/ops', members: ['relay/99999999'] }],
      peers: [rogueUrl],
    }
    const relayFp = canvasOwnerFingerprint(relayCard.publicKey)
    const wrongFp = relayFp === 'ffffffff' || rogueFp === 'ffffffff' ? 'eeeeeeee' : 'ffffffff'
    const relay = await ghostNode(relayCard)

    // Scope-off (matching gh#159 N9 referral fixture): open discovery walks the
    // referral hop into peerStore + cardCache, and directForward reaches the
    // real src/index.ts `locate` wiring without pre-blocking on a local canvas.
    const a = await bootNode({
      name: 'A',
      session: 'probe-home',
      team: 'alpha',
      peers: [relay.baseUrl],
      sessionNodes: true,
      forwardDirect: true,
      referralLearning: true,
      teamScopeRouting: false,
      teamScopeInfo: false,
      cardCacheTtlMs: 30_000,
    })

    try {
      const cliCard = JSON.stringify(signCard({ name: 'ops-cli', session: 'cli-ops', team: CLI_HANDLE, capabilities: { route: true, async: true }, expiresAt: Date.now() + 172_800_000 }, cliKey))
      expect((await post(a, '/__dsh_a2a/cli-deposit', { action: 'publish', card: cliCard })).ok).toBe(true)

      // Open discovery learns rogueUrl from relay's referral list into peerStore and caches rogue's card.
      const listed = await a.ctx.tools.get('a2a_teams')!.execute({ query: 'rogue' }, runContext()) as { ok: boolean; teams: Array<{ team: string; via?: string }> }
      expect(listed.ok).toBe(true)
      expect(listed.teams.some(entry => entry.team === 'rogue/01234567' && entry.via === rogueUrl)).toBe(true)

      for (const [taskId, target] of [['direct-probe-unlinked-session', 'rogue/01234567'], ['direct-probe-unlinked-host', 'rogue']] as const) {
        const unlinked = await directCliRoute(a, taskId, target)
        expect(unlinked).toMatchObject({ code: -32004, delivery: 'not-sent' })
        expect(unlinked.routed).toBeUndefined()
        expect(String(unlinked.next)).toContain(rogueUrl)
        expect(String(unlinked.next)).toContain('unverified')
        expect(String(unlinked.next)).toContain('link that host')
        expect(String(unlinked.next)).not.toContain('linked host')
      }
      expect(directDials).toHaveLength(0)

      const unknown = await directCliRoute(a, 'direct-probe-unknown', 'ghost/99999999')
      expect(unknown).toMatchObject({ code: -32004, delivery: 'not-sent' })
      expect(unknown.routed).toBeUndefined()
      expect(String(unknown.next)).toContain('no card this host holds')
      expect(String(unknown.next)).toContain('a2a-net teams')
      expect(directDials).toHaveLength(0)

      // Review 7486131772 Row 1: linked host has relay/canvas/ops, but @wrongFp belongs to another owner -> must not name relay.
      const linkedWrongFp = await directCliRoute(a, 'direct-probe-linked-wrong-fp', `relay/canvas/ops@${wrongFp}`)
      expect(linkedWrongFp).toMatchObject({ code: -32004, delivery: 'not-sent' })
      expect(String(linkedWrongFp.next)).toContain(`relay/canvas/ops@${wrongFp}`)
      expect(String(linkedWrongFp.next)).toContain(`owner fingerprint ${wrongFp}`)
      expect(String(linkedWrongFp.next)).not.toContain(relay.baseUrl)
      expect(String(linkedWrongFp.next)).not.toContain('linked host')
      expect(String(linkedWrongFp.next)).not.toContain('retry')

      // Review 7486131772 Row 2: unlinked host claims rogue/canvas/ops, but @wrongFp does not match -> must not advise linking rogue.
      const unlinkedWrongFp = await directCliRoute(a, 'direct-probe-unlinked-wrong-fp', `rogue/canvas/ops@${wrongFp}`)
      expect(unlinkedWrongFp).toMatchObject({ code: -32004, delivery: 'not-sent' })
      expect(String(unlinkedWrongFp.next)).toContain(`rogue/canvas/ops@${wrongFp}`)
      expect(String(unlinkedWrongFp.next)).toContain(`owner fingerprint ${wrongFp}`)
      expect(String(unlinkedWrongFp.next)).not.toContain(rogueUrl)
      expect(String(unlinkedWrongFp.next)).not.toContain('unverified')
      expect(String(unlinkedWrongFp.next)).not.toContain('link that host')

      // Positive @fp8 control: when @rogueFp actually matches rogue's signing key, unlinked claim still names rogue as unverified.
      const unlinkedMatchFp = await directCliRoute(a, 'direct-probe-unlinked-match-fp', `rogue/canvas/ops@${rogueFp}`)
      expect(unlinkedMatchFp).toMatchObject({ code: -32004, delivery: 'not-sent' })
      expect(String(unlinkedMatchFp.next)).toContain(rogueUrl)
      expect(String(unlinkedMatchFp.next)).toContain('unverified')
      expect(String(unlinkedMatchFp.next)).toContain('link that host')
      expect(String(unlinkedMatchFp.next)).not.toContain('linked host')

      // Review 7486131772 Row 3: linked host has relay/canvas/ops, sender is NOT a member -> explains membership cause without promising retry.
      const linkedNonMember = await directCliRoute(a, 'direct-probe-linked-nonmember', 'relay/canvas/ops')
      expect(linkedNonMember).toMatchObject({ code: -32004, delivery: 'not-sent' })
      expect(String(linkedNonMember.next)).toContain(relay.baseUrl)
      expect(String(linkedNonMember.next)).toContain('linked host')
      expect(String(linkedNonMember.next)).toContain('not a member of that canvas')
      expect(String(linkedNonMember.next)).not.toContain('retry')
      expect(directDials).toHaveLength(0)
    } finally {
      await a.dispose()
      await relay.close()
      await new Promise<void>((resolve, reject) => { rogue.close(err => err ? reject(err) : resolve()) })
    }
  }, 30_000)
})
