// @vitest-environment node
/** #282 S1: the doctor faces' named refusals carry one next step; the link-check 404 stays one bare answer for every gate. */
import { readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { LINK_CHECKS_PER_MINUTE, netDoctorRefusalNext, registerNetDoctorFaces, type NetDoctorFaceDeps } from '../../src/faces/net-doctor.ts'

type Handler = (req: unknown, res: unknown) => unknown
interface Reply { status: number; headers: Record<string, unknown>; raw: string }
const PEER = 'http://peer.test'
const goodClaim = { ok: true, caller: 'beta', callerUrl: PEER, bound: true, bodyBound: true }

function mount(over: Partial<NetDoctorFaceDeps> = {}) {
  const routes = new Map<string, Handler>()
  registerNetDoctorFaces({ register: (row: { path: string; handler: Handler }) => { routes.set(row.path, row.handler); return () => {} } } as never, {
    ctx: { effect: (fn: () => unknown) => fn() } as never,
    controlRoute: fn => fn,
    report: () => ({ view: 'own' }),
    linkCheck: async () => ({ status: 'ok' }),
    keyPrecheck: () => true,
    peerConfigured: url => url === PEER,
    verifyOriginClaim: async () => goodClaim as never,
    peerKeyAdmits: async () => true,
    boundMisses: () => [],
    pinnedCliHomes: () => [],
    now: () => 1_000,
    ...over,
  })
  const send = (path: string, method: string, url = path, headers: Record<string, string> = {}, body = '') => new Promise<Reply>(resolve => {
    const reply: Reply = { status: 0, headers: {}, raw: '' }
    const req = Object.assign(Readable.from(body === '' ? [] : [Buffer.from(body)]), { method, url, headers, rawHeaders: Object.entries(headers).flat(), socket: { remoteAddress: '192.0.2.1' } })
    void routes.get(path)!(req, {
      writeHead: (s: number, h: Record<string, unknown>) => { reply.status = s; reply.headers = h },
      end: (text: string) => { reply.raw = text; resolve(reply) },
    })
  })
  return {
    doctor: (method: string, query = '') => send('/__dsh_a2a/net-doctor', method, '/__dsh_a2a/net-doctor' + query),
    linkCheck: (method = 'POST', headers: Record<string, string> = { 'x-a2a-caller-url': PEER }, body = '{}') => send('/a2a/link-check', method, '/a2a/link-check', headers, body),
  }
}
const parsed = (reply: Reply) => ({ status: reply.status, body: JSON.parse(reply.raw) as Record<string, unknown> })

describe('#282 S1 doctor faces: refusals carry one next step', () => {
  it('the mapper and the faces name the same codes, each with its own step', () => {
    const source = readFileSync('src/faces/net-doctor.ts', 'utf8')
    const cases = [...source.matchAll(/case '([a-z-]+)':/g)].map(m => m[1]!)
    const used = [...source.matchAll(/refuse\(res, \d{3}, '([a-z-]+)'/g)].map(m => m[1]!)
    expect([...new Set(used)].sort()).toEqual([...cases].sort())
    expect(new Set([...cases, 'some-future-code'].map(netDoctorRefusalNext)).size).toBe(cases.length + 1)
    // The only refusal written outside `refuse` is the bare 404.
    expect([...source.matchAll(/json\(res, [45]\d\d/g)].map(m => m[0])).toEqual(['json(res, 404'])
  })

  it('a method other than GET on the doctor: 405, code method, same error text', async () => {
    expect(parsed(await mount().doctor('POST'))).toEqual({ status: 405, body: { ok: false, code: 'method', error: 'GET is the only method on this face', next: netDoctorRefusalNext('method') } })
  })

  it('a peer this host does not have: 400, code peer-unknown, and no call is made', async () => {
    const refused = { status: 400, body: { ok: false, code: 'peer-unknown', error: 'peer must be one of this host peers', next: netDoctorRefusalNext('peer-unknown') } }
    let calls = 0
    const linkCheck = async () => { calls += 1; return {} }
    expect(parsed(await mount({ linkCheck }).doctor('GET', '?peer=http://other.test'))).toEqual(refused)
    expect(parsed(await mount({ linkCheck: undefined }).doctor('GET', `?peer=${PEER}`))).toEqual(refused)
    expect(calls).toBe(0)
  })

  it('an answered report carries neither code nor next', async () => {
    expect(parsed(await mount().doctor('GET'))).toEqual({ status: 200, body: { ok: true, view: 'own' } })
    expect(parsed(await mount().doctor('GET', `?peer=${PEER}`))).toEqual({ status: 200, body: { ok: true, view: 'own', peerCheck: { status: 'ok' } } })
    const answer = parsed(await mount().linkCheck())
    expect(answer.status).toBe(200)
    expect(answer.body).not.toHaveProperty('next')
  })

  it('over the rate limit: 429, code rate-limited, same error text', async () => {
    const face = mount()
    for (let i = 0; i < LINK_CHECKS_PER_MINUTE; i++) expect((await face.linkCheck()).status).toBe(200)
    expect(parsed(await face.linkCheck())).toEqual({ status: 429, body: { ok: false, code: 'rate-limited', error: 'rate-limited', next: netDoctorRefusalNext('rate-limited') } })
  })

  it('every gate before the answer gives the same 404, byte for byte, with no code and no next', async () => {
    const claim = (over: Record<string, unknown>) => ({ verifyOriginClaim: async () => ({ ...goodClaim, ...over }) as never })
    const refusals: Array<[string, Promise<Reply>]> = [
      ['method', mount().linkCheck('GET')],
      ['key', mount({ keyPrecheck: () => false }).linkCheck()],
      ['no caller url', mount().linkCheck('POST', {})],
      ['unknown caller url', mount().linkCheck('POST', { 'x-a2a-caller-url': 'http://stranger.test' })],
      ['body too large', mount().linkCheck('POST', { 'x-a2a-caller-url': PEER }, 'x'.repeat(5000))],
      ['claim refused', mount(claim({ ok: false })).linkCheck()],
      ['cli claim', mount(claim({ cli: true })).linkCheck()],
      ['unbound claim', mount(claim({ bound: false })).linkCheck()],
      ['body not signed', mount(claim({ bodyBound: undefined })).linkCheck()],
      ['peer key', mount({ peerKeyAdmits: async () => false }).linkCheck()],
    ]
    const bare = '{"ok":false,"error":"not found"}'
    for (const [gate, pending] of refusals) {
      const reply = await pending
      expect({ status: reply.status, headers: reply.headers, raw: reply.raw }, gate).toEqual({ status: 404, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bare) }, raw: bare })
    }
  })
})
