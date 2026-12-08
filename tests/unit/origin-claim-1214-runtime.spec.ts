/**
 * #1214 run-level: the self-read verdict actually drives the signer.
 *
 * The older wiring spec pinned this by SOURCE TEXT, and the review showed that is not enough —
 * swapping the two branches of the key comparison survived every test. This one boots the real
 * plugin and reaches the read through the host's own door (GET /__dsh_a2a/net-doctor?peer=…),
 * which awaits the verdict before it reports. Both directions are covered, because a pin that
 * only ever sees refusal cannot tell "refused correctly" from "refuses always":
 *
 *   - another node's key at our own card URL -> the verdict names it (the live #1214 shape)
 *   - our own key at our own card URL        -> no verdict, signing continues
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKeyPairSync } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { apply, type Config } from '../../src/index.ts'
import { signCard } from '../../src/card.ts'

const OTHER = generateKeyPairSync('ed25519')
const otherCard = (): string => JSON.stringify(signCard({
  name: 'DeepSeek Harness A2A node', session: 'dsh-host-229da03c', team: 'dsh',
  capabilities: { route: true, async: true }, expiresAt: Date.now() + 3_600_000,
}, OTHER.privateKey))

let home = ''
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'a2a-1214-runtime-')) })
afterEach(() => { vi.unstubAllGlobals(); rmSync(home, { recursive: true, force: true }) })

const baseConfig = (overrides: Partial<Config>): Config => ({
  apiKey: '', originClaimWindow: true, session: 'sess-1', team: 'dsh',
  routeTimeoutMs: 60_000, flushTimeoutMs: 300_000, announce: true, agentName: 'test node',
  peers: [], delegates: [], peerAllowlist: [], referralLearning: true, sessionNodes: false,
  cardTtlMs: 3_600_000, dshHome: home, ...overrides,
} as Config)

/** Boot the plugin with a real web server and one configured peer, returning its port. */
async function boot(overrides: Partial<Config> = {}): Promise<{ ctx: Context; port: number }> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(TimerService)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  apply(ctx, baseConfig(overrides))
  const port = (ctx as unknown as { webServer: WebServer }).webServer.port
  return { ctx, port }
}

/** Drive the host's own link-check door, serving `cardAtOwnUrl` for the self-read. */
async function linkCheck(port: number, peer: string, cardAtOwnUrl: string | undefined) {
  const realFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (cardAtOwnUrl !== undefined && url.includes('/.well-known/agent-card.json')) {
      return { ok: true, status: 200, text: async () => cardAtOwnUrl } as unknown as Response
    }
    if (url.startsWith('http://127.0.0.1:' + String(port))) return realFetch(input, init)
    throw new Error('unreachable peer')
  })
  try {
    const response = await realFetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/net-doctor?peer=${encodeURIComponent(peer)}`, { method: 'GET' })
    return await response.json() as { peerCheck?: { status?: string; error?: string } }
  } finally { vi.unstubAllGlobals() }
}

describe('#1214 run-level: the self-read verdict drives the signer (attack + control)', () => {
  it('ATTACK: another node key at our own card URL makes the next signed push throw, naming the cause', async () => {
    const peer = 'http://127.0.0.1:9'
    const { ctx, port } = await boot({ peers: [peer] })
    try {
      const body = await linkCheck(port, peer, otherCard())
      const error = String(body.peerCheck?.error ?? '')
      expect(error).toContain('is not this host')
      expect(error).toContain('dsh-host-229da03c')
      expect(error).toMatch(/bad-sig/)
    } finally { await ctx.fiber.dispose() }
  })

  it('CONTROL: our OWN card at our own URL leaves signing intact (no refusal, the peer is just unreachable)', async () => {
    const peer = 'http://127.0.0.1:9'
    const { ctx, port } = await boot({ peers: [peer] })
    try {
      // Our own card is whatever this host serves; let it answer normally instead of substituting one.
      const body = await linkCheck(port, peer, undefined)
      const error = String(body.peerCheck?.error ?? '')
      expect(error).not.toContain('is not this host')
      expect(body.peerCheck?.status).toBe('unreachable')
    } finally { await ctx.fiber.dispose() }
  })

  it('RECOVER: foreign first, then our own — the doctor door reads fresh every time and the refusal lifts (#1214 review M5)', async () => {
    const peer = 'http://127.0.0.1:9'
    const { ctx, port } = await boot({ peers: [peer] })
    try {
      // Round 1: another node answers at our URL — the refusal is recorded.
      const refused = await linkCheck(port, peer, otherCard())
      expect(String(refused.peerCheck?.error ?? '')).toContain('is not this host')
      // Round 2, immediately: the operator fixed the address and OUR card answers now. The doctor
      // door must read FRESH (not serve the cached verdict), and the error must be gone.
      const recovered = await linkCheck(port, peer, undefined)
      const error = String(recovered.peerCheck?.error ?? '')
      expect(error).not.toContain('is not this host')
      expect(recovered.peerCheck?.status).toBe('unreachable')
    } finally { await ctx.fiber.dispose() }
  })
})
