// @vitest-environment node
/**
 * #1477 3b-3a (#1583 review B1): B's signed result through A's real wiring settles the row its receipt names and no other,
 * under every settlement mode; a body that starts with a BOM is no receipt, even signed by B, and settles nothing; and a
 * query for the key that result is kept under answers as for an unknown task (#1585 review). Whoever asked hears the result
 * where a receipt sent straight would arrive.
 */
import { generateKeyPairSync, sign as edSign, type KeyObject } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { encodePublicKey, signCard } from '../../src/card.ts'
import { CliDepositStore } from '../../src/cli-deposit.ts'
import { pairingIn } from '../../src/faces/relay-grant.ts'
import { relayResultKey } from '../../src/faces/relay-result.ts'
import { originBodySha256 } from '../../src/origin-claim.ts'
import { PairedPeers } from '../../src/paired-peers.ts'
import { receiptTransportId } from '../../src/receipt-outbox.ts'
import { RelayGrants } from '../../src/relay-grants.ts'
import { RELAY_RESULT_AUD_HEADER, RELAY_RESULT_PATH, RELAY_RESULT_SIG_HEADER, RELAY_RESULT_TS_HEADER, relayResultCanonical } from '../../src/relay-result.ts'
import { SidebarSends } from '../../src/sidebar-sends.ts'
import { TaskLedger } from '../../src/task-ledger.ts'
import type { Sender } from '../../src/task-ledger-rows.ts'
import { bootNode, reservePort, tmpHome } from './harness.ts'

const AUD = 'https://host-a.example.invalid'
const GRANT = 'grant_00000000000000a1'
const pair = (n: number): string => 'pair_' + n.toString(16).padStart(16, '0')
const BOM = Buffer.from([0xef, 0xbb, 0xbf])
/** The receipt names t-relay-x; its prose mentions the two other tasks A owes. */
const TEXT = '[A2A receipt] task t-relay-x done\n{"outcome":"completed","disposition":"result"}\nSee also task t-to-b-direct and task t-to-c.\n'
const MODES = ['observe', 'enforce', 'off'] as const

/** A's home: paired with R (1) and B (2); a sender grant through R to B; t-relay-x sent under it, one task to B directly, one to C; and the tasks named, sent under it by these. */
function seed(senders: Readonly<Record<string, Sender>> = {}): { home: string; bKey: KeyObject } {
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
  for (const [id, sender] of Object.entries({ 't-relay-x': undefined, ...senders })) {
    ledger.track(id, 'beta/canvas/ops', b, undefined, undefined, sender, { peerKey: keys[2]!.pub, peerHost: 'host-2', relayGrantId: GRANT, targetPairId: pair(2) })
  }
  ledger.track('t-to-b-direct', 'beta/canvas/ops', b, undefined, undefined, undefined, { peerKey: keys[2]!.pub, peerHost: 'host-2' })
  ledger.track('t-to-c', 'gamma/canvas/ops', 'https://host-3.example.invalid', undefined, undefined, undefined, { peerKey: keys[3]!.pub, peerHost: 'host-3' })
  return { home, bKey: keys[2]!.priv }
}

