// @vitest-environment node
/**
 * Owner ruling 2026-10-29 — canvas sync is single owner + mirror: a team lives
 * on the host that created it, peers mirror it from that host's full card and
 * edit it through the fleet relay. A canvas change pings the linked peers
 * (/a2a/canvas-changed) so their mirror refreshes now instead of when the card
 * cache lapses. B runs with a 10-minute card cache here, so every refresh the
 * test sees came from the ping or the relay, never from the TTL.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { generateKeyPairSync, sign } from 'node:crypto'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { signCard } from '../../src/card.ts'
import { canvasPingRefusalNext } from '../../src/faces/canvas-notify.ts'
import { bootNode, bootWithRetry, reservePorts, type MeshNode } from './harness.ts'

beforeEach(() => {
  vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') })
})
afterEach(() => { vi.unstubAllGlobals() })

const url = (p: number): string => `http://127.0.0.1:${String(p)}`
const post = async (target: string, body?: unknown, headers: Record<string, string> = {}): Promise<Record<string, any>> =>
  await globalThis.fetch(target, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(async r => await r.json() as Record<string, any>)

function ownSession(node: MeshNode, id: string): void {
  const agent = { id: SessionId(id), session: { events: [] as unknown[], title: node.name }, steer(): void {} } as unknown as Agent
  node.agents.agent = agent
  node.ctx.emit('agent/created', { agent })
}

/** The org B's state face currently mirrors for one peer. */
async function mirrored(node: MeshNode, peer: string): Promise<Array<{ name: string; members: string[] }>> {
  const state = await post(`${node.baseUrl}/__dsh_a2a/state`)
  return (state.peerOrg as Array<{ url: string; org: Array<{ name: string; members: string[] }> }> | undefined)?.find(row => row.url === peer)?.org ?? []
}

async function sweep(node: MeshNode): Promise<void> {
  await node.ctx.tools.get('a2a_teams')?.execute({}, { signal: new AbortController().signal, agent: node.agents.agent } as never)
}


