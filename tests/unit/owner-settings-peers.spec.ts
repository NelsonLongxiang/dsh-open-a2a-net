// @vitest-environment node
/** #951 S4 (comment #7191062495): `/__dsh_a2a/owner-settings` network.peers read + single-item add/remove via owner delegate, #812 seeding, and fail-closed S3 audit. */
import { mkdtempSync } from '../temp-dirs.ts'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerAdminFaces, type AdminFaceDeps } from '../../src/faces/admin.ts'
import { CanvasStore } from '../../src/canvas-store.ts'
import { PeerStore } from '../../src/peer-store.ts'
import { Config as ConfigSchema } from '../../src/config.ts'
import { HOME_FILES } from '../../src/home-layer.ts'
import { homeA2aWrittenSinceBoot, onHomeA2aWritten, ownerSettingsRefusalNext, parseOwnerNetworkPeersOp, pinnedKeysSwitchOf, writeHomeA2a, type OwnerSettingsRefusalCode } from '../../src/owner-settings.ts'
import { OWNER_DELEGATE_CALLER_HEADER, OWNER_DELEGATE_HEADER, OwnerDelegates, issueOwnerDelegate, revokeOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import { configureOwnerDelegates } from '../../src/superagent/host/owner-proof.ts'

describe('parseOwnerNetworkPeersOp & writeHomeA2a beforeWrite (#951 S4)', () => {
  it('accepts single-item add and remove and preserves existing peers order', () => {
    const added = parseOwnerNetworkPeersOp({ peers: { add: 'https://peer-b.example:8443' } }, ['https://peer-a.example'])
    expect(added).toEqual({
      ok: true,
      op: { action: 'network.peer.add', url: 'https://peer-b.example:8443', nextPeers: ['https://peer-a.example', 'https://peer-b.example:8443'] },
    })
    const removed = parseOwnerNetworkPeersOp({ peers: { remove: 'https://peer-a.example' } }, ['https://peer-a.example', 'https://peer-b.example:8443'])
    expect(removed).toEqual({
      ok: true,
      op: { action: 'network.peer.remove', url: 'https://peer-b.example:8443'.replace('peer-b.example:8443', 'peer-a.example'), nextPeers: ['https://peer-b.example:8443'] },
    })
  })

  it('refuses whole-list arrays, dual add+remove, extra network keys, bad URLs, and embedded credentials', () => {
    for (const bad of [
      null,
      [],
      {},
      { peers: ['https://peer-b.example'] },
      { peers: {} },
      { peers: { add: 'https://a.example', remove: 'https://b.example' } },
      { peers: { replace: 'https://a.example' } },
      { peers: { add: 'https://a.example' }, apiKey: 'leak' },
      { originClaimUrl: 'https://a.example' },
      { peers: { add: 'ftp://peer-b.example' } },
      { peers: { add: 'file:///etc/passwd' } },
      { peers: { add: 'https://user:pass@peer-b.example' } },
      { peers: { add: ' https://peer-b.example ' } },
      { peers: { add: '' } },
      { peers: { add: `https://${'a'.repeat(195)}.example` } },
    ]) {
      expect(parseOwnerNetworkPeersOp(bad, ['https://peer-a.example'])).toMatchObject({ ok: false, status: 400, code: 'network-peers' })
    }
  })

  it('refuses duplicate add, missing remove, and removing a peer referenced in originClaimByPeer', () => {
    expect(parseOwnerNetworkPeersOp({ peers: { add: 'https://peer-a.example' } }, ['https://peer-a.example']))
      .toMatchObject({ ok: false, status: 409, code: 'peer-exists' })
    expect(parseOwnerNetworkPeersOp({ peers: { remove: 'https://peer-missing.example' } }, ['https://peer-a.example']))
      .toMatchObject({ ok: false, status: 409, code: 'peer-missing' })
    expect(parseOwnerNetworkPeersOp({ peers: { remove: 'https://peer-a.example' } }, ['https://peer-a.example'], { 'https://peer-a.example': 'https://claim.example' }))
      .toMatchObject({ ok: false, status: 409, code: 'peer-in-use' })
  })

  it('#1477 C-min: pinnedKeysSwitchOf takes exactly { originClaimPinnedKeys: boolean } and leaves every other shape to the peers parser', () => {
    expect(pinnedKeysSwitchOf({ originClaimPinnedKeys: true })).toBe(true)
    expect(pinnedKeysSwitchOf({ originClaimPinnedKeys: false })).toBe(false)
    for (const other of [{ originClaimPinnedKeys: 'true' }, { originClaimPinnedKeys: true, peers: { add: 'https://x.example' } }, { peers: { add: 'https://x.example' } }, [], null, true]) {
      expect(pinnedKeysSwitchOf(other)).toBeUndefined()
    }
    expect(parseOwnerNetworkPeersOp({ originClaimPinnedKeys: 'true' }, [])).toMatchObject({ ok: false, status: 400, code: 'network-peers' })
  })

  it('aborts writeHomeA2a without touching disk, overlay, or listeners when beforeWrite returns false', () => {
    const home = mkdtempSync(join(tmpdir(), 'owner-settings-audit-abort-'))
    const patchPath = join(home, 'cordis.patch.yml')
    const listener = vi.fn()
    const unsub = onHomeA2aWritten(home, listener)
    try {
      const out = writeHomeA2a(
        home,
        { network: { peers: ['https://peer-b.example'] } },
        { peers: [] },
        ConfigSchema({} as never) as unknown as Record<string, unknown>,
        HOME_FILES,
        { beforeWrite: () => false },
      )
      expect(out).toMatchObject({ ok: false, code: 'audit' })
      expect(existsSync(patchPath)).toBe(false)
      expect(homeA2aWrittenSinceBoot(home)).toEqual({})
      expect(listener).not.toHaveBeenCalled()
    } finally { unsub() }
  })
})

describe('/__dsh_a2a/owner-settings network.peers over real HTTP (#951 S4)', () => {
  let server: Server, base = '', dir = '', home = '', delegatesPath = '', auditPath = '', token = '', scopedToken = ''
  const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
  const disposers: Array<() => void> = []
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  let configObj: Record<string, unknown>

  const mount = async (configOverride: Record<string, unknown> = {}): Promise<void> => {
    dir = mkdtempSync(join(tmpdir(), 'owner-settings-peers-http-'))
    home = join(dir, 'home')
    mkdirSync(home, { recursive: true })
    delegatesPath = join(dir, 'delegates.json')
    auditPath = join(dir, 'audit.jsonl')
    const fsOps = {
      read: (p: string) => (existsSync(p) ? readFileSync(p, 'utf8') : undefined),
      write: (p: string, t: string) => writeFileSync(p, t, 'utf8'),
      now: () => new Date('2026-12-07T12:00:00Z'),
    }
    token = issueOwnerDelegate(delegatesPath, '带教', 30, { ...fsOps, random: () => ({ token: 'dshod_full-peers-token', id: 'd-full' }) }).token
    scopedToken = issueOwnerDelegate(delegatesPath, '只读会话', 30, { ...fsOps, random: () => ({ token: 'dshod_scoped-session-token', id: 'd-scoped' }) }, ['session.read']).token
    configureOwnerDelegates(new OwnerDelegates(delegatesPath, auditPath, () => new Date('2026-12-07T12:01:00Z')))
    routes.clear()
    logger.info.mockClear()
    configObj = {
      team: 'dsh',
      announce: false,
      peers: ['https://peer-a.example'],
      originClaimUrl: 'https://self.example',
      originClaimByPeer: {},
      ...configOverride,
    }
    const connection = {
      browserPeer: { id: 'owner' },
      admit: (req: Pick<IncomingMessage, 'headers'>) => (req.headers.cookie === 'login=ok' ? { peer: { id: 'owner' } } : { rejection: 401 as const }),
    }
    const ctx = new Proxy({
      effect: (fn: () => unknown) => {
        const dispose = fn()
        if (typeof dispose === 'function') disposers.push(() => { dispose() })
      },
      get: () => connection,
    } as Record<string, unknown>, { get: (target, key) => (key in target ? target[key as string] : () => undefined) })
    const webServer = { register: (r: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) => { routes.set(r.path, r.handler); return () => undefined } }
    const readJsonBody = (req: IncomingMessage, _res: ServerResponse, use: (body: unknown) => void) => {
      let text = ''
      req.on('data', c => { text += String(c) })
      req.on('end', () => use(JSON.parse(text)))
    }
    const state: Record<string, unknown> = {
      ctx,
      home,
      config: configObj,
      canvasStore: new CanvasStore(join(dir, 'canvas.json')),
      peerStore: new PeerStore([], ''),
      logger,
      controlRoute: (h: unknown) => h,
      readJsonBody,
      ownerSeatNames: {},
      ownerAllowlist: [],
      ownerTeamScope: true,
      ownerAnnounceRestartPending: false,
    }
    const d = new Proxy(state, {
      get: (target, key) => (key in target ? target[key as string] : undefined),
      set: (target, key, value) => { target[key as string] = value; return true },
    }) as unknown as AdminFaceDeps
    registerAdminFaces(webServer as never, d)
    server = createServer((req, res) => {
      const handler = routes.get(new URL(req.url ?? '/', 'http://x').pathname)
      if (handler === undefined) { res.writeHead(404); res.end(); return }
      handler(req, res)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`
  }

  const teardown = async (): Promise<void> => {
    for (const dispose of disposers.splice(0).reverse()) dispose()
    configureOwnerDelegates(undefined)
    if (server !== undefined) await new Promise<void>(resolve => server.close(() => resolve()))
  }

  beforeEach(async () => { await mount() })
  afterEach(async () => { await teardown() })

  const get = async (headers: Record<string, string> = {}): Promise<{ status: number; json: Record<string, any> }> => {
    const res = await fetch(base + '/__dsh_a2a/owner-settings', { method: 'GET', headers })
    return { status: res.status, json: await res.json() as Record<string, any> }
  }
  const post = async (body: unknown, headers: Record<string, string> = { [OWNER_DELEGATE_HEADER]: token }): Promise<{ status: number; json: Record<string, any> }> => {
    const res = await fetch(base + '/__dsh_a2a/owner-settings', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
    return { status: res.status, json: await res.json() as Record<string, any> }
  }
  const audit = (): Array<Record<string, any>> => {
    try { return readFileSync(auditPath, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) } catch { return [] }
  }

  it('reads network.peers, adds and removes a single peer via owner delegate, seeds lower-layer non-secret keys (#812), notifies hot-reload, and writes S3 audit', async () => {
    const hotEvents: Array<Record<string, unknown>> = []
    const unsub = onHomeA2aWritten(home, overlay => { hotEvents.push({ ...overlay }) })
    try {
      // GET without delegate stays backwards-compatible and exposes network.peers
      const initial = await get()
      expect(initial).toMatchObject({ status: 200, json: { ok: true, network: { peers: ['https://peer-a.example'] } } })
      expect(audit()).toEqual([])

      // GET with delegate verifies and audits
      const delRead = await get({ [OWNER_DELEGATE_HEADER]: token, [OWNER_DELEGATE_CALLER_HEADER]: 'user-serve:inst1' })
      expect(delRead).toMatchObject({ status: 200, json: { ok: true, network: { peers: ['https://peer-a.example'] } } })

      // POST add single peer
      const addRes = await post(
        { network: { peers: { add: 'https://peer-b.example' } } },
        { [OWNER_DELEGATE_HEADER]: token, [OWNER_DELEGATE_CALLER_HEADER]: 'user-serve:inst1' },
      )
      expect(addRes).toMatchObject({
        status: 200,
        json: { ok: true, restartNeeded: false, keys: ['network'], network: { peers: ['https://peer-a.example', 'https://peer-b.example'] } },
      })
      const patchAfterAdd = readFileSync(join(home, 'cordis.patch.yml'), 'utf8')
      expect(patchAfterAdd).toContain('peers: ["https://peer-a.example","https://peer-b.example"]')
      // #812: lower-layer non-secret key carried into the newly created home config block
      expect(patchAfterAdd).toContain('originClaimUrl: "https://self.example"')
      expect(hotEvents.at(-1)?.peers).toEqual(['https://peer-a.example', 'https://peer-b.example'])
      expect((await get()).json.network.peers).toEqual(['https://peer-a.example', 'https://peer-b.example'])

      // POST remove single peer (also accepts logged-in browser owner)
      const rmRes = await post({ network: { peers: { remove: 'https://peer-b.example' } } }, { cookie: 'login=ok' })
      expect(rmRes).toMatchObject({
        status: 200,
        json: { ok: true, restartNeeded: false, keys: ['network'], network: { peers: ['https://peer-a.example'] } },
      })
      expect((await get()).json.network.peers).toEqual(['https://peer-a.example'])
      expect(hotEvents.at(-1)?.peers).toEqual(['https://peer-a.example'])

      expect(audit()).toEqual([
        expect.objectContaining({ id: 'd-full', name: '带教', method: 'GET', path: '/__dsh_a2a/owner-settings', action: 'network.peers.read', target: 'network.peers', caller: 'user-serve:inst1' }),
        expect.objectContaining({ id: 'd-full', name: '带教', method: 'POST', path: '/__dsh_a2a/owner-settings', action: 'network.peer.add', target: 'https://peer-b.example', caller: 'user-serve:inst1' }),
        expect.objectContaining({ id: null, name: 'browser-owner', method: 'POST', path: '/__dsh_a2a/owner-settings', action: 'network.peer.remove', target: 'https://peer-b.example' }),
      ])
    } finally { unsub() }
  })

  it('#1477 C-min: network.originClaimPinnedKeys turns the switch on and off under owner proof, hot, audited, and read back by GET', async () => {
    const hotEvents: Array<Record<string, unknown>> = []
    const unsub = onHomeA2aWritten(home, overlay => { hotEvents.push({ ...overlay }) })
    try {
      expect((await get()).json.network).toEqual({ peers: ['https://peer-a.example'], originClaimPinnedKeys: false })
      expect((await post({ network: { originClaimPinnedKeys: true } }, {})).status).toBe(401)
      expect(await post({ network: { originClaimPinnedKeys: 'yes' } })).toMatchObject({ status: 400, json: { ok: false, code: 'network-peers' } })
      expect(existsSync(join(home, 'cordis.patch.yml'))).toBe(false)

      expect(await post({ network: { originClaimPinnedKeys: true } }, { [OWNER_DELEGATE_HEADER]: token, [OWNER_DELEGATE_CALLER_HEADER]: 'user-serve:inst1' }))
        .toMatchObject({ status: 200, json: { ok: true, restartNeeded: false, keys: ['network'], network: { originClaimPinnedKeys: true } } })
      expect(readFileSync(join(home, 'cordis.patch.yml'), 'utf8')).toContain('originClaimPinnedKeys: true')
      expect(hotEvents.at(-1)?.originClaimPinnedKeys).toBe(true)
      expect((await get()).json.network).toEqual({ peers: ['https://peer-a.example'], originClaimPinnedKeys: true })

      expect((await post({ network: { originClaimPinnedKeys: false } }, { cookie: 'login=ok' })).json).toMatchObject({ ok: true, network: { originClaimPinnedKeys: false } })
      expect(hotEvents.at(-1)?.originClaimPinnedKeys).toBe(false)
      expect((await get()).json.network.originClaimPinnedKeys).toBe(false)
      expect(audit()).toEqual([
        expect.objectContaining({ id: 'd-full', method: 'POST', action: 'network.pinned-keys', target: 'on', caller: 'user-serve:inst1' }),
        expect.objectContaining({ id: null, name: 'browser-owner', method: 'POST', action: 'network.pinned-keys', target: 'off' }),
      ])
    } finally { unsub() }
  })

  it('enforces owner proof: refuses missing proof (401), bad/revoked/scoped delegate (403) on GET and POST without writing', async () => {
    expect((await post({ network: { peers: { add: 'https://peer-b.example' } } }, {})).status).toBe(401)
    expect((await post({ network: { peers: { add: 'https://peer-b.example' } } }, { [OWNER_DELEGATE_HEADER]: 'dshod_wrong' })).status).toBe(403)
    expect((await post({ network: { peers: { add: 'https://peer-b.example' } } }, { [OWNER_DELEGATE_HEADER]: scopedToken })).json)
      .toMatchObject({ ok: false, code: 'owner-delegate-scope' })
    expect((await get({ [OWNER_DELEGATE_HEADER]: 'dshod_wrong' })).status).toBe(403)
    expect((await get({ [OWNER_DELEGATE_HEADER]: scopedToken })).json)
      .toMatchObject({ ok: false, code: 'owner-delegate-scope' })

    // Revoke the full delegate and verify 403
    revokeOwnerDelegate(delegatesPath, 'd-full', {
      read: p => readFileSync(p, 'utf8'),
      write: (p, t) => writeFileSync(p, t, 'utf8'),
      now: () => new Date('2026-12-07T12:00:30Z'),
    })
    expect((await post({ network: { peers: { add: 'https://peer-b.example' } } }, { [OWNER_DELEGATE_HEADER]: token })).status).toBe(403)
    expect(existsSync(join(home, 'cordis.patch.yml'))).toBe(false)
    expect(audit()).toEqual([])
  })

  it('refuses whole-list overwrite (400), duplicate add (409), missing remove (409), and originClaimByPeer-bound remove (409) with zero write or audit', async () => {
    expect(await post({ network: { peers: ['https://evil.example'] } }))
      .toMatchObject({ status: 400, json: { ok: false, code: 'network-peers' } })
    expect(await post({ network: { peers: { add: 'https://peer-a.example' } } }))
      .toMatchObject({ status: 409, json: { ok: false, code: 'peer-exists' } })
    expect(await post({ network: { peers: { remove: 'https://peer-z.example' } } }))
      .toMatchObject({ status: 409, json: { ok: false, code: 'peer-missing' } })

    configObj.originClaimByPeer = { 'https://peer-a.example': 'https://claim.example' }
    expect(await post({ network: { peers: { remove: 'https://peer-a.example' } } }))
      .toMatchObject({ status: 409, json: { ok: false, code: 'peer-in-use' } })
    expect(existsSync(join(home, 'cordis.patch.yml'))).toBe(false)
    expect(audit()).toEqual([])
  })

  it('#812: refuses creating a new home config block when lower layers carry credentials (apiKey/linkKeys) with 409 and writes neither file nor audit', async () => {
    await teardown()
    await mount({ apiKey: 'lower-layer-secret' })
    const res = await post({ network: { peers: { add: 'https://peer-b.example' } } })
    expect(res).toMatchObject({ status: 409, json: { ok: false, code: 'credentials' } })
    expect(res.json.error).toContain('apiKey')
    expect(existsSync(join(home, 'cordis.patch.yml'))).toBe(false)
    expect(audit()).toEqual([])
  })

  it('fails closed with 503 when delegate audit cannot be written, leaving cordis.patch.yml untouched', async () => {
    configureOwnerDelegates(new OwnerDelegates(delegatesPath, join(dir, 'missing-dir', 'audit.jsonl'), () => new Date('2026-12-07T12:01:00Z')))
    const postRes = await post({ network: { peers: { add: 'https://peer-b.example' } } })
    expect(postRes).toMatchObject({ status: 503, json: { ok: false, code: 'audit' } })
    expect(existsSync(join(home, 'cordis.patch.yml'))).toBe(false)
    expect((await get()).json.network.peers).toEqual(['https://peer-a.example'])

    const getRes = await get({ [OWNER_DELEGATE_HEADER]: token })
    expect(getRes).toMatchObject({ status: 503, json: { ok: false, code: 'audit' } })
  })

  // #282 S1 R2e: every refusal of the route carries its code and that code's one next step; status and error unchanged.
  const stepped = (status: number, code: OwnerSettingsRefusalCode) => ({ status, json: { ok: false, code, next: ownerSettingsRefusalNext(code) } })

  it('#282 R2e: the owner-proof and method refusals carry their next step', async () => {
    const add = { network: { peers: { add: 'https://peer-b.example' } } }
    const put = await fetch(base + '/__dsh_a2a/owner-settings', { method: 'PUT' })
    expect({ status: put.status, json: await put.json() }).toEqual({ status: 405, json: { ok: false, code: 'method', error: 'GET or POST only', next: ownerSettingsRefusalNext('method') } })
    expect(await post(add, {})).toMatchObject(stepped(401, 'owner-proof'))
    expect(await post(add, { [OWNER_DELEGATE_HEADER]: 'dshod_wrong' })).toMatchObject(stepped(403, 'owner-delegate'))
    expect(await get({ [OWNER_DELEGATE_HEADER]: scopedToken })).toMatchObject(stepped(403, 'owner-delegate-scope'))
    expect(await post(add, { [OWNER_DELEGATE_HEADER]: token, 'x-dsh-on-behalf-of': 'not-an-attribution' })).toMatchObject(stepped(400, 'on-behalf-of'))
    expect(existsSync(join(home, 'cordis.patch.yml'))).toBe(false)
  })

  it('#282 R2e: the input and peer-list refusals carry their next step; a success carries neither field', async () => {
    expect(await post({ seatName: 'x' }, {})).toMatchObject(stepped(400, 'seat-names'))
    expect(await post({}, {})).toMatchObject(stepped(200, 'no-recognized-keys'))
    expect(await post({ network: { peers: ['https://evil.example'] } })).toMatchObject(stepped(400, 'network-peers'))
    expect(await post({ network: { peers: { add: 'https://peer-a.example' } } })).toMatchObject(stepped(409, 'peer-exists'))
    expect(await post({ network: { peers: { remove: 'https://peer-z.example' } } })).toMatchObject(stepped(409, 'peer-missing'))
    configObj.originClaimByPeer = { 'https://peer-a.example': 'https://claim.example' }
    expect(await post({ network: { peers: { remove: 'https://peer-a.example' } } })).toMatchObject(stepped(409, 'peer-in-use'))
    for (const reply of [await get(), await post({ teamScope: false }, {})]) {
      expect(reply.json.ok).toBe(true)
      expect(Object.keys(reply.json)).not.toContain('code')
      expect(Object.keys(reply.json)).not.toContain('next')
    }
  })

  it('#282 R2e: the credential, layout, audit and write refusals carry their next step', async () => {
    await teardown()
    await mount({ apiKey: 'lower-layer-secret' })
    const refused = await post({ network: { peers: { add: 'https://peer-b.example' } } })
    expect(refused).toMatchObject(stepped(409, 'credentials'))
    expect(refused.json.next).not.toContain('lower-layer-secret')

    await teardown()
    await mount()
    writeFileSync(join(home, 'cordis.patch.yml'), 'other:\n  disabled: true\n')
    expect(await post({ network: { peers: { add: 'https://peer-b.example' } } })).toMatchObject(stepped(409, 'layout'))
    expect(audit()).toEqual([])
    rmSync(join(home, 'cordis.patch.yml'))
    configureOwnerDelegates(new OwnerDelegates(delegatesPath, join(dir, 'missing-dir', 'audit.jsonl'), () => new Date('2026-12-07T12:01:00Z')))
    expect(await post({ network: { peers: { add: 'https://peer-b.example' } } })).toMatchObject(stepped(503, 'audit'))
    expect(await get({ [OWNER_DELEGATE_HEADER]: token })).toMatchObject(stepped(503, 'audit'))

    // A directory where the patch file belongs: reading it throws, which is the route's catch.
    mkdirSync(join(home, 'cordis.patch.yml'))
    const failed = await post({ teamScope: false }, {})
    expect(failed).toMatchObject(stepped(200, 'write-failed'))
    expect(failed.json.error).toMatch(/^patch-layer write failed: /)
    expect(failed.json.next).not.toContain(home)
  })

  it('#282 R2e: each code has its own step and none names an address or a local path', () => {
    const codes: readonly OwnerSettingsRefusalCode[] = ['method', 'owner-proof', 'owner-auth-unavailable', 'owner-delegate', 'owner-delegate-scope', 'on-behalf-of', 'seat-names',
      'network-peers', 'peer-exists', 'peer-missing', 'peer-in-use', 'no-recognized-keys', 'credentials', 'layout', 'no-reader', 'audit', 'write-failed']
    expect(new Set(codes.map(ownerSettingsRefusalNext).filter(step => step !== '')).size).toBe(codes.length)
    for (const code of codes) expect(ownerSettingsRefusalNext(code)).not.toMatch(/https?:\/\/|\/Users\//)
    expect(ownerSettingsRefusalNext('owner-auth-unavailable')).toContain('auth service')
    expect(ownerSettingsRefusalNext('no-recognized-keys')).not.toContain('teamJoinAllowlist')
    for (const key of ['teamScope', 'announce', 'seatNames', 'network']) expect(ownerSettingsRefusalNext('no-recognized-keys')).toContain(key)
  })

  it('#282: no-recognized-keys HTTP refusal omits retired teamJoinAllowlist and names seatNames', async () => {
    const refused = await post({ teamJoinAllowlist: ['dsh/ops'] }, {})
    expect(refused).toMatchObject(stepped(200, 'no-recognized-keys'))
    expect(refused.json.error).not.toContain('teamJoinAllowlist')
    expect(refused.json.next).not.toContain('teamJoinAllowlist')
    for (const key of ['teamScope', 'announce', 'seatNames', 'network.peers']) expect(refused.json.error).toContain(key)
  })

  it('keeps legacy non-network owner-settings writes working without owner delegate', async () => {
    const res = await post({ teamScope: false }, {})
    expect(res).toMatchObject({ status: 200, json: { ok: true, restartNeeded: false, keys: ['teamScope'] } })
    expect((await get()).json.teamScope).toBe(false)
  })
})
