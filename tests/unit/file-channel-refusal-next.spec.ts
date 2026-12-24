/**
 * #282 S1 ("refusal gives the next step"): file-channel HTTP faces and model tools return an
 * actionable `next` step on every refusal, while preserving non-oracle semantics for `not-granted`
 * and backward compatibility with older peers that omit `next`.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { BLOB_FILE_MAX, BlobStore, formatFileRef, formatLocalFileRef } from '../../src/blob-store.ts'
import { BLOB_PULLS_PER_MINUTE, fileRefusalNext, registerFileFaces, type FileFaceDeps } from '../../src/faces/files.ts'
import { createFileTools, type FileToolsDeps } from '../../src/tools/files.ts'
import { localRoute } from '../../src/node-self.ts'

const sha = (b: string): string => createHash('sha256').update(b).digest('hex')
const OWN = 'http://127.0.0.1:3999'
const PEER = 'http://127.0.0.1:4999'

type RouteHandler = (req: IncomingMessage, res: ServerResponse) => unknown
type ToolDef = { name: string; execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>> }

interface FakeResponse {
  status: number
  headers: Record<string, unknown>
  body: Buffer
  json: () => Record<string, unknown>
}

async function invokeFace(handler: RouteHandler, opts: {
  method: string
  url: string
  headers?: Record<string, string>
  body?: string | Buffer
}): Promise<FakeResponse> {
  const req = new EventEmitter() as IncomingMessage & EventEmitter
  req.method = opts.method
  req.url = opts.url
  req.headers = opts.headers ?? {}
  req.resume = () => req

  let status = 0
  let headers: Record<string, unknown> = {}
  const chunks: Buffer[] = []
  let done!: () => void
  const finished = new Promise<void>(r => { done = r })
  const res = {
    writeHead(s: number, h: Record<string, unknown> = {}) {
      status = s
      headers = h
      return res
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
      done()
      return res
    },
  } as unknown as ServerResponse

  void Promise.resolve(handler(req, res))
  queueMicrotask(() => {
    if (opts.body !== undefined) {
      req.emit('data', typeof opts.body === 'string' ? Buffer.from(opts.body) : opts.body)
    }
    req.emit('end')
  })
  await finished
  const body = Buffer.concat(chunks)
  return { status, headers, body, json: () => JSON.parse(body.toString('utf8')) as Record<string, unknown> }
}

function faceHarness(over: Partial<FileFaceDeps> = {}) {
  const routes = new Map<string, RouteHandler>()
  const root = mkdtempSync(join(tmpdir(), 'f282-face-'))
  const blobStore = new BlobStore(root)
  const webServer = {
    register(def: { path: string; handler: RouteHandler }) {
      routes.set(def.path, def.handler)
      return () => { routes.delete(def.path) }
    },
  }
  const deps: FileFaceDeps = {
    ctx: { effect: (fn: () => void) => { fn() } } as never,
    config: { apiKey: 'secret', team: 'dsh' },
    blobStore,
    ownOrigin: () => OWN,
    canvasStore: { membersOf: () => [] },
    verifyOriginClaim: async () => ({
      ok: true,
      caller: 'peer',
      callerUrl: PEER,
      bound: true,
      cli: true,
      bodyBound: true,
      card: { publicKey: 'pk-peer' },
    }) as never,
    peerKeyAdmits: async () => true,
    controlRoute: h => h,
    recordActivity: () => {},
    ...over,
  }
  registerFileFaces(webServer as never, deps)
  return { routes, root, blobStore }
}

function toolHarness(over: Partial<FileToolsDeps> = {}) {
  const defs = new Map<string, ToolDef>()
  const store = new BlobStore(mkdtempSync(join(tmpdir(), 'f282-tool-')))
  const deps: FileToolsDeps = {
    ctx: { tools: { register: (d: ToolDef) => { defs.set(d.name, d); return () => {} } } } as never,
    config: { apiKey: '', team: 'dsh' },
    blobStore: store,
    canvasMembersOf: () => [],
    ownCardUrl: () => OWN,
    sessionTeamOf: () => 'dsh/aaaa1111',
    a2aJoinGateRefusal: () => {},
    routeTrunk: async (args) => localRoute({ ok: true, team: args.team, task_id: 'direct-1' }) as never,
    peerFetch: async () => { throw new Error('network disabled') },
    originClaimHeaders: () => ({}),
    ...over,
  }
  const tools = createFileTools(deps)
  tools.registerFileSend()
  tools.registerFileFetch()
  tools.registerFileGrants()
  tools.registerFileRevoke()
  const ws = mkdtempSync(join(tmpdir(), 'f282-ws-'))
  const agent = { id: 'session-aaaa1111', session: { header: { cwd: ws } } }
  const exec = { agent, signal: new AbortController().signal }
  return {
    store,
    ws,
    exec,
    run: (name: string, args: unknown, customExec: unknown = exec) => defs.get(name)!.execute(args, customExec),
  }
}

describe('#282 fileRefusalNext catalog', () => {
  const codes = [
    'unauthorized', 'untrusted-origin', 'unknown-host', 'not-granted', 'rate-limited', 'gone',
    'too-large', 'full', 'not-found', 'bad-ref', 'no-workspace', 'isolated',
    'file-origin-unreachable', 'size-mismatch', 'digest-mismatch', 'unsafe-path',
    'unsafe-inbox', 'exists', 'not-file', 'bad-path', 'read-failed', 'write-failed',
    'bad-request', 'unknown-future-code',
  ]

  it('returns a non-empty actionable next step for every refusal code and fallback', () => {
    for (const code of codes) {
      const next = fileRefusalNext(code)
      expect(typeof next).toBe('string')
      expect(next.trim().length).toBeGreaterThan(10)
    }
  })

  // CLI-only wording: the word "CLI", its key variables and its commands. No generic text may carry them.
  const CLI_ONLY = [/\bCLI\b/, /A2A_KEY/, /--key/, /a2a-net file (grants|revoke)/, /same identity/]

  it('unauthorized and full guidance depends on the caller: CLI wording only for the signed stage face', () => {
    for (const code of ['unauthorized', 'full'] as const) {
      const generic = fileRefusalNext(code)
      const cli = fileRefusalNext(code, 'cli')
      expect(cli, code).not.toBe(generic)
      for (const re of CLI_ONLY) expect(generic, code + ' generic matches ' + String(re)).not.toMatch(re)
    }
    // What each caller should actually do.
    expect(fileRefusalNext('unauthorized')).toContain('linked peer key')
    expect(fileRefusalNext('full')).toContain('a2a_file_grants')
    expect(fileRefusalNext('full')).toContain('a2a_file_revoke')
    expect(fileRefusalNext('unauthorized', 'cli')).toContain('home host apiKey')
    expect(fileRefusalNext('full', 'cli')).toContain('a2a-net file revoke <sha256> <to>')
  })

  it('the caller argument changes only unauthorized and full', () => {
    // Every other entry answers the same text whatever the caller, so passing 'cli' can never leak CLI wording
    // into the pull face, the session tools or the control face. (untrusted-origin's text predates this change and
    // already names both callers; it is asserted unchanged, not re-worded here.)
    for (const code of codes.filter(c => c !== 'unauthorized' && c !== 'full')) {
      expect(fileRefusalNext(code, 'cli'), code).toBe(fileRefusalNext(code))
    }
  })

  it('the CLI-only wording is the one the signed stage face answers', () => {
    const next = fileRefusalNext('full', 'cli')
    expect(next).toContain('a2a-net file grants --json')
    expect(next).toContain('a2a-net file revoke <sha256> <to>')
    expect(next).toContain('same identity')
    expect(next).toContain('operator')
    expect(next.toLowerCase()).not.toContain('a2a_file_grants')
    expect(next.toLowerCase()).not.toContain('a2a_file_revoke')
  })

  /** Stage distinct one-byte blobs until the store answers `full`. */
  function fillStore(store: BlobStore): void {
    for (let i = 0; i < 300; i++) {
      if (!store.stage(Buffer.from([i & 0xff, i >> 8, 1]), { name: 'f' + String(i), to: 'peer/1', by: 'filler' }).ok) return
    }
    throw new Error('store never reported full')
  }

  it('GET /a2a/blob 401 (a session pulling cross-host with a link key) keeps the generic key guidance', async () => {
    // The key gate is the pull face's first check; a session that presents no acceptable key is refused here.
    const h = faceHarness({ peerKeyAdmits: async () => false })
    const pull = h.routes.get('/a2a/blob')!
    const res = await invokeFace(pull, { method: 'GET', url: '/a2a/blob?sha256=' + sha('x') })
    expect(res.status).toBe(401)
    const next = String(res.json().next)
    expect(next).toBe(fileRefusalNext('unauthorized'))
    expect(next).toContain('linked peer key')
    for (const re of CLI_ONLY) expect(next).not.toMatch(re)
  })

  it('the control face /__dsh_a2a/blob at capacity directs the caller to the host operator', async () => {
    const h = faceHarness()
    fillStore(h.blobStore)
    const res = await invokeFace(h.routes.get('/__dsh_a2a/blob')!, { method: 'POST', url: '/__dsh_a2a/blob?to=peer&name=x.bin', body: 'hi' })
    expect(res.status).toBe(507)
    const next = String(res.json().next)
    expect(next).toContain('host operator')
    expect(next).toContain('wait for grants to expire')
    expect(next).not.toContain('a2a_file_grants')
    for (const re of CLI_ONLY) expect(next).not.toMatch(re)
  })

  it('a2a_file_send at capacity (grants held by the agent) points at the session tools, not the CLI', async () => {
    const h = toolHarness()
    fillStore(h.store)
    writeFileSync(join(h.ws, 'x.txt'), 'hi')
    const out = await h.run('a2a_file_send', { paths: ['x.txt'], team: 'peer/1' }) as { ok: boolean; code?: string; next?: string }
    expect(out).toMatchObject({ ok: false, code: 'full', grants: 'rolled-back' })
    expect(out.next).toBe(fileRefusalNext('full'))
    expect(String(out.next)).toContain('a2a_file_grants')
    for (const re of CLI_ONLY) expect(String(out.next)).not.toMatch(re)
  })

  it('the signed stage face /a2a/blob-stage answers the CLI wording', async () => {
    const h = faceHarness()
    const stage = h.routes.get('/a2a/blob-stage')!
    // 401: the key gate refuses this caller (the harness stubs the real gate, which is covered by the key gate's own specs).
    const refused = faceHarness({ peerKeyAdmits: async () => false }).routes.get('/a2a/blob-stage')!
    const keyed = await invokeFace(refused, { method: 'POST', url: '/a2a/blob-stage', body: JSON.stringify({ to: 'peer/1', name: 'a.txt' }) + '\nhi' })
    expect(keyed.status).toBe(401)
    expect(keyed.json().next).toBe(fileRefusalNext('unauthorized', 'cli'))
    expect(String(keyed.json().next)).toContain('home host apiKey')
    // 507: the store is full.
    fillStore(h.blobStore)
    const claim = JSON.stringify({ to: 'peer/1', name: 'a.txt', task_id: 't1' }) + '\n'
    const full = await invokeFace(stage, { method: 'POST', url: '/a2a/blob-stage', body: claim + 'hi', headers: { 'x-api-key': 'secret', 'x-a2a-caller': 'peer' } })
    expect(full.status).toBe(507)
    expect(full.json().next).toBe(fileRefusalNext('full', 'cli'))
    expect(String(full.json().next)).toContain('a2a-net file revoke <sha256> <to>')
  })

  it('not-granted guidance never leaks existence or expiry', () => {
    const next = fileRefusalNext('not-granted').toLowerCase()
    expect(next).not.toContain('expired')
    expect(next).not.toContain('exist')
    expect(next).toContain('file')
  })
})

