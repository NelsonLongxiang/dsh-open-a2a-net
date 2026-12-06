/**
 * #282 S1 (peer wire face): every refusal the peer routes give before delivery — `/a2a/canvas-op`,
 * `/a2a/log`, `/a2a/query`, `/a2a/direct` — carries one concrete `next` step from
 * `wireFaceRefusalNext`, while status, `error` and the numeric wire `code` stay exactly as before.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { apply, type Config } from '../../src/index.ts'
import { wireFaceRefusalNext, type WireRefusalKey } from '../../src/faces/wire.ts'
import { WIRE_ERROR_PAYLOAD_TOO_LARGE } from '../../src/transport-caps.ts'

const API_KEY = 'k-secret-wire-next'

class FakeAgentsService extends Service {
  agent: Agent | undefined
  constructor(ctx: Context) { super(ctx, 'agents') }
  requireInitiator(): Agent { throw new Error('no initiator in this fiber') }
  roots(): Agent[] { return this.agent === undefined ? [] : [this.agent] }
  get(id: Agent['id']): Agent | undefined { return this.agent !== undefined && this.agent.id === id ? this.agent : undefined }
}

function tmpHome(): string {
  const parent = join(process.cwd(), 'tmp')
  mkdirSync(parent, { recursive: true })
  return mkdtempSync(join(parent, 'dsh-a2a-wire-next-'))
}

function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    apiKey: '',
    originClaimWindow: true,
    session: 'sess-1',
    team: 'dsh',
    routeTimeoutMs: 60_000,
    flushTimeoutMs: 300_000,
    announce: false,
    agentName: 'test node',
    peers: [],
    delegates: [],
    peerAllowlist: [],
    referralLearning: true,
    sessionNodes: false,
    wakeJoinedOnBoot: false,
    wakePrewarmDelayMs: 0,
    wakePrewarmQuietMs: 0,
    wakeBootStaggerMs: 3_000,
    stateColdRowsTtlMs: 5_000,
    cardCacheTtlMs: 60_000,
    cardCacheNegativeTtlMs: 30_000,
    remoteRowsTtlMs: 15_000,
    cardTtlMs: 172_800_000,
    ...overrides,
    dshHome: overrides.dshHome ?? tmpHome(),
  }
}

async function mount(overrides: Partial<Config> = {}): Promise<{ base: string; dispose: () => Promise<void> }> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(TimerService)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(FakeAgentsService)
  apply(ctx, makeConfig(overrides))
  const port = (ctx as unknown as { webServer: WebServer }).webServer.port
  return { base: `http://127.0.0.1:${String(port)}`, dispose: async () => { await ctx.fiber.dispose() } }
}

async function call(url: string, init: RequestInit = {}): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await globalThis.fetch(url, init)
  return { status: response.status, json: await response.json() as Record<string, unknown> }
}

/** The refusal kept its old shape and gained exactly the mapped next step, with nothing secret in it. */
function expectNext(res: { status: number; json: Record<string, unknown> }, status: number, key: WireRefusalKey, error?: string | RegExp): void {
  expect(res.status).toBe(status)
  expect(typeof res.json.error).toBe('string')
  if (typeof error === 'string') expect(res.json.error).toBe(error)
  else if (error !== undefined) expect(String(res.json.error)).toMatch(error)
  expect(res.json.next).toBe(wireFaceRefusalNext(key))
  expect(String(res.json.next)).not.toMatch(/k-secret-wire-next|\/Users\/|\/home\/|C:\\|SECRET/i)
}

beforeEach(() => {
  vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('the decentralized client opens no socket') })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('wireFaceRefusalNext (#282 S1, peer wire face)', () => {
  const keys: WireRefusalKey[] = [
    'canvas-method', 'too-large', 'malformed', 'untrusted-origin', 'self-envelope', 'not-linked',
    'superagent-team', 'canvas-create', 'canvas-reserved', 'canvas-member', 'home-pin', 'member-refused',
    'canvas-name', 'canvas-op', 'internal', 'log-method', 'unauthorized', 'caller', 'log-id',
    'session-unavailable', 'team-message', 'task-id', 'recovery-consent', 'recovery-fence', 'router',
    'acceptance-unknown', 'cancel',
  ]

  it('gives every key its own actionable step, distinct from the fallback', () => {
    const fallback = wireFaceRefusalNext('some-future-refusal')
    expect(fallback.length).toBeGreaterThan(10)
    const seen = new Set<string>()
    for (const key of keys) {
      const next = wireFaceRefusalNext(key)
      expect(next.trim().length, key).toBeGreaterThan(10)
      expect(next, key).not.toBe(fallback)
      expect(next, key).not.toMatch(/apiKey=|\/Users\/|\/home\/|C:\\/)
      seen.add(next)
    }
    expect(seen.size).toBe(keys.length)
  })

  it('never tells a caller to resend when the outcome may already exist', () => {
    for (const key of ['recovery-fence', 'acceptance-unknown'] as const) {
      expect(wireFaceRefusalNext(key)).toMatch(/do not resend/)
      expect(wireFaceRefusalNext(key)).toContain('/a2a/query')
    }
  })
})

