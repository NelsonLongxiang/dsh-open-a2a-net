// @vitest-environment node
/**
 * #282 S1 continuation: every refusal in `src/faces/nodes.ts` (`/__dsh_a2a/nodes`) includes a
 * concrete, actionable `code` + `next` step mapped via `nodeFaceRefusalNext(code)`, preserving
 * existing refusal status/error fields and leaking no API keys or local file paths.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  identityVerdict,
  nodeAction,
  nodeFaceRefusalNext,
  nodeView,
  registerNodeFaces,
} from '../../src/faces/nodes.ts'
import { NODE_CAP, NodeStore } from '../../src/node-store.ts'
import { createNodeBinder, NodeBindings } from '../../src/node-bind.ts'
import { NodeTasks } from '../../src/node-tasks.ts'
import { NodeReviewQueue } from '../../src/node-self.ts'

const API_KEY = 'k-secret-nodes-next'

function expectRefusal(
  res: { status: number; json: Record<string, unknown> },
  status: number,
  code: string,
): void {
  expect(res.status).toBe(status)
  expect(res.json.ok).toBe(false)
  expect(res.json.code).toBe(code)
  expect(typeof res.json.error).toBe('string')
  expect(String(res.json.error).length).toBeGreaterThan(0)
  expect(res.json.next).toBe(nodeFaceRefusalNext(code))
  expect(res.json.next).not.toBe(nodeFaceRefusalNext('__unknown_fallback__'))
  expect(typeof res.json.next).toBe('string')
  expect(String(res.json.next).trim().length).toBeGreaterThan(10)
  expect(String(res.json.next)).not.toMatch(/k-secret-nodes-next|\/Users\/|C:\\|SECRET/i)
}

describe('nodeFaceRefusalNext & identityVerdict (#282 S1)', () => {
  it('returns distinct actionable next steps for every known refusal code and a safe fallback for unknown codes', () => {
    const knownCodes = [
      'method',
      'api-key-required',
      'unauthorized',
      'body',
      'action',
      'layer',
      'review-not-found',
      'bad-request',
      'not-found',
      'conflict',
      'quota',
      'cap',
      'unavailable',
      'internal-error',
    ]
    const fallback = nodeFaceRefusalNext('some-future-code')
    expect(fallback.length).toBeGreaterThan(10)
    const mapped = new Set<string>()
    for (const code of knownCodes) {
      const next = nodeFaceRefusalNext(code)
      expect(next.length).toBeGreaterThan(10)
      expect(next).not.toBe(fallback)
      mapped.add(next)
    }
    expect(mapped.size).toBe(knownCodes.length)
  })

  it('returns code and next directly from identityVerdict on 403 and 401', () => {
    const eq = (a: string, b: string): boolean => a === b
    const noKey = identityVerdict('', 'anything', eq)
    expect(noKey.ok).toBe(false)
    if (!noKey.ok) {
      expect(noKey.status).toBe(403)
      expect(noKey.code).toBe('api-key-required')
      expect(noKey.next).toBe(nodeFaceRefusalNext('api-key-required'))
    }
    const badKey = identityVerdict(API_KEY, 'wrong', eq)
    expect(badKey.ok).toBe(false)
    if (!badKey.ok) {
      expect(badKey.status).toBe(401)
      expect(badKey.code).toBe('unauthorized')
      expect(badKey.next).toBe(nodeFaceRefusalNext('unauthorized'))
    }
    expect(identityVerdict(API_KEY, API_KEY, eq)).toEqual({ ok: true })
  })
})

describe('/__dsh_a2a/nodes refusal next coverage (#282 S1)', () => {
  let server: Server
  let base = ''
  let dir = ''
  let currentApiKey = API_KEY
  let routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
  let effects: Array<() => unknown> = []
  let store: NodeStore
  let bindings: NodeBindings
  let tasks: NodeTasks
  let reviews: NodeReviewQueue
  let binder: ReturnType<typeof createNodeBinder>

  async function call(
    method: string,
    path: string,
    headers: Record<string, string> = { 'X-API-Key': API_KEY },
    rawBody?: string,
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await fetch(base + path, {
      method,
      headers: { ...(rawBody !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      ...(rawBody !== undefined ? { body: rawBody } : {}),
    })
    const text = await res.text()
    return { status: res.status, json: (text === '' ? {} : JSON.parse(text)) as Record<string, unknown> }
  }

  function post(body: unknown, headers: Record<string, string> = { 'X-API-Key': API_KEY }) {
    return call('POST', '/__dsh_a2a/nodes', headers, JSON.stringify(body))
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'nodes-face-next-'))
    currentApiKey = API_KEY
    store = new NodeStore(dir)
    bindings = new NodeBindings(dir)
    reviews = new NodeReviewQueue(dir)
    const logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }
    tasks = new NodeTasks(dir, {
      probe: async () => ({ kind: 'unchanged' as const }),
      logger,
      onSettled: () => undefined,
    })
    binder = createNodeBinder({
      store,
      bindings,
      logger,
      joined: () => true,
      joinedList: () => [],
      archived: () => false,
      live: () => undefined,
      tasksText: () => '',
      pendingReminders: () => [],
    })
    effects = []
    routes = new Map()
    const webServer = {
      register: (r: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) => {
        routes.set(r.path, r.handler)
        return () => undefined
      },
    }
    registerNodeFaces(webServer as never, {
      ctx: { effect: (fn: () => () => unknown) => effects.push(fn()) } as never,
      logger,
      nodeStore: store,
      bindings,
      binder,
      tasks,
      reviews,
      apiKey: () => currentApiKey,
      secretEqual: (a, b) => a === b,
      controlRoute: handler => handler,
      readJsonBody: (req, _res, use) => {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          use((text ? JSON.parse(text) : {}) as { readonly id?: unknown; readonly name?: unknown; readonly action?: unknown })
        })
      },
    })
    server = createServer((req, res) => {
      const handler = routes.get(new URL(req.url ?? '/', 'http://x').pathname)
      if (handler === undefined) { res.writeHead(404); res.end(); return }
      handler(req, res)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`
  })

  afterEach(async () => {
    effects.forEach(dispose => dispose())
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  it('adds code and next to method, auth, GET not-found, and POST validation/domain refusals', async () => {
    // 405 method
    expectRefusal(await call('DELETE', '/__dsh_a2a/nodes'), 405, 'method')
    expectRefusal(await call('PUT', '/__dsh_a2a/nodes'), 405, 'method')

    // 403 api-key-required when host apiKey is empty
    currentApiKey = ''
    expectRefusal(await post({ action: 'create', name: 'n-1' }, {}), 403, 'api-key-required')
    currentApiKey = API_KEY

    // 401 unauthorized when X-API-Key missing or wrong
    expectRefusal(await post({ action: 'create', name: 'n-1' }, {}), 401, 'unauthorized')
    expectRefusal(await post({ action: 'create', name: 'n-1' }, { 'X-API-Key': 'wrong' }), 401, 'unauthorized')

    // 404 not-found on GET ?name=
    expectRefusal(await call('GET', '/__dsh_a2a/nodes?name=missing-node'), 404, 'not-found')
    const directMissing = nodeView(store, bindings, binder, tasks, reviews, 'missing-node')
    expectRefusal({ status: directMissing.status, json: directMissing.payload }, 404, 'not-found')

    // 400 body on non-object JSON
    for (const raw of ['null', '[]', '42']) {
      expectRefusal(await call('POST', '/__dsh_a2a/nodes', { 'X-API-Key': API_KEY }, raw), 400, 'body')
    }

    // 400 action on unsupported action
    expectRefusal(await post({ action: 'bogus' }), 400, 'action')

    // 400 layer on rollback with invalid layer
    expectRefusal(await post({ action: 'rollback', name: 'n-1', layer: 'CORE', to: 1 }), 400, 'layer')

    // 404 not-found on track / archive / unbind
    expectRefusal(await post({ action: 'track', name: 'missing-node', ref: 'o/r#1' }), 404, 'not-found')
    expectRefusal(await post({ action: 'archive', name: 'missing-node' }), 404, 'not-found')
    expectRefusal(await post({ action: 'unbind', session: 'session-missing' }), 404, 'not-found')

    // 404 review-not-found on review-approve
    expectRefusal(await post({ action: 'review-approve', id: 'rev-missing' }), 404, 'review-not-found')

    // 400 bad-request on invalid name, rename, and review-reject without string id
    expectRefusal(await post({ action: 'create', name: 'BAD!' }), 400, 'bad-request')
    expectRefusal(await post({ action: 'review-reject', id: 123 }), 400, 'bad-request')

    // Create a valid node and seed v1 core so we can trigger update rename, CAS conflict, and quota
    const created = await post({ action: 'create', name: 'dev-1' })
    expect(created.status).toBe(200)
    expectRefusal(await post({ action: 'update', name: 'dev-1', rename: 'dev-2' }), 400, 'bad-request')
    expectRefusal(await post({ action: 'create', name: 'dev-1' }), 409, 'conflict')

    const v1 = await post({ action: 'write-core', name: 'dev-1', text: '身份：开发席', reason: 'seed', expected_sha256: '' })
    expect(v1.status).toBe(200)
    expectRefusal(await post({ action: 'write-core', name: 'dev-1', text: 'x', reason: 'r', expected_sha256: '' }), 409, 'conflict')
    expectRefusal(await post({ action: 'write-mutable', name: 'dev-1', sections: { 当前状态: 'x'.repeat(1001) }, reason: 'r', expected_sha256: '' }), 413, 'quota')

    // 409 conflict on review-approve when parked item expected_sha256 is stale
    expect((await post({ action: 'write-mutable', name: 'dev-1', sections: { 当前状态: 'v1' }, reason: 'seed', expected_sha256: '' })).status).toBe(200)
    const queued = reviews.add({
      node: 'dev-1',
      section: '当前状态',
      text: 'proposed',
      reason: 'self-update',
      expected_sha256: 'stale-sha',
      session: 'session-remote',
      via: 'a2a-direct',
    })
    expect(queued.ok).toBe(true)
    if (queued.ok) {
      expectRefusal(await post({ action: 'review-approve', id: queued.value.id }), 409, 'conflict')
    }
  })

  it('adds code and next to cap, unavailable, and GET/POST internal-error refusals', async () => {
    // 409 cap when NODE_CAP is reached on a real NodeStore
    const capDir = mkdtempSync(join(tmpdir(), 'nodes-face-cap-'))
    const capStore = new NodeStore(capDir)
    for (let i = 0; i < NODE_CAP; i++) {
      expect(capStore.create({ name: `node-${String(i)}` }, 'human:owner').ok).toBe(true)
    }
    const capped = nodeAction(capStore, binder, tasks, reviews, { action: 'create', name: 'node-overflow' })
    expectRefusal({ status: capped.status, json: capped.payload }, 409, 'cap')

    // 503 unavailable when real NodeStore is read-only (corrupt nodes.json)
    const roDir = mkdtempSync(join(tmpdir(), 'nodes-face-ro-'))
    writeFileSync(join(roDir, 'nodes.json'), '{not-json')
    const roStore = new NodeStore(roDir)
    const unavailable = nodeAction(roStore, binder, tasks, reviews, { action: 'create', name: 'dev-ro' })
    expectRefusal({ status: unavailable.status, json: unavailable.payload }, 503, 'unavailable')

    // 500 internal-error on GET async rejection (binder.assembled rejects)
    expect((await post({ action: 'create', name: 'err-1' })).status).toBe(200)
    expect((await post({ action: 'write-core', name: 'err-1', text: 'core', reason: 'seed', expected_sha256: '' })).status).toBe(200)
    expect((await post({ action: 'write-mutable', name: 'err-1', sections: { 当前状态: 'ok' }, reason: 'seed', expected_sha256: '' })).status).toBe(200)
    expect((await post({ action: 'bind', name: 'err-1', session: 'session-err1' })).status).toBe(200)
    vi.spyOn(binder, 'assembled').mockRejectedValueOnce(new Error('assembled boom'))
    expectRefusal(await call('GET', '/__dsh_a2a/nodes'), 500, 'internal-error')

    // 500 internal-error on GET sync throw (store.get throws)
    vi.spyOn(store, 'get').mockImplementationOnce(() => { throw new Error('get boom') })
    expectRefusal(await call('GET', '/__dsh_a2a/nodes?name=err-1'), 500, 'internal-error')

    // 500 internal-error on POST throw (store.create throws)
    vi.spyOn(store, 'create').mockImplementationOnce(() => { throw new Error('create boom') })
    expectRefusal(await post({ action: 'create', name: 'err-2' }), 500, 'internal-error')
  })
})
