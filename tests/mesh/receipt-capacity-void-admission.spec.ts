// @vitest-environment node
/** #282: the receipt-capacity void face says who it admits; this drives the real host's control guard and owner proof. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import type { OwnerAction } from '../../src/superagent/host/owner-delegate-scope.ts'
import { bootNode, tmpHome } from './harness.ts'

vi.mock('../../src/superagent/host/ygl-home.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/superagent/host/ygl-home.ts')>(),
  ensureTeamYglHome: async () => 'present',
  ensureTeamYglProject: async () => 'present',
}))

const agentId = 'session-0123456789abcdef'
const controlKey = 'test-control-key'
const path = '/__dsh_a2a/receipt-capacity/void'
const body = JSON.stringify({ task_ids: ['direct-none'], reason: 'admission test' })

describe('#282 receipt-capacity void: the stated admission is the real one', () => {
  it('admits an unscoped delegate token behind the control guard; refuses a scoped one, the key alone and the token alone', async () => {
    const home = tmpHome()
    mkdirSync(join(home, 'a2a'), { recursive: true })
    const store = join(home, 'a2a', 'owner-delegates.json')
    let next = 0
    const issue = (scope?: readonly OwnerAction[]) => issueOwnerDelegate(store, 'Market', 1, {
      read: file => { try { return readFileSync(file, 'utf8') } catch { return undefined } },
      write: (file, value) => writeFileSync(file, value),
      random: () => { const id = String(++next); return { token: 'fixture-delegate-' + id, id } },
      now: () => new Date(),
    }, scope).token
    const node = await bootNode({ home, name: 'void-admission', session: 'void-admission', team: 'test', agentId, apiKey: controlKey, superagent: true, silent: true })
    const send = async (opts: { method?: string; key?: boolean; token?: string }) => {
      const reply = await fetch(node.baseUrl + path, {
        method: opts.method ?? 'POST',
        headers: { 'content-type': 'application/json', ...(opts.key ? { 'x-api-key': controlKey } : {}), ...(opts.token === undefined ? {} : { 'x-dsh-owner-delegate': opts.token }) },
        body: opts.method === 'GET' ? undefined : body,
      })
      return { status: reply.status, body: await reply.json() as Record<string, unknown> }
    }
    try {
      const unscoped = issue()
      const stated = await send({ method: 'GET', key: true })
      expect(stated.status).toBe(405)
      expect(stated.body.error).toBe('POST {task_ids, reason} from the owner browser, or with an unscoped owner delegate token on a request that passes the control guard')

      // "an unscoped owner delegate token on a request that passes the control guard"
      const admitted = await send({ key: true, token: unscoped })
      expect(admitted.status).toBe(200)
      expect(admitted.body.ok).toBe(true)
      // #1210: the real host's audit line names what the delegate asked to void
      const lines = readFileSync(join(home, 'a2a', 'owner-delegates-audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
      expect(lines).toEqual([expect.objectContaining({ id: '1', path, action: 'receipt-capacity.void', task_ids: ['direct-none'] })])
      // scoped: refused whatever scope it holds, with or without the key
      const scoped = await send({ key: true, token: issue(['session.read', 'team.read']) })
      expect(scoped).toMatchObject({ status: 403, body: { code: 'owner-delegate-scope' } })
      // the control key alone is not the owner (this harness has no browser auth service, hence "unavailable")
      const keyOnly = await send({ key: true })
      expect(keyOnly.body).toMatchObject({ ok: false, code: 'owner-auth-unavailable' })
      // the token alone does not pass the control guard
      expect((await send({ token: unscoped })).status).toBe(401)
    } finally { await node.dispose() }
  })
})
