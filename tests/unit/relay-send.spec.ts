// @vitest-environment node
/** #1477 3b-3b-ii-c: A sends a direct request for B through the relay its owner's sender grant names, signed for B. */
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { A2aClient, RELAY_SEND_BUDGET_MS, type A2aFetch, type RelayResultRoute, type RelayRoute } from '../../src/a2a-client.ts'
import { encodePublicKey } from '../../src/card.ts'
import { pairingIn } from '../../src/faces/relay-grant.ts'
import { RELAY_FORWARD_TIMEOUT_MS } from '../../src/faces/relay-forward.ts'
import { PairedPeers } from '../../src/paired-peers.ts'
import { RelayGrants } from '../../src/relay-grants.ts'
import { formatReceipt } from '../../src/receipt.ts'
import { relayedCheckOutcome, relayedResultOf, relayPairedHosts, relayResultAttempt, relayResultRouteFor, relayRouteFor } from '../../src/relay-send.ts'

const AT = Date.parse('2026-12-21T00:00:00.000Z')
const HOUR = 3_600_000
const R_URL = 'https://host-r.example.invalid'
const B_URL = 'https://host-b.example.invalid'
const C_URL = 'https://host-c.example.invalid'
const R_PAIR = 'pair_00000000000000a2'
const B_PAIR = 'pair_00000000000000b2'
const C_PAIR = 'pair_00000000000000c3'
const GRANT = 'grant_00000000000000a2'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

/** Host A: paired with R, B and C; its owner confirmed a sender grant to B through R. */
function hostA() {
  const dir = mkdtempSync(join(tmpdir(), 'relay-send-'))
  dirs.push(dir)
  const grantsPath = join(dir, 'a2a', 'relay-grants.json')
  const paired = new PairedPeers(join(dir, 'a2a', 'paired-peers.json'), () => AT)
  const review = { by: 'browser-owner' as const, at: new Date(AT - HOUR).toISOString(), basis: 'pairing-confirmation' as const }
  const keys: Record<string, string> = {}
  for (const [id, team, url] of [[R_PAIR, 'relay', R_URL], [B_PAIR, 'beta', B_URL], [C_PAIR, 'gamma', C_URL]] as const) {
    const publicKey = encodePublicKey(generateKeyPairSync('ed25519').publicKey)
    keys[team] = publicKey
    expect(paired.add({ id, name: team, baseUrl: url, team, publicKey, audiences: [url], verifiedCallerUrls: [url], review }).ok).toBe(true)
  }
  const grants = new RelayGrants(grantsPath, pairingIn(paired), () => AT)
  const period = { notBefore: new Date(AT - HOUR).toISOString(), expiresAt: new Date(AT + HOUR).toISOString() }
  expect(grants.confirm({ relayPairId: R_PAIR, targetPairId: B_PAIR, scope: ['direct'], ...period, id: GRANT, role: 'sender', generation: 1 }).ok).toBe(true)
  return { paired, grants, grantsPath, period, keys, route: (url: string, now = AT, scope?: 'direct' | 'check') => relayRouteFor(url, { grants, paired }, now, scope) }
}

