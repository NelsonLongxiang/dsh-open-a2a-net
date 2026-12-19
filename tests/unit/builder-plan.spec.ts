// @vitest-environment node
/**
 * #903 Slice (5): unit tests for `buildPlanView` and `GET /__dsh_a2a/superagent/builder?view=plan&id=<planId>`.
 * Pins zero 20-item truncation, awaiting-draft thread visibility, bounded whitelisted output (no ops/diff/text/secrets),
 * read-only purity, and `builder.read` scope enforcement.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { registerBuilderFace, builderRefusalNext } from '../../src/faces/builder.ts'
import { buildPlanView, isValidBuilderPlanId } from '../../src/superagent/host/builder-plan.ts'
import { BuilderRequestStore, BLUEPRINT_REVIEW_TTL_MS } from '../../src/superagent/host/builder-requests.ts'
import { ownerRouteAction } from '../../src/superagent/host/owner-delegate-scope.ts'
import type { StaffingEntry } from '../../src/superagent/host/staffing.ts'

const AT = new Date('2026-12-08T01:00:00.000Z')

function makeEntry(id: string, overrides: Partial<StaffingEntry> = {}): StaffingEntry {
  return {
    id,
    source: 'owner-local',
    by: { session: 'b1' },
    summary: `summary for ${id}`,
    ops: [{ op: 'team.rules.set', params: { team: 't1', scope: 'team', value: 'SECRET_RULE_BODY' } }],
    hash: 'a'.repeat(64),
    at: AT.toISOString(),
    state: 'awaiting',
    cards: {},
    steps: [{ op: 'team.rules.set', state: 'pending' }],
    ...overrides,
  }
}

describe('#903 Slice 5: buildPlanView', () => {
  let dir = ''
  let store!: BuilderRequestStore

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'builder-plan-unit-'))
    store = new BuilderRequestStore(join(dir, 'requests.json'), () => AT)
  })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  it('validates plan ids identically to builder request input', () => {
    expect(isValidBuilderPlanId('plan-q4_2026:1.0')).toBe(true)
    expect(isValidBuilderPlanId('')).toBe(false)
    expect(isValidBuilderPlanId('bad/plan')).toBe(false)
    expect(isValidBuilderPlanId('bad space')).toBe(false)
    expect(isValidBuilderPlanId('a'.repeat(65))).toBe(false)
  })

  it('returns all matching blueprints beyond the 20-item inventory cap and includes threads awaiting a draft', () => {
    const tOld = store.prepareRequest({ builder: 'b1', scene: 'rollout step 1\nwith ctrl', text: 'SECRET_REQUEST_TEXT_1', plan: 'plan-alpha', requester: { id: 'del-1', name: 'coord' } })
    store.commitRequest(tOld.thread)
    const tPending = store.prepareRequest({ builder: 'b2', scene: 'awaiting draft scene', text: 'SECRET_REQUEST_TEXT_PENDING', plan: 'plan-alpha', requester: { id: 'del-1', name: 'coord' } })
    store.commitRequest(tPending.thread)
    const tOther = store.prepareRequest({ builder: 'b1', scene: 'other plan', text: 'OTHER_TEXT', plan: 'plan-beta', requester: { id: 'del-1', name: 'coord' } })
    store.commitRequest(tOther.thread)

    // 25 total entries: oldest two belong to plan-alpha (would be cut off by inventory's 20-item tail!).
    const entries: StaffingEntry[] = []
    for (let i = 0; i < 25; i++) {
      const id = `bp-${String(i).padStart(2, '0')}`
      const e = makeEntry(id, {
        hash: (i % 10).toString().repeat(64),
        ...(i === 1 ? { bases: { 't1|team': 1 } } : {}),
        ...(i === 0 ? { state: 'done' } : {}),
      })
      entries.push(e)
      if (i === 0 || i === 1) store.bindBlueprint(id, tOld.thread.id, 'b1')
      else if (i === 24) store.bindBlueprint(id, tOther.thread.id, 'b1')
    }
    store.recordReview({ blueprint: 'bp-00', sha256: '0'.repeat(64), verdict: 'pass', notes: 'SECRET_NOTE', reviewer: { id: 'del-1', name: 'coord' } })
    store.recordReview({ blueprint: 'bp-01', sha256: '9'.repeat(64), verdict: 'pass', notes: 'stale hash', reviewer: { id: 'del-1', name: 'coord' } })

    const snapshot = JSON.stringify({ entries, threads: store.list() })
    const view = buildPlanView({
      planId: 'plan-alpha',
      threads: store.list(),
      entries,
      boundThreadForBlueprint: (bpId, s) => store.boundThreadForBlueprint(bpId, s),
      reviewOf: bpId => store.reviewOf(bpId),
      ruleRevision: (_team, _scope) => 2, // bp-01 base=1 -> stale -> valid=false
      cardOf: bpId => bpId === 'bp-01' ? { card: 'card-42', state: 'open' } : undefined,
      nowMs: AT.getTime() + 1_000,
    })

    expect(view.id).toBe('plan-alpha')
    expect(view.totalEntries).toBe(25)
    expect(view.blueprints.map(b => b.id)).toEqual(['bp-00', 'bp-01'])
    expect(view.blueprints[0]).toEqual({
      id: 'bp-00', state: 'done', sha256: '0'.repeat(12), summary: 'summary for bp-00',
      at: AT.toISOString(), review: { verdict: 'pass', stale: false }, valid: true, thread: tOld.thread.id,
    })
    expect(view.blueprints[1]).toEqual({
      id: 'bp-01', state: 'awaiting', sha256: '1'.repeat(12), summary: 'summary for bp-01',
      at: AT.toISOString(), review: { verdict: 'pass', stale: true }, valid: false, thread: tOld.thread.id,
      card: { card: 'card-42', state: 'open' },
    })
    expect(view.threads).toHaveLength(2)
    expect(view.threads.find(t => t.id === tPending.thread.id)).toMatchObject({
      id: tPending.thread.id, builder: 'b2', scene: 'awaiting draft scene', turns: 1, blueprints: [], awaitingDraft: true,
    })
    expect(view.threads.find(t => t.id === tOld.thread.id)).toMatchObject({
      id: tOld.thread.id, builder: 'b1', scene: 'rollout step 1 with ctrl', turns: 1, blueprints: ['bp-00', 'bp-01'], awaitingDraft: false,
    })
    // Strict no-leak & read-only check.
    const wire = JSON.stringify(view)
    expect(wire).not.toContain('SECRET_RULE_BODY')
    expect(wire).not.toContain('SECRET_REQUEST_TEXT_1')
    expect(wire).not.toContain('SECRET_REQUEST_TEXT_PENDING')
    expect(wire).not.toContain('SECRET_NOTE')
    expect(JSON.stringify({ entries, threads: store.list() })).toBe(snapshot)
  })

  it('marks expired awaiting blueprints invalid using nowMs', () => {
    const t = store.prepareRequest({ builder: 'b1', scene: 's', text: 't', plan: 'plan-exp', requester: { id: 'del-1', name: 'coord' } })
    store.commitRequest(t.thread)
    store.bindBlueprint('bp-exp', t.thread.id, 'b1')
    const view = buildPlanView({
      planId: 'plan-exp',
      threads: store.list(),
      entries: [makeEntry('bp-exp')],
      boundThreadForBlueprint: (bpId, s) => store.boundThreadForBlueprint(bpId, s),
      reviewOf: bpId => store.reviewOf(bpId),
      ruleRevision: () => undefined,
      nowMs: AT.getTime() + BLUEPRINT_REVIEW_TTL_MS + 1,
    })
    expect(view.blueprints[0]?.valid).toBe(false)
  })
})

describe('#903 Slice 5: GET /__dsh_a2a/superagent/builder?view=plan HTTP face & scope', () => {
  let dir = ''
  let store!: BuilderRequestStore
  let entries: StaffingEntry[] = []
  type Handler = (req: IncomingMessage, res: ServerResponse) => void

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'builder-plan-face-'))
    store = new BuilderRequestStore(join(dir, 'requests.json'), () => AT)
    entries = []
  })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  function mount(withList = true): Handler {
    let h: Handler = () => {}
    registerBuilderFace({ register: (row: { handler: Handler }) => { h = row.handler; return () => {} } } as never, {
      ctx: {
        effect: (fn: () => unknown) => fn(),
        get: () => ({ browserPeer: { id: 'owner' }, admit: () => ({ peer: { id: 'owner' } }) }),
      } as never,
      controlRoute: fn => fn,
      inventory: () => ({ teams: [], unassigned: [], nameOf: id => id, staffing: entries }),
      roster: () => [],
      requests: { store, isBuilder: () => true, deliver: () => ({ ok: true }), eventsOf: () => [], statusOf: () => 'idle' },
      blueprints: {
        getEntry: id => entries.find(e => e.id === id),
        ...(withList ? { listEntries: () => entries } : {}),
        teamRules: () => undefined,
        ruleRevision: () => undefined,
        withdraw: () => ({ ok: false, code: 'unknown', error: 'unused' }),
        now: () => AT.getTime(),
      },
    })
    return h
  }

  function call(handler: Handler, url: string, headers: Record<string, string> = {}): { status: number; body: Record<string, any> } {
    let status = 0
    let raw = ''
    const req = { method: 'GET', url, headers } as unknown as IncomingMessage
    const res = {
      writeHead(code: number) { status = code },
      end(chunk?: string) { raw = String(chunk ?? '') },
    } as unknown as ServerResponse
    handler(req, res)
    return { status, body: JSON.parse(raw) as Record<string, any> }
  }

  it('serves view=plan, maps to builder.read scope, enforces id & plan validation, and returns 404 unavailable when listEntries is absent', () => {
    expect(ownerRouteAction({ method: 'GET', url: '/__dsh_a2a/superagent/builder?view=plan&id=plan-1' })).toBe('builder.read')

    const t = store.prepareRequest({ builder: 'b1', scene: 'plan scene', text: 'body', plan: 'plan-1', requester: { id: 'del-1', name: 'coord' } })
    store.commitRequest(t.thread)
    const h = mount(true)
    const ok = call(h, '/__dsh_a2a/superagent/builder?view=plan&id=plan-1')
    expect(ok.status).toBe(200)
    expect(ok.body).toMatchObject({ ok: true, plan: { id: 'plan-1', totalEntries: 0, blueprints: [], threads: [{ id: t.thread.id, awaitingDraft: true }] } })

    const missing = call(h, '/__dsh_a2a/superagent/builder?view=plan')
    expect(missing.status).toBe(400)
    expect(missing.body).toMatchObject({ ok: false, code: 'id', next: builderRefusalNext('id') })

    const bad = call(h, '/__dsh_a2a/superagent/builder?view=plan&id=../escape')
    expect(bad.status).toBe(400)
    expect(bad.body).toMatchObject({ ok: false, code: 'plan', next: builderRefusalNext('plan') })

    const disabled = call(mount(false), '/__dsh_a2a/superagent/builder?view=plan&id=plan-1')
    expect(disabled.status).toBe(404)
    expect(disabled.body).toMatchObject({ ok: false, code: 'unavailable', next: builderRefusalNext('unavailable') })
  })
})
