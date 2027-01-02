import { tmpdir } from 'node:os'
import { mkdirSync, writeFileSync } from 'node:fs'
import { ownerRouteActions } from '../../src/superagent/host/owner-delegate-scope.ts'
import { join } from 'node:path'
import { mkdtempSync } from '../temp-dirs.ts'
import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apply, type Config } from '../../src/index.ts'

/**
 * #1450. Every a2a HTTP face registers through faces/route-policy.ts, which declares
 * the host policy `anonymous`: on a 0.3.0 host a route with no declared policy
 * requires the own browser session of the host, and none of the callers of a2a has one.
 * The policy hands admission back to the face. These cases run the real plugin on a
 * real web server over real HTTP and prove the hand-back opens nothing: each face
 * still refuses what it always refused, although every one of these routes is
 * reachable from off-host through the bridge.
 */

/** Fake agents registry: no live agent is needed for a refusal. */
class FakeAgentsService extends Service {
  agent: Agent | undefined
  constructor(ctx: Context) { super(ctx, 'agents') }
  requireInitiator(): Agent { throw new Error('no initiator in this fiber') }
  roots(): Agent[] { return [] }
  get(): Agent | undefined { return undefined }
}

/** A host home the temp-dir allocator owns and removes after the file (#1552). */
function tmpHome(): string {
  return mkdtempSync(join(tmpdir(), 'dsh-a2a-admission-'))
}

/** One config row with the owner key set: a keyed host is the deployment in #1450. */
function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    apiKey: 'sekrit', session: 'sess-1', team: 'dsh', routeTimeoutMs: 60_000, flushTimeoutMs: 300_000,
    announce: false, agentName: 'admission test node', peers: [], delegates: [], peerAllowlist: [], referralLearning: true,
    sessionNodes: false,
    stateColdRowsTtlMs: 5_000, cardCacheTtlMs: 60_000, cardCacheNegativeTtlMs: 30_000, remoteRowsTtlMs: 15_000,
    cardTtlMs: 172_800_000, dshHome: tmpHome(), ...overrides,
  } as Config
}

const get = (base: string, path: string, headers: Record<string, string> = {}): Promise<Response> =>
  globalThis.fetch(`${base}${path}`, { headers })

async function mount(overrides: Partial<Config> = {}): Promise<{ baseUrl: string; port: number; dispose: () => Promise<void> }> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(TimerService)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(FakeAgentsService)
  // The owner plane (state, user sessions, nodes, the superagent faces) is only mounted with sessionNodes on.
  apply(ctx, makeConfig({ sessionNodes: true, ...overrides }))
  const port = (ctx as unknown as { webServer: WebServer }).webServer.port
  const baseUrl = `http://127.0.0.1:${String(port)}`
  // The admin faces register once the plugin tree settles, which can be a tick after apply() returns.
  // A request sent before that gets the 404 of the web server itself and would test nothing: wait for a face.
  // The admin faces register once the plugin tree settles, which can be a tick after apply() returns.
  // A request sent before that gets the 404 of the web server itself and would test nothing: wait for a face.
  const ready = overrides.apiKey === '' ? 200 : 401
  await vi.waitFor(async () => { expect((await get(baseUrl, '/__dsh_a2a/state')).status).toBe(ready) }, { timeout: 5_000, interval: 20 })
  return {
    baseUrl,
    port,
    dispose: async () => { await ctx.fiber.dispose() },
  }
}

