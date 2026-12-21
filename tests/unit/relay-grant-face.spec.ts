// @vitest-environment node
/** #1477 3b-2: the owner's relay grants entry — browser owner only, audited before the book changes, the book's refusals named. */
import { generateKeyPairSync } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { encodePublicKey } from '../../src/card.ts'
import { registerRelayGrantFace } from '../../src/faces/relay-grant.ts'
import { PairedPeers } from '../../src/paired-peers.ts'
import { OWNER_DELEGATE_HEADER } from '../../src/superagent/host/owner-delegate.ts'
import { configureOwnerDelegates } from '../../src/superagent/host/owner-proof.ts'

type Handler = (req: unknown, res: unknown) => void
const OWNER = { 'x-test-owner': '1' }
const API = { 'x-test-api': '1' }
const AT = Date.parse('2026-12-21T00:00:00.000Z')
const DAY = 86_400_000
const pair = (n: number) => 'pair_' + n.toString(16).padStart(16, '0')
const period = { notBefore: new Date(AT).toISOString(), expiresAt: new Date(AT + 30 * DAY).toISOString() }

const dirs: string[] = []
afterEach(() => {
  configureOwnerDelegates(undefined)
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function host(options: { paired?: readonly number[]; auditOk?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-grant-face-'))
  dirs.push(dir)
  const pairedPeersPath = join(dir, 'a2a', 'paired-peers.json')
  const relayGrantsPath = join(dir, 'a2a', 'relay-grants.json')
  const book = new PairedPeers(pairedPeersPath, () => AT)
  for (const n of options.paired ?? [1, 2, 3]) {
    const url = `https://host-${String(n)}.example.invalid`
    book.add({ id: pair(n), name: `host-${String(n)}`, baseUrl: url, team: `zone-${String(n)}`, publicKey: encodePublicKey(generateKeyPairSync('ed25519').publicKey), audiences: [url] })
  }
  const audit: Array<Record<string, unknown>> = []
  configureOwnerDelegates({
    check: () => undefined as never,
    audit: (who, _request, extra) => { if (options.auditOk === false) return false; audit.push({ who: who.name, ...extra }); return true },
  })
  const routes: Record<string, Handler> = {}
  const connection = {
    browserPeer: { id: 'owner' },
    admit: (req: { headers: Record<string, string> }) =>
      req.headers['x-test-owner'] === '1' ? { peer: { id: 'owner' } } : req.headers['x-test-api'] === '1' ? { peer: { id: 'api-operator' } } : { rejection: 401 as const },
  }
  registerRelayGrantFace({ register: (row: { path: string; handler: Handler }) => { routes[row.path] = row.handler; return () => {} } } as never, {
    ctx: { effect: (fn: () => unknown) => fn(), get: (name: string) => (name === 'connection' ? connection : undefined) } as never,
    controlRoute: fn => fn,
    readJsonBody: (req, res, use) => {
      let text = ''
      req.on('data', (chunk: Buffer) => { text += chunk.toString('utf8') })
      req.on('end', () => {
        try { use(JSON.parse(text) as Record<string, unknown>) } catch { res.writeHead(400); res.end(JSON.stringify({ ok: false, error: 'bad json' })) }
      })
    },
    relayGrantsPath,
    pairedPeersPath,
    now: () => AT,
  })
  const call = async (method: string, headers: Record<string, string>, body?: unknown) => {
    const stream = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]) as Readable & Record<string, unknown>
    stream.method = method
    stream.url = '/__dsh_a2a/relay-grants'
    stream.headers = headers
    return await new Promise<{ status: number; body: Record<string, unknown> }>(resolve => {
      let status = 0
      routes['/__dsh_a2a/relay-grants']!(stream as unknown as IncomingMessage, {
        writeHead: (s: number) => { status = s },
        end: (text: string) => { resolve({ status, body: JSON.parse(text) as Record<string, unknown> }) },
      })
    })
  }
  return { call, audit, relayGrantsPath, pairedPeersPath, paired: book }
}

describe('#1477 3b-2 the relay grants entry', () => {
  it('only the logged-in browser owner reads or writes; API credentials and owner-delegate tokens are refused', async () => {
    const { call, audit, relayGrantsPath } = host()
    expect((await call('GET', {})).status).toBe(401)
    expect((await call('GET', API)).status).toBe(403)
    // Like pairing, an owner-delegate token is told so first, even beside the owner's own login.
    expect(await call('POST', { [OWNER_DELEGATE_HEADER]: 'dshod_x' }, { action: 'revoke', id: 'grant_00000000000000a1' })).toMatchObject({ status: 403, body: { ok: false, code: 'owner-delegate' } })
    expect(await call('GET', { ...OWNER, [OWNER_DELEGATE_HEADER]: 'dshod_x' })).toMatchObject({ status: 403, body: { ok: false, code: 'owner-delegate' } })
    expect((await call('POST', API, { action: 'approve', sourcePairId: pair(1), targetPairId: pair(2), scope: ['direct'], ...period })).status).toBe(403)
    expect(await call('GET', OWNER)).toEqual({ status: 200, body: { ok: true, grants: [] } })
    expect((await call('DELETE', OWNER)).status).toBe(405)
    expect(audit).toEqual([])
    expect(existsSync(relayGrantsPath)).toBe(false)
  })

  it('the relay approves, changes and revokes a grant; each action is audited first and the book answers in full', async () => {
    const { call, audit } = host()
    const approved = await call('POST', OWNER, { action: 'approve', sourcePairId: pair(1), targetPairId: pair(2), scope: ['direct'], expiresAt: period.expiresAt })
    expect(approved.status).toBe(200)
    const grant = approved.body.grant as { id: string }
    expect(approved.body.grant).toMatchObject({ role: 'relay', generation: 1, notBefore: period.notBefore, sourcePairId: pair(1), targetPairId: pair(2) })
    const changed = await call('POST', OWNER, { action: 'change', id: grant.id, expiresAt: new Date(AT + DAY).toISOString() })
    expect(changed.body).toMatchObject({ ok: true, grant: { generation: 2, expiresAt: new Date(AT + DAY).toISOString() } })
    const revoked = await call('POST', OWNER, { action: 'revoke', id: grant.id })
    expect(revoked.body).toMatchObject({ ok: true, grant: { revokedAt: new Date(AT).toISOString() } })
    // Each line names the row written, its generation and its two pairings (#1581 review).
    expect(audit.map(line => [line.who, line.action, line.target, line.generation, line.pairings])).toEqual([
      ['browser-owner', 'relay-grant.approve', grant.id, 1, [pair(1), pair(2)]], ['browser-owner', 'relay-grant.change', grant.id, 2, [pair(1), pair(2)]],
      ['browser-owner', 'relay-grant.revoke', grant.id, 2, [pair(1), pair(2)]],
    ])
    expect((await call('GET', OWNER)).body).toMatchObject({ ok: true, grants: [{ id: grant.id, generation: 2, state: 'revoked' }] })
  })

  it('3b-5: the relay approves an endpoint pair at once: the grant and the one back, audited once, each naming the other', async () => {
    const { call, audit } = host()
    const approved = await call('POST', OWNER, { action: 'approve-pair', sourcePairId: pair(1), targetPairId: pair(2), scope: ['direct', 'pair'], expiresAt: period.expiresAt })
    expect(approved.status).toBe(200)
    const grant = approved.body.grant as { id: string }, reverse = approved.body.reverse as { id: string }
    expect(approved.body).toMatchObject({
      ok: true,
      grant: { role: 'relay', generation: 1, sourcePairId: pair(1), targetPairId: pair(2), reverseId: reverse.id, scope: ['direct', 'pair'] },
      reverse: { role: 'relay', generation: 1, sourcePairId: pair(2), targetPairId: pair(1), reverseId: grant.id, scope: ['direct', 'pair'] },
    })
    expect(audit.map(line => [line.who, line.action, line.target])).toEqual([['browser-owner', 'relay-grant.approve-pair', `${grant.id} ${reverse.id}`]])
    expect((await call('GET', OWNER)).body).toMatchObject({ ok: true, grants: [{ id: grant.id, state: 'active' }, { id: reverse.id, state: 'active' }] })
    expect(await call('POST', OWNER, { action: 'approve-pair', sourcePairId: pair(1), targetPairId: pair(1), scope: ['direct'], expiresAt: period.expiresAt })).toMatchObject({ status: 400, body: { ok: false, code: 'input' } })
  })

  it('a grant holds only while the pairings it pins stand: paired again under the same id, by the same key a day later or by another key, it reads unpaired', async () => {
    const { call, paired, pairedPeersPath } = host()
    const approve = async (target: number) =>
      ((await call('POST', OWNER, { action: 'approve', sourcePairId: pair(1), targetPairId: pair(target), scope: ['direct'], ...period })).body.grant as { id: string }).id
    const [g2, g3] = [await approve(2), await approve(3)]
    const states = async () => ((await call('GET', OWNER)).body.grants as Array<{ id: string; state: string }>).map(row => [row.id, row.state])
    expect(await states()).toEqual([[g2, 'active'], [g3, 'active']])
    const same = paired.list()!.find(peer => peer.id === pair(2))!
    expect(paired.unpair(pair(2)).ok).toBe(true)
    expect(new PairedPeers(pairedPeersPath, () => AT + DAY).add({ id: same.id, name: same.name, baseUrl: same.baseUrl, team: same.team, publicKey: same.publicKey, audiences: [...same.audiences] }).ok).toBe(true)
    expect(await states()).toEqual([[g2, 'unpaired'], [g3, 'active']])
    expect(paired.unpair(pair(1)).ok).toBe(true)
    const url = 'https://host-m.example.invalid'
    expect(paired.add({ id: pair(1), name: 'host-m', baseUrl: url, team: 'zone-m', publicKey: encodePublicKey(generateKeyPairSync('ed25519').publicKey), audiences: [url] }).ok).toBe(true)
    expect(await states()).toEqual([[g2, 'unpaired'], [g3, 'unpaired']])
  })

  it('the receiver confirms the relay\'s grant; a stale generation, the wrong role, an unknown id and an unpaired host are refused with a next step', async () => {
    const { call } = host({ paired: [1, 3] })
    const confirm = { action: 'confirm', id: 'grant_00000000000000a1', role: 'receiver', generation: 1, relayPairId: pair(3), sourcePairId: pair(1), scope: ['direct'], ...period }
    expect((await call('POST', OWNER, confirm)).body).toMatchObject({ ok: true, grant: { role: 'receiver', generation: 1 } })
    const stale = await call('POST', OWNER, confirm)
    expect(stale).toMatchObject({ status: 409, body: { ok: false, code: 'stale-generation' } })
    expect(typeof stale.body.next).toBe('string')
    expect(await call('POST', OWNER, { action: 'change', id: confirm.id })).toMatchObject({ status: 409, body: { code: 'role' } })
    expect(await call('POST', OWNER, { action: 'revoke', id: 'grant_00000000000000ff' })).toMatchObject({ status: 404, body: { code: 'unknown' } })
    expect(await call('POST', OWNER, { action: 'approve', sourcePairId: pair(1), targetPairId: pair(2), scope: ['direct'], ...period })).toMatchObject({ status: 409, body: { code: 'unpaired' } })
    expect(await call('POST', OWNER, { action: 'approve', relayPairId: pair(3), sourcePairId: pair(1), targetPairId: pair(2), scope: ['direct'], ...period })).toMatchObject({ status: 400, body: { code: 'input' } })
    expect(await call('POST', OWNER, { action: 'grant' })).toMatchObject({ status: 400, body: { code: 'action' } })
  })

  it('a refused action leaves no audit line; confirm, change and revoke without an id are refused as input (#1581 review)', async () => {
    const { call, audit } = host()
    expect(await call('POST', OWNER, { action: 'approve', sourcePairId: pair(1), targetPairId: pair(9), scope: ['direct'], ...period })).toMatchObject({ status: 409, body: { code: 'unpaired' } })
    expect(await call('POST', OWNER, { action: 'change', id: 'grant_00000000000000a1', scope: ['pair'] })).toMatchObject({ status: 404, body: { code: 'unknown' } })
    for (const action of ['confirm', 'change', 'revoke']) expect(await call('POST', OWNER, { action }), action).toMatchObject({ status: 400, body: { code: 'input' } })
    expect(audit).toEqual([])
  })

  it('a pairing revoked here, its tombstone kept, leaves the grants that name it unpaired (#1581 review)', async () => {
    const { call, paired } = host()
    const approved = await call('POST', OWNER, { action: 'approve', sourcePairId: pair(1), targetPairId: pair(2), scope: ['direct'], ...period })
    const id = (approved.body.grant as { id: string }).id
    expect(paired.revoke(pair(2)).ok).toBe(true)
    expect((await call('GET', OWNER)).body).toMatchObject({ ok: true, grants: [{ id, state: 'unpaired' }] })
  })

  it.skipIf(process.getuid?.() === 0)('a book that cannot be written answers with a next step, never the error itself (#1581 review)', async () => {
    const { call, relayGrantsPath } = host()
    const dir = join(relayGrantsPath, '..')
    chmodSync(dir, 0o500)
    try {
      const failed = await call('POST', OWNER, { action: 'approve', sourcePairId: pair(1), targetPairId: pair(2), scope: ['direct'], ...period })
      expect(failed).toEqual({ status: 500, body: { ok: false, code: 'write-failed', next: expect.stringContaining('could not be written') as unknown } })
    } finally {
      chmodSync(dir, 0o700)
    }
  })

  it('when the owner audit cannot be written nothing changes; an unreadable book is reported, never overwritten', async () => {
    const quiet = host({ auditOk: false })
    expect(await quiet.call('POST', OWNER, { action: 'approve', sourcePairId: pair(1), targetPairId: pair(2), scope: ['direct'], ...period })).toMatchObject({ status: 503, body: { code: 'audit' } })
    expect(existsSync(quiet.relayGrantsPath)).toBe(false)
    const broken = host()
    mkdirSync(join(broken.relayGrantsPath, '..'), { recursive: true })
    writeFileSync(broken.relayGrantsPath, '{')
    expect((await broken.call('GET', OWNER)).body).toMatchObject({ ok: false, code: 'unreadable' })
    expect(await broken.call('POST', OWNER, { action: 'revoke', id: 'grant_00000000000000a1' })).toMatchObject({ status: 503, body: { code: 'unreadable' } })
  })
})