describe('#282 HTTP file faces return actionable next on every refusal', () => {
  it('GET /a2a/blob returns next for 405, 401, 403 (missing caller / untrusted / not-granted), 429, and 410', async () => {
    const h = faceHarness()
    const pull = h.routes.get('/a2a/blob')!

    const r405 = await invokeFace(pull, { method: 'POST', url: '/a2a/blob' })
    expect(r405.status).toBe(405)
    expect(r405.json()).toMatchObject({ ok: false, next: expect.stringContaining('GET /a2a/blob') })

    const h401 = faceHarness({ peerKeyAdmits: async () => false })
    const r401 = await invokeFace(h401.routes.get('/a2a/blob')!, { method: 'GET', url: '/a2a/blob?sha256=aa&caller_session=peer' })
    expect(r401.status).toBe(401)
    expect(r401.json()).toMatchObject({ ok: false, next: fileRefusalNext('unauthorized') })

    const rNoCaller = await invokeFace(pull, { method: 'GET', url: `/a2a/blob?sha256=${sha('x')}` })
    expect(rNoCaller.status).toBe(403)
    expect(rNoCaller.json()).toMatchObject({ ok: false, code: 'untrusted-origin', next: expect.stringContaining('caller_session') })

    const hUntrusted = faceHarness({ verifyOriginClaim: async () => ({ ok: false, reason: 'missing-signature' }) as never })
    const rUntrusted = await invokeFace(hUntrusted.routes.get('/a2a/blob')!, { method: 'GET', url: `/a2a/blob?sha256=${sha('x')}&caller_session=peer` })
    expect(rUntrusted.status).toBe(403)
    expect(rUntrusted.json()).toMatchObject({ ok: false, code: 'untrusted-origin', next: fileRefusalNext('untrusted-origin') })

    // Non-oracle: missing blob and blob granted to another recipient return identical refusal payload.
    h.blobStore.stage(Buffer.from('secret-for-other'), { name: 'other.txt', to: 'other-peer', by: 'host' })
    const rMissing = await invokeFace(pull, { method: 'GET', url: `/a2a/blob?sha256=${sha('does-not-exist')}&caller_session=peer` })
    const rWrongTarget = await invokeFace(pull, { method: 'GET', url: `/a2a/blob?sha256=${sha('secret-for-other')}&caller_session=peer` })
    expect(rMissing.status).toBe(403)
    expect(rWrongTarget.status).toBe(403)
    expect(rMissing.json()).toEqual(rWrongTarget.json())
    expect(rMissing.json()).toMatchObject({ ok: false, code: 'not-granted', next: fileRefusalNext('not-granted') })

    // 429 rate-limited after BLOB_PULLS_PER_MINUTE pulls for the same proven signer.
    h.blobStore.stage(Buffer.from('ok-data'), { name: 'ok.txt', to: 'peer', by: 'host' })
    for (let i = 0; i < BLOB_PULLS_PER_MINUTE; i++) {
      const ok = await invokeFace(pull, { method: 'GET', url: `/a2a/blob?sha256=${sha('ok-data')}&caller_session=peer` })
      expect(ok.status).toBe(200)
    }
    const r429 = await invokeFace(pull, { method: 'GET', url: `/a2a/blob?sha256=${sha('ok-data')}&caller_session=peer` })
    expect(r429.status).toBe(429)
    expect(r429.json()).toMatchObject({ ok: false, code: 'rate-limited', next: fileRefusalNext('rate-limited') })

    // 410 gone when backing blob file disappears while grant is still live.
    const hGone = faceHarness()
    hGone.blobStore.stage(Buffer.from('vanished'), { name: 'gone.txt', to: 'peer', by: 'host' })
    unlinkSync(join(hGone.root, 'blobs', sha('vanished')))
    const r410 = await invokeFace(hGone.routes.get('/a2a/blob')!, { method: 'GET', url: `/a2a/blob?sha256=${sha('vanished')}&caller_session=peer` })
    expect(r410.status).toBe(410)
    expect(r410.json()).toMatchObject({ ok: false, code: 'gone', next: fileRefusalNext('gone') })
  })

  it('POST /__dsh_a2a/blob returns next on 405, 413, and stage 400 refusals', async () => {
    const h = faceHarness()
    const stage = h.routes.get('/__dsh_a2a/blob')!

    const r405 = await invokeFace(stage, { method: 'GET', url: '/__dsh_a2a/blob' })
    expect(r405.status).toBe(405)
    expect(r405.json()).toMatchObject({ ok: false, next: expect.stringContaining('POST /__dsh_a2a/blob') })

    const r413 = await invokeFace(stage, {
      method: 'POST',
      url: '/__dsh_a2a/blob?to=peer&name=big.bin',
      headers: { 'content-length': String(BLOB_FILE_MAX + 1) },
    })
    expect(r413.status).toBe(413)
    expect(r413.json()).toMatchObject({ ok: false, code: 'too-large', next: fileRefusalNext('too-large') })

    const r400 = await invokeFace(stage, { method: 'POST', url: '/__dsh_a2a/blob?name=no-to.txt', body: 'hi' })
    expect(r400.status).toBe(400)
    expect(r400.json()).toMatchObject({ ok: false, code: 'bad-request', next: fileRefusalNext('bad-request') })
  })

  it('POST /a2a/blob-stage and /a2a/blob-grants return next on method, auth, claim, payload, and revoke refusals', async () => {
    const h = faceHarness()
    const cliStage = h.routes.get('/a2a/blob-stage')!
    const grants = h.routes.get('/a2a/blob-grants')!

    expect((await invokeFace(cliStage, { method: 'GET', url: '/a2a/blob-stage' })).json()).toMatchObject({ ok: false, next: expect.stringContaining('POST /a2a/blob-stage') })
    expect((await invokeFace(cliStage, { method: 'POST', url: '/a2a/blob-stage', body: 'not-json-no-newline' })).json()).toMatchObject({ ok: false, code: 'bad-request', next: expect.stringContaining('a2a-net file send') })

    expect((await invokeFace(grants, { method: 'GET', url: '/a2a/blob-grants' })).json()).toMatchObject({ ok: false, next: expect.stringContaining('POST /a2a/blob-grants') })
    expect((await invokeFace(grants, { method: 'POST', url: '/a2a/blob-grants', body: '{bad' })).json()).toMatchObject({ ok: false, code: 'bad-request', next: expect.stringContaining('"op": "list"') })
    expect((await invokeFace(grants, { method: 'POST', url: '/a2a/blob-grants', body: JSON.stringify({ op: 'bogus' }) })).json()).toMatchObject({ ok: false, code: 'bad-request', next: expect.stringContaining('op: "list"') })

    const rRevokeMissing = await invokeFace(grants, {
      method: 'POST',
      url: '/a2a/blob-grants',
      body: JSON.stringify({ op: 'revoke', sha256: sha('nope'), to: 'peer/1' }),
    })
    expect(rRevokeMissing.status).toBe(404)
    expect(rRevokeMissing.json()).toMatchObject({ ok: false, code: 'not-found', next: fileRefusalNext('not-found') })

    const hBadClaim = faceHarness({ verifyOriginClaim: async () => ({ ok: false, reason: 'bad-sig' }) as never })
    const rBadClaim = await invokeFace(hBadClaim.routes.get('/a2a/blob-grants')!, {
      method: 'POST',
      url: '/a2a/blob-grants',
      body: JSON.stringify({ op: 'list' }),
    })
    expect(rBadClaim.status).toBe(403)
    expect(rBadClaim.json()).toMatchObject({ ok: false, code: 'untrusted-origin', next: fileRefusalNext('untrusted-origin') })
  })
})

