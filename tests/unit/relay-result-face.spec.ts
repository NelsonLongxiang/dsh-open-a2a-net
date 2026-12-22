// @vitest-environment node
/** #1477 3b-3a: A's /a2a/relay-result takes B's signed result on its own records only, settles once, and keeps the first. */
import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { encodePublicKey } from '../../src/card.ts'
import { pairingIn } from '../../src/faces/relay-grant.ts'
import { RELAY_RESULT_RATE, registerRelayResultFace, relayResultKey, type RelayResultCounts, type RelayResultRow } from '../../src/faces/relay-result.ts'
import { IdempotencyStore } from '../../src/idempotency-store.ts'
import { PairedPeers } from '../../src/paired-peers.ts'
import { taskIdRefusal } from '../../src/receipt.ts'
import { RelayGrants } from '../../src/relay-grants.ts'
import { RELAY_RESULT_MAX_BYTES, RELAY_RESULT_PATH, RELAY_RESULT_SIG_HEADER, signRelayResult } from '../../src/relay-result.ts'

type Handler = (req: unknown, res: unknown) => void
const AT = Date.parse('2026-12-21T00:00:00.000Z')
const DAY = 86_400_000
const A = 'https://host-a.example.invalid'
const TASK = 't-relay-1'
const GRANT = 'grant_00000000000000a1'
const pair = (n: number) => 'pair_' + n.toString(16).padStart(16, '0')
const period = { notBefore: new Date(AT).toISOString(), expiresAt: new Date(AT + 30 * DAY).toISOString() }
const result = (taskId: string, line = 'The report is attached.') => `[A2A receipt] task ${taskId} done\n{"outcome":"completed","disposition":"result"}\n${line}\n`

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

