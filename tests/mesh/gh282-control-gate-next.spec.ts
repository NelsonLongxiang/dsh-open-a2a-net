// @vitest-environment node
/** #282 S1 R5: the shared control gate's refusals, on a real node: a code, one next step; status and error text unchanged. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { controlRefusalNext, type ControlRefusalCode } from '../../src/control-refusal.ts'
import { LayoutStore } from '../../src/layout-store.ts'
import { issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import { MAX_LAYOUT_BODY_BYTES } from '../../src/transport-caps.ts'
import { bootNode, tmpHome } from './harness.ts'

// This fixture reads HTTP refusals only: no node here starts the machine's ygl-trees (its bootstrap can outlive the node).
vi.mock('../../src/superagent/host/ygl-home.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/superagent/host/ygl-home.ts')>(),
  ensureTeamYglHome: async () => 'present',
  ensureTeamYglProject: async () => 'present',
}))

const agentId = 'session-eeeeffff11112222'
const key = 'fixture-control-key'
const CODES: readonly ControlRefusalCode[] = ['unauthorized', 'untrusted-origin', 'owner-delegate-scope', 'owner-delegate', 'on-behalf-of', 'too-large', 'malformed-body', 'text-corrupted', 'internal-error']

async function boot(apiKey: string) {
  const home = tmpHome()
  mkdirSync(join(home, 'a2a'), { recursive: true })
  const node = await bootNode({ home, name: 'gate-fixture', session: 'gate-fixture', team: 'test', agentId, apiKey, sessionNodes: true, superagent: true, silent: true })
  const send = async (path: string, body?: string, headers: Record<string, string> = {}) => {
    const res = await fetch(node.baseUrl + path, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...headers }, body })
    return { status: res.status, body: await res.json() as Record<string, unknown> }
  }
  return { home, node, send }
}
const delegate = (home: string) => issueOwnerDelegate(join(home, 'a2a', 'owner-delegates.json'), 'Reader', 1, {
  read: path => { try { return readFileSync(path, 'utf8') } catch { return undefined } },
  write: (path, value) => writeFileSync(path, value),
  random: () => ({ id: 'reader', token: 'fixture-reader-delegate' }),
  now: () => new Date(),
}, ['session.read']).token

describe('#282 S1 R5 control gate refusals', () => {
  it('each code has its own step, and none names a key value, a file or a host', () => {
    const steps = CODES.map(code => controlRefusalNext(code, 10))
    expect(new Set(steps).size).toBe(CODES.length)
    for (const step of steps) expect(step).not.toMatch(/fixture|dshod_|\/Users\/|C:\\|127\.0\.0\.1/)
  })

  it('each step names what the gate really asks for', () => {
    const said: Record<ControlRefusalCode, readonly string[]> = {
      unauthorized: ['X-API-Key', 'logged-in browser'],
      'untrusted-origin': ['another site', 'apiKey', 'loopback', 'logged-in browser'],
      'owner-delegate-scope': ['delegate whose scope covers', 'logged-in browser'],
      'owner-delegate': ['unknown, revoked or expired', 'a2a-net user pair'],
      'on-behalf-of': ['valid id and name'],
      'too-large': ['at most 10 bytes'],
      'malformed-body': ['one JSON object', 'not an array, a string or null'],
      'text-corrupted': ['UTF-8', 'nothing was stored'],
      'internal-error': ['"control route failed"'],
    }
    for (const code of CODES) for (const part of said[code]) expect(controlRefusalNext(code, 10), code).toContain(part)
  })

  it('a keyed node: no key is 401, another site 403, a delegate outside its scope 403', async () => {
    const { home, node, send } = await boot(key)
    try {
      for (const headers of [{}, { 'x-api-key': 'wrong' }] as const)
        expect(await send('/__dsh_a2a/state', undefined, headers)).toEqual({ status: 401, body: { code: 'unauthorized', error: 'unauthorized: X-API-Key required', next: controlRefusalNext('unauthorized') } })
      expect(await send('/__dsh_a2a/state', undefined, { 'sec-fetch-site': 'cross-site' }))
        .toEqual({ status: 403, body: { code: 'untrusted-origin', error: 'forbidden: untrusted origin', next: controlRefusalNext('untrusted-origin') } })
      expect(await send('/__dsh_a2a/user/session/prompt', '{}', { 'x-dsh-owner-delegate': delegate(home) }))
        .toEqual({ status: 403, body: { ok: false, status: 403, code: 'owner-delegate-scope', error: '此操作不在属主委托的动作范围内。', next: controlRefusalNext('owner-delegate-scope') } })
      const ok = await send('/__dsh_a2a/state', undefined, { 'x-api-key': key })
      expect(ok.status).toBe(200)
      expect(ok.body).not.toHaveProperty('next')
    } finally { await node.dispose() }
  })

  it('a node without a key refuses a forwarded caller and says what lets one in', async () => {
    const { node, send } = await boot('')
    try {
      expect(await send('/__dsh_a2a/state', undefined, { 'x-forwarded-for': '203.0.113.9' }))
        .toEqual({ status: 403, body: { code: 'untrusted-origin', error: 'forbidden: untrusted origin', next: controlRefusalNext('untrusted-origin') } })
      expect((await send('/__dsh_a2a/state')).status).toBe(200)
    } finally { await node.dispose() }
  })

  it('bodies the gate will not hand on: too large (each route says its own cap), not an object, damaged text', async () => {
    const { node, send } = await boot('')
    try {
      expect(await send('/__dsh_a2a/join', JSON.stringify({ id: 'x'.repeat(10_001) })))
        .toEqual({ status: 413, body: { error: 'payload too large', code: expect.any(Number), next: controlRefusalNext('too-large', 10_000) } })
      expect((await send('/__dsh_a2a/canvas-layout', JSON.stringify({ action: 'x'.repeat(MAX_LAYOUT_BODY_BYTES) }))).body.next)
        .toBe(controlRefusalNext('too-large', MAX_LAYOUT_BODY_BYTES))
      for (const body of ['{', '[1]', '"text"', 'null'])
        expect(await send('/__dsh_a2a/join', body), body).toEqual({ status: 400, body: { code: 'malformed-body', error: 'malformed body', next: controlRefusalNext('malformed-body') } })
      expect(await send('/__dsh_a2a/join', JSON.stringify({ id: 'session-\uFFFD' })))
        .toEqual({ status: 422, body: { error: expect.stringContaining('undecodable'), code: -32006, next: controlRefusalNext('text-corrupted') } })
    } finally { await node.dispose() }
  })

  it('a handler that throws is a 500 with the log line to read', async () => {
    const { node, send } = await boot('')
    const broken = vi.spyOn(LayoutStore.prototype, 'reset').mockImplementation(() => { throw new Error('disk full') })
    try {
      expect(await send('/__dsh_a2a/canvas-layout', JSON.stringify({ action: 'reset' })))
        .toEqual({ status: 500, body: { code: 'internal-error', error: 'internal error', next: controlRefusalNext('internal-error') } })
      expect(readFileSync('src/index.ts', 'utf8')).toContain("logger.warn('control route failed: %s'")
    } finally { broken.mockRestore(); await node.dispose() }
  })
})
