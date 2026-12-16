// @vitest-environment node
/**
 * OriginClaim audience binding, end-to-end (docs/protocol/delivery-origin-auth.md
 * §2.1): A and B are linked (bilateral seeds); M is a third host A talks to.
 * An envelope A made for M, presented at B, names M's origin, so B refuses
 * it; the unbound form verifies anywhere only while the window is open on
 * both ends, and closes with it.
 */
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { bootNode, craftCard, reservePort, type MeshNode } from './harness.ts'

beforeEach(() => {
  vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') })
})
afterEach(() => { vi.unstubAllGlobals() })

const call = async (url: string, init: { body?: unknown; headers?: Record<string, string> } = {}): Promise<Record<string, any>> =>
  await globalThis.fetch(url, {
    method: init.body === undefined ? 'GET' : 'POST',
    headers: { ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }), ...init.headers },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  }).then(async r => {
    const text = await r.text()
    try { return JSON.parse(text) as Record<string, any> } catch (e) { throw new Error(`${url} -> HTTP ${String(r.status)} non-JSON: ${text.slice(0, 120)}`, { cause: e }) }
  })

/** M: a host with a valid card that records the headers it is sent. */
async function capturingHost() {
  const { card } = craftCard({ name: 'M', session: 'mesh-aud-m', team: 'mallory', expiresAt: Date.now() + 3_600_000 })
  const seen: IncomingHttpHeaders[] = []
  const server = createServer((req, res) => {
    seen.push(req.headers)
    const body = req.url === '/.well-known/agent-card.json' ? JSON.stringify(card) : JSON.stringify({ ok: true })
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) })
    res.end(body)
    req.resume()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    baseUrl: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    seen,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  }
}

/** The envelope headers of A's relayed canvas op to M. */
function capturedEnvelope(seen: IncomingHttpHeaders[]): Record<string, string> {
  const h = seen.find(headers => headers['x-a2a-caller-sig2'] !== undefined && headers['content-type'] === 'application/json')
  if (h === undefined) throw new Error('M saw no relayed canvas op')
  const out: Record<string, string> = {}
  for (const name of ['x-a2a-caller', 'x-a2a-caller-url', 'x-a2a-caller-ts', 'x-a2a-caller-aud', 'x-a2a-caller-sig2', 'x-a2a-caller-sig']) {
    const value = h[name]
    if (typeof value === 'string') out[name] = value
  }
  return out
}

const without = (headers: Record<string, string>, ...names: string[]): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).filter(([k]) => !names.includes(k)))

async function linkedPair(m: { baseUrl: string }, options: { aOpen: boolean; bOpen: boolean; superagent?: boolean }): Promise<[MeshNode, MeshNode]> {
  const portA = await reservePort()
  const portB = await reservePort()
  const a = await bootNode({ name: 'A', session: 'mesh-aud-a', team: 'dsh', sessionNodes: true, port: portA, originClaimUnboundWindow: options.aOpen, peers: [`http://127.0.0.1:${String(portB)}`, m.baseUrl] })
  const b = await bootNode({ name: 'B', session: 'mesh-aud-b', team: 'dsh', sessionNodes: true, port: portB, originClaimUnboundWindow: options.bOpen, ...(options.superagent ? { superagent: true } : {}), peers: [`http://127.0.0.1:${String(portA)}`] })
  return [a, b]
}

const teamsOf = async (n: MeshNode): Promise<string[]> =>
  ((await call(`${n.baseUrl}/__dsh_a2a/state`)).canvas?.teams as Array<{ name: string }>).map(t => t.name)