describe('/a2a/direct refusals before delivery carry next (#282 S1)', () => {
  it('malformed body, missing fields, bad task id, oversize body, idempotency conflict', async () => {
    const node = await mount()
    const direct = `${node.base}/a2a/direct`
    try {
      const malformed = await call(direct, { method: 'POST', body: 'not json' })
      expectNext(malformed, 400, 'malformed', 'malformed body')
      expect(malformed.json.code).toBe(-32000)

      const fields = await call(direct, { method: 'POST', body: JSON.stringify({ team: '', message: 'q' }) })
      expectNext(fields, 200, 'team-message', 'team and message are required')
      expect(fields.json.code).toBe(-32000)

      const badId = await call(direct, { method: 'POST', body: JSON.stringify({ team: 'dsh', message: 'q', task_id: 'bad\nid', caller_session: 'sess-1' }) })
      expectNext(badId, 200, 'task-id')
      expect(badId.json.task_status).toBe('TASK_STATE_FAILED')

      const big = await call(direct, { method: 'POST', body: JSON.stringify({ team: 'dsh', message: 'x'.repeat(600 * 1024) }) })
      expectNext(big, 413, 'too-large', 'payload too large')
      expect(big.json.code).toBe(WIRE_ERROR_PAYLOAD_TOO_LARGE)
    } finally {
      await node.dispose()
    }
  })

  it('a configured apiKey refuses an unkeyed delivery with the key step', async () => {
    const node = await mount({ apiKey: API_KEY })
    try {
      const res = await call(`${node.base}/a2a/direct`, { method: 'POST', body: JSON.stringify({ team: 'dsh', message: 'q' }) })
      expectNext(res, 401, 'unauthorized', /X-API-Key required on the delivery face/)
      expect(res.json.code).toBe(-32000)
    } finally {
      await node.dispose()
    }
  })
})

describe('/a2a/query refusals carry next (#282 S1)', () => {
  it('malformed and oversize bodies', async () => {
    const node = await mount()
    try {
      const malformed = await call(`${node.base}/a2a/query`, { method: 'POST', body: 'null' })
      expectNext(malformed, 400, 'malformed', 'malformed body')
      const big = await call(`${node.base}/a2a/query`, { method: 'POST', body: JSON.stringify({ task_id: 'x'.repeat(70_000) }) })
      expectNext(big, 413, 'too-large', 'payload too large')
      expect(big.json.code).toBe(WIRE_ERROR_PAYLOAD_TOO_LARGE)
    } finally {
      await node.dispose()
    }
  })
})

describe('/a2a/log refusals carry next (#282 S1)', () => {
  it('wrong method, missing key, anonymous caller', async () => {
    const keyed = await mount({ apiKey: API_KEY, teamScope: true })
    try {
      expectNext(await call(`${keyed.base}/a2a/log`, { method: 'POST', body: '{}' }), 405, 'log-method', 'GET is the only method on this face')
      const unkeyed = await call(`${keyed.base}/a2a/log?caller_session=dsh`)
      expectNext(unkeyed, 401, 'unauthorized', /X-API-Key required/)
      expect(unkeyed.json.code).toBe(-32000)
      // The admission rule's own step wins when it has one (task-auth nextOf); the face fallback otherwise.
      const anonymous = await call(`${keyed.base}/a2a/log`, { headers: { 'X-API-Key': API_KEY } })
      expect(anonymous.status).toBe(200)
      expect(anonymous.json.code).toBe(-32000)
      expect(String(anonymous.json.error)).toMatch(/caller_session is required/)
      expect(anonymous.json.next).toBe('send caller_session as your <zone>/<id8> handle (a2a-net does this for you)')
      const freeForm = await call(`${keyed.base}/a2a/log?caller_session=someone`, { headers: { 'X-API-Key': API_KEY } })
      expect(String(freeForm.json.error)).toMatch(/matches no node fact/)
      expect(typeof freeForm.json.next).toBe('string')
      expect(String(freeForm.json.next).length).toBeGreaterThan(10)
    } finally {
      await keyed.dispose()
    }
  })
})

describe('/a2a/canvas-op refusals carry next (#282 S1)', () => {
  it('wrong method, oversize body, unsigned envelope', async () => {
    const node = await mount()
    const op = `${node.base}/a2a/canvas-op`
    try {
      expectNext(await call(op, { method: 'GET' }), 200, 'canvas-method', 'POST required')
      expectNext(await call(op, { method: 'POST', body: JSON.stringify({ op: 'create', name: 'x'.repeat(17 * 1024) }) }), 413, 'too-large', 'payload too large')
      const unsigned = await call(op, { method: 'POST', body: JSON.stringify({ op: 'create', name: 'team-a' }) })
      expectNext(unsigned, 200, 'untrusted-origin', /untrusted-origin: OriginClaim verification failed/)
      expect(unsigned.json.code).toBe(-32000)
    } finally {
      await node.dispose()
    }
  })
})

