// @vitest-environment node
/**
 * #1492: the signed, read-only single-task receipt read (`a2a receipt-read` → `POST /__dsh_a2a/cli-receipt-read`).
 * The four acceptance checks from the issue: no receipt → null; a real receipt → its row; handle, context or sender
 * that does not match → refused; a receipt for the same task in another identity's mailbox → never returned.
 */
import { describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync } from '../temp-dirs.ts'
import {
  ADMISSION_QUERY_WINDOW_MS,
  CliDepositStore,
  cliDepositActionPayload,
  cliDepositPublicKey,
  receiptReadPayload,
  verifyReceiptRead,
} from '../../src/cli-deposit.ts'
import { registerAdminFaces } from '../../src/faces/admin.ts'
import { LayoutStore } from '../../src/layout-store.ts'
import { signCard } from '../../src/card.ts'

const HANDLE_A = 'rr-cli-a/0123456789abcdef'
const HANDLE_B = 'rr-cli-b/fedcba9876543210'
const TASK = 'direct-aaaabbbbcccc'
const CTX = 'ctx-1492'
const SENDER = 'beta/canvas/ops'

function makeIdentity(handle: string, key = generateKeyPairSync('ed25519').privateKey) {
  const name = handle.split('/')[0]!
  const cardJson = JSON.stringify(signCard({ name, session: `cli-${name}`, team: handle, capabilities: { route: true, async: true }, expiresAt: Date.now() + 3_600_000 }, key))
  return { handle, key, cardJson }
}

const signRead = (key: KeyObject, handle: string, from: string, taskId: string, contextId: string, ts: number): string =>
  sign(null, Buffer.from(receiptReadPayload(handle, from, taskId, contextId, ts)), key).toString('base64')

function storeWith(now: number) {
  const store = new CliDepositStore(join(mkdtempSync(join(tmpdir(), 'cli-rr-store-')), 'deposits.json'), { now: () => now })
  const a = makeIdentity(HANDLE_A)
  const b = makeIdentity(HANDLE_B)
  expect(store.deposit(a.cardJson).ok).toBe(true)
  expect(store.deposit(b.cardJson).ok).toBe(true)
  return { store, a, b }
}

/** A receipt row as the wire face writes it: it rides `receipt-<task>` (or `ack-<task>`), answers `<task>`, and carries the ledger's verdict. */
const mailReceipt = (store: CliDepositStore, handle: string, from: string, contextId: string, text: string, opts: { transport?: string; disposition?: 'result' | 'acknowledged' | 'progress' | 'attention'; settlement?: 'settled' | 'held' | 'none'; reason?: string } = {}) =>
  store.mail(handle, from, text, undefined, { taskId: opts.transport ?? `receipt-${TASK}`, contextId, receiptFor: TASK, disposition: opts.disposition ?? 'result', settlement: opts.settlement ?? 'settled', ...(opts.reason !== undefined ? { settlementReason: opts.reason } : {}) })

function mountAdmin(cliDeposits: CliDepositStore, gate: (fn: (req: unknown, res: unknown) => void) => (req: unknown, res: unknown) => void = fn => fn, config: Record<string, unknown> = { team: 'zone' }) {
  type Handler = (req: unknown, res: unknown) => void
  const routes = new Map<string, Handler>()
  const layoutStore = new LayoutStore(join(mkdtempSync(join(tmpdir(), 'cli-rr-admin-')), 'canvas-layout.json'))
  registerAdminFaces({ register: (row: { path: string; handler: Handler }) => { routes.set(row.path, row.handler); return () => {} } } as never, {
    ctx: { effect: (fn: () => unknown) => fn(), get: () => undefined, on: () => () => {} },
    config,
    logger: { info: () => {}, warn: () => {} },
    home: mkdtempSync(join(tmpdir(), 'cli-rr-home-')),
    controlRoute: gate,
    readJsonBody: (req: { body?: unknown }, _res: unknown, use: (body: unknown) => void) => { use(req.body ?? {}) },
    liveRoots: new Map(),
    sessionNodes: new Map(),
    joinedSessions: { has: () => false, add: () => {}, remove: () => {} },
    canvasStore: { onChange: () => () => {}, hasTeam: () => false, clearCliHomeForLocal: () => false },
    peerStore: { list: () => [] },
    cardCache: new Map(),
    layoutStore,
    teamAuditRing: [],
    revokeCanvasMember: () => true,
    cliDeposits,
  } as never)
  return (body: Record<string, unknown>) => new Promise<{ status: number; body: Record<string, unknown> }>(resolve => {
    let status = 0
    routes.get('/__dsh_a2a/cli-receipt-read')!({ method: 'POST', url: '/__dsh_a2a/cli-receipt-read', headers: {}, body }, {
      writeHead: (s: number) => { status = s },
      end: (text: string) => { resolve({ status, body: JSON.parse(text) as Record<string, unknown> }) },
    })
  })
}

