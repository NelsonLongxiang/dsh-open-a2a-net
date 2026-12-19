/**
 * #282 S1: every refusal of `/__dsh_a2a/session-log` and `/__dsh_a2a/remote-session-log`
 * carries a `code` and one deterministic, non-leaking `next` step while preserving `ok: false`,
 * HTTP 200 and existing `error` text.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it } from 'vitest'
import { registerSessionLogFaces, sessionLogRefusalNext, type SessionLogFaceDeps } from '../../src/faces/session-log.ts'

const KNOWN_CODES = [
  'invalid-id',
  'list-failed',
  'tail-unavailable',
  'read-failed',
  'unknown-peer',
  'unknown-team',
  'missing-target',
  'session-not-found',
  'remote-unavailable',
] as const

type RouteHandler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>

function mount(overrides: Partial<SessionLogFaceDeps> = {}) {
  const routes = new Map<string, RouteHandler>()
  const webServer = {
    register(entry: { path: string; handler: RouteHandler }) {
      routes.set(entry.path, entry.handler)
      return () => { routes.delete(entry.path) }
    },
  }
  const deps: SessionLogFaceDeps = {
    ctx: { effect: (fn: () => unknown) => { fn() } } as unknown as SessionLogFaceDeps['ctx'],
    config: { team: 'local-zone' },
    controlRoute: h => h,
    scanSessionLogList: () => [{ id: 'sess-1', mtimeMs: 1, sizeBytes: 10 }],
    readSessionLogTail: id => ({ ok: true, id, messages: [{ role: 'user', text: 'hi' }] }),
    peerStore: { list: () => ['http://peer-a.test:4000'] },
    peerFetch: (async () => new Response(JSON.stringify({ ok: true, id: 's1', messages: [] }), { status: 200 })) as typeof globalThis.fetch,
    peerRequestHeaders: () => ({}),
    directoryPeerCandidates: async () => ['http://peer-a.test:4000'],
    memoizedCardFetch: () => async () => undefined,
    ...overrides,
  }
  registerSessionLogFaces(webServer as unknown as Parameters<typeof registerSessionLogFaces>[0], deps)

  async function call(pathWithQuery: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const pathname = new URL(pathWithQuery, 'http://x').pathname
    const handler = routes.get(pathname)
    if (handler === undefined) throw new Error(`route not registered: ${pathname}`)
    let status = 0
    let raw = ''
    const res = {
      writeHead(code: number) { status = code; return this },
      end(chunk?: string) { raw += chunk ?? '' },
    } as unknown as ServerResponse
    await handler({ url: pathWithQuery, method: 'GET', headers: {} } as IncomingMessage, res)
    return { status, body: JSON.parse(raw) as Record<string, unknown> }
  }

  return { call }
}

describe('#282 S1 session-log face refusal next steps', () => {
  it('sessionLogRefusalNext maps every known code to a distinct specific step and falls back cleanly', () => {
    const fallback = sessionLogRefusalNext('__unknown_code__')
    expect(fallback.length).toBeGreaterThan(10)
    const seen = new Set<string>()
    for (const code of KNOWN_CODES) {
      const next = sessionLogRefusalNext(code)
      expect(next, code).toBeTruthy()
      expect(next, code).not.toBe(fallback)
      expect(next, code).not.toMatch(/secret|token|password|\/Users\/|C:\\/i)
      seen.add(next)
    }
    expect(seen.size).toBe(KNOWN_CODES.length)
  })

  it('mapper switch arms and source refusal call sites match KNOWN_CODES exactly (no stray or unmapped refusals)', () => {
    const src = readFileSync(resolve(__dirname, '../../src/faces/session-log.ts'), 'utf8')
    const fnStart = src.indexOf('export function sessionLogRefusalNext')
    const fnEnd = src.indexOf('function refuse(', fnStart)
    const fnSrc = src.slice(fnStart, fnEnd)
    const arms = [...fnSrc.matchAll(/case\s+'([^']+)'\s*:/g)].map(m => m[1])
    expect([...arms].sort()).toEqual([...KNOWN_CODES].sort())

    // Every refusal call site in the route handlers must go through refuse('<known-code>', ...)
    const bodySrc = src.slice(src.indexOf('export function registerSessionLogFaces'))
    const refuseCodes = [...bodySrc.matchAll(/\brefuse\('([^']+)'/g)].map(m => m[1])
    expect(refuseCodes).toHaveLength(10)
    expect([...new Set(refuseCodes)].sort()).toEqual([...KNOWN_CODES].sort())

    // No raw { ok: false, error: ... } response leaves either route handler without next
    const rawOkFalse = [...bodySrc.matchAll(/finish\(\{\s*ok:\s*false|result\s*=\s*\{\s*ok:\s*false/g)]
    expect(rawOkFalse).toHaveLength(0)
  })

  it('local /__dsh_a2a/session-log covers all 4 refusal sites with code + next', async () => {
    // 1. invalid-id
    const m1 = mount()
    const badId = await m1.call('/__dsh_a2a/session-log?id=../escape')
    expect(badId.status).toBe(200)
    expect(badId.body).toEqual({
      ok: false,
      code: 'invalid-id',
      error: 'id is required',
      next: sessionLogRefusalNext('invalid-id'),
    })

    // 2. list-failed
    const m2 = mount({ scanSessionLogList: () => { throw new Error('EACCES') } })
    const listFail = await m2.call('/__dsh_a2a/session-log')
    expect(listFail.status).toBe(200)
    expect(listFail.body).toEqual({
      ok: false,
      code: 'list-failed',
      error: 'transcript list failed: EACCES',
      next: sessionLogRefusalNext('list-failed'),
    })

    // 3. tail-unavailable
    const m3 = mount({ readSessionLogTail: () => ({ ok: false, error: 'session not found' }) })
    const tailMiss = await m3.call('/__dsh_a2a/session-log?id=missing-1')
    expect(tailMiss.status).toBe(200)
    expect(tailMiss.body).toEqual({
      ok: false,
      code: 'tail-unavailable',
      error: 'session not found',
      next: sessionLogRefusalNext('tail-unavailable'),
    })

    // 4. read-failed
    const m4 = mount({ readSessionLogTail: () => { throw new Error('corrupt zstd') } })
    const readFail = await m4.call('/__dsh_a2a/session-log?id=broken-1')
    expect(readFail.status).toBe(200)
    expect(readFail.body).toEqual({
      ok: false,
      code: 'read-failed',
      error: 'transcript failed: corrupt zstd',
      next: sessionLogRefusalNext('read-failed'),
    })
  })

  it('remote /__dsh_a2a/remote-session-log covers all 6 refusal sites with code + next', async () => {
    // 5. invalid-id
    const m = mount()
    const badId = await m.call('/__dsh_a2a/remote-session-log?peer=http://peer-a.test:4000&id=a/b')
    expect(badId.status).toBe(200)
    expect(badId.body).toEqual({
      ok: false,
      code: 'invalid-id',
      error: 'id is required',
      next: sessionLogRefusalNext('invalid-id'),
    })

    // 6. unknown-peer
    const unknownPeer = await m.call('/__dsh_a2a/remote-session-log?peer=http://stranger.test:9999&id=s1')
    expect(unknownPeer.status).toBe(200)
    expect(unknownPeer.body).toEqual({
      ok: false,
      code: 'unknown-peer',
      error: 'unknown peer on this node — the proxy only reads tracked peers',
      next: sessionLogRefusalNext('unknown-peer'),
    })

    // 7. unknown-team
    const mNoTeam = mount({
      directoryPeerCandidates: async (_f, _t, failures) => { failures.push('peer down'); return [] },
    })
    const unknownTeam = await mNoTeam.call('/__dsh_a2a/remote-session-log?team=ghost/12345678')
    expect(unknownTeam.status).toBe(200)
    expect(unknownTeam.body).toEqual({
      ok: false,
      code: 'unknown-team',
      error: 'no directory candidate publishes team "ghost/12345678" (peer down)',
      next: sessionLogRefusalNext('unknown-team'),
    })

    // 8. missing-target
    const missingTarget = await m.call('/__dsh_a2a/remote-session-log')
    expect(missingTarget.status).toBe(200)
    expect(missingTarget.body).toEqual({
      ok: false,
      code: 'missing-target',
      error: 'team or peer is required',
      next: sessionLogRefusalNext('missing-target'),
    })

    // 9. session-not-found (team lookup returned no matching session id)
    const mNoSess = mount({
      peerFetch: (async () => new Response(JSON.stringify({ ok: true, sessions: [{ id: 'other-aaaa' }] }), { status: 200 })) as typeof globalThis.fetch,
    })
    const noSess = await mNoSess.call('/__dsh_a2a/remote-session-log?team=peer-zone/deadbeef')
    expect(noSess.status).toBe(200)
    expect(noSess.body).toEqual({
      ok: false,
      code: 'session-not-found',
      error: 'no readable session on this peer matches "peer-zone/deadbeef"',
      next: sessionLogRefusalNext('session-not-found'),
    })

    // 10. remote-unavailable (peer returned error / threw)
    const mRemoteFail = mount({
      peerFetch: (async () => new Response(JSON.stringify({ ok: false, error: 'forbidden' }), { status: 403 })) as typeof globalThis.fetch,
    })
    const remoteFail = await mRemoteFail.call('/__dsh_a2a/remote-session-log?peer=http://peer-a.test:4000&id=s1')
    expect(remoteFail.status).toBe(200)
    expect(remoteFail.body).toEqual({
      ok: false,
      code: 'remote-unavailable',
      error: 'remote log unavailable — http://peer-a.test:4000: forbidden',
      next: sessionLogRefusalNext('remote-unavailable'),
    })
  })
})
