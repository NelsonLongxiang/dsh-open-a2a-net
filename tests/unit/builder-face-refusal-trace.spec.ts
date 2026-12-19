// @vitest-environment node
/**
 * #1213 review of #1235: the builder face's own 403s on the owner surface leave a line in the refusal trace — a scoped delegate asking
 * for review or withdraw (the control route lets 'builder.request' through, so only this face can refuse it), and a delegate that is
 * not the requester of the blueprint. Refusals that are not 401/403, and accepted calls, leave nothing.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { registerBuilderFace } from '../../src/faces/builder.ts'
import { BuilderRequestStore } from '../../src/superagent/host/builder-requests.ts'
import type { InventoryInput } from '../../src/superagent/host/builder-tools.ts'
import { OWNER_DELEGATE_HEADER, OwnerDelegates, issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import { configureOwnerDelegates, configureOwnerRefusalAudit } from '../../src/superagent/host/owner-proof.ts'
import { OwnerRefusalAudit, credentialFingerprint } from '../../src/superagent/host/owner-refusal-audit.ts'
import type { StaffingEntry } from '../../src/superagent/host/staffing.ts'

const at = new Date('2026-11-25T00:00:00Z')
const PATH = '/__dsh_a2a/superagent/builder'
type Handler = (req: unknown, res: unknown) => void

let dir = ''
let handler!: Handler
let scopedToken = ''
let plainToken = ''
let entry!: StaffingEntry

const inventory = (): InventoryInput => ({ teams: [], sessions: [], canvases: [] } as unknown as InventoryInput)

describe('#1213: the builder face keeps its own 403s in the refusal trace', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'builder-face-refusals-'))
    const store = join(dir, 'owner-delegates.json')
    const io = (token: string, id: string) => ({ read: (p: string) => { try { return readFileSync(p, 'utf8') } catch { return undefined } }, write: (p: string, t: string) => { writeFileSync(p, t) }, random: () => ({ token, id }), now: () => at })
    configureOwnerDelegates(new OwnerDelegates(store, join(dir, 'audit.jsonl'), () => at))
    configureOwnerRefusalAudit(new OwnerRefusalAudit(join(dir, 'owner-refusals-audit.jsonl'), () => at))
    scopedToken = issueOwnerDelegate(store, 'scoped', 30, io(`dshod_${'s'.repeat(40)}`, 'ds'), ['builder.request']).token
    plainToken = issueOwnerDelegate(store, 'plain', 30, io(`dshod_${'p'.repeat(40)}`, 'dp')).token
    entry = { id: 'bp-1', source: 'owner-local', by: { session: 'b1' }, summary: 's', ops: [], hash: 'a'.repeat(64), at: at.toISOString(), state: 'awaiting', cards: {}, steps: [], bases: {} } as unknown as StaffingEntry
    registerBuilderFace({ register: (row: { handler: Handler }) => { handler = row.handler; return () => {} } } as never, {
      ctx: { effect: (fn: () => unknown) => fn(), get: () => ({ browserPeer: { id: 'owner' }, admit: () => ({ rejection: 401 }) }) } as never,
      controlRoute: fn => fn,
      readJsonBody: (req, _res, use) => { use((req as unknown as { body?: Record<string, unknown> }).body ?? {}) },
      inventory,
      roster: () => [{ id: 'b1', live: true, joined: true }],
      requests: { store: new BuilderRequestStore(join(dir, 'builder-requests.json'), () => at), isBuilder: s => s === 'b1', deliver: () => ({ ok: true }), eventsOf: () => [], statusOf: () => 'idle' },
      blueprints: {
        getEntry: id => (id === entry.id ? entry : undefined),
        teamRules: () => undefined,
        diffContext: () => ({ canvases: {}, sessions: {} }),
        ruleRevision: () => undefined,
        withdraw: () => ({ ok: true, entry }),
        now: () => at.getTime(),
        hostIdentity: () => ({ id: 'dsh@a1b2c3d4' }),
      },
    })
  })
  afterEach(() => { configureOwnerDelegates(undefined); configureOwnerRefusalAudit(undefined); rmSync(dir, { recursive: true, force: true }) })

  const call = (token: string, body: Record<string, unknown>) =>
    new Promise<{ status: number; body: Record<string, unknown> }>(resolve => {
      let status = 0
      handler({ method: 'POST', url: PATH, headers: { [OWNER_DELEGATE_HEADER]: token }, body, socket: { localPort: 3080 } }, {
        writeHead: (s: number) => { status = s },
        end: (text: string) => { resolve({ status, body: JSON.parse(text) as Record<string, unknown> }) },
      })
    })
  const rows = (): Array<Record<string, unknown>> => {
    try { return readFileSync(join(dir, 'owner-refusals-audit.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>) } catch { return [] }
  }

  it('a scoped delegate asking for review or withdraw is refused 403 and the trace keeps each refusal', async () => {
    for (const action of ['review', 'withdraw']) {
      const out = await call(scopedToken, { action, blueprint: 'bp-1', sha256: 'a'.repeat(64), verdict: 'pass' })
      expect(out.status, action).toBe(403)
      expect(out.body.code, action).toBe('owner-delegate-scope')
    }
    expect(rows().map(r => [r.status, r.code, r.method, r.path, r.cred, r.fp])).toEqual([
      [403, 'owner-delegate-scope', 'POST', PATH, 'delegate', credentialFingerprint(scopedToken)],
      [403, 'owner-delegate-scope', 'POST', PATH, 'delegate', credentialFingerprint(scopedToken)],
    ])
    expect(JSON.stringify(rows())).not.toContain(scopedToken)
  })

  it('a delegate that is not the requester of the blueprint is refused 403 not-requester and the trace keeps it', async () => {
    const out = await call(plainToken, { action: 'withdraw', blueprint: 'bp-1' })
    expect(out.status).toBe(403)
    expect(out.body.code).toBe('not-requester')
    expect(rows().map(r => [r.status, r.code, r.cred, r.fp])).toEqual([[403, 'not-requester', 'delegate', credentialFingerprint(plainToken)]])
  })

  it('a refusal that is not 401/403, and an accepted call, leave nothing in the trace', async () => {
    expect((await call(plainToken, { action: 'withdraw', blueprint: 'bp-missing' })).status).toBe(404)
    entry.state = 'executed' as StaffingEntry['state']
    expect((await call(plainToken, { action: 'withdraw', blueprint: 'bp-1' })).status).toBe(409)
    expect((await call(plainToken, { action: 'request', builder: 'b1', scene: 'qa', text: 'Draft a QA team blueprint' })).status).toBe(200)
    expect(rows()).toEqual([])
  })
})
