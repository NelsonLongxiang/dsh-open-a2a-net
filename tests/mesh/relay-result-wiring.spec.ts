// @vitest-environment node
/**
 * #1477 3b-3a (#1583 review B1): B's signed result through A's real wiring settles the row its receipt names and no other,
 * under every settlement mode; a body that starts with a BOM is no receipt, even signed by B, and settles nothing; and a
 * query for the key that result is kept under answers as for an unknown task (#1585 review).
 */
import { generateKeyPairSync, sign as edSign, type KeyObject } from 'node:crypto'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { encodePublicKey } from '../../src/card.ts'
import { pairingIn } from '../../src/faces/relay-grant.ts'
import { relayResultKey } from '../../src/faces/relay-result.ts'
import { originBodySha256 } from '../../src/origin-claim.ts'
import { PairedPeers } from '../../src/paired-peers.ts'
import { RelayGrants } from '../../src/relay-grants.ts'
import { RELAY_RESULT_AUD_HEADER, RELAY_RESULT_PATH, RELAY_RESULT_SIG_HEADER, RELAY_RESULT_TS_HEADER, relayResultCanonical } from '../../src/relay-result.ts'
import { TaskLedger } from '../../src/task-ledger.ts'
import { bootNode, tmpHome } from './harness.ts'

const AUD = 'https://host-a.example.invalid'
const GRANT = 'grant_00000000000000a1'
const pair = (n: number): string => 'pair_' + n.toString(16).padStart(16, '0')
const BOM = Buffer.from([0xef, 0xbb, 0xbf])
/** The receipt names t-relay-x; its prose mentions the two other tasks A owes. */
const TEXT = '[A2A receipt] task t-relay-x done\n{"outcome":"completed","disposition":"result"}\nSee also task t-to-b-direct and task t-to-c.\n'
const MODES = ['observe', 'enforce', 'off'] as const

/** A's home: paired with R (1) and B (2); a sender grant through R to B; t-relay-x sent under it, one task to B directly, one to C. */
function seed(): { home: string; bKey: KeyObject } {
  const home = tmpHome()
  const paired = new PairedPeers(join(home, 'a2a', 'paired-peers.json'))
  const keys: Record<number, { pub: string; priv: KeyObject }> = {}
  for (const n of [1, 2, 3]) {
    const k = generateKeyPairSync('ed25519')
    keys[n] = { pub: encodePublicKey(k.publicKey), priv: k.privateKey }
    const url = `https://host-${String(n)}.example.invalid`
    if (n < 3) expect(paired.add({ id: pair(n), name: `host-${String(n)}`, baseUrl: url, team: `zone-${String(n)}`, publicKey: keys[n]!.pub, audiences: [url] }).ok).toBe(true)
  }
  const now = Date.now()
  const grants = new RelayGrants(join(home, 'a2a', 'relay-grants.json'), pairingIn(paired))
  expect(grants.confirm({ id: GRANT, role: 'sender', generation: 1, relayPairId: pair(1), targetPairId: pair(2), scope: ['direct'], notBefore: new Date(now - 60_000).toISOString(), expiresAt: new Date(now + 86_400_000).toISOString() }).ok).toBe(true)
  const ledger = new TaskLedger(join(home, 'a2a', 'tasks.json'))
  const b = 'https://host-2.example.invalid'
  ledger.track('t-relay-x', 'beta/canvas/ops', b, undefined, undefined, undefined, { peerKey: keys[2]!.pub, peerHost: 'host-2', relayGrantId: GRANT, targetPairId: pair(2) })
  ledger.track('t-to-b-direct', 'beta/canvas/ops', b, undefined, undefined, undefined, { peerKey: keys[2]!.pub, peerHost: 'host-2' })
  ledger.track('t-to-c', 'gamma/canvas/ops', 'https://host-3.example.invalid', undefined, undefined, undefined, { peerKey: keys[3]!.pub, peerHost: 'host-3' })
  return { home, bKey: keys[2]!.priv }
}