/** B signs the bytes as they are, by hand: B's own signer refuses a body that is no receipt, and a BOM body is one. */
function signedBy(key: KeyObject, body: Buffer, taskId = 't-relay-x'): Record<string, string> {
  const ts = Date.now()
  const canonical = relayResultCanonical({ audience: AUD, taskId, outcome: 'completed', disposition: 'result', bodySha256: originBodySha256(body), ts })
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

  it('tells whoever asked, once, where a receipt sent straight would arrive: a session, also one that sleeps, the one a person wrote as from the workbench, a CLI in its mailbox, also while it is offline, and the team tab', async () => {
    const [LOADED, ASLEEP, CLI, OFFLINE] = ['session-0123456789abcdef', 'session-fedcba9876543210', 'ops-cli/00000000000000c1', 'ops-cli/00000000000000c2']
    const senders = {
      // t-session had not joined yet when it asked: it wrote under the host's name.
      't-session': { kind: 'session', id: 'a-zone/01234567', face: 'a-zone' }, 't-asleep': { kind: 'session', id: 'a-zone/fedcba98' },
      't-workbench': { kind: 'host', id: 'sess-a', face: 'a-zone/01234567' }, 't-cli': { kind: 'cli', id: CLI },
      't-offline': { kind: 'cli', id: OFFLINE }, 't-tab': { kind: 'session', id: 'a-zone/01234567' },
    } as const satisfies Record<string, Sender>
    const { home, bKey } = seed(senders)
    const file = (name: string): string => join(home, 'a2a', name)
    mkdirSync(join(home, 'sessions', '2026-12', ASLEEP), { recursive: true })
    writeFileSync(join(home, 'sessions', '2026-12', ASLEEP, 'session.0001.jsonl.zstd'), '')
    writeFileSync(file('joined.json'), JSON.stringify({ sessions: [LOADED, ASLEEP] }))
    const clis = [CLI, OFFLINE].map((team, offline) => {
      const at = Date.now() - offline * 5 * 3_600_000
      const card = signCard({ name: 'ops-cli', session: 'cli', team, capabilities: { route: true, async: true }, expiresAt: at + 3_600_000 }, generateKeyPairSync('ed25519').privateKey)
      return new CliDepositStore(file('cli-deposits.json'), { now: () => at }).deposit(JSON.stringify(card)).ok
    })
    expect(clis).toEqual([true, true])
    new SidebarSends(file('sidebar-sends.json')).register({ taskId: 't-tab', session: LOADED, sender: 'a-zone/01234567', address: 'beta/canvas/ops', text: 'from the tab' })
    const receipt = (id: string): string => `[A2A receipt] task ${id} done\n{"outcome":"completed","disposition":"result"}\nThe answer to ${id}.\n`
    const said = (id: keyof typeof senders): string => {
      const { kind, id: own, face }: Sender = senders[id], to = kind === 'host' ? String(face) : own
      return `[A2A direct] (task ${receiptTransportId(id, to, receipt(id))}) 已验证来源 https://host-2.example.invalid from "beta/canvas/ops" (routed to ${to}) sent:\n\n${receipt(id)}`
    }
    const node = await bootNode({ name: 'a', session: 'sess-a', team: 'a-zone', home, originClaimAudiences: [AUD], sessionNodes: true, silent: true })
    try {
      // The same result again gets the same answer, and is told to nobody again.
      for (const id of Object.keys(senders).flatMap(id => [id, id])) {
        const body = Buffer.from(receipt(id), 'utf8')
        const res = await globalThis.fetch(`${node.baseUrl}${RELAY_RESULT_PATH}`, { method: 'POST', body, headers: { 'content-type': 'text/plain; charset=utf-8', ...signedBy(bKey, body, id) } })
        expect(`${id} ${String(res.status)} ${await res.text()}`).toBe(`${id} 200 ${JSON.stringify({ ok: true, taskId: id, outcome: 'completed' })}`)
      }
      const heard = (): Array<string | undefined> => node.steered.map(payload => (payload as { content: Array<{ text?: string }> }).content[0]?.text)
      await vi.waitFor(() => { expect(heard()).toEqual([said('t-session'), said('t-workbench')]) })
      expect(JSON.parse(readFileSync(file('kept-words.json'), 'utf8'))).toEqual({ [ASLEEP]: [said('t-asleep')] })
      const mail = new CliDepositStore(file('cli-deposits.json'))
      for (const [handle, id] of [[CLI, 't-cli'], [OFFLINE, 't-offline']] as const) {
        expect(mail.readMail(handle)).toEqual([expect.objectContaining({ from: 'beta/canvas/ops', text: said(id), receipt_for: id, settlement: 'settled', proof: 'origin-claim' })])
      }
      expect(new SidebarSends(file('sidebar-sends.json')).of(LOADED)).toEqual([expect.objectContaining({ taskId: 't-tab', ended: true, returns: [expect.objectContaining({ from: 'beta/canvas/ops', disposition: 'result', outcome: 'completed', settled: true })] })])
    } finally { await node.dispose() }
  }, 60_000)

  it('tells the session that asked also when a host this one seeds lists a session of the same handle, and leaves a line when nobody is left to tell (#1651 review)', async () => {
    const [ID, ARCHIVED] = ['session-0123456789abcdef', 'session-aaaaaaaa11112222']
    const senders = { 't-session': { kind: 'session', id: 'a-zone/01234567' }, 't-gone': { kind: 'session', id: 'a-zone/99999999' }, 't-archived': { kind: 'session', id: 'a-zone/aaaaaaaa' } } as const satisfies Record<string, Sender>
    const { home, bKey } = seed(senders), port = await reservePort()
    mkdirSync(join(home, 'sessions', '2026-12', ARCHIVED), { recursive: true })
    writeFileSync(join(home, 'sessions', '2026-12', ARCHIVED, 'session.0001.jsonl.zstd'), '')
    writeFileSync(join(home, 'a2a', 'joined.json'), JSON.stringify({ sessions: [ARCHIVED] }))
    const twin = await bootNode({ name: 'twin', session: 'sess-twin', team: 'a-zone', agentId: ID, sessionNodes: true, peers: [`http://127.0.0.1:${String(port)}`] })
    const node = await bootNode({ name: 'a', session: 'sess-a', team: 'a-zone', agentId: ID, home, port, originClaimAudiences: [AUD], sessionNodes: true, silent: true, peers: [twin.baseUrl] })
    try {
      for (const { baseUrl } of [twin, node]) expect((await globalThis.fetch(`${baseUrl}/__dsh_a2a/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: ID }) })).status).toBe(200)
      await vi.waitFor(async () => {
        const { remote } = await (await globalThis.fetch(`${node.baseUrl}/__dsh_a2a/state`)).json() as { remote: Array<{ team: string; via?: string }> }
        expect(remote, JSON.stringify(remote)).toContainEqual(expect.objectContaining({ team: 'a-zone/01234567', via: twin.baseUrl }))
      }, { timeout: 10_000 })
      node.ctx.provide('workspaceRegistry', { archivedSessionIds: [ARCHIVED] } as never)
      for (const id of Object.keys(senders)) {
        const body = Buffer.from(`[A2A receipt] task ${id} done\n{"outcome":"completed","disposition":"result"}\nThe answer to ${id}.\n`, 'utf8')
        expect((await globalThis.fetch(`${node.baseUrl}${RELAY_RESULT_PATH}`, { method: 'POST', body, headers: { 'content-type': 'text/plain; charset=utf-8', ...signedBy(bKey, body, id) } })).status).toBe(200)
      }
      await vi.waitFor(() => { expect(node.steered.map(payload => JSON.stringify(payload))).toEqual([expect.stringContaining('The answer to t-session.')]) })
      expect(twin.steered).toEqual([])
      const log = readFileSync(join(home, 'a2a', 'plugin.log'), 'utf8')
      for (const [task, asker] of [['t-gone', 'a-zone/99999999'], ['t-archived', 'a-zone/aaaaaaaa']]) expect(log).toContain(`nobody was told the result of task ${task}: ${asker} `)
    } finally { await node.dispose(); await twin.dispose() }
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