describe('relayRouteFor: which relay carries a direct request for B', () => {
  it('names the relay, the grant and B pairing under a sender grant in force, and nothing for a host without one', () => {
    const a = hostA()
    expect(a.route(B_URL)).toEqual({ baseUrl: R_URL, relayPairId: R_PAIR, grantId: GRANT, targetPairId: B_PAIR, peerKey: a.keys.beta })
    expect(a.route(C_URL)).toBeUndefined()
    expect(a.route('https://unpaired.example.invalid')).toBeUndefined()
  })

  it('sends straight outside the period, once the grant is revoked, or once a pairing it pins is revoked', () => {
    const early = hostA()
    expect(early.route(B_URL, AT - 2 * HOUR)).toBeUndefined()
    expect(early.route(B_URL, AT + 2 * HOUR)).toBeUndefined()
    const revoked = hostA()
    expect(revoked.grants.revoke(GRANT).ok).toBe(true)
    expect(revoked.route(B_URL)).toBeUndefined()
    const relayGone = hostA()
    expect(relayGone.paired.revoke(R_PAIR).ok).toBe(true)
    expect(relayGone.route(B_URL)).toBeUndefined()
    const targetGone = hostA()
    expect(targetGone.paired.revoke(B_PAIR).ok).toBe(true)
    expect(targetGone.route(B_URL)).toBeUndefined()
  })

  it('takes only a sender row: a grant this host relays under, for B, is no route', () => {
    const a = hostA()
    expect(a.grants.approve({ sourcePairId: C_PAIR, targetPairId: B_PAIR, scope: ['direct'], ...a.period }).ok).toBe(true)
    expect(a.grants.revoke(GRANT).ok).toBe(true)
    expect(a.route(B_URL)).toBeUndefined()
  })

  it('takes only a grant open to the face asked for: `pair` and `check` alone is no route for a direct request, `direct` alone none for a check (#1477 3b-5 slices 1, 5b)', () => {
    expect(hostA().route(B_URL, AT, 'check')).toBeUndefined()
    const a = hostA()
    expect(a.grants.revoke(GRANT).ok).toBe(true)
    expect(a.grants.confirm({ relayPairId: R_PAIR, targetPairId: B_PAIR, scope: ['pair', 'check'], ...a.period, id: 'grant_00000000000000a3', role: 'sender', generation: 1 }).ok).toBe(true)
    expect(a.route(B_URL)).toBeUndefined()
    expect(a.route(B_URL, AT, 'check')).toEqual({ baseUrl: R_URL, relayPairId: R_PAIR, grantId: 'grant_00000000000000a3', targetPairId: B_PAIR, peerKey: a.keys.beta })
  })

  it('sends straight when the grant book cannot be read', () => {
    const a = hostA()
    writeFileSync(a.grantsPath, '{ not json')
    expect(a.route(B_URL)).toBeUndefined()
  })
})

describe('relayPairedHosts: the paired hosts this host reaches through a relay (#1477 3b-5 slice 6)', () => {
  it('names the one with a route, and at an address only the host whose key was pinned there', () => {
    const a = hostA()
    const names = (at?: { url: string; key: string | undefined }) => relayPairedHosts(a, AT, at).map(row => row.name)
    expect(names()).toEqual(['beta'])
    expect(names({ url: `${B_URL}/`, key: a.keys.beta })).toEqual(['beta'])
    for (const at of [{ url: C_URL, key: a.keys.beta }, { url: B_URL, key: a.keys.gamma }, { url: B_URL, key: undefined }]) expect(names(at)).toEqual([])
  })
})

describe('relayedCheckOutcome: a link check through a relay answered neither 200 nor 429 (#1477 3b-5 slice 5b)', () => {
  it('reads the relay\'s 409 as a peer it could not confirm takes a check, its 502 as a peer it could not reach, and any other answer as a refusal by the relay or the peer', () => {
    expect(relayedCheckOutcome(409)).toMatchObject({ status: 'unsupported', httpStatus: 409, reason: 'relay-capability-missing' })
    // The relay answers 409 for a card it could not read too, so the note names both (#1618 review).
    expect(relayedCheckOutcome(409).note).toEqual(expect.stringContaining('does not declare relayCheck'))
    expect(relayedCheckOutcome(409).note).toEqual(expect.stringContaining('could not read the card'))
    expect(relayedCheckOutcome(502)).toMatchObject({ status: 'unreachable', httpStatus: 502 })
    for (const status of [404, 413, 503]) {
      expect(relayedCheckOutcome(status)).toMatchObject({ status: 'refused', httpStatus: status })
      expect(String(relayedCheckOutcome(status).note)).toContain('the relay\'s or the peer\'s')
    }
  })
})