describe('#282 file tools return actionable next on local, routed, and remote refusals', () => {
  it('a2a_file_send returns next on validation, staging, same-host, and routed refusals (preserving routed.next when present)', async () => {
    const h = toolHarness()
    expect(await h.run('a2a_file_send', { paths: ['a.txt'], team: '' })).toMatchObject({ ok: false, next: expect.stringContaining('a2a_teams') })
    expect(await h.run('a2a_file_send', { paths: [], team: 'peer/1' })).toMatchObject({ ok: false, next: expect.stringContaining('paths[]') })
    expect(await h.run('a2a_file_send', { paths: ['a.txt'], team: 'peer/1', task_id: 'bad id!' })).toMatchObject({ ok: false, next: expect.stringContaining('task_id') })
    expect(await h.run('a2a_file_send', { paths: ['a.txt'], team: 'peer/1', grant_only: true, note: 'hi' })).toMatchObject({ ok: false, next: expect.stringContaining('grant_only') })

    const hNoCard = toolHarness({ ownCardUrl: () => '' })
    expect(await hNoCard.run('a2a_file_send', { paths: ['a.txt'], team: 'peer/1' })).toMatchObject({ ok: false, next: expect.stringContaining('a2a_status') })

    // No workspace for relative path
    const noWsExec = { agent: { id: 'session-aaaa1111', session: { header: {} } }, signal: new AbortController().signal }
    expect(await h.run('a2a_file_send', { paths: ['rel.txt'], team: 'peer/1' }, noWsExec)).toMatchObject({ ok: false, grants: 'rolled-back', next: fileRefusalNext('no-workspace') })

    // Directory path -> not-file
    mkdirSync(join(h.ws, 'subdir'))
    expect(await h.run('a2a_file_send', { paths: ['subdir'], team: 'peer/1' })).toMatchObject({ ok: false, grants: 'rolled-back', next: fileRefusalNext('not-file') })

    // Missing file -> read-failed
    expect(await h.run('a2a_file_send', { paths: ['missing.txt'], team: 'peer/1' })).toMatchObject({ ok: false, grants: 'rolled-back', next: fileRefusalNext('read-failed') })

    // Same-host missing file -> read-failed
    const hLocal = toolHarness({ isSameHostTarget: () => true })
    expect(await hLocal.run('a2a_file_send', { paths: ['missing.txt'], team: 'dsh/bbbb2222' })).toMatchObject({ ok: false, next: fileRefusalNext('read-failed') })

    // Routed local refusal without routed.next supplies rollback-aware next
    const hLocalRefuse = toolHarness({
      routeTrunk: async () => localRoute({ ok: false, error: 'blocked locally', code: -32000 }) as never,
    })
    writeFileSync(join(hLocalRefuse.ws, 'f.txt'), 'hello')
    expect(await hLocalRefuse.run('a2a_file_send', { paths: ['f.txt'], team: 'peer/1' })).toMatchObject({
      ok: false,
      grants: 'rolled-back',
      next: expect.stringContaining('rolled back'),
    })

    // Routed local refusal WITH routed.next preserves the upstream next verbatim
    const hPreserveNext = toolHarness({
      routeTrunk: async () => localRoute({ ok: false, error: 'member seat', next: 'use grant_only: true and include the ref in your report' }) as never,
    })
    writeFileSync(join(hPreserveNext.ws, 'f.txt'), 'hello')
    expect(await hPreserveNext.run('a2a_file_send', { paths: ['f.txt'], team: 'peer/1' })).toMatchObject({
      ok: false,
      grants: 'rolled-back',
      next: 'use grant_only: true and include the ref in your report',
    })

    // Routed remote refusal without routed.next supplies live-grants revoke next
    const hRemoteRefuse = toolHarness({
      routeTrunk: async () => ({ ok: false, error: 'peer refused', code: -32000 }) as never,
    })
    writeFileSync(join(hRemoteRefuse.ws, 'f.txt'), 'hello')
    expect(await hRemoteRefuse.run('a2a_file_send', { paths: ['f.txt'], team: 'peer/1' })).toMatchObject({
      ok: false,
      grants: 'live',
      next: expect.stringContaining('a2a_file_revoke'),
    })
  })

  it('a2a_file_fetch returns next on local/remote refusals and propagates remote next with fallback', async () => {
    const h = toolHarness()
    expect(await h.run('a2a_file_fetch', { ref: 'not a ref' })).toMatchObject({ ok: false, code: 'bad-ref', next: fileRefusalNext('bad-ref') })

    const ownRef = formatFileRef({ sha256: sha('nope'), size: 4, name: 'x.txt', from: OWN })
    const noWsExec = { agent: { id: 'session-aaaa1111', session: { header: {} } }, signal: new AbortController().signal }
    expect(await h.run('a2a_file_fetch', { ref: ownRef }, noWsExec)).toMatchObject({ ok: false, code: 'no-workspace', next: fileRefusalNext('no-workspace') })
    expect(await h.run('a2a_file_fetch', { ref: ownRef })).toMatchObject({ ok: false, code: 'not-granted', next: fileRefusalNext('not-granted') })

    // Same-host local ref refusals: not-found, unsafe-path (symlink), size-mismatch, digest-mismatch
    const localMissing = formatLocalFileRef({ path: join(h.ws, 'absent.txt'), sha256: sha('a'), size: 1, name: 'absent.txt' })
    expect(await h.run('a2a_file_fetch', { ref: localMissing })).toMatchObject({ ok: false, code: 'not-found', next: fileRefusalNext('not-found') })

    const targetPath = join(h.ws, 'real.txt')
    writeFileSync(targetPath, 'abcd')
    const linkPath = join(h.ws, 'link.txt')
    symlinkSync(targetPath, linkPath)
    const localLink = formatLocalFileRef({ path: linkPath, sha256: sha('abcd'), size: 4, name: 'link.txt' })
    expect(await h.run('a2a_file_fetch', { ref: localLink })).toMatchObject({ ok: false, code: 'unsafe-path', next: fileRefusalNext('unsafe-path') })

    const localBadSize = formatLocalFileRef({ path: targetPath, sha256: sha('abcd'), size: 99, name: 'real.txt' })
    expect(await h.run('a2a_file_fetch', { ref: localBadSize })).toMatchObject({ ok: false, code: 'size-mismatch', next: fileRefusalNext('size-mismatch') })

    const localBadDigest = formatLocalFileRef({ path: targetPath, sha256: sha('wxyz'), size: 4, name: 'real.txt' })
    expect(await h.run('a2a_file_fetch', { ref: localBadDigest })).toMatchObject({ ok: false, code: 'digest-mismatch', next: fileRefusalNext('digest-mismatch') })

    // Remote peer refusal WITH explicit next -> preserved
    const peerRef = formatFileRef({ sha256: sha('remote'), size: 6, name: 'r.txt', from: PEER })
    const hRemoteNext = toolHarness({
      peerFetch: async () => new Response(JSON.stringify({ ok: false, code: 'rate-limited', error: 'slow down', next: 'custom peer next step' }), { status: 429 }),
    })
    expect(await hRemoteNext.run('a2a_file_fetch', { ref: peerRef })).toMatchObject({
      ok: false,
      code: 'rate-limited',
      next: 'custom peer next step',
    })

    // Older remote peer refusal WITHOUT next -> falls back to fileRefusalNext(code)
    const hRemoteLegacy = toolHarness({
      peerFetch: async () => new Response(JSON.stringify({ ok: false, code: 'not-granted', error: 'no live grant' }), { status: 403 }),
    })
    expect(await hRemoteLegacy.run('a2a_file_fetch', { ref: peerRef })).toMatchObject({
      ok: false,
      code: 'not-granted',
      next: fileRefusalNext('not-granted'),
    })

    // Network unreachable & isolated
    const hUnreach = toolHarness({ peerFetch: async () => { throw new Error('ECONNREFUSED') } })
    expect(await hUnreach.run('a2a_file_fetch', { ref: peerRef })).toMatchObject({ ok: false, code: 'file-origin-unreachable', next: fileRefusalNext('file-origin-unreachable') })
    const hIsolated = toolHarness({ peerFetch: async () => { throw new Error('isolated: peer egress disabled') } })
    expect(await hIsolated.run('a2a_file_fetch', { ref: peerRef })).toMatchObject({ ok: false, code: 'isolated', next: fileRefusalNext('isolated') })

    // Remote digest mismatch
    const hBadHash = toolHarness({ peerFetch: async () => new Response('XXXXXX', { status: 200, headers: { 'content-length': '6' } }) })
    expect(await hBadHash.run('a2a_file_fetch', { ref: peerRef })).toMatchObject({ ok: false, code: 'digest-mismatch', next: fileRefusalNext('digest-mismatch') })

    // Unsafe inbox symlink & existing conflicting file
    const hUnsafeInbox = toolHarness({ peerFetch: async () => new Response('remote', { status: 200, headers: { 'content-length': '6' } }) })
    const dummyDir = mkdtempSync(join(tmpdir(), 'f282-sym-'))
    symlinkSync(dummyDir, join(hUnsafeInbox.ws, 'a2a-inbox'))
    expect(await hUnsafeInbox.run('a2a_file_fetch', { ref: peerRef })).toMatchObject({ ok: false, code: 'unsafe-inbox', next: fileRefusalNext('unsafe-inbox') })

    const hExists = toolHarness({ peerFetch: async () => new Response('remote', { status: 200, headers: { 'content-length': '6' } }) })
    mkdirSync(join(hExists.ws, 'a2a-inbox'), { recursive: true })
    writeFileSync(join(hExists.ws, 'a2a-inbox', `${sha('remote').slice(0, 12)}-r.txt`), 'different-bytes')
    expect(await hExists.run('a2a_file_fetch', { ref: peerRef })).toMatchObject({ ok: false, code: 'exists', next: fileRefusalNext('exists') })
  })

  it('a2a_file_grants and a2a_file_revoke return next on every refusal', async () => {
    const h = toolHarness()
    const noAgent = { agent: undefined, signal: new AbortController().signal }
    expect(await h.run('a2a_file_grants', {}, noAgent)).toMatchObject({ ok: false, next: expect.stringContaining('a2a_file_grants') })
    expect(await h.run('a2a_file_revoke', { sha256: sha('x'), to: 'peer/1' }, noAgent)).toMatchObject({ ok: false, code: 'bad-request', next: expect.stringContaining('a2a_file_revoke') })
    expect(await h.run('a2a_file_revoke', { sha256: 'bad', to: 'peer/1' })).toMatchObject({ ok: false, code: 'bad-request', next: fileRefusalNext('bad-request') })
    expect(await h.run('a2a_file_revoke', { sha256: sha('x'), to: 'peer/1' })).toMatchObject({ ok: false, code: 'not-found', next: fileRefusalNext('not-found') })
  })
})
