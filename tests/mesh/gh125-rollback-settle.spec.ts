// @vitest-environment node
/**
 * #125 S7 preparation (issue comments 7461996077 §4 item 1, 7466128305): what happens to the rows enforce left owed when the
 * host is rolled back to observe. The rollback is the one the release notes describe: the same home restarted with
 * settlementAuth set back to observe. Pinned here:
 *  - the refused rows survive the restart still owed: enforce marked nothing permanent on them;
 *  - nothing settles them by itself after the rollback: no receipt is resent automatically;
 *  - a receipt sent again after the rollback settles its row, recorded as off-chain (`none` / `settler-off-chain`, never `settled`);
 *  - a row nobody answers again is closed by the caller's existing abandon.
 * Throwaway keys; loopback host only.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { generateKeyPairSync, sign as edSign, type KeyObject } from 'node:crypto'
import { bootNode, postJson, reservePort, signedCliDepositAction, tmpHome, type MeshNode } from './harness.ts'
import { signCard } from '../../src/card.ts'

beforeEach(() => { vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') }) })
afterEach(() => { vi.unstubAllGlobals() })

const TARGET = 'dsh/01234567'
type Id = { name: string; uuid: string; key: KeyObject }
const ident = (name: string, uuid: string): Id => ({ name, uuid, key: generateKeyPairSync('ed25519').privateKey })
const handleOf = (id: Id) => `${id.name}/${id.uuid}`
const OPS = ident('ops-cli', 'aaaaaaaaaaaaaaaa'), EVIL = ident('evil-cli', 'bbbbbbbbbbbbbbbb')

const deposit = async (node: MeshNode, id: Id) => {
  const card = signCard({ name: id.name, session: `cli-${id.name}`, team: handleOf(id), capabilities: { route: true, async: true }, expiresAt: Date.now() + 172_800_000 }, id.key)
  expect((await (await postJson(node.baseUrl, '/__dsh_a2a/cli-deposit', { action: 'publish', card: JSON.stringify(card) })).json() as { ok?: boolean }).ok).toBe(true)
}
const send = async (node: MeshNode, from: Id, team: string, taskId: string, message: string) => {
  const callerUrl = `${node.baseUrl}/a2a/cli/${encodeURIComponent(handleOf(from))}`
  const ts = Date.now()
  const sig = edSign(undefined, Buffer.from(JSON.stringify([from.name, callerUrl, ts])), from.key).toString('base64')
  const res = await fetch(`${node.baseUrl}/a2a/direct`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-A2A-Caller': from.name, 'X-A2A-Caller-Url': callerUrl, 'X-A2A-Caller-Ts': String(ts), 'X-A2A-Caller-Sig': sig },
    body: JSON.stringify({ team, message, caller_session: handleOf(from), wait: false, task_id: taskId }) })
  return await res.json() as Record<string, any>
}
type State = { tasks: Array<Record<string, any>>; archived?: Array<Record<string, any>>; settlement: Record<string, any> }
const state = async (n: MeshNode): Promise<State> => await fetch(`${n.baseUrl}/__dsh_a2a/state`).then(async r => await r.json()) as State
const owed = async (n: MeshNode, id: string) => (await state(n)).tasks.find(t => t.taskId === id)
const mailRow = async (n: MeshNode, id: Id, transport: string) =>
  ((await (await postJson(n.baseUrl, '/__dsh_a2a/cli-deposit', signedCliDepositAction(id.key, 'inbox', handleOf(id)))).json()) as { mail: Array<Record<string, unknown>> }).mail.find(m => m.task_id === transport)

const step = async <X>(label: string, f: () => Promise<X>): Promise<X> => { try { return await f() } catch (e) { throw new Error(`${label}: ${String((e as Error).message)} ${String(((e as { cause?: Error }).cause)?.message ?? '')}`) } }
const boot = async (settlementAuth: 'observe' | 'enforce', port: number, home: string) => {
  const n = await bootNode({ name: 'A', session: 'mesh-gh125-rollback', team: 'dsh', sessionNodes: true, teamScope: true, settlementAuth, port, home, reply: () => '' })
  // The restart reuses the port: a keep-alive connection pooled for the stopped host is reset on first use. Read the state
  // until the new host answers, so the pool drops the stale connection before the test's own requests.
  await vi.waitFor(async () => { expect(await fetch(n.baseUrl + '/__dsh_a2a/state').then(r => r.status)).toBe(200) }, { timeout: 5000, interval: 100 })
  expect((await step('join', () => postJson(n.baseUrl, '/__dsh_a2a/join', { id: String(n.agents.agent!.id) }))).status).toBe(200)
  for (const id of [OPS, EVIL]) await step('deposit ' + id.name, () => deposit(n, id))
  return n
}

describe('#125: rows enforce left owed, after rolling the host back to observe', () => {
  it('stay owed across the restart, settle by nothing on their own, settle off-chain on a resent receipt, and close by abandon', async () => {
    const port = await reservePort(), home = tmpHome()
    const T1 = 'direct-r1250001', T2 = 'direct-r1250002'
    const a = await boot('enforce', port, home)
    try {
      for (const t of [T1, T2]) expect((await step('send ' + t, () => send(a, OPS, TARGET, t, `real work ${t}`))).delivered).toBe(true)
      // The off-chain settler's receipts are refused under enforce: both rows stay owed, each with a refusal.
      for (const t of [T1, T2]) {
        const forged = await send(a, EVIL, handleOf(EVIL), `${t}-f1`, `[A2A receipt] task ${t} done`)
        expect(forged.settlement).toEqual({ status: 'refused', reason: 'settler-off-chain', task_id: t })
        expect((await owed(a, t))?.status).toBe('pending')
      }
      expect((await state(a)).settlement).toMatchObject({ mode: 'enforce' })
    } finally { await a.dispose() }

    // Roll back: the same home, settlementAuth back to observe, a restart.
    const b = await boot('observe', port, home)
    try {
      expect((await state(b)).settlement).toMatchObject({ mode: 'observe' })
      // 1. Nothing permanent was written on the rows: both are still owed, and nothing settles them by itself.
      for (const t of [T1, T2]) expect((await owed(b, t))?.status).toBe('pending')
      await new Promise(resolve => setTimeout(resolve, 1500))
      for (const t of [T1, T2]) expect((await owed(b, t))?.status, `${t} settled by itself`).toBe('pending')
      // 2. A receipt sent again after the rollback settles its row, recorded as off-chain and never as a positive verdict.
      const resent = await send(b, EVIL, handleOf(EVIL), `${T1}-f2`, `[A2A receipt] task ${T1} done`)
      expect(resent.settlement).toBeUndefined()
      await vi.waitFor(async () => { expect(await owed(b, T1)).toBeUndefined() }, { timeout: 8000 })
      expect((await state(b)).archived?.find(t => t.taskId === T1)?.settledBy).toEqual({ caller: handleOf(EVIL), chain_role: 'off-chain' })
      expect(await mailRow(b, EVIL, `${T1}-f2`)).toMatchObject({ receipt_for: T1, settlement: 'none', settlement_reason: 'settler-off-chain' })
      // 3. The row nobody answers again stays owed until the caller closes it with the existing abandon.
      expect((await owed(b, T2))?.status).toBe('pending')
      expect((await postJson(b.baseUrl, '/__dsh_a2a/tasks/abandon', { task_id: T2 })).status).toBe(200)
      await vi.waitFor(async () => { expect(await owed(b, T2)).toBeUndefined() }, { timeout: 8000 })
    } finally { await b.dispose() }
  }, 120_000)
})