describe('A2aClient.routeDirect through a relay', () => {
  const ROUTE: RelayRoute = { baseUrl: R_URL, relayPairId: R_PAIR, grantId: GRANT, targetPairId: B_PAIR, peerKey: 'pinned-key-of-b' }
  function client(relayFor: (url: string) => RelayRoute | undefined) {
    const sent: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = []
    const signedFor: string[] = []
    const budgets: number[] = []
    const fetch: A2aFetch = async (url, init) => {
      sent.push({ url, headers: init.headers, body: JSON.parse(init.body ?? '{}') as Record<string, unknown> })
      return { ok: true, status: 200, text: async () => JSON.stringify({ routed: true, delivered: true, task_id: 'task-1', context_id: 'ctx-1', task_status: 'TASK_STATE_DELIVERED' }) }
    }
    const c = new A2aClient({
      apiKey: '', sessionId: 'alpha-session', cardCaller: 'alpha', fetch,
      apiKeyFor: url => url.startsWith(R_URL) ? 'key-for-r' : 'key-for-b',
      originClaim: target => { signedFor.push(target.url); return { 'X-A2A-Caller': 'alpha' } },
      relayFor,
      schedule: (_callback, delayMs) => { budgets.push(delayMs); return () => undefined },
    })
    return { c, sent, signedFor, budgets }
  }

  it('goes to the relay entry, signed for B, keyed for the relay, asynchronous and unguarded, and says so on the result', async () => {
    const { c, sent, signedFor, budgets } = client(url => url === B_URL ? ROUTE : undefined)
    const result = await c.routeDirect(B_URL, 'beta/01234567', 'work', undefined, undefined, undefined, false, 'task-1', undefined, 'guard-1')
    expect(sent.map(s => s.url)).toEqual([`${R_URL}/a2a/relay/${GRANT}/direct`])
    expect(signedFor).toEqual([`${B_URL}/a2a/direct`])
    expect(sent[0]!.headers['X-API-Key']).toBe('key-for-r')
    expect(sent[0]!.headers['X-A2A-Guard']).toBeUndefined()
    expect(sent[0]!.body).toMatchObject({ wait: false, task_id: 'task-1' })
    expect(budgets).toEqual([RELAY_SEND_BUDGET_MS])
    expect(RELAY_SEND_BUDGET_MS).toBeGreaterThan(RELAY_FORWARD_TIMEOUT_MS)
    expect(result).toMatchObject({ ok: true, task_id: 'task-1', relay: { grantId: GRANT, targetPairId: B_PAIR, peerKey: 'pinned-key-of-b' } })
  })

  it('without a relay for the address, goes straight as before', async () => {
    const { c, sent, signedFor } = client(() => undefined)
    const result = await c.routeDirect(B_URL, 'beta/01234567', 'work', undefined, undefined, undefined, false, 'task-1', undefined, 'guard-1')
    expect(sent.map(s => s.url)).toEqual([`${B_URL}/a2a/direct`])
    expect(signedFor).toEqual([`${B_URL}/a2a/direct`])
    expect(sent[0]!.headers['X-API-Key']).toBe('key-for-b')
    expect(sent[0]!.headers['X-A2A-Guard']).toBe('guard-1')
    expect(sent[0]!.body).toMatchObject({ wait: true })
    expect(result).not.toHaveProperty('relay')
  })
})

const A_PAIR = 'pair_00000000000000a1'

/** Host B: paired with R and A; its owner confirmed the receiver side of the grant A's tasks come through. */
function hostB() {
  const dir = mkdtempSync(join(tmpdir(), 'relay-back-'))
  dirs.push(dir)
  const grantsPath = join(dir, 'a2a', 'relay-grants.json')
  const paired = new PairedPeers(join(dir, 'a2a', 'paired-peers.json'), () => AT)
  const review = { by: 'browser-owner' as const, at: new Date(AT - HOUR).toISOString(), basis: 'pairing-confirmation' as const }
  for (const [id, team, url] of [[R_PAIR, 'relay', R_URL], [A_PAIR, 'alpha', 'https://host-a.example.invalid']] as const) {
    expect(paired.add({ id, name: team, baseUrl: url, team, publicKey: encodePublicKey(generateKeyPairSync('ed25519').publicKey), audiences: [url], verifiedCallerUrls: [url], review }).ok).toBe(true)
  }
  const grants = new RelayGrants(grantsPath, pairingIn(paired), () => AT)
  const period = { notBefore: new Date(AT - HOUR).toISOString(), expiresAt: new Date(AT + HOUR).toISOString() }
  expect(grants.confirm({ relayPairId: R_PAIR, sourcePairId: A_PAIR, scope: ['direct'], ...period, id: GRANT, role: 'receiver', generation: 1 }).ok).toBe(true)
  return { paired, grants, grantsPath, period, route: (id = GRANT, now = AT) => relayResultRouteFor(id, { grants, paired }, now) }
}

