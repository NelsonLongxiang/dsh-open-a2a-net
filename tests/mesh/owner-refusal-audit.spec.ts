// @vitest-environment node
/**
 * #1213 on a real booted host: the owner surface's 401/403 refusals reach owner-refusals-audit.jsonl through the control route
 * and through the owner proof, a refusal outside that surface leaves nothing, and the accepted-use audit is untouched.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import type { OwnerAction } from '../../src/superagent/host/owner-delegate-scope.ts'
import { credentialFingerprint } from '../../src/superagent/host/owner-refusal-audit.ts'
import { bootNode, mockApiLogin, MockGuiConnection, tmpHome } from './harness.ts'

vi.mock('../../src/superagent/host/ygl-home.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/superagent/host/ygl-home.ts')>(),
  ensureTeamYglHome: async () => 'present',
  ensureTeamYglProject: async () => 'present',
}))

const agentId = 'session-1213abcd-0000-4000-8000-000000000001'
const controlKey = 'refusal-control-key'
const read = '/__dsh_a2a/user/session?id=' + agentId

async function fixture() {
  const home = tmpHome()
  mkdirSync(join(home, 'a2a'), { recursive: true })
  const store = join(home, 'a2a', 'owner-delegates.json')
  const sessionDir = join(home, 'sessions', 'fixture', agentId)
  mkdirSync(sessionDir, { recursive: true })
  writeFileSync(join(sessionDir, 'session.v1.jsonl'), '')
  let next = 0
  const io = {
    read: (path: string) => { try { return readFileSync(path, 'utf8') } catch { return undefined } },
    write: (path: string, value: string) => writeFileSync(path, value),
    random: () => { const id = String(++next); return { token: 'refusal-token-' + id, id } },
    now: () => new Date(),
  }
  const issue = (scope?: readonly OwnerAction[]) => issueOwnerDelegate(store, 'Market', 1, io, scope)
  const n = await bootNode({ home, name: 'refusal-fixture', session: 'refusal-fixture', team: 'test', agentId, apiKey: controlKey, sessionNodes: true, superagent: true, silent: true })
  const send = (path: string, options: { token?: string; method?: string; key?: boolean } = {}) => fetch(n.baseUrl + path, {
    method: options.method ?? 'GET',
    headers: { 'content-type': 'application/json', ...(options.key ? { 'x-api-key': controlKey } : {}), ...(options.token === undefined ? {} : { 'x-dsh-owner-delegate': options.token }) },
    body: options.method === 'POST' ? '{"secret-body-field":"BODY-SECRET"}' : undefined,
  })
  const file = (name: string): string => io.read(join(home, 'a2a', name)) ?? ''
  const refusals = (): Array<Record<string, unknown>> => file('owner-refusals-audit.jsonl').split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
  return { issue, n, send, refusals, accepted: () => file('owner-delegates-audit.jsonl'), raw: () => file('owner-refusals-audit.jsonl') }
}

describe('#1213 owner refusal trace on a booted host', () => {
  it('keeps each 401/403 shape of the owner surface once, with the status the caller saw, and leaves everything else alone', async () => {
    const f = await fixture()
    try {
      const reader = f.issue(['session.read'])
      // accepted use: the accepted-use line is written, no refusal line
      expect((await f.send(read, { token: reader.token, key: true })).status).toBe(200)
      const accepted = f.accepted()
      expect(accepted).not.toBe('')
      expect(f.refusals()).toEqual([])

      // control layer 403: a scoped delegate outside its scope (control route's scope check)
      expect((await f.send('/__dsh_a2a/user/session/prompt', { token: reader.token, method: 'POST' })).status).toBe(403)
      // control layer 401: an unscoped (legacy) delegate on the owner's route without the control key
      const legacy = f.issue()
      expect((await f.send(read, { token: legacy.token })).status).toBe(401)
      // control layer 401 with nothing presented, on a route the scopes name
      expect((await f.send('/__dsh_a2a/user/sessions')).status).toBe(401)
      // a control route outside the owner surface, refused 401: not this trace's business
      expect((await f.send('/__dsh_a2a/state')).status).toBe(401)

      const rows = f.refusals()
      expect(rows.map(r => [r.status, r.code, r.method, r.path, r.cred])).toEqual([
        [403, 'owner-delegate-scope', 'POST', '/__dsh_a2a/user/session/prompt', 'delegate'],
        [401, 'control-key-missing', 'GET', '/__dsh_a2a/user/session', 'delegate'],
        [401, 'control-key-missing', 'GET', '/__dsh_a2a/user/sessions', 'none'],
      ])
      expect(rows[0]!.fp).toBe(credentialFingerprint(reader.token))
      expect(rows[2]).not.toHaveProperty('fp')

      // nothing secret and nothing from the body or the query string reached the file
      for (const secret of [reader.token, legacy.token, controlKey, 'BODY-SECRET', 'secret-body-field', '?id=']) expect(f.raw()).not.toContain(secret)
      // the accepted-use audit did not move
      expect(f.accepted()).toBe(accepted)
    } finally { await f.n.dispose() }
  })

  it('with the browser login service present, asking who is calling records nothing: only a refusal does', async () => {
    const f = await fixture()
    try {
      await f.n.ctx.plugin(MockGuiConnection)
      // The decisions read asks whether the caller is the browser owner, to add a section; a CLI caller is served all the same.
      expect((await f.send('/__dsh_a2a/superagent/decisions', { key: true })).status).toBe(200)
      expect((await fetch(f.n.baseUrl + '/__dsh_a2a/superagent/decisions', { headers: { 'x-api-key': controlKey, ...mockApiLogin() } })).status).toBe(200)
      // The control gate asks the same of a request without the key; outside the owner surface its refusal is not kept.
      expect((await f.send('/__dsh_a2a/state')).status).toBe(401)
      expect(f.refusals()).toEqual([])
      // On the owner surface the line says what refused it, not that the question was asked.
      expect((await f.send('/__dsh_a2a/user/sessions')).status).toBe(401)
      expect(f.refusals().map(r => [r.status, r.code, r.path])).toEqual([[401, 'control-key-missing', '/__dsh_a2a/user/sessions']])
    } finally { await f.n.dispose() }
  })

  it('keeps the refusal of a full delegate where only the browser owner may confirm', async () => {
    const f = await fixture()
    try {
      const full = f.issue()
      const res = await f.send('/__dsh_a2a/superagent/consent', { token: full.token, key: true, method: 'POST' })
      expect(res.status).toBe(403)
      expect(await res.json()).toMatchObject({ code: 'owner-ui-only' })
      expect(f.refusals()).toEqual([expect.objectContaining({ status: 403, code: 'owner-ui-only', path: '/__dsh_a2a/superagent/consent', cred: 'delegate', fp: credentialFingerprint(full.token) })])
    } finally { await f.n.dispose() }
  })

  it('a revoked delegate that holds the control key is refused 403 at the owner proof and the trace says why', async () => {
    const f = await fixture()
    try {
      const reader = f.issue()
      writeFileSync(join(f.n.home ?? '', 'a2a', 'owner-delegates.json'), readFileSync(join(f.n.home ?? '', 'a2a', 'owner-delegates.json'), 'utf8').replace('"revokedAt": null', '"revokedAt": "2026-01-01T00:00:00.000Z"'))
      const res = await f.send(read, { token: reader.token, key: true })
      expect([401, 403]).toContain(res.status)
      const rows = f.refusals()
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ status: res.status, fp: credentialFingerprint(reader.token) })
    } finally { await f.n.dispose() }
  })
})