describe('#1450 the declared host policy does not open a face (real server, real HTTP)', () => {
  beforeEach(() => { vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('the decentralized client opens no socket') }) })
  afterEach(() => { vi.unstubAllGlobals() })

  it('does not register a disk route on an ordinary host, even with its owner key', async () => {
    const node = await mount()
    try {
      const res = await fetch(node.baseUrl + '/a2a/disk', {
        method: 'POST', headers: { 'X-API-Key': 'sekrit', 'Content-Type': 'application/json' }, body: '{}',
      })
      expect(res.status).toBe(404)
      expect(await res.text()).not.toContain('published identity')
      const link = await fetch(node.baseUrl + '/a2a/disk-sync', {
        method: 'POST', headers: { 'X-API-Key': 'sekrit', 'Content-Type': 'application/json' }, body: '{}',
      })
      expect(link.status).toBe(404)
      expect(await link.text()).not.toContain('published identity')
    } finally { await node.dispose() }
  })

  describe('the owner plane still needs the key', () => {
    for (const path of ['/__dsh_a2a/state', '/__dsh_a2a/user/sessions', '/__dsh_a2a/nodes']) {
      it(`${path}: no key is 401 naming the key, and a wrong key is 401`, async () => {
        const node = await mount({ sessionNodes: true })
        try {
          const bare = await get(node.baseUrl, path)
          expect(bare.status).toBe(401)
          expect(await bare.text()).toContain('X-API-Key required')
          const wrong = await get(node.baseUrl, path, { 'x-api-key': 'not-the-key' })
          expect(wrong.status).toBe(401)
          // With the right key the request is past the key gate. What it answers then is the business of the face
          // (the user-session faces refuse 503 when their audit line cannot be written), never the key refusal.
          const right = await get(node.baseUrl, path, { 'x-api-key': 'sekrit' })
          expect(right.status).not.toBe(401)
          expect(right.status).not.toBe(403)
        } finally { await node.dispose() }
      })
    }

    it('the state face answers the key holder with 200', async () => {
      const node = await mount()
      try {
        expect((await get(node.baseUrl, '/__dsh_a2a/state', { 'x-api-key': 'sekrit' })).status).toBe(200)
      } finally { await node.dispose() }
    })

    it('a session write without the key is refused and writes nothing', async () => {
      const node = await mount({ sessionNodes: true })
      try {
        const res = await globalThis.fetch(`${node.baseUrl}/__dsh_a2a/nodes`, { method: 'POST', body: JSON.stringify({ action: 'create', name: 'smuggled' }) })
        expect(res.status).toBe(401)
        expect(await res.json()).toMatchObject({ ok: false })
      } finally { await node.dispose() }
    })
  })

  describe('the signed host-to-host faces refuse what they always refused', () => {
    it('shared terminals have no route by default and never admit control keys or owner delegates alone', async () => {
      const path = '/a2a/terminal'
      const peer = path + '/peer'
      const dshHome = tmpHome()
      expect(ownerRouteActions({ method: 'POST', url: path })).toEqual([])
      expect(ownerRouteActions({ method: 'POST', url: peer })).toEqual([])
      const off = await mount({ dshHome })
      try {
        expect((await fetch(off.baseUrl + path, { method: 'POST' })).status).toBe(404)
        expect((await fetch(off.baseUrl + peer, { method: 'POST' })).status).toBe(404)
      } finally { await off.dispose() }
      mkdirSync(join(dshHome, 'a2a'), { recursive: true })
      writeFileSync(join(dshHome, 'a2a', 'shared-terminals.json'), '{"on":true}')
      const node = await mount({ dshHome })
      try {
        for (const token of ['', 'delegated']) {
          const res = await fetch(node.baseUrl + path, {
            method: 'POST', headers: { 'x-api-key': 'sekrit', ...(token ? { 'x-dsh-owner-delegate': token } : {}) },
            body: '{}',
          })
          expect(res.status).toBe(403)
          expect(await res.json()).toMatchObject({ ok: false, code: 'untrusted-origin', next: expect.any(String) })
          const forwarded = await fetch(node.baseUrl + peer, {
            method: 'POST', headers: { 'x-api-key': 'sekrit', ...(token ? { 'x-dsh-owner-delegate': token } : {}) },
            body: '{}',
          })
          expect(forwarded.status).toBe(404)
          expect(await forwarded.json()).toMatchObject({ ok: false, code: 'not-found', next: expect.any(String) })
        }
      } finally { await node.dispose() }
    })
    it('/a2a/direct: an unsigned delivery is refused, and nothing is routed', async () => {
      const node = await mount()
      try {
        const res = await globalThis.fetch(`${node.baseUrl}/a2a/direct`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hello: 'world' }) })
        expect(res.status).toBeGreaterThanOrEqual(400)
        expect(await res.text()).not.toContain('"ok":true')
      } finally { await node.dispose() }
    })

    it('/a2a/canvas-changed: a caller that is not a tracked peer is refused before any signature is read', async () => {
      const node = await mount()
      try {
        const res = await globalThis.fetch(`${node.baseUrl}/a2a/canvas-changed`, { method: 'POST', headers: { 'x-a2a-caller-url': 'https://stranger.example' }, body: '{}' })
        // The refusal is a JSON verdict in the body, not an HTTP error.
        expect(res.status).toBe(200)
        expect(await res.json()).toMatchObject({ ok: false, code: 'canvas-ping-peer' })
      } finally { await node.dispose() }
    })
  })

  describe('a query without knowledge of the task learns nothing', () => {
    it('answers unknown-task for a task that was never dispatched', async () => {
      const node = await mount()
      try {
        const res = await globalThis.fetch(`${node.baseUrl}/a2a/query`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ task_id: 'never-dispatched', fingerprint: 'guessed' }) })
        expect(res.status).toBe(200)
        expect(await res.json()).toMatchObject({ found: false, reason: 'unknown-task' })
      } finally { await node.dispose() }
    })
  })

  describe('the key is what a keyed host asks for; an unkeyed one keeps its old behavior', () => {
    it('with apiKey configured, loopback alone does not read the state face', async () => {
      const node = await mount()
      try {
        const res = await get(node.baseUrl, '/__dsh_a2a/state')
        expect(res.status).toBe(401)
        const body = await res.text()
        expect(body).toContain('X-API-Key required')
        // Nothing of the host leaks with the refusal.
        expect(body).not.toContain('sessions')
      } finally { await node.dispose() }
    })

    it('with no apiKey configured, the loopback caller keeps reading it as before (no behavior change)', async () => {
      const node = await mount({ apiKey: '' })
      try {
        const res = await get(node.baseUrl, '/__dsh_a2a/state')
        expect(res.status).toBe(200)
      } finally { await node.dispose() }
    })
  })
})