describe('#1492 receipt-read: signed, read-only, one task', () => {
  it('verifyReceiptRead binds the handle key, sender, task, conversation and a fresh timestamp', () => {
    const now = Date.now()
    const { store, a, b } = storeWith(now)
    const keyA = cliDepositPublicKey(store, HANDLE_A)
    const q = { handle: HANDLE_A, from: SENDER, taskId: TASK, contextId: CTX, ts: now, sig: signRead(a.key, HANDLE_A, SENDER, TASK, CTX, now) }
    expect(verifyReceiptRead(keyA, q, now)).toBe(true)
    expect(verifyReceiptRead(keyA, { ...q, from: 'other/canvas/ops' }, now)).toBe(false)
    expect(verifyReceiptRead(keyA, { ...q, taskId: 'direct-other' }, now)).toBe(false)
    expect(verifyReceiptRead(keyA, { ...q, contextId: 'ctx-other' }, now)).toBe(false)
    // Another identity's key, or another CLI form's signature, never reads A's receipt.
    expect(verifyReceiptRead(keyA, { ...q, sig: signRead(b.key, HANDLE_A, SENDER, TASK, CTX, now) }, now)).toBe(false)
    expect(verifyReceiptRead(keyA, { ...q, sig: sign(null, Buffer.from(cliDepositActionPayload('inbox', HANDLE_A, now)), a.key).toString('base64') }, now)).toBe(false)
    const stale = now - ADMISSION_QUERY_WINDOW_MS - 1
    expect(verifyReceiptRead(keyA, { ...q, ts: stale, sig: signRead(a.key, HANDLE_A, SENDER, TASK, CTX, stale) }, now)).toBe(false)
    expect(verifyReceiptRead(undefined, q, now)).toBe(false)
  })

  it('the host answers null, the row, or a scope refusal — and moves no cursor', async () => {
    const now = Date.now()
    const { store, a, b } = storeWith(now)
    const call = mountAdmin(store)
    const ask = (over: Record<string, unknown> = {}) => {
      const f = { handle: HANDLE_A, from: SENDER, taskId: TASK, contextId: CTX, ...over } as { handle: string; from: string; taskId: string; contextId: string }
      return call({ ...f, ts: now, sig: signRead(a.key, f.handle, f.from, f.taskId, f.contextId, now), ...over })
    }

    // ① no receipt yet → {ok:true, receipt:null}; ④ the same task's receipt in B's mailbox is not A's.
    mailReceipt(store, HANDLE_B, SENDER, CTX, 'done for B')
    expect(await ask()).toEqual({ status: 200, body: { ok: true, receipt: null } })
    // Anyone may mail a receipt line: one the ledger turned away (not the payer) neither answers nor refuses the read.
    mailReceipt(store, HANDLE_A, 'stranger/canvas/ops', CTX, 'forged done', { settlement: 'none', reason: 'not-payer' })
    expect(await ask()).toEqual({ status: 200, body: { ok: true, receipt: null } })

    // ② a real receipt → that row; the result wins over the acknowledgement that came before it.
    mailReceipt(store, HANDLE_A, SENDER, CTX, 'taken up', { transport: `ack-${TASK}`, disposition: 'acknowledged', settlement: 'held' })
    expect(await ask()).toMatchObject({ status: 200, body: { ok: true, receipt: { text: 'taken up', disposition: 'acknowledged' } } })
    mailReceipt(store, HANDLE_A, SENDER, CTX, 'all done')
    const before = store.readMailbox(HANDLE_A)
    const hit = await ask()
    expect(hit.status).toBe(200)
    expect(hit.body).toMatchObject({ ok: true, receipt: { from: SENDER, text: 'all done', task_id: `receipt-${TASK}`, receipt_for: TASK, context_id: CTX } })
    expect(store.readMailbox(HANDLE_A)).toEqual(before)
    // …and over an acknowledgement that arrives after it.
    mailReceipt(store, HANDLE_A, SENDER, CTX, 'late ack', { transport: `ack2-${TASK}`, disposition: 'acknowledged', settlement: 'none', reason: 'already-settled' })
    expect(await ask()).toMatchObject({ status: 200, body: { ok: true, receipt: { text: 'all done' } } })
    // A late progress step or question is interim too (the ledger's holdsRow), so the result still answers.
    mailReceipt(store, HANDLE_A, SENDER, CTX, 'step 3', { transport: `progress-${TASK}-3`, disposition: 'progress', settlement: 'none', reason: 'already-settled' })
    mailReceipt(store, HANDLE_A, SENDER, CTX, 'which one?', { transport: `attention-${TASK}-q1`, disposition: 'attention', settlement: 'none', reason: 'already-settled' })
    expect(await ask()).toMatchObject({ status: 200, body: { ok: true, receipt: { text: 'all done' } } })

    // ③ a sender or conversation that does not match the receipt the ledger accepted is refused; so is a handle signed by
    // another key. Asked as the stranger it names, the turned-away row comes back with its verdict to read.
    expect(await ask({ from: 'stranger/canvas/ops' })).toMatchObject({ status: 200, body: { ok: true, receipt: { text: 'forged done', settlement: 'none', settlement_reason: 'not-payer' } } })
    expect(await ask({ from: 'other/canvas/ops' })).toMatchObject({ status: 403, body: { ok: false, code: 'cli-receipt-scope' } })
    expect(await ask({ contextId: 'ctx-other' })).toMatchObject({ status: 403, body: { ok: false, code: 'cli-receipt-scope' } })
    const spoof = await call({ handle: HANDLE_A, from: SENDER, taskId: TASK, contextId: CTX, ts: now, sig: signRead(b.key, HANDLE_A, SENDER, TASK, CTX, now) })
    expect(spoof).toMatchObject({ status: 403, body: { ok: false, code: 'cli-receipt-read-signature' } })
    expect(typeof spoof.body.next).toBe('string')

    // Missing fields are a 400, never a lookup.
    expect(await call({ handle: HANDLE_A, from: SENDER, taskId: TASK, ts: now, sig: 'x' })).toMatchObject({ status: 400, body: { ok: false, code: 'cli-receipt-read-input' } })
  })

  it('the route sits behind the host control gate, like cli-deposit', async () => {
    const now = Date.now()
    const { store, a } = storeWith(now)
    mailReceipt(store, HANDLE_A, SENDER, CTX, 'all done')
    const gated = mountAdmin(store, () => (_req, res) => {
      const r = res as { writeHead: (s: number) => void; end: (text: string) => void }
      r.writeHead(401)
      r.end(JSON.stringify({ ok: false, error: 'control key required' }))
    })
    expect(await gated({ handle: HANDLE_A, from: SENDER, taskId: TASK, contextId: CTX, ts: now, sig: signRead(a.key, HANDLE_A, SENDER, TASK, CTX, now) })).toEqual({ status: 401, body: { ok: false, error: 'control key required' } })
  })

  it('the newest of two results wins, a question alone answers, and only an accepted row refuses', async () => {
    const now = Date.now()
    const { store, a } = storeWith(now)
    const call = mountAdmin(store)
    const ask = (from = SENDER, contextId = CTX) => call({ handle: HANDLE_A, from, taskId: TASK, contextId, ts: now, sig: signRead(a.key, HANDLE_A, from, TASK, contextId, now) })
    // An open question with no result yet is what there is to read.
    mailReceipt(store, HANDLE_A, SENDER, CTX, 'which one?', { transport: `attention-${TASK}-q1`, disposition: 'attention', settlement: 'held' })
    expect(await ask()).toMatchObject({ status: 200, body: { ok: true, receipt: { text: 'which one?' } } })
    mailReceipt(store, HANDLE_A, SENDER, CTX, 'first result', { transport: `receipt-${TASK}` })
    mailReceipt(store, HANDLE_A, SENDER, CTX, 'second result', { transport: `receipt2-${TASK}` })
    expect(await ask()).toMatchObject({ status: 200, body: { ok: true, receipt: { text: 'second result' } } })
    // A held acknowledgement is a verdict the ledger gave: a read naming another conversation is refused on it alone.
    const { store: held, a: heldA } = storeWith(now)
    mailReceipt(held, HANDLE_A, SENDER, CTX, 'taken up', { transport: `ack-${TASK}`, disposition: 'acknowledged', settlement: 'held' })
    const heldCall = mountAdmin(held)
    expect(await heldCall({ handle: HANDLE_A, from: SENDER, taskId: TASK, contextId: 'ctx-other', ts: now, sig: signRead(heldA.key, HANDLE_A, SENDER, TASK, 'ctx-other', now) })).toMatchObject({ status: 403, body: { code: 'cli-receipt-scope' } })
  })

  it('a final attention is a result, and of two interim rows the newest answers', async () => {
    const now = Date.now()
    const ask = (store: CliDepositStore, key: Parameters<typeof signRead>[0]) => mountAdmin(store)({ handle: HANDLE_A, from: SENDER, taskId: TASK, contextId: CTX, ts: now, sig: signRead(key, HANDLE_A, SENDER, TASK, CTX, now) })
    // `a2a receipt T --attention` without a question id rides receipt-T and settles: a later progress step is interim.
    const { store: fin, a: finA } = storeWith(now)
    mailReceipt(fin, HANDLE_A, SENDER, CTX, 'needs a human', { transport: `receipt-${TASK}`, disposition: 'attention' })
    mailReceipt(fin, HANDLE_A, SENDER, CTX, 'step 2', { transport: `progress-${TASK}-2`, disposition: 'progress', settlement: 'none', reason: 'already-settled' })
    expect(await ask(fin, finA.key)).toMatchObject({ status: 200, body: { ok: true, receipt: { text: 'needs a human' } } })
    // No result yet: an acknowledgement, then a progress step — the newer one answers.
    const { store: mid, a: midA } = storeWith(now)
    mailReceipt(mid, HANDLE_A, SENDER, CTX, 'taken up', { transport: `ack-${TASK}`, disposition: 'acknowledged', settlement: 'held' })
    mailReceipt(mid, HANDLE_A, SENDER, CTX, 'step 1', { transport: `progress-${TASK}-1`, disposition: 'progress', settlement: 'held' })
    expect(await ask(mid, midA.key)).toMatchObject({ status: 200, body: { ok: true, receipt: { text: 'step 1' } } })
  })

  it('on a host with settlementAuth off no verdict refuses the read', async () => {
    const now = Date.now()
    const { store, a } = storeWith(now)
    // off judges nothing: a stranger's line is stored settled, and it must not turn a correct read into a refusal.
    mailReceipt(store, HANDLE_A, 'stranger/canvas/ops', CTX, 'forged done', { settlement: 'settled' })
    const ask = (call: ReturnType<typeof mountAdmin>) => call({ handle: HANDLE_A, from: SENDER, taskId: TASK, contextId: CTX, ts: now, sig: signRead(a.key, HANDLE_A, SENDER, TASK, CTX, now) })
    expect(await ask(mountAdmin(store, undefined, { team: 'zone', settlementAuth: 'off' }))).toEqual({ status: 200, body: { ok: true, receipt: null } })
    expect(await ask(mountAdmin(store, undefined, { team: 'zone', settlementAuth: 'observe' }))).toMatchObject({ status: 403, body: { code: 'cli-receipt-scope' } })
    expect(await ask(mountAdmin(store, undefined, { team: 'zone', settlementAuth: 'enforce' }))).toMatchObject({ status: 403, body: { code: 'cli-receipt-scope' } })
  })

  it('cli/a2a.mjs signs the same bytes the host verifies', () => {
    expect(readFileSync(join(process.cwd(), 'cli/a2a.mjs'), 'utf8')).toContain("['a2a-receipt-read-v1', id.handle, from, taskId, contextId, ts]")
  })

  it('a2a receipt-read sends one signed read and prints the answer', async () => {
    const seen: Array<{ url: string; body: Record<string, unknown> }> = []
    let reply: Record<string, unknown> = { ok: true, receipt: null }
    let status = 200
    const server = createServer((req, res) => {
      let text = ''
      req.on('data', c => { text += String(c) })
      req.on('end', () => {
        seen.push({ url: req.url ?? '', body: JSON.parse(text) as Record<string, unknown> })
        const body = JSON.stringify(reply)
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) })
        res.end(body)
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const hostUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
    const cliHome = mkdtempSync(join(tmpdir(), 'cli-rr-cli-'))
    const { privateKey } = generateKeyPairSync('ed25519')
    writeFileSync(join(cliHome, 'cli.json'), JSON.stringify({ name: 'rr-cli-a', uuid: '0123456789abcdef', handle: HANDLE_A, home: hostUrl, privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }) }), { mode: 0o600 })
    const run = (args: string[]) => new Promise<{ code: number; stdout: string; stderr: string }>(resolve => {
      const child = spawn(process.execPath, [join(process.cwd(), 'cli/a2a.mjs'), ...args], { env: { PATH: process.env.PATH ?? '', HOME: cliHome, A2A_CLI_HOME: cliHome, A2A_HOME: hostUrl } })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', c => { stdout += String(c) })
      child.stderr.on('data', c => { stderr += String(c) })
      child.on('close', code => resolve({ code: code ?? -1, stdout, stderr }))
    })
    try {
      const json = await run(['receipt-read', TASK, CTX, SENDER, '--json'])
      expect(json.code).toBe(0)
      expect(JSON.parse(json.stdout)).toEqual({ ok: true, receipt: null })
      expect(seen).toHaveLength(1)
      expect(seen[0]!.url).toBe('/__dsh_a2a/cli-receipt-read')
      const b = seen[0]!.body as { handle: string; from: string; taskId: string; contextId: string; ts: number; sig: string }
      expect({ handle: b.handle, from: b.from, taskId: b.taskId, contextId: b.contextId }).toEqual({ handle: HANDLE_A, from: SENDER, taskId: TASK, contextId: CTX })
      expect(verify(null, Buffer.from(receiptReadPayload(b.handle, b.from, b.taskId, b.contextId, b.ts)), createPublicKey(privateKey), Buffer.from(b.sig, 'base64'))).toBe(true)

      const none = await run(['receipt-read', TASK, CTX, SENDER])
      expect(none.code).toBe(0)
      expect(none.stdout).toContain(`no receipt yet for ${TASK}`)
      expect(none.stdout).toContain(`a2a inbox --task ${TASK} --json`)

      reply = { ok: true, receipt: { at: Date.now(), from: SENDER, text: 'all done', seq: 3, task_id: `receipt-${TASK}`, receipt_for: TASK, context_id: CTX } }
      const hit = await run(['receipt-read', TASK, CTX, SENDER])
      expect(hit.code).toBe(0)
      expect(hit.stdout).toContain(`${SENDER}: all done`)

      status = 403
      reply = { ok: false, code: 'cli-receipt-scope', error: 'the receipt the ledger accepted for this task names another sender or conversation', next: 'read the row first' }
      const refused = await run(['receipt-read', TASK, CTX, SENDER])
      expect(refused.code).toBe(1)
      expect(refused.stderr).toContain('names another sender or conversation')
      expect(refused.stderr).toContain('next: read the row first')
      const refusedJson = await run(['receipt-read', TASK, CTX, SENDER, '--json'])
      expect(refusedJson.code).toBe(1)
      expect(JSON.parse(refusedJson.stdout)).toMatchObject({ ok: false, code: 'cli-receipt-scope' })
      // A bare 401 from a keyed host (no next) gets the key hint instead.
      status = 401
      reply = { ok: false, error: 'unauthorized' }
      const bare = await run(['receipt-read', TASK, CTX, SENDER])
      expect(bare.code).toBe(1)
      expect(bare.stderr).toContain('answered 401')
      expect(bare.stderr).not.toContain('[receipt-read] unauthorized')
      // Read-only on this side too: the inbox cursor is never written.
      expect(existsSync(join(cliHome, 'inbox.cursor'))).toBe(false)

      const bad = await run(['receipt-read', TASK, CTX])
      expect(bad.code).toBe(2)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})
