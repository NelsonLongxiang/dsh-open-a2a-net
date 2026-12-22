// @vitest-environment node
/** #838 A: the link-check gate order. Nothing before the claim step may reach the network, and no refusal says why. */
import { Readable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { LINK_CHECKS_PER_MINUTE, registerNetDoctorFaces, type NetDoctorFaceDeps } from '../../src/faces/net-doctor.ts'
import { LINK_CHECK_CLI_MAX } from '../../src/net-doctor.ts'

type Handler = (req: never, res: never) => void | Promise<void>
function setup(over: Partial<NetDoctorFaceDeps> = {}) {
  const handlers = new Map<string, Handler>()
  const webServer = { register: (r: { path: string; handler: Handler }) => { handlers.set(r.path, r.handler); return () => {} } }
  const calls = { verify: vi.fn(), admits: vi.fn(), precheck: vi.fn(), configured: vi.fn() }
  const deps: NetDoctorFaceDeps = {
    ctx: { effect: (fn: () => unknown) => { fn() } } as never,
    controlRoute: h => h as never,
    report: () => ({ rows: [], findings: [] }),
    keyPrecheck: req => { calls.precheck(req); return true },
    peerConfigured: url => { calls.configured(url); return true },
    verifyOriginClaim: async (...args) => { calls.verify(...args); return { ok: true, caller: 'zone-b', callerUrl: 'http://b.example:1/', bound: true, bodyBound: true } as never },
    peerKeyAdmits: async (...args) => { calls.admits(...args); return true },
    boundMisses: () => [{ caller: 'zone-b', audience: 'http://dialled.example:9', count: 2, lastAt: 5 }, { caller: 'zone-c', audience: 'http://other.example:9', count: 1, lastAt: 6 }],
    pinnedCliHomes: () => [['zone-b/cli-1', 'http://b.example:1'], ['zone-c/cli-2', 'http://c.example:1']],
    ...over,
  }
  registerNetDoctorFaces(webServer as never, deps)
  const call = async (path: string, init: { method?: string; headers?: Record<string, string>; body?: string; remote?: string } = {}) => {
    const pathname = path.split('?')[0]!
    const headers = { host: 'me.example:3', 'x-a2a-caller-url': 'http://b.example:1/', ...(init.headers ?? {}) }
    const req = Object.assign(Readable.from([Buffer.from(init.body ?? '{}')]), { url: path, method: init.method ?? 'POST', headers, rawHeaders: Object.entries(headers).flat(), socket: { remoteAddress: init.remote ?? '192.0.2.9' } })
    let status = 0; let body = ''
    await new Promise<void>((resolve, reject) => {
      const done = (b: string) => { body = b; resolve() }
      Promise.resolve(handlers.get(pathname)!(req as never, { writeHead: (s: number) => { status = s }, end: done } as never)).catch(reject)
    })
    return { status, body: body === '' ? {} : JSON.parse(body) as Record<string, unknown> }
  }
  return { call, calls }
}

describe('POST /a2a/link-check', () => {
  it('answers a verified, configured peer with facts about itself only', async () => {
    const { call } = setup()
    const res = await call('/a2a/link-check')
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, you: { caller: 'zone-b', callerUrl: 'http://b.example:1/', inPeers: true, dialledHost: 'me.example:3', audienceMisses: [{ audience: 'http://dialled.example:9', count: 2, lastAt: 5 }], pinnedCliHomes: [{ handle: 'zone-b/cli-1', home: 'http://b.example:1' }] } })
    const text = JSON.stringify(res.body)
    expect(text).not.toContain('192.0.2.9')
    expect(text).not.toContain('zone-c')
  })
  it('a wrong key is a 404 and nothing else runs: no peer lookup, no claim verification', async () => {
    const { call, calls } = setup({ keyPrecheck: () => false })
    expect(await call('/a2a/link-check')).toEqual({ status: 404, body: { ok: false, error: 'not found' } })
    expect(calls.configured).not.toHaveBeenCalled()
    expect(calls.verify).not.toHaveBeenCalled()
  })
  it('a caller URL that is not already a peer is a 404 and the claim is NOT verified (no outbound fetch of a self-declared URL)', async () => {
    const { call, calls } = setup({ peerConfigured: () => false })
    expect(await call('/a2a/link-check')).toEqual({ status: 404, body: { ok: false, error: 'not found' } })
    expect(calls.verify).not.toHaveBeenCalled()
    expect(calls.admits).not.toHaveBeenCalled()
  })
  it('a missing caller URL header is the same 404', async () => {
    const { call, calls } = setup()
    expect(await call('/a2a/link-check', { headers: { 'x-a2a-caller-url': '' } })).toEqual({ status: 404, body: { ok: false, error: 'not found' } })
    expect(calls.verify).not.toHaveBeenCalled()
  })
  it('every refusal looks alike: failed claim, unbound, unbodied, CLI identity, failed key gate, wrong method, oversized body', async () => {
    const notFound = { status: 404, body: { ok: false, error: 'not found' } }
    expect(await setup({ verifyOriginClaim: async () => ({ ok: false, reason: 'bad-sig' }) as never }).call('/a2a/link-check')).toEqual(notFound)
    expect(await setup({ verifyOriginClaim: async () => ({ ok: true, caller: 'c', callerUrl: 'u', bound: false, bodyBound: true }) as never }).call('/a2a/link-check')).toEqual(notFound)
    expect(await setup({ verifyOriginClaim: async () => ({ ok: true, caller: 'c', callerUrl: 'u', bound: true, bodyBound: false }) as never }).call('/a2a/link-check')).toEqual(notFound)
    expect(await setup({ verifyOriginClaim: async () => ({ ok: true, caller: 'c', callerUrl: 'u', bound: true, bodyBound: true, cli: true }) as never }).call('/a2a/link-check')).toEqual(notFound)
    expect(await setup({ peerKeyAdmits: async () => false }).call('/a2a/link-check')).toEqual(notFound)
    expect(await setup().call('/a2a/link-check', { method: 'GET' })).toEqual(notFound)
    expect(await setup().call('/a2a/link-check', { body: 'x'.repeat(5000) })).toEqual(notFound)
  })
  it('limits per source address before any gate, and a different address still gets through', async () => {
    const { call, calls } = setup({ keyPrecheck: () => false })
    for (let i = 0; i < LINK_CHECKS_PER_MINUTE; i += 1) expect((await call('/a2a/link-check')).status).toBe(404)
    expect((await call('/a2a/link-check')).status).toBe(429)
    expect((await call('/a2a/link-check', { remote: '192.0.2.77' })).status).toBe(404)
    expect(calls.verify).not.toHaveBeenCalled()
  })
})