/** B signs the bytes as they are, by hand: B's own signer refuses a body that is no receipt, and a BOM body is one. */
function signedBy(key: KeyObject, body: Buffer): Record<string, string> {
  const ts = Date.now()
  const canonical = relayResultCanonical({ audience: AUD, taskId: 't-relay-x', outcome: 'completed', disposition: 'result', bodySha256: originBodySha256(body), ts })
  return { [RELAY_RESULT_TS_HEADER]: String(ts), [RELAY_RESULT_AUD_HEADER]: AUD, [RELAY_RESULT_SIG_HEADER]: edSign(undefined, Buffer.from(canonical, 'utf8'), key).toString('base64') }
}

/** Boot A, post B's signed result, and read the answer and where each row ended. */
async function run(mode: (typeof MODES)[number], body: Buffer) {
  const { home, bKey } = seed()
  const node = await bootNode({ name: 'a', session: 'sess-a', team: 'a-zone', home, settlementAuth: mode, originClaimAudiences: [AUD] })
  try {
    const res = await globalThis.fetch(`${node.baseUrl}${RELAY_RESULT_PATH}`, { method: 'POST', body, headers: { 'content-type': 'text/plain; charset=utf-8', ...signedBy(bKey, body) } })
    const answer = `${String(res.status)} ${await res.text()}`
    const book = new TaskLedger(join(home, 'a2a', 'tasks.json'))
    const where = (id: string) => book.find(id)?.status ?? book.archive().find(r => r.taskId === id)?.endedBy ?? 'gone'
    return { answer, 't-relay-x': where('t-relay-x'), 't-to-b-direct': where('t-to-b-direct'), 't-to-c': where('t-to-c') }
  } finally { await node.dispose() }
}

describe('#1477 3b-3a: a relayed result through the real wiring', () => {
  it('settles the row its receipt names, as a receipt, and leaves the rows its prose mentions owed, in every mode', async () => {
    for (const mode of MODES) {
      expect(await run(mode, Buffer.from(TEXT, 'utf8')), mode).toEqual({
        answer: `200 ${JSON.stringify({ ok: true, taskId: 't-relay-x', outcome: 'completed' })}`, 't-relay-x': 'receipt', 't-to-b-direct': 'pending', 't-to-c': 'pending',
      })
    }
  }, 60_000)

  it('takes no body that starts with a BOM, even signed by B, and settles nothing (#1583 review B1)', async () => {
    for (const mode of MODES) {
      expect(await run(mode, Buffer.concat([BOM, Buffer.from(TEXT, 'utf8')])), mode).toEqual({
        answer: `400 ${JSON.stringify({ ok: false, code: 'input' })}`, 't-relay-x': 'pending', 't-to-b-direct': 'pending', 't-to-c': 'pending',
      })
    }
  }, 60_000)

  it('answers a query for the key a relayed result is kept under as for an unknown task, whatever the fingerprint (#1585 review)', async () => {
    const { home, bKey } = seed()
    const body = Buffer.from(TEXT, 'utf8')
    const node = await bootNode({ name: 'a', session: 'sess-a', team: 'a-zone', home, originClaimAudiences: [AUD] })
    try {
      expect((await globalThis.fetch(`${node.baseUrl}${RELAY_RESULT_PATH}`, { method: 'POST', body, headers: { 'content-type': 'text/plain; charset=utf-8', ...signedBy(bKey, body) } })).status).toBe(200)
      const key = relayResultKey('t-relay-x')
      const query = async (fingerprint: string): Promise<unknown> =>
        (await globalThis.fetch(`${node.baseUrl}/a2a/query`, { method: 'POST', body: JSON.stringify({ task_id: key, fingerprint }), headers: { 'content-type': 'application/json' } })).json()
      // The fingerprint the result was kept with, and any other: neither tells that key apart from a task this host never saw.
      for (const fingerprint of [originBodySha256(body), 'x']) expect(await query(fingerprint), fingerprint).toEqual({ found: false, reason: 'unknown-task', task_id: key })
    } finally { await node.dispose() }
  }, 60_000)
})