describe('#1477 3b-3b-ii-d relayResultRouteFor: which relay a final result goes back through', () => {
  it('names the relay and the grant under the receiver grant the task came under, in force', () => {
    expect(hostB().route()).toEqual({ baseUrl: R_URL, grantId: GRANT })
    expect(hostB().route('grant_00000000000000ff')).toBeUndefined()
  })

  it('names none under a receiver grant that does not name `direct` (#1477 3b-5 slice 1)', () => {
    const b = hostB()
    const other = 'grant_00000000000000a3'
    expect(b.grants.confirm({ relayPairId: R_PAIR, sourcePairId: A_PAIR, scope: ['pair', 'check'], ...b.period, id: other, role: 'receiver', generation: 1 }).ok).toBe(true)
    expect(b.route(other)).toBeUndefined()
  })

  it('names none outside the period, once the grant is revoked, or once a pairing it pins is revoked', () => {
    const b = hostB()
    expect(b.route(GRANT, AT - 2 * HOUR)).toBeUndefined()
    expect(b.route(GRANT, AT + 2 * HOUR)).toBeUndefined()
    const revoked = hostB()
    expect(revoked.grants.revoke(GRANT).ok).toBe(true)
    expect(revoked.route()).toBeUndefined()
    const relayGone = hostB()
    expect(relayGone.paired.revoke(R_PAIR).ok).toBe(true)
    expect(relayGone.route()).toBeUndefined()
    const senderGone = hostB()
    expect(senderGone.paired.revoke(A_PAIR).ok).toBe(true)
    expect(senderGone.route()).toBeUndefined()
  })

  it('takes only the receiver row: a sender or relay row under the same id is no way back, nor an unreadable book', () => {
    const a = hostA()
    expect(relayResultRouteFor(GRANT, { grants: a.grants, paired: a.paired }, AT)).toBeUndefined()
    const b = hostB()
    writeFileSync(b.grantsPath, '{ not json')
    expect(b.route()).toBeUndefined()
  })
})

describe('#1477 3b-3b-ii-d relayResultAttempt: what the outbox makes of the relay\'s answer', () => {
  it('settles on 200, sends again on 429, 5xx and no answer, and stops on the rest', () => {
    expect(relayResultAttempt({ status: 200 }, false)).toEqual({ confirmed: true })
    expect(relayResultAttempt({ status: 429 }, false)).toEqual({ confirmed: false, code: 'RECEIPT_RELAY_BUSY', retry: true })
    for (const answer of ['unreachable', { status: 500 }, { status: 502 }, { status: 504 }] as const) {
      expect(relayResultAttempt(answer, false)).toEqual({ confirmed: false, code: 'RECEIPT_RELAY_UNREACHABLE', retry: true, unknown: true })
    }
    expect(relayResultAttempt({ status: 409 }, false)).toEqual({ confirmed: false, code: 'RECEIPT_RELAY_CONFLICT', retry: false })
    expect(relayResultAttempt({ status: 409 }, true)).toEqual({ confirmed: false, code: 'RECEIPT_RELAY_CONFLICT', retry: false })
    for (const status of [201, 302, 400, 401, 404, 413]) {
      expect(relayResultAttempt({ status }, false)).toEqual({ confirmed: false, code: 'RECEIPT_RELAY_REFUSED', retry: false })
    }
  })

  it('records a 404 after an unknown attempt as unknown: A answers so for a result it settled and no longer remembers', () => {
    expect(relayResultAttempt({ status: 404 }, true)).toEqual({ confirmed: false, code: 'RECEIPT_ACCEPTANCE_UNKNOWN', retry: false, unknown: true })
    // A busy relay or no answer after an unknown attempt keeps it unknown, so the 404 that may follow still reads unknown.
    expect(relayResultAttempt({ status: 429 }, true)).toEqual({ confirmed: false, code: 'RECEIPT_RELAY_BUSY', retry: true, unknown: true })
    for (const answer of ['unreachable', { status: 502 }] as const) {
      expect(relayResultAttempt(answer, true)).toEqual({ confirmed: false, code: 'RECEIPT_RELAY_UNREACHABLE', retry: true, unknown: true })
    }
    expect(relayResultAttempt({ status: 400 }, true)).toEqual({ confirmed: false, code: 'RECEIPT_RELAY_REFUSED', retry: false })
  })
})