describe('GET /__dsh_a2a/net-doctor', () => {
  it('serves the host report through the control gate and only to GET', async () => {
    const { call } = setup()
    expect(await call('/__dsh_a2a/net-doctor', { method: 'GET' })).toEqual({ status: 200, body: { ok: true, rows: [], findings: [] } })
    expect((await call('/__dsh_a2a/net-doctor', { method: 'POST' })).status).toBe(405)
  })

  it('#57 S3: forwards checkCli: true to linkCheck when ?peer is requested', async () => {
    const linkCheck = vi.fn(async () => ({ status: 'ok', cliChecksStatus: 'ready', cliChecks: [] }))
    const { call } = setup({ linkCheck })
    const res = await call('/__dsh_a2a/net-doctor?peer=http://b.example:1', { method: 'GET' })
    expect(res.status).toBe(200)
    expect(linkCheck).toHaveBeenCalledWith('http://b.example:1', { checkCli: true })
  })
})

describe('#57 S3: POST /a2a/link-check checkCli authorization and bounds', () => {
  it('returns cliChecks only after all peer gates pass, bounded to LINK_CHECK_CLI_MAX, and omits it when not requested', async () => {
    const checkCli = vi.fn(async ({ handles }) =>
      handles.map((handle: string) => ({ handle, status: 'ready' as const, online: 'online' as const, admitted: true, pin: 'matched' as const, rule: 'remote-ref-cli' as const, basis: ['beta/canvas/ops'] })),
    )
    const { call } = setup({
      verifyOriginClaim: async () => ({ ok: true, caller: 'zone-b', callerUrl: 'http://b.example:1/', bound: true, bodyBound: true, card: { publicKey: 'PUB_B' } }) as never,
      checkCli,
    })

    // Without checkCli, cliChecks is omitted and checkCli is never called.
    const plain = await call('/a2a/link-check', { body: '{}' })
    expect(plain.status).toBe(200)
    expect(plain.body).not.toHaveProperty('cliChecks')
    expect(checkCli).not.toHaveBeenCalled()

    // With checkCli > LINK_CHECK_CLI_MAX plus invalid entries, deduplicates and caps strictly at LINK_CHECK_CLI_MAX.
    const many = Array.from({ length: LINK_CHECK_CLI_MAX + 4 }, (_, i) => `ops-${String(i)}/${String(i).padStart(16, '0')}`)
    const checked = await call('/a2a/link-check', { body: JSON.stringify({ checkCli: ['invalid', many[0], ...many] }) })
    expect(checked.status).toBe(200)
    expect(checkCli).toHaveBeenCalledTimes(1)
    expect(checkCli.mock.calls[0]![0].handles).toHaveLength(LINK_CHECK_CLI_MAX)
    expect(checkCli.mock.calls[0]![0].signerKey).toBe('PUB_B')
    expect((checked.body.cliChecks as unknown[]).length).toBe(LINK_CHECK_CLI_MAX)
  })

  it('refuses unauthorized callers with bare 404 and never invokes checkCli', async () => {
    const checkCli = vi.fn(async () => [])
    const body = JSON.stringify({ checkCli: ['ops/0123456789abcdef'] })
    expect((await setup({ keyPrecheck: () => false, checkCli }).call('/a2a/link-check', { body })).status).toBe(404)
    expect((await setup({ peerConfigured: () => false, checkCli }).call('/a2a/link-check', { body })).status).toBe(404)
    expect((await setup({ verifyOriginClaim: async () => ({ ok: false, reason: 'bad-sig' }) as never, checkCli }).call('/a2a/link-check', { body })).status).toBe(404)
    expect((await setup({ verifyOriginClaim: async () => ({ ok: true, caller: 'c', callerUrl: 'u', bound: true, bodyBound: true, cli: true }) as never, checkCli }).call('/a2a/link-check', { body })).status).toBe(404)
    expect((await setup({ peerKeyAdmits: async () => false, checkCli }).call('/a2a/link-check', { body })).status).toBe(404)
    expect(checkCli).not.toHaveBeenCalled()
  })
})