describe('OriginClaim audience binding (mesh)', () => {
  it('an envelope A made for M is wrong-audience at B; its unbound form is refused once B closes the window', async () => {
    const m = await capturingHost()
    const [a, b] = await linkedPair(m, { aOpen: true, bOpen: false })
    try {
      // The link is real: A regulates B through its relay (bound envelope).
      expect((await call(`${a.baseUrl}/__dsh_a2a/fleet-canvas-op`, { body: { peer: b.baseUrl, op: 'create', name: 'from-a' } })).ok).toBe(true)
      expect(await teamsOf(b)).toContain('from-a')
      // #64: the relayed op arrived bound and is counted that way under A.
      const fromA = (await call(`${b.baseUrl}/__dsh_a2a/state`) as { originClaimSources: { sources: Array<{ source: string; bound: number; unbound: number }> } }).originClaimSources.sources.find(row => row.source === new URL(a.baseUrl).origin)!
      expect(fromA.bound).toBeGreaterThanOrEqual(1)
      expect(fromA.unbound).toBe(0)

      // A sends M a canvas op of its own.
      await call(`${a.baseUrl}/__dsh_a2a/fleet-canvas-op`, { body: { peer: m.baseUrl, op: 'create', name: 'for-m' } })
      const forM = capturedEnvelope(m.seen)
      expect(forM['x-a2a-caller-aud']).toBe(m.baseUrl)

      const asBound = await call(`${b.baseUrl}/a2a/canvas-op`, { body: { op: 'create', name: 'other' }, headers: forM })
      expect(asBound.ok).toBe(false)
      expect(String(asBound.error)).toContain('wrong-audience')
      expect(String(asBound.next)).toContain('originClaimAudiences')

      const asUnbound = await call(`${b.baseUrl}/a2a/canvas-op`, { body: { op: 'create', name: 'other' }, headers: without(forM, 'x-a2a-caller-aud', 'x-a2a-caller-sig2') })
      expect(asUnbound.ok).toBe(false)
      expect(String(asUnbound.error)).toContain('unbound-closed')
      expect(String(asUnbound.next)).toMatch(/upgrade the caller.*X-A2A-Caller-Aud.*originClaimUnboundWindow/i)
      expect(await teamsOf(b)).not.toContain('other')

      // The card face reads the same verdict: the minimal card.
      const card = await call(`${b.baseUrl}/.well-known/agent-card.json`, { headers: forM })
      expect(card.sessionTeams).toBeUndefined()
      expect(card.canvasOrg).toBeUndefined()
      expect(await call(`${b.baseUrl}/__dsh_a2a/state`)).toMatchObject({
        unboundInbound: 0,
        boundMissInbound: 0,
        originClaimUnboundWindow: {
          open: false,
          hits: 0,
          boundMissHits: 0,
          health: { code: 'origin-claim-unbound-window-closed', ok: true, count: 0 },
        },
      })
    } finally {
      await a.dispose()
      await b.dispose()
      await m.close()
    }
  }, 60_000)

  it('a host behind a declared tunnel (originClaimUrl) answers to no loopback audience of its own', async () => {
    const portA = await reservePort()
    const portB = await reservePort()
    const a = await bootNode({ name: 'A', session: 'mesh-aud-ta', team: 'dsh', sessionNodes: true, port: portA, peers: [`http://127.0.0.1:${String(portB)}`] })
    const b = await bootNode({ name: 'B', session: 'mesh-aud-tb', team: 'dsh', sessionNodes: true, port: portB, originClaimUnboundWindow: false, originClaimUrl: `http://b.tunnel.test:${String(portB)}`, peers: [`http://127.0.0.1:${String(portA)}`] })
    try {
      // A dials B on loopback, as every tunnelled request arrives: B's audience is its tunnel URL only.
      const refused = await call(`${a.baseUrl}/__dsh_a2a/fleet-canvas-op`, { body: { peer: b.baseUrl, op: 'create', name: 'via-loopback' } })
      expect(refused.ok).toBe(false)
      expect(String(refused.error)).toContain('wrong-audience')
      expect(await teamsOf(b)).not.toContain('via-loopback')
    } finally {
      await a.dispose()
      await b.dispose()
    }
  }, 60_000)

  it('with both windows open the unbound form verifies at B (counted, the bound miss too); a sender with its window closed signs no unbound form', async () => {
    const m = await capturingHost()
    const [a, b] = await linkedPair(m, { aOpen: true, bOpen: true })
    try {
      await call(`${a.baseUrl}/__dsh_a2a/fleet-canvas-op`, { body: { peer: m.baseUrl, op: 'create', name: 'for-m' } })
      const forM = capturedEnvelope(m.seen)
      // Before any unbound hit, the open window reports zero hits and healthy status on /__dsh_a2a/state.
      expect(await call(`${b.baseUrl}/__dsh_a2a/state`)).toMatchObject({
        originClaimUnboundWindow: {
          open: true,
          hits: 0,
          boundMissHits: 0,
          windowHits: 0,
          lastHitAt: null,
          health: { code: 'origin-claim-unbound-window-ok', ok: true, count: 0 },
        },
      })
      // The open window is the legacy contract: the bound form misses at B,
      // the unbound one it also carries decides — as if Sig2 were stripped.
      expect((await call(`${b.baseUrl}/a2a/canvas-op`, { body: { op: 'create', name: 'other' }, headers: forM })).ok).toBe(true)
      expect(await call(`${b.baseUrl}/__dsh_a2a/state`)).toMatchObject({
        unboundInbound: 1,
        boundMissInbound: 1,
        originClaimUnboundWindow: {
          open: true,
          hits: 1,
          boundMissHits: 1,
          windowHits: 1,
          windowBoundMissHits: 1,
          health: { code: 'origin-claim-unbound-window-hit', ok: false, count: 1 },
        },
      })
      // #64: the state face names who missed and the origin it dialled — the entry to add to originClaimAudiences.
      expect((await call(`${b.baseUrl}/__dsh_a2a/state`) as { boundMissRecent: unknown[] }).boundMissRecent).toEqual([expect.objectContaining({ caller: 'dsh', audience: new URL(m.baseUrl).origin, count: 1 })])
      const unboundAtB = await call(`${b.baseUrl}/a2a/canvas-op`, { body: { op: 'create', name: 'other2' }, headers: without(forM, 'x-a2a-caller-aud', 'x-a2a-caller-sig2') })
      expect(unboundAtB.ok).toBe(true)
      const stateAfterTwo = await call(`${b.baseUrl}/__dsh_a2a/state`) as { originClaimUnboundWindow: { lastHitAt: string | null } }
      expect(stateAfterTwo).toMatchObject({
        unboundInbound: 2,
        boundMissInbound: 1,
        originClaimUnboundWindow: {
          open: true,
          hits: 2,
          boundMissHits: 1,
          windowHits: 2,
          windowBoundMissHits: 1,
          health: { code: 'origin-claim-unbound-window-hit', ok: false, count: 2 },
        },
      })
      expect(typeof stateAfterTwo.originClaimUnboundWindow.lastHitAt).toBe('string')
      // #64: by source — both replays count as the old form under A's verified origin.
      const bySource = (await call(`${b.baseUrl}/__dsh_a2a/state`) as { originClaimSources: { sources: Array<Record<string, unknown>> } }).originClaimSources.sources
      expect(bySource.filter(row => row.unbound !== 0)).toEqual([expect.objectContaining({ source: new URL(a.baseUrl).origin, team: 'dsh', verified: true, unbound: 2, noEnvelope: 0 })])
      // An unbound-only envelope (no audience at all) is no bound miss and adds no row.
      expect((await call(`${b.baseUrl}/__dsh_a2a/state`) as { boundMissRecent: unknown[] }).boundMissRecent).toHaveLength(1)
    } finally {
      await a.dispose()
      await b.dispose()
    }
    m.seen.length = 0
    const [a2, b2] = await linkedPair(m, { aOpen: false, bOpen: true })
    try {
      await call(`${a2.baseUrl}/__dsh_a2a/fleet-canvas-op`, { body: { peer: m.baseUrl, op: 'create', name: 'for-m' } })
      expect(capturedEnvelope(m.seen)['x-a2a-caller-sig']).toBeUndefined()
    } finally {
      await a2.dispose()
      await b2.dispose()
      await m.close()
    }
  }, 60_000)

  it('#64 step 2: default config and explicit false close both signing and receiving, while explicit true rolls back to legacy behavior', async () => {
    const m = await capturingHost()
    const portA = await reservePort()
    const portB = await reservePort()
    // 1. Omit originClaimUnboundWindow completely to exercise the shipped default (false).
    const a = await bootNode({ name: 'A', session: 'mesh-aud-def-a', team: 'dsh', sessionNodes: true, port: portA, peers: [`http://127.0.0.1:${String(portB)}`, m.baseUrl] })
    const b = await bootNode({ name: 'B', session: 'mesh-aud-def-b', team: 'dsh', sessionNodes: true, port: portB, peers: [`http://127.0.0.1:${String(portA)}`] })
    try {
      // Bound traffic between A and B still succeeds with the default closed window.
      expect((await call(`${a.baseUrl}/__dsh_a2a/fleet-canvas-op`, { body: { peer: b.baseUrl, op: 'create', name: 'bound-default' } })).ok).toBe(true)
      expect(await teamsOf(b)).toContain('bound-default')

      // Outbound from A with default config omits legacy v1 X-A2A-Caller-Sig.
      await call(`${a.baseUrl}/__dsh_a2a/fleet-canvas-op`, { body: { peer: m.baseUrl, op: 'create', name: 'for-m-def' } })
      const env = capturedEnvelope(m.seen)
      expect(env['x-a2a-caller-sig2']).toBeDefined()
      expect(env['x-a2a-caller-sig']).toBeUndefined()

      // Inbound at B reports closed state and refuses wrong-audience without falling back to v1.
      const wrongAud = await call(`${b.baseUrl}/a2a/canvas-op`, { body: { op: 'create', name: 'bad' }, headers: env })
      expect(wrongAud.ok).toBe(false)
      expect(String(wrongAud.error)).toContain('wrong-audience')
      expect(await call(`${b.baseUrl}/__dsh_a2a/state`)).toMatchObject({
        originClaimUnboundWindow: {
          open: false,
          hits: 0,
          boundMissHits: 0,
          health: { code: 'origin-claim-unbound-window-closed', ok: true, count: 0 },
        },
      })
    } finally {
      await a.dispose()
      await b.dispose()
    }

    // 2. Explicit originClaimUnboundWindow: false behaves identically to default (no v1 signature emitted, unbound refused).
    m.seen.length = 0
    const [aFalse, bFalse] = await linkedPair(m, { aOpen: false, bOpen: false })
    try {
      await call(`${aFalse.baseUrl}/__dsh_a2a/fleet-canvas-op`, { body: { peer: m.baseUrl, op: 'create', name: 'for-m-false' } })
      const envFalse = capturedEnvelope(m.seen)
      expect(envFalse['x-a2a-caller-sig2']).toBeDefined()
      expect(envFalse['x-a2a-caller-sig']).toBeUndefined()
      expect(await call(`${bFalse.baseUrl}/__dsh_a2a/state`)).toMatchObject({
        originClaimUnboundWindow: { open: false, health: { code: 'origin-claim-unbound-window-closed', ok: true } },
      })
      const refusedFalse = await call(`${bFalse.baseUrl}/a2a/canvas-op`, { body: { op: 'create', name: 'bad-false' }, headers: envFalse })
      expect(refusedFalse.ok).toBe(false)
      expect(String(refusedFalse.error)).toContain('wrong-audience')
    } finally {
      await aFalse.dispose()
      await bFalse.dispose()
    }

    // 3. Explicit originClaimUnboundWindow: true rolls back to legacy behavior: signs v1 and accepts unbound/bound-miss fallback.
    m.seen.length = 0
    const [aTrue, bTrue] = await linkedPair(m, { aOpen: true, bOpen: true })
    try {
      await call(`${aTrue.baseUrl}/__dsh_a2a/fleet-canvas-op`, { body: { peer: m.baseUrl, op: 'create', name: 'for-m-true' } })
      const envTrue = capturedEnvelope(m.seen)
      expect(envTrue['x-a2a-caller-sig2']).toBeDefined()
      expect(envTrue['x-a2a-caller-sig']).toBeDefined()

      // Bound-miss fallback via accompanying v1 signature succeeds on B.
      expect((await call(`${bTrue.baseUrl}/a2a/canvas-op`, { body: { op: 'create', name: 'rollback-miss' }, headers: envTrue })).ok).toBe(true)
      // Unbound-only v1 signature also succeeds on B.
      const v1Only = without(envTrue, 'x-a2a-caller-aud', 'x-a2a-caller-sig2')
      expect((await call(`${bTrue.baseUrl}/a2a/canvas-op`, { body: { op: 'create', name: 'rollback-v1' }, headers: v1Only })).ok).toBe(true)
      expect(await call(`${bTrue.baseUrl}/__dsh_a2a/state`)).toMatchObject({
        unboundInbound: 2,
        boundMissInbound: 1,
        originClaimUnboundWindow: {
          open: true,
          hits: 2,
          boundMissHits: 1,
          health: { code: 'origin-claim-unbound-window-hit', ok: false, count: 2 },
        },
      })
    } finally {
      await aTrue.dispose()
      await bTrue.dispose()
      await m.close()
    }
  }, 60_000)

  it('all peer faces (file channel, /a2a/log, /a2a/direct, /a2a/canvas-changed, /a2a/superagent-member) share actionable next guidance distinguishing unbound-closed vs wrong-audience', async () => {
    const m = await capturingHost()
    const [a, b] = await linkedPair(m, { aOpen: true, bOpen: false, superagent: true })
    try {
      // Join A's and B's sessions, prime B's cardCache with A's card, and put both in one canvas team so
      // /a2a/log, /a2a/direct, and /a2a/canvas-changed all pass caller/peer pre-checks and reach OriginClaim verification.
      const aJoined = await call(`${a.baseUrl}/__dsh_a2a/join`, { body: { id: a.agents.agent!.id } })
      await call(`${b.baseUrl}/__dsh_a2a/join`, { body: { id: b.agents.agent!.id } })
      const aHandle = String(aJoined.team)
      expect((await call(`${a.baseUrl}/__dsh_a2a/fleet-canvas-op`, { body: { peer: b.baseUrl, op: 'create', name: 'prime-cache' } })).ok).toBe(true)
      expect((await call(`${b.baseUrl}/__dsh_a2a/canvas`, { body: { action: 'add-member', name: 'prime-cache', id: b.agents.agent!.id } })).ok).toBe(true)
      expect((await call(`${b.baseUrl}/__dsh_a2a/canvas`, { body: { action: 'add-member', name: 'prime-cache', id: aHandle } })).ok).toBe(true)

      // Capture A's bound+v1 envelope made for M (wrong-audience at B; stripping aud+sig2 makes it unbound-closed at B).
      await call(`${a.baseUrl}/__dsh_a2a/fleet-canvas-op`, { body: { peer: m.baseUrl, op: 'create', name: 'for-m-faces' } })
      const wrongAudHeaders = capturedEnvelope(m.seen)
      const unboundHeaders = without(wrongAudHeaders, 'x-a2a-caller-aud', 'x-a2a-caller-sig2')

      const expectWrongAud = (res: Record<string, any>, face: string): void => {
        expect(res.ok === false || res.delivered === false, face).toBe(true)
        expect(String(res.error), face).toContain('wrong-audience')
        expect(String(res.next), face).toContain('originClaimAudiences')
      }
      const expectUnboundClosed = (res: Record<string, any>, face: string): void => {
        expect(res.ok === false || res.delivered === false, face).toBe(true)
        expect(String(res.error), face).toContain('unbound-closed')
        expect(String(res.next), face).toMatch(/upgrade the caller.*X-A2A-Caller-Aud.*originClaimUnboundWindow/i)
      }

      // 1. File channel: GET /a2a/blob
      const blobUrl = `${b.baseUrl}/a2a/blob?sha256=${'a'.repeat(64)}&caller_session=${encodeURIComponent(aHandle)}`
      expectWrongAud(await call(blobUrl, { headers: wrongAudHeaders }), '/a2a/blob wrong-audience')
      expectUnboundClosed(await call(blobUrl, { headers: unboundHeaders }), '/a2a/blob unbound-closed')

      // 2. Log face: GET /a2a/log
      const logUrl = `${b.baseUrl}/a2a/log?caller_session=${encodeURIComponent(aHandle)}`
      expectWrongAud(await call(logUrl, { headers: wrongAudHeaders }), '/a2a/log wrong-audience')
      expectUnboundClosed(await call(logUrl, { headers: unboundHeaders }), '/a2a/log unbound-closed')

      // 3. Direct delivery face: POST /a2a/direct
      const directBody = { team: 'zone/canvas/prime-cache', message: 'hi', caller_session: aHandle }
      expectWrongAud(await call(`${b.baseUrl}/a2a/direct`, { body: directBody, headers: wrongAudHeaders }), '/a2a/direct wrong-audience')
      expectUnboundClosed(await call(`${b.baseUrl}/a2a/direct`, { body: directBody, headers: unboundHeaders }), '/a2a/direct unbound-closed')

      // 4. Canvas change ping face: POST /a2a/canvas-changed
      expectWrongAud(await call(`${b.baseUrl}/a2a/canvas-changed`, { body: {}, headers: wrongAudHeaders }), '/a2a/canvas-changed wrong-audience')
      expectUnboundClosed(await call(`${b.baseUrl}/a2a/canvas-changed`, { body: {}, headers: unboundHeaders }), '/a2a/canvas-changed unbound-closed')

      // 5. Superagent signed face: POST /a2a/superagent-member
      expectWrongAud(await call(`${b.baseUrl}/a2a/superagent-member`, { body: { op: 'ping' }, headers: wrongAudHeaders }), '/a2a/superagent-member wrong-audience')
      expectUnboundClosed(await call(`${b.baseUrl}/a2a/superagent-member`, { body: { op: 'ping' }, headers: unboundHeaders }), '/a2a/superagent-member unbound-closed')
    } finally {
      await a.dispose()
      await b.dispose()
      await m.close()
    }
  }, 60_000)
})
