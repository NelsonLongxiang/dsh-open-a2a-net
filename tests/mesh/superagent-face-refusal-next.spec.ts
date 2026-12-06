// @vitest-environment node
/**
 * #282 S1 continuation, route level: the superagent face reaches `next` through its real HTTP wiring — every local `send`
 * of the face is wrapped by `superagentRefusal`, so a refusal built inside a handler leaves the socket with its
 * `code` and one actionable `next`. Same real-HTTP fixture family as superagent-owner-auth.spec.ts.
 *
 * Scope note: this spec asserts the routes whose refusal a bare (owner-authenticated, no delegate header) request really
 * reaches. Routes that gate on a delegate header or on the JSON body are covered by the pure-function spec instead.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { request } from 'node:http'
import { Context } from '@deepseek-ai/cordis'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerSuperagentFaces, superagentFaceRefusalNext, type SuperagentFaceDeps } from '../../src/faces/superagent.ts'
import { MockGuiConnection } from './harness.ts'

const ORIGIN = 'https://dsh.example.test:18443'
const contexts: Context[] = []
afterEach(async () => { for (const ctx of contexts.splice(0)) await ctx.fiber.dispose() })

async function fixture(extra: Record<string, unknown> = {}) {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(MockGuiConnection, { origin: ORIGIN })
  const team = {
    decide: vi.fn(() => ({ ok: true })), saveSettings: vi.fn(() => ({ ok: true })), githubCollaborators: vi.fn(async () => ({ ok: true, logins: [] })),
    file: vi.fn(() => undefined), settings: { canvas: 'fixture' }, state: () => ({}), search: () => [],
  }
  const deps = {
    ctx, config: { team: 'dsh' }, superagentHost: team,
    superagentTeams: { get: (id?: string) => id === 'ops' ? team : undefined, decisionCards: () => [], health: () => [], all: () => [team] },
    transcriptCache: { parsedBytesEstimate: () => 0 },
    controlRoute: (handler: (req: IncomingMessage, res: ServerResponse) => void) => (req: IncomingMessage, res: ServerResponse) => { handler(req, res) },
    readJsonBody: (req: IncomingMessage, _res: ServerResponse, use: (body: Record<string, unknown>) => void) => {
      let body = ''; req.on('data', part => { body += String(part) }); req.on('end', () => { try { use(JSON.parse(body)) } catch { use({}) } })
    },
    blobStore: { list: () => [], read: () => undefined },
    staffing: { list: () => [] },
    joinedSessions: { has: () => false },
    ...extra,
  } as unknown as SuperagentFaceDeps
  registerSuperagentFaces(ctx.webServer, deps)
  const send = (path: string, body?: Record<string, unknown>) => new Promise<{ status: number; data: Record<string, unknown> }>(
    (resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: ctx.webServer.port, path, method: body === undefined ? 'GET' : 'POST',
        headers: { host: new URL(ORIGIN).host, origin: ORIGIN, 'content-type': 'application/json', cookie: 'dsh-auth-test=1' } }, res => {
        let text = ''; res.on('data', part => { text += String(part) }); res.on('end', () => {
          let data: Record<string, unknown> = {}; try { data = JSON.parse(text) as Record<string, unknown> } catch { data = { raw: text } }
          resolve({ status: res.statusCode ?? 0, data })
        })
      })
      req.once('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body))
    })
  return { ctx, send }
}

function expectRefusal(reply: { status: number; data: Record<string, unknown> }, status: number, code: string): void {
  expect(reply.status).toBe(status)
  expect(reply.data.ok).toBe(false)
  expect(reply.data.code).toBe(code)
  expect(reply.data.next).toBe(superagentFaceRefusalNext(code))
  expect(reply.data.next).not.toBe(superagentFaceRefusalNext('__unknown_fallback__'))
  expect(String(reply.data.next).trim().length).toBeGreaterThan(12)
  expect(String(reply.data.next)).not.toMatch(/dshod_|\\Users\\|C:\\|SECRET/i)
}

// A request whose body is sent as raw bytes, with the content type the caller names: what the two host-to-host faces
// actually receive from a peer that is mistaken about the method, the body format or the body size.
function rawRequest(port: number, path: string, method: string, body: Buffer, contentType: string): Promise<{ status: number; data: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: { host: new URL(ORIGIN).host, origin: ORIGIN, 'content-type': contentType, cookie: 'dsh-auth-test=1', 'content-length': String(body.length) } }, res => {
      let text = ''; res.on('data', part => { text += String(part) }); res.on('end', () => {
        let data: Record<string, unknown> = {}; try { data = JSON.parse(text) as Record<string, unknown> } catch { data = { raw: text } }
        resolve({ status: res.statusCode ?? 0, data })
      })
    })
    req.once('error', reject); req.end(body)
  })
}
describe('#282 S1 superagent face: refusals reach the socket with next (real HTTP)', () => {
  it('no such team → code team, on the state, members and deliverables routes', async () => {
    const f = await fixture()
    expectRefusal(await f.send('/__dsh_a2a/superagent?teamId=nope'), 404, 'team')
    expectRefusal(await f.send('/__dsh_a2a/superagent/members?teamId=nope'), 404, 'team')
    expectRefusal(await f.send('/__dsh_a2a/superagent/deliverables?teamId=nope'), 404, 'team')
  })

  it('wrong method → code method', async () => {
    const f = await fixture()
    expectRefusal(await f.send('/__dsh_a2a/superagent/diagnostics', {}), 405, 'method')
    expectRefusal(await f.send('/__dsh_a2a/superagent/members', {}), 405, 'method')
    // peer-channels answers GET with 200 and refuses only a non-POST write, so it is covered by the unit spec.
  })

  it('a bad state query → code query, with the sections the caller may use', async () => {
    const f = await fixture()
    const reply = await f.send('/__dsh_a2a/superagent?teamId=ops&only=nope')
    expectRefusal(reply, 400, 'query')
    expect(Array.isArray(reply.data.sections)).toBe(true)
  })

  it('a handler that fails internally keeps its own code and gains a next', async () => {
    const f = await fixture()
    // No `sessions` service on this fixture: diagnostics refuses with its own code, now carrying a next.
    expectRefusal(await f.send('/__dsh_a2a/superagent/diagnostics'), 503, 'diagnostics-unavailable')
  })

  it('a successful read still arrives untouched (no next on it)', async () => {
    const f = await fixture()
    const ok = await f.send('/__dsh_a2a/superagent?teamId=ops')
    expect(ok.status).toBe(200)
    expect(ok.data.next).toBeUndefined()
  })
  // #282 review round 3, must-fix 1: the two host-to-host faces go through the same wrapper, and their three input
  // refusals are the caller's own (method, body format, body size). Before this they left as internal-error with a next
  // step that said to retry and read the logs of this host. These hit the real routes, so unwrapping the send goes red.
  describe('the two host-to-host faces', () => {
    for (const path of ['/a2a/superagent-member', '/a2a/superagent-team']) {
      it(path + ': a GET, a body that is not JSON and a body over 64 KiB are refused with their own code and next', async () => {
        const f = await fixture()
        const port = f.ctx.webServer.port
        const get = await rawRequest(port, path, 'GET', Buffer.alloc(0), 'application/json')
        expectRefusal(get, 200, 'peer-method')
        expect(get.data.next).not.toMatch(/superagent\*/)
        const notJson = await rawRequest(port, path, 'POST', Buffer.from('this is not json', 'utf8'), 'application/json')
        expectRefusal(notJson, 200, 'peer-body')
        const tooLarge = await rawRequest(port, path, 'POST', Buffer.alloc(64 * 1024 + 1, 0x20), 'application/json')
        expectRefusal(tooLarge, 200, 'peer-too-large')
        expect(tooLarge.data.next).toMatch(/64 KiB/)
        // the limit itself: a body of exactly 64 KiB is past this refusal (it fails later, on the signature, with another code)
        const atLimit = await rawRequest(port, path, 'POST', Buffer.alloc(64 * 1024, 0x20), 'application/json')
        expect(atLimit.data.code).not.toBe('peer-too-large')
        // none of the three is read as a fault of this host
        for (const reply of [get, notJson, tooLarge]) expect(reply.data.code).not.toBe('internal-error')
      })
    }
  })

  // #282 review round 3 (the suggested item, pinned): the root-team link check is an injected dependency whose words cannot be
  // derived from, so `admit-root` names its code. Dropping that code made this read as a fault of this host.
  it('a root team whose link cannot be made keeps its explicit code team and its own words', async () => {
    const f = await fixture({ linkRequester: async () => ({ ok: false, error: 'link check did not finish in time' }) })
    const reply = await f.send('/__dsh_a2a/superagent', { action: 'admit-root', teamId: 'ops', handle: 'root/0123456789abcdef' })
    expectRefusal(reply, 200, 'team')
    expect(reply.data.error).toBe('link check did not finish in time')
  })
})