describe('#1477 3b-5 slice 5: POST /a2a/link-check through a relay', () => {
  /** What R forwards: A's signed request with R's proof for the hop, and no key. */
  const hop = { 'x-a2a-relay-id': 'pair_00000000000000b2', 'x-a2a-relay-grant': 'grant_00000000000000c3' }
  const relayedRequest = (body = '{}') => ({ headers: hop, body, remote: '192.0.2.40' })
  const relayVerdict = { ok: true, caller: 'zone-a', callerUrl: 'http://a.example:1/', bound: true, bodyBound: true, relay: { grantId: 'grant_00000000000000c3', relayPairId: 'pair_00000000000000b2' } }

  it('needs no key and no peer entry: the relayed claim under a grant open to check decides it; the answer leaves inPeers out and the check is recorded', async () => {
    const relayedCheck = vi.fn()
    const { call, calls } = setup({ keyPrecheck: () => false, peerConfigured: () => false, verifyOriginClaim: async (...args) => { calls.verify(...args); return relayVerdict as never }, relayedCheck })
    const res = await call('/a2a/link-check', relayedRequest())
    expect(res.status).toBe(200)
    expect(res.body.you).toEqual({ caller: 'zone-a', callerUrl: 'http://a.example:1/', dialledHost: 'me.example:3', audienceMisses: [], pinnedCliHomes: [] })
    expect(calls.verify).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ relay: 'check' }))
    expect(calls.admits).not.toHaveBeenCalled()
    expect(relayedCheck).toHaveBeenCalledWith('zone-a', relayVerdict.relay)
  })

  it('refuses with the same bare 404 when the relayed claim does not hold, or holds with no grant behind it', async () => {
    const notFound = { status: 404, body: { ok: false, error: 'not found' } }
    const relayedCheck = vi.fn()
    expect(await setup({ verifyOriginClaim: async () => ({ ok: false, reason: 'relay-hop' }) as never, relayedCheck }).call('/a2a/link-check', relayedRequest())).toEqual(notFound)
    const { relay: _gone, ...unrelayed } = relayVerdict
    expect(await setup({ verifyOriginClaim: async () => unrelayed as never, relayedCheck }).call('/a2a/link-check', relayedRequest())).toEqual(notFound)
    expect(relayedCheck).not.toHaveBeenCalled()
  })

  it('answers a relayed check both ways: the way back goes as any check this host sends, to the caller\'s address and one way (slice 5b)', async () => {
    const linkCheck = vi.fn(async () => ({ status: 'ok', via: 'relay' }))
    const res = await setup({ verifyOriginClaim: async () => relayVerdict as never, linkCheck }).call('/a2a/link-check', relayedRequest(JSON.stringify({ bilateral: true })))
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ reverse: { status: 'ok', via: 'relay' } })
    // The relay waits 15 s for this answer and a direct asker 5 s: the way back gets less than either (#1618).
    expect(linkCheck.mock.calls).toEqual([[relayVerdict.callerUrl, { checkCli: false, withinMs: 12_000 }]])
    linkCheck.mockClear()
    expect((await setup({ linkCheck }).call('/a2a/link-check', { body: JSON.stringify({ bilateral: true }) })).status).toBe(200)
    expect(linkCheck.mock.calls).toEqual([['http://b.example:1/', { checkCli: false, withinMs: 4_000 }]])
  })

  it('a check with no relay header still needs its key and a peer entry, whatever its claim says', async () => {
    const notFound = { status: 404, body: { ok: false, error: 'not found' } }
    expect(await setup({ keyPrecheck: () => false, verifyOriginClaim: async () => relayVerdict as never }).call('/a2a/link-check')).toEqual(notFound)
    expect(await setup({ peerConfigured: () => false, verifyOriginClaim: async () => relayVerdict as never }).call('/a2a/link-check')).toEqual(notFound)
  })
})
