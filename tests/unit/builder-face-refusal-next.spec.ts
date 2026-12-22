// @vitest-environment node
/**
 * #282 S1 continuation: every refusal on `/__dsh_a2a/superagent/builder` includes an actionable `next` step
 * mapped via `builderRefusalNext(code)`, preserving existing refusal status/code/error/extra fields and leaking
 * no tokens or host paths.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { builderRefusalNext, registerBuilderFace } from '../../src/faces/builder.ts'
import { BLUEPRINT_REVIEW_TTL_MS, BuilderRequestStore } from '../../src/superagent/host/builder-requests.ts'
import type { InventoryInput } from '../../src/superagent/host/builder-tools.ts'
import type { StaffingEntry } from '../../src/superagent/host/staffing.ts'
import { OWNER_DELEGATE_HEADER, OwnerDelegates, issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import { configureOwnerDelegates } from '../../src/superagent/host/owner-proof.ts'

type Handler = (req: unknown, res: unknown) => void
type Reply = { readonly status: number; readonly body: Record<string, unknown> }

const AT = new Date('2026-12-05T00:00:00Z')
const SHA_A = 'a'.repeat(64)
const SHA_B = 'b'.repeat(64)

function invoke(handler: Handler, req: { method: string; url: string; headers?: Record<string, string>; body?: Record<string, unknown> }): Reply {
  let status = 0
  let raw = ''
  const res = {
    writeHead(s: number) { status = s },
    end(chunk?: string | Buffer) { raw += chunk === undefined ? '' : String(chunk) },
  }
  handler({ method: req.method, url: req.url, headers: req.headers ?? {}, __body: req.body }, res)
  return { status, body: JSON.parse(raw) as Record<string, unknown> }
}

const emptyInventory = (): InventoryInput => ({
  teams: [],
  canvases: [],
  sessions: ['b1'],
  unjoinedSessions: [],
  nameOf: s => s,
  presetOf: s => (s === 'b1' ? 'superagent-builder' : 'superagent-member'),
  seatNameOf: () => undefined,
  titlePinnedOf: () => false,
  staffing: [],
})

function expectRefusal(reply: Reply, status: number, code: string): void {
  expect(reply.status).toBe(status)
  expect(reply.body.ok).toBe(false)
  expect(reply.body.code).toBe(code)
  expect(typeof reply.body.error).toBe('string')
  expect(String(reply.body.error).length).toBeGreaterThan(0)
  expect(reply.body.next).toBe(builderRefusalNext(code))
  expect(reply.body.next).not.toBe(builderRefusalNext('__unknown_fallback__'))
  expect(typeof reply.body.next).toBe('string')
  expect(String(reply.body.next).trim().length).toBeGreaterThan(10)
  // Never leak tokens or local paths in `next`
  expect(String(reply.body.next)).not.toMatch(/dshod_|\/Users\/|C:\\|SECRET/i)
}

describe('builderRefusalNext (#282 S1)', () => {
  it('returns distinct actionable next steps for every reachable refusal code and a safe fallback for unknown codes', () => {
    const knownCodes = [
      'method', 'read-only', 'owner-auth-unavailable', 'owner-delegate', 'owner-delegate-scope', 'on-behalf-of', 'owner-proof',
      'view', 'id', 'unavailable', 'no-thread', 'no-blueprint', 'action',
      'builder', 'scene', 'text', 'plan', 'blueprint', 'sha256', 'verdict', 'notes', 'reason',
      'not-builder', 'audit-unavailable', 'not-awaiting', 'hash-mismatch', 'expired', 'stale-rules',
      'not-requester', 'unknown', 'not-live', 'deliver-failed', 'internal-error',
    ]
    const fallback = builderRefusalNext('some-future-code')
    expect(fallback.length).toBeGreaterThan(10)
    const mapped = new Set<string>()
    for (const code of knownCodes) {
      const next = builderRefusalNext(code)
      expect(next.length).toBeGreaterThan(10)
      expect(next).not.toBe(fallback)
      mapped.add(next)
    }
    expect(mapped.size).toBe(knownCodes.length)
  })
})

describe('/__dsh_a2a/superagent/builder refusal next coverage (#282 S1)', () => {
  let dir = ''
  let tokenA = ''
  let tokenB = ''
  let tokenScoped = ''
  let handler: Handler = () => {}
  let store!: BuilderRequestStore
  let entries = new Map<string, StaffingEntry>()
  let ruleRev = 1
  let nowMs = AT.getTime()
  let liveBuilders = new Set<string>(['b1'])
  let deliverResult: { ok: true } | { ok: false; status: number; code: string; error: string } = { ok: true }
  let withdrawResult: { ok: true; entry: StaffingEntry } | { ok: false; code: string; error: string } | null = null
  let auditFails = false

  function register(opts: { readonly readOnly?: boolean; readonly withBlueprints?: boolean; readonly connection?: unknown } = {}): Handler {
    let h: Handler = () => {}
    registerBuilderFace({ register: (row: { handler: Handler }) => { h = row.handler; return () => {} } } as never, {
      ctx: {
        effect: (fn: () => unknown) => fn(),
        get: () => (opts.connection !== undefined ? opts.connection : { browserPeer: { id: 'owner' }, admit: () => ({ rejection: 401 }) }),
      } as never,
      controlRoute: fn => fn,
      ...(opts.readOnly ? {} : {
        readJsonBody: (req, _res, use) => { use(((req as { __body?: Record<string, unknown> }).__body ?? {}) as Record<string, unknown>) },
        requests: {
          store,
          isBuilder: id => liveBuilders.has(id),
          deliver: () => deliverResult,
          eventsOf: () => [],
          statusOf: () => 'idle',
        },
      }),
      ...(opts.withBlueprints === false ? {} : {
        blueprints: {
          getEntry: id => entries.get(id),
          teamRules: () => undefined,
          ruleRevision: () => ruleRev,
          withdraw: (id, reason) => {
            if (withdrawResult !== null) return withdrawResult
            const cur = entries.get(id)!
            const next = { ...cur, state: 'withdrawn' as const, ...(reason !== undefined ? { reason } : {}) }
            entries.set(id, next)
            return { ok: true, entry: next }
          },
          now: () => nowMs,
        },
      }),
      inventory: emptyInventory,
      roster: () => [{ id: 'b1', live: true, joined: false }],
    })
    return h
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'builder-next-'))
    const storeFile = join(dir, 'owner-delegates.json')
    const auditFile = join(dir, 'audit.jsonl')
    const delegates = new OwnerDelegates(storeFile, auditFile, () => new Date(nowMs))
    const origAudit = delegates.audit.bind(delegates)
    delegates.audit = (...args) => (auditFails ? false : origAudit(...args))
    configureOwnerDelegates(delegates)
    tokenA = issueOwnerDelegate(storeFile, 'delegate-a', 30, {
      read: p => { try { return readFileSync(p, 'utf8') } catch { return undefined } },
      write: (p, t) => { writeFileSync(p, t) },
      random: () => ({ token: `dshod_${'a'.repeat(40)}`, id: 'da' }),
      now: () => AT,
    }).token
    tokenB = issueOwnerDelegate(storeFile, 'delegate-b', 30, {
      read: p => { try { return readFileSync(p, 'utf8') } catch { return undefined } },
      write: (p, t) => { writeFileSync(p, t) },
      random: () => ({ token: `dshod_${'b'.repeat(40)}`, id: 'db' }),
      now: () => AT,
    }).token
    tokenScoped = issueOwnerDelegate(storeFile, 'delegate-scoped', 30, {
      read: p => { try { return readFileSync(p, 'utf8') } catch { return undefined } },
      write: (p, t) => { writeFileSync(p, t) },
      random: () => ({ token: `dshod_${'c'.repeat(40)}`, id: 'dc' }),
      now: () => AT,
    }, ['session.list']).token
    store = new BuilderRequestStore(join(dir, 'threads.json'), () => new Date(nowMs))
    entries = new Map()
    ruleRev = 1
    nowMs = AT.getTime()
    liveBuilders = new Set(['b1'])
    deliverResult = { ok: true }
    withdrawResult = null
    auditFails = false
    handler = register()
  })

  afterEach(() => {
    configureOwnerDelegates(undefined)
    rmSync(dir, { recursive: true, force: true })
  })

  it('adds next to method, auth, read-only, and GET query/view refusals', () => {
    // 405 unsupported method
    expectRefusal(invoke(handler, { method: 'DELETE', url: '/__dsh_a2a/superagent/builder' }), 405, 'method')

    // GET owner-proof refusal (401)
    expectRefusal(invoke(handler, { method: 'GET', url: '/__dsh_a2a/superagent/builder?view=inventory' }), 401, 'owner-proof')

    // GET bad owner-delegate token (403) & scoped delegate lacking builder permission (403 owner-delegate-scope)
    expectRefusal(invoke(handler, { method: 'GET', url: '/__dsh_a2a/superagent/builder?view=inventory', headers: { [OWNER_DELEGATE_HEADER]: 'dshod_bad' } }), 403, 'owner-delegate')
    expectRefusal(invoke(handler, { method: 'GET', url: '/__dsh_a2a/superagent/builder?view=inventory', headers: { [OWNER_DELEGATE_HEADER]: tokenScoped } }), 403, 'owner-delegate-scope')
    expectRefusal(invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: { [OWNER_DELEGATE_HEADER]: tokenScoped }, body: { action: 'request' } }), 403, 'owner-delegate-scope')

    // GET unknown view (400)
    const auth = { [OWNER_DELEGATE_HEADER]: tokenA }
    expectRefusal(invoke(handler, { method: 'GET', url: '/__dsh_a2a/superagent/builder?view=nope', headers: auth }), 400, 'view')

    // GET thread missing id / unknown thread
    expectRefusal(invoke(handler, { method: 'GET', url: '/__dsh_a2a/superagent/builder?view=thread', headers: auth }), 400, 'id')
    expectRefusal(invoke(handler, { method: 'GET', url: '/__dsh_a2a/superagent/builder?view=thread&id=missing', headers: auth }), 404, 'no-thread')

    // GET blueprint missing id / unknown blueprint
    expectRefusal(invoke(handler, { method: 'GET', url: '/__dsh_a2a/superagent/builder?view=blueprint', headers: auth }), 400, 'id')
    expectRefusal(invoke(handler, { method: 'GET', url: '/__dsh_a2a/superagent/builder?view=blueprint&id=missing', headers: auth }), 404, 'no-blueprint')

    // Read-only face (S1): POST 405 read-only, GET thread/blueprint 404 unavailable
    const ro = register({ readOnly: true, withBlueprints: false })
    expectRefusal(invoke(ro, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: auth, body: { action: 'request' } }), 405, 'read-only')
    expectRefusal(invoke(ro, { method: 'GET', url: '/__dsh_a2a/superagent/builder?view=thread&id=t1', headers: auth }), 404, 'unavailable')
    expectRefusal(invoke(ro, { method: 'GET', url: '/__dsh_a2a/superagent/builder?view=blueprint&id=bp1', headers: auth }), 404, 'unavailable')

    // Auth service unavailable (503)
    const noAuth = register({ connection: null })
    expectRefusal(invoke(noAuth, { method: 'GET', url: '/__dsh_a2a/superagent/builder?view=inventory' }), 503, 'owner-auth-unavailable')
  })

  it('adds next to POST request, answer, and unknown action refusals', () => {
    const auth = { [OWNER_DELEGATE_HEADER]: tokenA }

    // POST auth refusal
    expectRefusal(invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', body: { action: 'request' } }), 401, 'owner-proof')

    // Unknown action
    expectRefusal(invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: auth, body: { action: 'bogus' } }), 400, 'action')

    // Request input validation failures
    expectRefusal(invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: auth, body: { action: 'request', scene: 's', text: 't' } }), 400, 'builder')
    expectRefusal(invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: auth, body: { action: 'request', builder: 'b1', text: 't' } }), 400, 'scene')
    expectRefusal(invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: auth, body: { action: 'request', builder: 'b1', scene: 's' } }), 400, 'text')
    expectRefusal(invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: auth, body: { action: 'request', builder: 'b1', scene: 's', text: 't', plan: 'bad plan!' } }), 400, 'plan')

    // Target not a live builder
    expectRefusal(invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: auth, body: { action: 'request', builder: 'm1', scene: 's', text: 't' } }), 409, 'not-builder')

    // Audit failure on request
    auditFails = true
    expectRefusal(invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: auth, body: { action: 'request', builder: 'b1', scene: 's', text: 't' } }), 503, 'audit-unavailable')
    auditFails = false

    // Delivery failure on request (real src/index.ts wiring code: 409 not-live)
    deliverResult = { ok: false, status: 409, code: 'not-live', error: 'builder session is not loaded' }
    expectRefusal(invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: auth, body: { action: 'request', builder: 'b1', scene: 's', text: 't' } }), 409, 'not-live')
    deliverResult = { ok: true }

    // Create valid thread for answer tests
    const created = invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: auth, body: { action: 'request', builder: 'b1', scene: 's', text: 't' } })
    expect(created.status).toBe(200)
    const threadId = String(created.body.id)

    // Answer validation, missing thread, non-builder, audit-unavailable, delivery failure
    expectRefusal(invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: auth, body: { action: 'answer', text: 'more' } }), 400, 'id')
    expectRefusal(invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: auth, body: { action: 'answer', id: threadId } }), 400, 'text')
    expectRefusal(invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: auth, body: { action: 'answer', id: 'missing', text: 'more' } }), 404, 'no-thread')

    liveBuilders = new Set()
    expectRefusal(invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: auth, body: { action: 'answer', id: threadId, text: 'more' } }), 409, 'not-builder')
    liveBuilders = new Set(['b1'])

    auditFails = true
    expectRefusal(invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: auth, body: { action: 'answer', id: threadId, text: 'more' } }), 503, 'audit-unavailable')
    auditFails = false

    // Delivery failure on answer (real src/index.ts wiring code: 500 deliver-failed)
    deliverResult = { ok: false, status: 500, code: 'deliver-failed', error: 'followup threw' }
    expectRefusal(invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: auth, body: { action: 'answer', id: threadId, text: 'more' } }), 500, 'deliver-failed')
  })

  it('adds next to POST review and withdraw refusals while preserving currentSha256 and validity fields', () => {
    const authA = { [OWNER_DELEGATE_HEADER]: tokenA }
    const authB = { [OWNER_DELEGATE_HEADER]: tokenB }

    // Create thread by delegate A so bp-await can be bound to delegate A
    const created = invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: authA, body: { action: 'request', builder: 'b1', scene: 's', text: 't' } })
    const threadId = String(created.body.id)

    const baseEntry: StaffingEntry = {
      id: 'bp-await',
      state: 'awaiting',
      hash: SHA_A,
      at: AT.toISOString(),
      source: 'owner-local',
      by: { session: 'b1' },
      ops: [],
      summary: `[builder-request:${threadId}] draft`,
      bases: { 't1|team': 1 },
    } as never
    entries.set('bp-await', baseEntry)
    entries.set('bp-done', { ...baseEntry, id: 'bp-done', state: 'done' } as never)

    // Blueprint feature disabled
    const noBp = register({ withBlueprints: false })
    expectRefusal(invoke(noBp, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: authA, body: { action: 'review', blueprint: 'bp-await', sha256: SHA_A, verdict: 'pass' } }), 404, 'unavailable')
    expectRefusal(invoke(noBp, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: authA, body: { action: 'withdraw', blueprint: 'bp-await' } }), 404, 'unavailable')

    // Review validation errors
    expectRefusal(invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: authA, body: { action: 'review', sha256: SHA_A, verdict: 'pass' } }), 400, 'blueprint')
    expectRefusal(invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: authA, body: { action: 'review', blueprint: 'bp-await', sha256: 'bad', verdict: 'pass' } }), 400, 'sha256')
    expectRefusal(invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: authA, body: { action: 'review', blueprint: 'bp-await', sha256: SHA_A, verdict: 'nope' } }), 400, 'verdict')

    // Review missing / not-awaiting / hash-mismatch (preserves currentSha256)
    expectRefusal(invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: authA, body: { action: 'review', blueprint: 'missing', sha256: SHA_A, verdict: 'pass' } }), 404, 'no-blueprint')
    expectRefusal(invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: authA, body: { action: 'review', blueprint: 'bp-done', sha256: SHA_A, verdict: 'pass' } }), 409, 'not-awaiting')
    const mismatch = invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: authA, body: { action: 'review', blueprint: 'bp-await', sha256: SHA_B, verdict: 'pass' } })
    expectRefusal(mismatch, 409, 'hash-mismatch')
    expect(mismatch.body.currentSha256).toBe(SHA_A)

    // Review stale-rules & expired (preserves validity)
    ruleRev = 2
    const stale = invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: authA, body: { action: 'review', blueprint: 'bp-await', sha256: SHA_A, verdict: 'pass' } })
    expectRefusal(stale, 409, 'stale-rules')
    expect(stale.body.validity).toBeDefined()
    ruleRev = 1

    nowMs = AT.getTime() + BLUEPRINT_REVIEW_TTL_MS + 1000
    const expired = invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: authA, body: { action: 'review', blueprint: 'bp-await', sha256: SHA_A, verdict: 'pass' } })
    expectRefusal(expired, 409, 'expired')
    expect(expired.body.validity).toBeDefined()
    nowMs = AT.getTime()

    // Review audit unavailable
    auditFails = true
    expectRefusal(invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: authA, body: { action: 'review', blueprint: 'bp-await', sha256: SHA_A, verdict: 'pass' } }), 503, 'audit-unavailable')
    auditFails = false

    // Withdraw validation, missing, not-awaiting, not-requester, audit-unavailable, adapter refusal
    expectRefusal(invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: authA, body: { action: 'withdraw' } }), 400, 'blueprint')
    expectRefusal(invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: authA, body: { action: 'withdraw', blueprint: 'missing' } }), 404, 'no-blueprint')
    expectRefusal(invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: authA, body: { action: 'withdraw', blueprint: 'bp-done' } }), 409, 'not-awaiting')
    expectRefusal(invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: authB, body: { action: 'withdraw', blueprint: 'bp-await' } }), 403, 'not-requester')

    // Bind bp-await to delegate A's thread so delegate A passes requester check and hits audit-unavailable & withdraw failure
    expect(store.bindBlueprint('bp-await', threadId, 'b1')).toBe(true)
    auditFails = true
    expectRefusal(invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: authA, body: { action: 'withdraw', blueprint: 'bp-await' } }), 503, 'audit-unavailable')
    auditFails = false

    withdrawResult = { ok: false, code: 'not-awaiting', error: 'already decided concurrently' }
    expectRefusal(invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: authA, body: { action: 'withdraw', blueprint: 'bp-await' } }), 409, 'not-awaiting')

    withdrawResult = { ok: false, code: 'unknown', error: 'no staffing change bp-await' }
    expectRefusal(invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: authA, body: { action: 'withdraw', blueprint: 'bp-await' } }), 409, 'unknown')

    withdrawResult = { ok: false, code: 'unavailable', error: 'staffing executor is not ready' }
    expectRefusal(invoke(handler, { method: 'POST', url: '/__dsh_a2a/superagent/builder', headers: authA, body: { action: 'withdraw', blueprint: 'bp-await' } }), 409, 'unavailable')
  })
})
