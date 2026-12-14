import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { bootNode, type MeshNode } from './harness.ts'

const apiKey = 'fixture-state-audit-control-key'
const first = { at: '2026-12-01T00:00:00Z', id: 'delegate-a', name: 'coach-a', method: 'GET', path: '/__dsh_a2a/user/session', action: 'session.read', target: 'session-a', caller: 'user-serve:fixture', request_id: 'fixture-request', outcome: 'ok' }
const last = { ...first, at: '2026-12-03T00:00:00Z', action: 'session.prompt' }
const log = [first, { ...first, at: '2026-12-02T00:00:00Z', id: 'delegate-b' }, { ...last, extra: 'fixture-body' }].map(row => JSON.stringify(row)).join('\n') + '\n'

let node: MeshNode
let auditPath: string

beforeEach(async () => {
  node = await bootNode({ name: 'audit', session: 'audit', team: 'audit', apiKey, sessionNodes: true })
  const dir = join(node.home, 'a2a')
  auditPath = join(dir, 'owner-delegates-audit.jsonl')
  mkdirSync(dir, { recursive: true })
  writeFileSync(auditPath, log)
})
afterEach(async () => { await node?.dispose() })

const state = (suffix = '', authorized = true) => fetch(node.baseUrl + '/__dsh_a2a/state' + suffix,
  authorized ? { headers: { 'x-api-key': apiKey } } : {})

describe('#951 S3 state owner-delegate audit', () => {
  it('omits audit rows from ordinary state and refuses unauthenticated audit reads', async () => {
    expect(await (await state()).json()).not.toHaveProperty('ownerDelegateAudit')
    const denied = await state('?audit=1&delegate=delegate-a', false)
    expect(denied.status).toBe(401)
    expect(await denied.json()).not.toHaveProperty('ownerDelegateAudit')
  })

  it('returns only the selected delegate’s metadata, newest first, without writing the log', async () => {
    const response = await state('?audit=1&delegate=delegate-a')
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const payload = await response.json() as { ownerDelegateAudit: unknown }
    expect(payload.ownerDelegateAudit).toEqual([last, first])
    const limited = await (await state('?audit=1&delegate=delegate-a&limit=1')).json() as { ownerDelegateAudit: unknown }
    expect(limited.ownerDelegateAudit).toEqual([last])
    expect(await (await state('?audit=1&delegate=missing')).json()).toMatchObject({ ownerDelegateAudit: [] })
    expect(readFileSync(auditPath, 'utf8')).toBe(log)
  })

  it.each([
    ['?audit=1', 'delegate'], ['?audit=1&delegate=%20', 'delegate'],
    ['?audit=1&delegate=delegate-a&limit=0', 'limit'],
    ['?audit=1&delegate=delegate-a&limit=201', 'limit'],
    ['?audit=1&delegate=delegate-a&limit=1.5', 'limit'],
  ])('rejects an invalid audit filter %s', async (query, code) => {
    const response = await state(query)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ ok: false, code })
  })
})
