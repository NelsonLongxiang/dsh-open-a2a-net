// @vitest-environment node
/** #1477 3b-3b-ii-c: A sends a direct request for B through the relay its owner's sender grant names, signed for B. */
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { A2aClient, RELAY_SEND_BUDGET_MS, type A2aFetch, type RelayRoute } from '../../src/a2a-client.ts'
import { encodePublicKey } from '../../src/card.ts'
import { pairingIn } from '../../src/faces/relay-grant.ts'
import { RELAY_FORWARD_TIMEOUT_MS } from '../../src/faces/relay-forward.ts'
import { PairedPeers } from '../../src/paired-peers.ts'
import { RelayGrants } from '../../src/relay-grants.ts'
import { relayRouteFor } from '../../src/relay-send.ts'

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
  return { paired, grants, grantsPath, period, keys, route: (url: string, now = AT) => relayRouteFor(url, { grants, paired }, now) }
}

describe('relayRouteFor: which relay carries a direct request for B', () => {
  it('names the relay, the grant and B pairing under a sender grant in force, and nothing for a host without one', () => {
    const a = hostA()
    expect(a.route(B_URL)).toEqual({ baseUrl: R_URL, grantId: GRANT, targetPairId: B_PAIR, peerKey: a.keys.beta })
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

  it('sends straight when the grant book cannot be read', () => {
    const a = hostA()
    writeFileSync(a.grantsPath, '{ not json')
    expect(a.route(B_URL)).toBeUndefined()
  })
})

describe('A2aClient.routeDirect through a relay', () => {
  const ROUTE: RelayRoute = { baseUrl: R_URL, grantId: GRANT, targetPairId: B_PAIR, peerKey: 'pinned-key-of-b' }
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