/** Host A: paired with the relay (1), B (2) and C (3); a sender grant through 1 to 2; one task sent under it. */
function host(options: { settles?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-result-face-'))
  dirs.push(dir)
  const pairedPeersPath = join(dir, 'a2a', 'paired-peers.json')
  const relayGrantsPath = join(dir, 'a2a', 'relay-grants.json')
  const paired = new PairedPeers(pairedPeersPath, () => AT)
  const keys: Record<number, KeyObject> = {}
  const pins: Record<number, string> = {}
  for (const n of [1, 2, 3]) {
    const pairKeys = generateKeyPairSync('ed25519')
    keys[n] = pairKeys.privateKey
    pins[n] = encodePublicKey(pairKeys.publicKey)
    const url = `https://host-${String(n)}.example.invalid`
    paired.add({ id: pair(n), name: `host-${String(n)}`, baseUrl: url, team: `zone-${String(n)}`, publicKey: pins[n]!, audiences: [url] })
  }
  const grants = new RelayGrants(relayGrantsPath, pairingIn(paired), () => AT)
  const confirmed = grants.confirm({ id: GRANT, role: 'sender', generation: 1, relayPairId: pair(1), targetPairId: pair(2), scope: ['direct'], ...period })
  expect(confirmed.ok).toBe(true)
  const rows = new Map<string, RelayResultRow>([[TASK, { standing: 'owed', relayGrantId: GRANT, targetPairId: pair(2), peerKey: pins[2]! }]])
  const store = new IdempotencyStore(join(dir, 'a2a', 'idempotency.json'), { now: () => AT })
  const settled: Array<{ body: string; taskId: string }> = []
  const counts: RelayResultCounts = { settled: 0, replay: 0, conflict: 0, refused: 0, late: 0 }
  let settles = options.settles ?? true
  const routes: Record<string, Handler> = {}
  registerRelayResultFace({ register: (row: { path: string; handler: Handler }) => { routes[row.path] = row.handler; return () => {} } } as never, {
    ctx: { effect: (fn: () => unknown) => fn() } as never,
    relayGrantsPath, pairedPeersPath,
    audiences: () => [`${A}/a2a/card`],
    row: taskId => rows.get(taskId),
    idempotency: store,
    settle: (body, _publicKey, taskId) => {
      settled.push({ body, taskId })
      if (settles) rows.set(taskId, { ...rows.get(taskId)!, standing: 'archived' })
      return settles
    },
    counts,
    now: () => AT,
  })
  /** B (or another pairing) signs a result for A. */
  const signed = (body: string, options: { by?: number; audience?: string; ts?: number } = {}) => {
    const out = signRelayResult(Buffer.from(body, 'utf8'), options.audience ?? A, keys[options.by ?? 2]!, options.ts ?? AT)
    if (!out.ok) throw new Error(out.reason)
    return { body, headers: { ...out.headers } as Record<string, string> }
  }
  const post = async (request: { body: string; headers: Record<string, string> }, options: { method?: string; source?: string } = {}) => {
    const stream = Readable.from(request.body === '' ? [] : [Buffer.from(request.body, 'utf8')]) as Readable & Record<string, unknown>
    stream.method = options.method ?? 'POST'
    stream.url = RELAY_RESULT_PATH
    stream.headers = request.headers
    stream.socket = { remoteAddress: options.source ?? '10.0.0.2' }
    return await new Promise<{ status: number; text: string }>(resolve => {
      let status = 0
      routes[RELAY_RESULT_PATH]!(stream as unknown as IncomingMessage, {
        writeHead: (s: number) => { status = s },
        end: (text: string) => { resolve({ status, text }) },
      })
    })
  }
  return { post, signed, pins, rows, store, settled, counts, grants, paired, setSettles: (v: boolean) => { settles = v } }
}

const answer = (taskId: string) => JSON.stringify({ ok: true, taskId, outcome: 'completed' })
const opaque = JSON.stringify({ ok: false })

describe('#1477 3b-3a: A takes a relayed result on /a2a/relay-result', () => {
  it('settles the task once, and answers the same result again as it did the first time', async () => {
    const h = host()
    expect(await h.post(h.signed(result(TASK)))).toEqual({ status: 200, text: answer(TASK) })
    expect(h.settled).toEqual([{ body: result(TASK), taskId: TASK }])
    // The same result, signed again later (B retries): the same bytes back, and the row is not settled a second time.
    expect(await h.post(h.signed(result(TASK), { ts: AT + 1000 }))).toEqual({ status: 200, text: answer(TASK) })
    expect(h.settled).toHaveLength(1)
    expect(h.counts).toEqual({ settled: 1, replay: 1, conflict: 0, refused: 0, late: 0 })
  })

  it('keeps the first result: another one for the same task is a conflict, before and after it settles', async () => {
    const h = host()
    // A claim left by an earlier result that never finished (a stop mid-way): another result is refused, the row stays owed.
    expect(h.store.claim(relayResultKey(TASK), 'f'.repeat(64))).toBe('fresh')
    expect(await h.post(h.signed(result(TASK)))).toEqual({ status: 409, text: JSON.stringify({ ok: false, code: 'relay-result-conflict' }) })
    expect(h.settled).toEqual([])
    expect(h.rows.get(TASK)?.standing).toBe('owed')
    const other = host()
    expect((await other.post(other.signed(result(TASK)))).status).toBe(200)
    expect(await other.post(other.signed(result(TASK, 'A second, different report.')))).toEqual({ status: 409, text: JSON.stringify({ ok: false, code: 'relay-result-conflict' }) })
    expect(other.settled).toHaveLength(1)
    expect(other.counts.conflict).toBe(1)
  })

  it('keeps its key apart from the tasks /a2a/direct books: no task id is a result key, and one that reads like it takes nothing', async () => {
    // Every task /a2a/direct books has an id that passes taskIdRefusal; a result key never does. That /a2a/direct asks
    // taskIdRefusal before it books is the other half, pinned at intake in tests/wire/receipt-routing.spec.ts ('a task id
    // with ")", whitespace or control characters is refused at intake').
    expect(taskIdRefusal(TASK)).toBeUndefined()
    expect(taskIdRefusal(relayResultKey(TASK))).toBeDefined()
    // A task booked under an id that reads like a result key holds a claim in the same store: B's result still settles.
    const h = host()
    expect(taskIdRefusal(`relay-result:${TASK}`)).toBeUndefined()
    expect(h.store.claim(`relay-result:${TASK}`, 'f'.repeat(64))).toBe('fresh')
    expect(await h.post(h.signed(result(TASK)))).toEqual({ status: 200, text: answer(TASK) })
    expect(h.settled).toEqual([{ body: result(TASK), taskId: TASK }])
  })

  it('answers every refusal about its own records with the same opaque 404, and settles nothing', async () => {
    const cases: Array<[string, (h: ReturnType<typeof host>) => { body: string; headers: Record<string, string> }]> = [
      ['signed for another host', h => h.signed(result(TASK), { audience: 'https://host-x.example.invalid' })],
      ['a task A never sent', h => h.signed(result('t-relay-unknown'))],
      ['a task that went out without a relay', h => { h.rows.set('t-direct', { standing: 'owed' }); return h.signed(result('t-direct')) }],
      ['a revoked grant', h => { expect(h.grants.revoke(GRANT).ok).toBe(true); return h.signed(result(TASK)) }],
      ['B unpaired since the grant was confirmed', h => { expect(h.paired.unpair(pair(2)).ok).toBe(true); return h.signed(result(TASK)) }],
      ['a grant A holds as the relay, not as the sender', h => {
        const approved = h.grants.approve({ sourcePairId: pair(3), targetPairId: pair(2), scope: ['direct'], ...period })
        if (!approved.ok) throw new Error(approved.reason)
        h.rows.set(TASK, { standing: 'owed', relayGrantId: approved.grant.id, targetPairId: pair(2), peerKey: h.pins[2]! })
        return h.signed(result(TASK))
      }],
      ['a row that names the relay\'s pairing, signed by the relay', h => { h.rows.set(TASK, { standing: 'owed', relayGrantId: GRANT, targetPairId: pair(1), peerKey: h.pins[1]! }); return h.signed(result(TASK), { by: 1 }) }],
      ['signed by the relay, not by B', h => h.signed(result(TASK), { by: 1 })],
      ['a task settled by another path', h => { h.rows.set(TASK, { standing: 'archived', relayGrantId: GRANT, targetPairId: pair(2), peerKey: h.pins[2]! }); return h.signed(result(TASK)) }],
      ['a task that went out for a key B no longer has here', h => { h.rows.set(TASK, { standing: 'owed', relayGrantId: GRANT, targetPairId: pair(2), peerKey: h.pins[3]! }); return h.signed(result(TASK)) }],
      ['a row with no key', h => { h.rows.set(TASK, { standing: 'owed', relayGrantId: GRANT, targetPairId: pair(2) }); return h.signed(result(TASK)) }],
    ]
    for (const [why, make] of cases) {
      const h = host()
      expect(await h.post(make(h)), why).toEqual({ status: 404, text: opaque })
      expect(h.settled, why).toEqual([])
      expect(h.counts.refused, why).toBe(1)
    }
  })

  it('holds nothing for a result the settlement refused: another one may come', async () => {
    const h = host({ settles: false })
    expect(await h.post(h.signed(result(TASK)))).toEqual({ status: 404, text: opaque })
    expect(h.rows.get(TASK)?.standing).toBe('owed')
    h.setSettles(true)
    expect(await h.post(h.signed(result(TASK, 'A corrected report.')))).toEqual({ status: 200, text: answer(TASK) })
    expect(h.settled).toHaveLength(2)
    expect(h.counts).toEqual({ settled: 1, replay: 0, conflict: 0, refused: 1, late: 0 })
  })

  it('counts a result signed outside the clock window as late, and still takes it', async () => {
    const h = host()
    expect(await h.post(h.signed(result(TASK), { ts: AT - 6 * 60_000 }))).toEqual({ status: 200, text: answer(TASK) })
    expect(h.counts).toEqual({ settled: 1, replay: 0, conflict: 0, refused: 0, late: 1 })
  })

  it('reads nothing it cannot take: the method, the size, the rate, and a request that is not a result', async () => {
    const h = host()
    const good = h.signed(result(TASK))
    expect(await h.post(good, { method: 'GET' })).toEqual({ status: 404, text: opaque })
    expect(await h.post({ body: good.body, headers: { ...good.headers, 'content-length': String(RELAY_RESULT_MAX_BYTES + 1) } })).toEqual({ status: 413, text: JSON.stringify({ ok: false, code: 'too-large' }) })
    expect(await h.post({ body: result(TASK) + 'x'.repeat(RELAY_RESULT_MAX_BYTES), headers: good.headers })).toEqual({ status: 413, text: JSON.stringify({ ok: false, code: 'too-large' }) })
    const { [RELAY_RESULT_SIG_HEADER]: _signature, ...unsigned } = good.headers
    void _signature
    expect(await h.post({ body: good.body, headers: unsigned })).toEqual({ status: 400, text: JSON.stringify({ ok: false, code: 'input' }) })
    expect(await h.post({ body: 'hello', headers: good.headers })).toEqual({ status: 400, text: JSON.stringify({ ok: false, code: 'input' }) })
    const held = `[A2A receipt] task ${TASK} got it\n{"disposition":"acknowledged"}\n`
    expect(await h.post({ body: held, headers: good.headers })).toEqual({ status: 400, text: JSON.stringify({ ok: false, code: 'not-a-result' }) })
    // #1583 review B1: the body is read exactly, so one that starts with a BOM is no receipt.
    expect(await h.post({ body: '\uFEFF' + good.body, headers: good.headers })).toEqual({ status: 400, text: JSON.stringify({ ok: false, code: 'input' }) })
    expect(h.settled).toEqual([])
    // The rate, per address and before the body: the limit from one address is refused, another address is still read.
    const limited = host()
    const stranger = limited.signed(result('t-relay-unknown'))
    for (let i = 0; i < RELAY_RESULT_RATE.perSource; i += 1) expect((await limited.post(stranger, { source: '10.0.0.9' })).status).toBe(404)
    expect(await limited.post(stranger, { source: '10.0.0.9' })).toEqual({ status: 429, text: JSON.stringify({ ok: false, code: 'rate-limited' }) })
    expect((await limited.post(stranger, { source: '10.0.0.10' })).status).toBe(404)
  })
})