describe('#1477 3b-3b-ii-d A2aClient.relayResult: the final result to the relay\'s result entry', () => {
  const HEADERS = { 'x-a2a-result-ts': '1', 'x-a2a-result-aud': 'https://host-a.example.invalid', 'x-a2a-result-sig': 'sig' }
  function client(answer: () => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>) {
    const sent: Array<{ url: string; headers: Record<string, string>; body: string | undefined }> = []
    const signedFor: string[] = []
    const budgets: number[] = []
    const fetch: A2aFetch = async (url, init) => { sent.push({ url, headers: init.headers, body: init.body }); return await answer() }
    const c = new A2aClient({
      apiKey: '', sessionId: 'beta-session', cardCaller: 'beta', fetch,
      apiKeyFor: url => url.startsWith(R_URL) ? 'key-for-r' : 'key-for-a',
      originClaim: target => { signedFor.push(target.url); return { 'X-A2A-Caller': 'beta' } },
      schedule: (_callback, delayMs) => { budgets.push(delayMs); return () => undefined },
    })
    return { c, sent, signedFor, budgets }
  }

  it('posts the text as it is with the three result headers and the relay\'s key, under no claim of its own', async () => {
    const { c, sent, signedFor, budgets } = client(async () => ({ ok: false, status: 409, text: async () => '{"ok":false}' }))
    const route: RelayResultRoute = { baseUrl: `${R_URL}/`, grantId: GRANT }
    expect(await c.relayResult(route, 'the receipt text\n', HEADERS)).toEqual({ status: 409 })
    expect(sent).toEqual([{ url: `${R_URL}/a2a/relay/${GRANT}/result`, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...HEADERS, 'X-API-Key': 'key-for-r' }, body: 'the receipt text\n' }])
    expect(signedFor).toEqual([])
    expect(budgets).toEqual([RELAY_SEND_BUDGET_MS])
  })

  it('reads no answer as unreachable', async () => {
    const { c } = client(async () => { throw new Error('isolated: outbound peer traffic is off on this host') })
    expect(await c.relayResult({ baseUrl: R_URL, grantId: GRANT }, 'text', HEADERS)).toBe('unreachable')
  })
})

describe('#1477 3b-3b-ii-d relayedResultOf: which receipts go back through the relay', () => {
  const claim = { caller: 'alpha', origin: 'https://host-a.example.invalid' }
  const inbound = { direction: 'inbound' as const, relayGrantId: GRANT, auth: { claim, proof: 'origin-claim' } as never }
  const final = formatReceipt('t-1', 'done', { outcome: 'completed', disposition: 'result' })
  const peer = { kind: 'peer' as const }

  it('a final result for a task taken through the relay goes back that way, signed for A\'s origin', () => {
    const b = hostB()
    const books = { grants: b.grants, paired: b.paired }
    expect(relayedResultOf(inbound, peer, final, books, AT)).toEqual({ route: { baseUrl: R_URL, grantId: GRANT }, audience: claim.origin })
    expect(relayedResultOf(inbound, peer, formatReceipt('t-1', 'done'), books, AT)).toEqual({ route: { baseUrl: R_URL, grantId: GRANT }, audience: claim.origin })
    expect(relayedResultOf({ ...inbound, auth: { claim: { ...claim, origin: 'https://host-a.example.invalid:8443' }, proof: 'origin-claim' } as never }, peer, final, books, AT)?.audience).toBe('https://host-a.example.invalid:8443')
    expect(relayedResultOf(inbound, peer, final, books, AT + 2 * HOUR)).toEqual({ route: undefined, audience: claim.origin })
  })

  it('any other receipt keeps its lane: one that settles nothing, or one for a task that did not come through a relay', () => {
    const b = hostB()
    const books = { grants: b.grants, paired: b.paired }
    for (const disposition of ['acknowledged', 'progress'] as const) {
      expect(relayedResultOf(inbound, peer, formatReceipt('t-1', 'working', { outcome: 'completed', disposition }), books, AT)).toBeUndefined()
    }
    expect(relayedResultOf(inbound, peer, 'not a receipt', books, AT)).toBeUndefined()
    expect(relayedResultOf({ ...inbound, direction: 'outbound' }, peer, final, books, AT)).toBeUndefined()
    expect(relayedResultOf({ direction: 'inbound', auth: { claim } as never }, peer, final, books, AT)).toBeUndefined()
    expect(relayedResultOf({ direction: 'inbound', relayGrantId: GRANT }, peer, final, books, AT)).toBeUndefined()
    // A caller this host did not prove: the task has no lane back, and its result keeps the lane path.
    for (const proof of ['claim-mismatch', 'unbound'] as const) {
      expect(relayedResultOf({ ...inbound, auth: { claim, proof } as never }, peer, final, books, AT)).toBeUndefined()
    }
    expect(relayedResultOf(undefined, peer, final, books, AT)).toBeUndefined()
    // A callback to an identity deposited here is not A's: it goes to that mailbox, which checks the deposited key (#1597).
    for (const kind of ['local-cli', 'local-session', 'unresolved'] as const) expect(relayedResultOf(inbound, { kind }, final, books, AT), kind).toBeUndefined()
  })
})