/** A signed stand-in peer that records which paths it was POSTed. */
async function fakePeer(peers: string[]): Promise<{ server: Server; baseUrl: string; posts: string[]; envelope: (as?: string) => Record<string, string>; cardReads: () => number }> {
  const { privateKey } = generateKeyPairSync('ed25519')
  const card = signCard({ name: 'M', session: 'm-session', team: 'dsh', capabilities: {}, expiresAt: Date.now() + 3_600_000 } as never, privateKey)
  const posts: string[] = []
  let reads = 0
  const server = createServer((req, res) => {
    if (req.url === '/.well-known/agent-card.json') {
      reads += 1
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ...card, peers }))
      return
    }
    req.resume()
    req.on('end', () => {
      posts.push(req.url ?? '')
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  const base = url((server.address() as AddressInfo).port)
  const envelope = (as = base): Record<string, string> => {
    const ts = Date.now()
    return {
      'X-A2A-Caller': 'dsh',
      'X-A2A-Caller-Url': as,
      'X-A2A-Caller-Ts': String(ts),
      'X-A2A-Caller-Sig': sign(undefined, Buffer.from(JSON.stringify(['dsh', as, ts]), 'utf8'), privateKey).toString('base64'),
    }
  }
  return { server, baseUrl: base, posts, envelope, cardReads: () => reads }
}

describe('canvas single owner + mirror: change notification', () => {
  it('an owner-side change and a relayed edit both reach the mirror without waiting for the card TTL', async () => {
    const [a, b] = await bootWithRetry(async () => {
      const [pa, pb] = await reservePorts(2)
      const nodeA = await bootNode({ name: 'A', session: 'mesh-mirror-a', team: 'dsh', sessionNodes: true, port: pa, peers: [url(pb)] })
      try {
        const nodeB = await bootNode({ name: 'B', session: 'mesh-mirror-b', team: 'dsh', sessionNodes: true, port: pb, peers: [url(pa)], cardCacheTtlMs: 600_000 })
        return [nodeA, nodeB] as const
      } catch (error) {
        await nodeA.dispose()
        throw error
      }
    })
    const ids = { a: 'session-aaaaaaaa11112222', b: 'session-bbbbbbbb33334444' }
    ownSession(a, ids.a)
    ownSession(b, ids.b)
    try {
      await post(`${a.baseUrl}/__dsh_a2a/join`, { id: ids.a })
      await post(`${b.baseUrl}/__dsh_a2a/join`, { id: ids.b })
      // Warm both card caches once with a directory sweep (the a2a_teams tool):
      // bilateral seeds → each side holds the other's FULL card.
      await sweep(a)
      await sweep(b)
      await vi.waitFor(async () => { expect((await post(`${b.baseUrl}/__dsh_a2a/state`)).peerOrg?.some((row: { url: string }) => row.url === a.baseUrl) === true).toBe(true) }, { timeout: 4_000 })

      // 1. Owner-side create: B's mirror shows the new frame (ping, not TTL).
      expect((await post(`${a.baseUrl}/__dsh_a2a/canvas`, { action: 'create', name: '镜像队' })).ok).toBe(true)
      await vi.waitFor(async () => { expect((await mirrored(b, a.baseUrl)).some(e => e.name === '镜像队')).toBe(true) }, { timeout: 4_000 })

      // 2. Owner-side add-member: the member shows up in B's mirror.
      expect((await post(`${a.baseUrl}/__dsh_a2a/canvas`, { action: 'add-member', name: '镜像队', id: ids.a })).ok).toBe(true)
      await vi.waitFor(async () => { expect((await mirrored(b, a.baseUrl)).find(e => e.name === '镜像队')?.members.includes('dsh/aaaaaaaa') === true).toBe(true) }, { timeout: 4_000 })

      // 3. B edits A's team through the relay: the reply only proves the op
      // landed on the owner (the refresh runs detached, pr96-review P2-1);
      // B's mirror updates once the owner's canvas-changed ping or the local
      // detached refresh lands — settle it the same way as steps 2 and 4.
      const relayed = await post(`${b.baseUrl}/__dsh_a2a/fleet-canvas-op`, { peer: a.baseUrl, op: 'add-member', name: '镜像队', id: ids.b })
      expect(relayed.ok).toBe(true)
      await vi.waitFor(async () => { expect((await mirrored(b, a.baseUrl)).find(e => e.name === '镜像队')?.members.some(member=>/^dsh\/bbbbbbbb@[0-9a-f]{8}$/.test(member)) === true).toBe(true) }, { timeout: 4_000 })

      // 4. Removal propagates the same way (no tombstones: the owner's store is the truth).
      expect((await post(`${a.baseUrl}/__dsh_a2a/canvas`, { action: 'remove-member', name: '镜像队', id: (await mirrored(b,a.baseUrl)).find(e=>e.name==='镜像队')!.members.find(member=>member.startsWith('dsh/bbbbbbbb@')) })).ok).toBe(true)
      await vi.waitFor(async () => { expect((await mirrored(b, a.baseUrl)).find(e => e.name === '镜像队')?.members.some(member=>member.startsWith('dsh/bbbbbbbb@')) === false).toBe(true) }, { timeout: 4_000 })
    } finally {
      await a.dispose()
      await b.dispose()
    }
  }, 60_000)

  it('a tracked peer that is NOT linked is never pinged; unsigned and untracked pings are refused', async () => {
    // M is seeded by A, but M's card does not seed A back: tracked, not linked.
    const m = await fakePeer([])
    // X seeds nobody and nobody seeds X: a signed stranger.
    const x = await fakePeer([])
    const a = await bootNode({ name: 'A', session: 'mesh-mirror-c', team: 'dsh', sessionNodes: true, peers: [m.baseUrl] })
    try {
      await post(`${a.baseUrl}/__dsh_a2a/state`)
      expect((await post(`${a.baseUrl}/__dsh_a2a/canvas`, { action: 'create', name: '私有队' })).ok).toBe(true)
      await new Promise(r => setTimeout(r, 1_200))
      expect(m.posts).not.toContain('/a2a/canvas-changed')

      // No envelope at all: no caller URL, so not a tracked peer.
      expect(await post(`${a.baseUrl}/a2a/canvas-changed`, {})).toEqual({ ok: false, code: 'canvas-ping-peer', error: 'caller is not a tracked peer of this host', next: canvasPingRefusalNext('canvas-ping-peer') })
      // M's URL with a bad signature: tracked, so the claim is checked — and fails.
      const forged = await post(`${a.baseUrl}/a2a/canvas-changed`, {}, { ...m.envelope(), 'X-A2A-Caller-Sig': Buffer.alloc(64).toString('base64') })
      expect(forged.ok).toBe(false)
      expect(String(forged.error)).toMatch(/untrusted-origin/)
      expect(forged).toMatchObject({ code: 'untrusted-origin', next: canvasPingRefusalNext('untrusted-origin') })

      // A signed stranger is refused before A fetches anything from it.
      const before = x.cardReads()
      const stranger = await post(`${a.baseUrl}/a2a/canvas-changed`, {}, x.envelope())
      expect(stranger.ok).toBe(false)
      expect(String(stranger.error)).toMatch(/not a tracked peer/)
      expect(x.cardReads()).toBe(before)

      // A path under a tracked peer's origin is not that peer: refused, and nothing is fetched there.
      const readsM = m.cardReads()
      const pathed = await post(`${a.baseUrl}/a2a/canvas-changed`, {}, m.envelope(`${m.baseUrl}/probe1`))
      expect(pathed.ok).toBe(false)
      expect(m.cardReads()).toBe(readsM)

      // A tracked peer's signed ping is taken (it only makes A re-read M's card).
      const tracked = await post(`${a.baseUrl}/a2a/canvas-changed`, {}, m.envelope())
      expect(tracked).toMatchObject({ ok: true, refreshed: 1, deferred: 0 })
      // …and a second one inside the gap is deferred to a trailing refresh, never dropped.
      expect(await post(`${a.baseUrl}/a2a/canvas-changed`, {}, m.envelope())).toMatchObject({ ok: true, refreshed: 0, deferred: 1 })
    } finally {
      await a.dispose()
      m.server.close()
      x.server.close()
    }
  }, 60_000)
})
