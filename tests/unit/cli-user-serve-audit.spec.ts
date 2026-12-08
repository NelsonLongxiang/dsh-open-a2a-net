// @vitest-environment node
/** #951: `user serve` `/delegates/audit` against the host's real owner-delegate route, not a mock that echoes the path. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startUserServe } from '../../cli/user-serve.mjs'
import { registerOwnerDelegateFaces } from '../../src/faces/superagent.ts'
import { mkdtempSync } from '../temp-dirs.ts'
import { cliEnv } from '../mesh/harness.ts'

type Handler = (req: unknown, res: unknown) => void
const KEY = 'fixture-control-key', TOKEN = 'dshod_audit_fixture_0123456789abcdef'
const row = (n: number, id: string) => ({ at: `2026-12-0${String(n)}T00:00:00.000Z`, id, name: `name-${id}`, method: 'GET', path: '/__dsh_a2a/user/sessions', action: 'session.list' })
let server: Server, base = '', dir = '', seen: string[] = []

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'serve-audit-'))
  writeFileSync(join(dir, 'owner-delegates-audit.jsonl'), [row(1, 'del-a'), row(2, 'del-b'), row(3, 'del-a'), row(4, 'del-b')].map(r => JSON.stringify(r)).join('\n') + '\n')
  const routes = new Map<string, Handler>()
  seen = []
  registerOwnerDelegateFaces({ register: (r: { path: string; handler: Handler }) => { routes.set(r.path, r.handler); return () => {} } } as never, {
    ctx: { effect: (fn: () => unknown) => fn(), get: () => undefined } as never,
    // The host's control route asks for the control key.
    controlRoute: fn => (req, res) => { if (req.headers['x-api-key'] !== KEY) { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end('{"ok":false,"code":"unauthorized"}'); return } fn(req, res) },
    readJsonBody: () => {},
    ownerDelegatesPath: join(dir, 'owner-delegates.json'),
  })
  // Exact-path routing, as the host registers these faces.
  server = createServer((req, res) => {
    seen.push(req.url ?? '')
    const handler = routes.get((req.url ?? '').split('?')[0]!)
    if (handler === undefined) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"ok":false,"code":"no-route"}'); return }
    handler(req, res)
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
})
afterEach(async () => { await new Promise(resolve => server.close(resolve)) })

async function served(query: string, key: string = KEY): Promise<{ status: number; json: Record<string, unknown> }> {
  const tokenFile = join(dir, 'serve.token')
  const daemon = await startUserServe({ port: 0, tokenFile, readBook: () => ({ homes: { [base]: { token: TOKEN, key, name: 'coach' } } }), log: () => {} })
  try {
    const res = await fetch(`${daemon.url}/nodes/coach/delegates/audit${query}`, { headers: { Authorization: `Bearer ${readFileSync(tokenFile, 'utf8').trim()}` } })
    return { status: res.status, json: await res.json() as Record<string, unknown> }
  } finally { await daemon.close() }
}
const ids = (json: Record<string, unknown>) => (json.audit as Array<{ at: string; id: string }>).map(r => `${r.id}@${r.at.slice(8, 10)}`)

describe('#951 user serve: delegate audit through the host route', () => {
  it('returns the audit rows, newest first, and nothing else from the listing', async () => {
    const out = await served('')
    expect(out.status).toBe(200)
    expect(Object.keys(out.json).sort()).toEqual(['audit', 'ok'])
    expect(ids(out.json)).toEqual(['del-b@04', 'del-a@03', 'del-b@02', 'del-a@01'])
  })
  it('filters by delegate and limits, under delegate or the earlier delegate_id; other parameters are dropped', async () => {
    expect(ids((await served('?delegate=del-a&limit=1&evil=1')).json)).toEqual(['del-a@03'])
    expect(seen.at(-1)).toBe('/__dsh_a2a/owner-delegates?audit=1&delegate=del-a&limit=1')
    expect(ids((await served('?delegate_id=del-b')).json)).toEqual(['del-b@04', 'del-b@02'])
  })
  it("passes the host's refusals through", async () => {
    expect(await served('?limit=0')).toMatchObject({ status: 400, json: { ok: false, code: 'limit' } })
    expect(await served('', 'wrong-key')).toMatchObject({ status: 401, json: { ok: false } })
  })
})

describe('#951 user delegates audit', () => {
  const cli = (...args: string[]): Promise<{ code: number | null; out: string; err: string }> => new Promise(resolve => {
    const identity = join(dir, 'identity')
    mkdirSync(identity, { recursive: true })
    writeFileSync(join(identity, 'owner-delegates.json'), JSON.stringify({ homes: { [base]: { token: TOKEN } } }), { mode: 0o600 })
    const child = spawn(process.execPath, [join(process.cwd(), 'cli/a2a.mjs'), 'user', 'delegates', ...args, '--home', base, '--key', KEY], { env: cliEnv(identity) })
    let out = '', err = ''
    child.stdout.on('data', c => { out += String(c) }); child.stderr.on('data', c => { err += String(c) })
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000)
    child.on('close', code => { clearTimeout(timer); resolve({ code, out, err }) })
  })
  it('prints one line per row, newest first, filtered and limited by the host', async () => {
    const r = await cli('audit', '--delegate', 'del-a', '--limit', '1')
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    expect(r.out + r.err).not.toContain('dshod_')
    expect(r.out.trim().split('\n')).toEqual(['2026-12-03T00:00:00.000Z  del-a  name-del-a  GET /__dsh_a2a/user/sessions  action=session.list'])
    expect(seen.at(-1)).toBe('/__dsh_a2a/owner-delegates?audit=1&delegate=del-a&limit=1')
  })
  it('--json answers the audit rows only, and no rows is said in words', async () => {
    const json = await cli('audit', '--limit', '2', '--json')
    expect(JSON.parse(json.out)).toEqual({ ok: true, audit: [row(4, 'del-b'), row(3, 'del-a')] })
    expect((await cli('audit', '--delegate', 'nobody')).out).toContain('no audit rows')
  })
  it.each([[['audit', '--limit', '0']], [['audit', '--limit', 'ten']], [['audit', '--delegate', ' ']], [['audit', 'extra']], [['other']]])('%j is a usage error before any request', async args => {
    const r = await cli(...args)
    expect(r.code).toBe(2)
    expect(seen).toEqual([])
  })
})
