// @vitest-environment node
/** R1: use the actual plugin controlRoute and delegate book, not a custom permissive control wrapper. */
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { bootNode, MockGuiConnection, mockGuiLogin, type MeshNode } from './harness.ts'
import { issueOwnerDelegate, revokeOwnerDelegate, OWNER_DELEGATE_HEADER } from '../../src/superagent/host/owner-delegate.ts'
const nodes: MeshNode[] = []
afterEach(async () => { for (const node of nodes.splice(0)) await node.dispose() })
describe('delivery GET with real control authorization', () => {
  it('never falls back from an invalid presented delegate, while preserving control-only, legacy and team.read access', async () => {
    const node = await bootNode({ name: 'delivery-owner', session: 'delivery-owner', team: 'fixture', superagent: true, apiKey: 'isolated-control-fixture' })
    nodes.push(node); await node.ctx.plugin(MockGuiConnection)
    const dir = join(node.home, 'a2a'); mkdirSync(dir, { recursive: true })
    const store = join(dir, 'owner-delegates.json'), audit = join(dir, 'owner-delegates-audit.jsonl')
    const at = new Date(), io = { read: (p: string) => { try { return readFileSync(p, 'utf8') } catch { return undefined } }, write: (p: string, t: string) => writeFileSync(p, t), now: () => at, random: () => ({ token: 'dshod_' + randomUUID(), id: randomUUID() }) }
    const revoked = issueOwnerDelegate(store, 'revoked', 1, io); revokeOwnerDelegate(store, revoked.record.id, io)
    const expired = issueOwnerDelegate(store, 'expired', 1, { ...io, now: () => new Date(at.getTime() - 3 * 86400_000) })
    const legacy = issueOwnerDelegate(store, 'legacy', 1, io)
    const reader = issueOwnerDelegate(store, 'reader', 1, io, ['team.read'])
    const writer = issueOwnerDelegate(store, 'writer', 1, io, ['deliverable.score'])
    const get = (headers: Record<string, string> = {}) => fetch(node.baseUrl + '/__dsh_a2a/superagent/deliverables', { headers })
    for (const credential of [mockGuiLogin(), { 'x-api-key': 'isolated-control-fixture' }]) {
      for (const token of ['dshod_not-issued-anywhere', revoked.token, expired.token, '', reader.token + ',' + legacy.token]) {
        const response = await get({ ...credential, [OWNER_DELEGATE_HEADER]: token })
        expect(response.status).toBe(403); expect(await response.json()).toMatchObject({ ok: false, code: 'owner-delegate' })
      }
    }
    expect((await get({ 'x-api-key': 'isolated-control-fixture' })).status).toBe(200)
    expect((await get({ ...mockGuiLogin(), [OWNER_DELEGATE_HEADER]: legacy.token })).status).toBe(200)
    expect((await get({ [OWNER_DELEGATE_HEADER]: reader.token })).status).toBe(200)
    expect((await get({ ...mockGuiLogin(), [OWNER_DELEGATE_HEADER]: writer.token })).status).toBe(403)
    expect(readFileSync(audit, 'utf8')).toContain('/__dsh_a2a/superagent/deliverables')
  })
})
