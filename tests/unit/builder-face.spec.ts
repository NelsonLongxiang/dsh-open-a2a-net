// @vitest-environment node
/** #903 S1: the owner's user scope reads this host's team builders — the inventory and the builder sessions — and nothing else. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { registerBuilderFace } from '../../src/faces/builder.ts'
import {
  BLUEPRINT_REVIEW_TTL_MS,
  BuilderRequestStore,
  delegateRequestIdFrom,
  evaluateBlueprintValidity,
  validateBlueprintReviewInput,
  validateBlueprintWithdrawInput,
} from '../../src/superagent/host/builder-requests.ts'
import { builderSessions, orgInventory, type InventoryInput } from '../../src/superagent/host/builder-tools.ts'
import type { StaffingEntry } from '../../src/superagent/host/staffing.ts'
import { OWNER_DELEGATE_HEADER, OwnerDelegates, issueOwnerDelegate, revokeOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import { configureOwnerDelegates } from '../../src/superagent/host/owner-proof.ts'
import type { UserMessage } from '@deepseek-ai/dsh-llm'

let dir = ''
const at = new Date('2026-11-25T00:00:00Z')

/** A team whose settings also carry things the inventory must never show. */
const inventory = (): InventoryInput => ({
  teams: [{
    ref: 't1',
    settings: {
      canvas: 'ops', router: 'r1', members: ['m1'], observers: [],
      approvers: ['m1'],
      sources: { a2a: true }, progressOff: false, decisionPush: true, reviewer: 'dsh/12345678',
      rules: [{ name: 'intake', text: 'take ops tickets', enabled: true }], dispatch: 'by skill',
      profiles: { m1: { role: 'runs deploys' } }, repos: { m1: 'owner/repo' }, acceptMode: 'auto',
      // Not in InventoryTeam's type: what a raw settings object also holds, and must not leak.
      apiKey: 'SECRET-KEY', allowed: { a2a: ['someone'] }, github: { allowed: ['acct'] }, mcp: { url: 'http://x' },
    } as never,
    revisions: { team: 3, dispatch: 1, 'member:m1': 2 },
    seatOf: s => (s === 'm1' ? 'seat-1' : undefined),
    children: [],
  }],
  canvases: [{ name: 'plain-bridge', members: [{ ref: 'free', kind: 'local' }, { ref: 'dsh/446ce672', kind: 'remote' }] }],
  sessions: ['r1', 'm1', 'b1', 'free'],
  unjoinedSessions: ['local-unjoined'],
  nameOf: s => ({ r1: 'Router', m1: 'Deployer', b1: '组队顾问', free: 'Spare', 'local-unjoined': 'NewLocal' } as Record<string, string>)[s] ?? s,
  presetOf: s => (s === 'b1' ? 'superagent-builder' : 'superagent-member'),
  seatNameOf: s => (s === 'm1' ? '部署席' : undefined),
  titlePinnedOf: s => s === 'r1',
  staffing: [
    { id: 'bp-1', state: 'awaiting', source: 'owner-local', at: at.toISOString(), ops: [{ op: 'member.add' }], by: { session: 'b1' } },
    { id: 'bp-0', state: 'done', source: 'owner-local', at: at.toISOString(), ops: [{ op: 'team.rules.set' }], by: { session: 'b1' } },
  ] as never,
})

describe('builderSessions', () => {
  it('lists builder sessions with their awaiting and drafted blueprints, and nothing else', () => {
    const rows = builderSessions({
      sessions: [{ id: 'b1', live: true, joined: true }, { id: 'm1', live: true, joined: true }, { id: 'b2', live: false, joined: false }],
      isBuilder: s => s.startsWith('b'),
      nameOf: s => (s === 'b1' ? '组队顾问' : s),
      staffing: [{ state: 'awaiting', by: { session: 'b1' } }, { state: 'done', by: { session: 'b1' } }, { state: 'awaiting', by: { session: 'other' } }],
    })
    expect(rows).toEqual([
      { session: 'b1', name: '组队顾问', live: true, joined: true, awaiting: 1, recent: 2 },
      { session: 'b2', name: 'b2', live: false, joined: false, awaiting: 0, recent: 0 },
    ])
  })
})

describe('orgInventory staffing (#903 plan)', () => {
  it('lists only the newest 20 blueprints and says how many the ledger holds, so a reader can tell it was cut short', () => {
    const entry = (i: number) => ({ id: 'bp-' + String(i), state: 'awaiting', source: 'owner-local', at: at.toISOString(), ops: [{ op: 'member.add' }] })
    const out = orgInventory({ ...inventory(), staffing: Array.from({ length: 25 }, (_, i) => entry(i)) as never })
    expect((out.staffing as Array<{ id: string }>).map(e => e.id)).toEqual(Array.from({ length: 20 }, (_, i) => 'bp-' + String(i + 5)))
    expect(out.staffingTotal).toBe(25)
    expect(orgInventory({ ...inventory(), staffing: [] }).staffingTotal).toBe(0)
    expect(orgInventory(inventory()).staffingTotal).toBe(2)
  })
})

describe('/__dsh_a2a/superagent/builder', () => {
  type Handler = (req: unknown, res: unknown) => void
  let handler: Handler = () => {}
  let token = ''
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'builder-face-'))
    const store = join(dir, 'owner-delegates.json')
    configureOwnerDelegates(new OwnerDelegates(store, join(dir, 'audit.jsonl'), () => at))
    token = issueOwnerDelegate(store, 'coordinator', 30, {
      read: p => { try { return readFileSync(p, 'utf8') } catch { return undefined } },
      write: (p, t) => { writeFileSync(p, t) },
      random: () => ({ token: `dshod_${'z'.repeat(40)}`, id: 'd1' }),
      now: () => at,
    }).token
    registerBuilderFace({ register: (row: { handler: Handler }) => { handler = row.handler; return () => {} } } as never, {
      ctx: { effect: (fn: () => unknown) => fn(), get: () => ({ browserPeer: { id: 'owner' }, admit: () => ({ rejection: 401 }) }) } as never,
      controlRoute: fn => fn,
      inventory,
      roster: () => [{ id: 'b1', live: true, joined: false }],
    })
  })
  afterEach(() => { configureOwnerDelegates(undefined); rmSync(dir, { recursive: true, force: true }) })

  const call = (method: string, url: string, headers: Record<string, string> = {}) => new Promise<{ status: number; body: Record<string, unknown>; text: string }>((resolve) => {
    let status = 0
    handler({ method, url, headers, socket: { localPort: 3080 } }, {
      writeHead: (s: number) => { status = s },
      end: (text: string) => { resolve({ status, body: JSON.parse(text) as Record<string, unknown>, text }) },
    })
  })

  it('refuses a caller with neither the browser owner nor a delegate', async () => {
    expect((await call('GET', '/__dsh_a2a/superagent/builder?view=inventory')).status).toBe(401)
  })

  it('view=inventory is the builder\'s inventory: teams, approvers, A2A settings, plain canvases, unjoined candidates, rule revisions — never credentials, admission, GitHub or MCP (#968 I3)', async () => {
    const out = await call('GET', '/__dsh_a2a/superagent/builder?view=inventory', { [OWNER_DELEGATE_HEADER]: token })
    expect(out.status).toBe(200)
    expect(out.body).toMatchObject({
      ok: true,
      teams: [{
        team: 't1', canvas: 'ops',
        router: { session: 'r1', name: 'Router', titlePinned: true },
        members: [{ seatId: 'seat-1', session: 'm1', role: 'runs deploys', seatNameSet: true, revision: 2 }],
        approvers: [{ session: 'm1', name: 'Deployer' }],
        a2aSettings: { sources: { a2a: true }, progressOff: false, decisionPush: true, reviewer: 'dsh/12345678' },
        rules: { teamRevision: 3, dispatchRevision: 1 },
      }],
      canvases: [{ canvas: 'plain-bridge', members: [{ member: 'free', kind: 'local', name: 'Spare' }, { member: 'dsh/446ce672', kind: 'remote' }] }],
    })
    expect((out.body.candidates as Array<{ session: string; joined: boolean }>).find(c => c.session === 'local-unjoined')).toMatchObject({ session: 'local-unjoined', name: 'NewLocal', joined: false })
    expect((out.body.staffing as Array<{ id: string }>).map(e => e.id)).toEqual(['bp-1', 'bp-0'])
    for (const leak of ['SECRET-KEY', 'someone', 'acct', 'http://x', 'apiKey', 'allowed', 'github', 'mcp']) expect(out.text).not.toContain(leak)
  })

  it('view=builders lists the builder sessions with their awaiting blueprints', async () => {
    const out = await call('GET', '/__dsh_a2a/superagent/builder?view=builders', { [OWNER_DELEGATE_HEADER]: token })
    expect(out.body).toEqual({ ok: true, builders: [{ session: 'b1', name: '组队顾问', live: true, joined: false, awaiting: 1, recent: 2 }] })
  })

  it('S1 writes nothing: any other method is 405; an unknown view is 400', async () => {
    expect((await call('POST', '/__dsh_a2a/superagent/builder', { [OWNER_DELEGATE_HEADER]: token })).status).toBe(405)
    expect((await call('GET', '/__dsh_a2a/superagent/builder?view=blueprints', { [OWNER_DELEGATE_HEADER]: token })).status).toBe(400)
  })
})

describe('/__dsh_a2a/superagent/builder (#903 S2 requests, answers, threads)', () => {
  type Handler = (req: unknown, res: unknown) => void
  let handler: Handler = () => {}
  let token = ''
  let delivered: Array<{ session: string; message: UserMessage }> = []
  let events: unknown[] = []
  let reqFile = ''
  let wake: () => Promise<void> = async () => {}
  let status: 'idle' | 'offline' = 'idle'
  let builders: string[] = []
  let warned: string[] = []

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'builder-face-s2-'))
    wake = async () => {}
    status = 'idle'
    builders = ['b1']
    warned = []
    reqFile = join(dir, 'builder-requests.json')
    const store = join(dir, 'owner-delegates.json')
    delivered = []
    events = []
    configureOwnerDelegates(new OwnerDelegates(store, join(dir, 'audit.jsonl'), () => at))
    token = issueOwnerDelegate(store, 'coordinator', 30, {
      read: p => { try { return readFileSync(p, 'utf8') } catch { return undefined } },
      write: (p, t) => { writeFileSync(p, t) },
      random: () => ({ token: `dshod_${'y'.repeat(40)}`, id: 'd2' }),
      now: () => at,
    }).token
    const reqStore = new BuilderRequestStore(reqFile, () => at)
    registerBuilderFace({ register: (row: { handler: Handler }) => { handler = row.handler; return () => {} } } as never, {
      ctx: { effect: (fn: () => unknown) => fn(), get: () => ({ browserPeer: { id: 'owner' }, admit: () => ({ rejection: 401 }) }), logger: () => ({ warn: (_format: string, error: string) => { warned.push(error) } }) } as never,
      controlRoute: fn => fn,
      readJsonBody: (req, _res, use) => { use((req as unknown as { body?: Record<string, unknown> }).body ?? {}) },
      inventory,
      roster: () => [{ id: 'b1', live: true, joined: true }],
      requests: {
        store: reqStore,
        isBuilder: s => builders.includes(s),
        awaken: async () => { await wake() },
        deliver: (session, message) => {
          delivered.push({ session, message })
          events.push({ type: 'user/message', time: at.getTime(), data: message })
          return { ok: true }
        },
        eventsOf: s => (s === 'b1' ? events : []),
        statusOf: s => (s === 'b1' ? status : 'offline'),
      },
    })
  })
  afterEach(() => { configureOwnerDelegates(undefined); rmSync(dir, { recursive: true, force: true }) })

  const call = (method: string, url: string, headers: Record<string, string> = {}, body?: Record<string, unknown>) =>
    new Promise<{ status: number; body: Record<string, unknown>; text: string }>((resolve) => {
      let status = 0
      handler({ method, url, headers, body, socket: { localPort: 3080 } }, {
        writeHead: (s: number) => { status = s },
        end: (text: string) => { resolve({ status, body: JSON.parse(text) as Record<string, unknown>, text }) },
      })
    })

  it('delivers request and answer with host owner-delegate source, persists thread, and reads replies without leaking unrelated turns', async () => {
    const auth = { [OWNER_DELEGATE_HEADER]: token }
    // Unrelated prior turn in builder session
    events.push({ type: 'user/message', time: at.getTime() - 10_000, data: { id: 'unrelated-1', source: { kind: 'user' }, content: [{ type: 'text', text: 'private chat' }] } })
    events.push({ type: 'assistant/message', time: at.getTime() - 9_000, data: { message: { content: [{ type: 'text', text: 'unrelated answer' }] } } })

    const created = await call('POST', '/__dsh_a2a/superagent/builder', auth, {
      action: 'request', builder: 'b1', scene: 'onboard-qa', plan: 'plan-q4', text: 'Draft a QA team blueprint',
    })
    expect(created.status).toBe(200)
    expect(created.body).toMatchObject({ ok: true, builder: 'b1', scene: 'onboard-qa', plan: 'plan-q4', delivered: true })
    const threadId = String(created.body.id)
    expect(threadId).toMatch(/^br-[0-9a-f]{8}$/)
    expect(delivered).toHaveLength(1)
    expect(delivered[0]!.message.source).toEqual({
      kind: 'owner-delegate', delegateId: 'd2', delegateName: 'coordinator', requestId: threadId, scene: 'onboard-qa', plan: 'plan-q4', turn: 'request',
    })

    // Builder asks a clarifying question, then an unrelated user turn happens, then delegate answers and builder drafts bp-1
    events.push({ type: 'assistant/message', time: at.getTime() + 1000, data: { message: { content: [{ type: 'text', text: 'Which repo should the QA member use?' }] } } })
    events.push({ type: 'user/message', time: at.getTime() + 2000, data: { id: 'unrelated-2', source: { kind: 'user' }, content: [{ type: 'text', text: 'side question' }] } })
    events.push({ type: 'assistant/message', time: at.getTime() + 2500, data: { message: { content: [{ type: 'text', text: 'side reply must not leak' }] } } })

    const answered = await call('POST', '/__dsh_a2a/superagent/builder', auth, {
      action: 'answer', id: threadId, text: 'Use owner/qa-repo',
    })
    expect(answered.status).toBe(200)
    expect(delivered).toHaveLength(2)
    expect(delivered[1]!.message.source).toMatchObject({ kind: 'owner-delegate', requestId: threadId, turn: 'answer' })
    events.push({ type: 'assistant/message', time: at.getTime() + 4000, data: { message: { content: [{ type: 'text', text: 'Drafted bp-1 for review.' }] } } })

    const view = await call('GET', `/__dsh_a2a/superagent/builder?view=thread&id=${threadId}`, auth)
    expect(view.status).toBe(200)
    const thread = view.body.thread as Record<string, any>
    expect(thread.messages).toHaveLength(2)
    expect((thread.replies as Array<{ text: string }>).map(r => r.text)).toEqual([
      'Which repo should the QA member use?',
      'Drafted bp-1 for review.',
    ])
    expect(thread.blueprints.map((b: { id: string }) => b.id)).toContain('bp-1')

    // Persistence across reload
    const reloaded = new BuilderRequestStore(reqFile, () => at)
    expect(reloaded.get(threadId)?.messages).toHaveLength(2)
  })

  it('answers a request whose builder fails while it is loaded, and logs why', async () => {
    const auth = { [OWNER_DELEGATE_HEADER]: token }
    const { id } = (await call('POST', '/__dsh_a2a/superagent/builder', auth, { action: 'request', builder: 'b1', scene: 'onboard-qa', text: 'Draft a QA team blueprint' })).body
    delivered = []
    wake = async () => { throw new Error('its log cannot be read') }
    for (const out of [
      await call('POST', '/__dsh_a2a/superagent/builder', auth, { action: 'request', builder: 'b1', scene: 'onboard-qa', text: 'And one more seat' }),
      await call('POST', '/__dsh_a2a/superagent/builder', auth, { action: 'answer', id, text: 'Two seats' }),
      await call('GET', `/__dsh_a2a/superagent/builder?view=thread&id=${String(id)}`, auth),
    ]) expect(out).toMatchObject({ status: 500, body: { ok: false, code: 'internal-error', error: 'internal error', next: expect.any(String) } })
    expect(delivered).toEqual([])
    expect(warned).toEqual(Array.from({ length: 3 }, () => 'Error: its log cannot be read'))
  })

  it('delivers nothing for a delegate revoked while the builder was being loaded', async () => {
    wake = async () => { revokeOwnerDelegate(join(dir, 'owner-delegates.json'), 'd2', { read: p => readFileSync(p, 'utf8'), write: (p, t) => { writeFileSync(p, t) }, now: () => at }) }
    expect(await call('POST', '/__dsh_a2a/superagent/builder', { [OWNER_DELEGATE_HEADER]: token }, { action: 'request', builder: 'b1', scene: 'onboard-qa', text: 'Draft a QA team blueprint' }))
      .toMatchObject({ status: 403, body: { ok: false, code: 'owner-delegate', next: expect.any(String) } })
    expect(delivered).toEqual([])
  })

  it('tells the owner of a builder that could not be loaded, and audits nothing for it', async () => {
    const auth = { [OWNER_DELEGATE_HEADER]: token }
    const { id } = (await call('POST', '/__dsh_a2a/superagent/builder', auth, { action: 'request', builder: 'b1', scene: 'onboard-qa', text: 'Draft a QA team blueprint' })).body
    const audited = readFileSync(join(dir, 'audit.jsonl'), 'utf8')
    delivered = []
    status = 'offline'
    for (const body of [{ action: 'request', builder: 'b1', scene: 'onboard-qa', text: 'And one more seat' }, { action: 'answer', id, text: 'Two seats' }]) {
      expect(await call('POST', '/__dsh_a2a/superagent/builder', auth, body)).toMatchObject({ status: 409, body: { ok: false, code: 'not-live', next: expect.any(String) } })
    }
    // One that is no builder any longer is refused as such.
    builders = []
    expect(await call('POST', '/__dsh_a2a/superagent/builder', auth, { action: 'answer', id, text: 'Two seats' })).toMatchObject({ status: 409, body: { ok: false, code: 'not-builder' } })
    expect([delivered, readFileSync(join(dir, 'audit.jsonl'), 'utf8')]).toEqual([[], audited])
  })

  it('validates method, auth, action, builder target, plan format, and unknown thread id', async () => {
    const auth = { [OWNER_DELEGATE_HEADER]: token }
    expect((await call('DELETE', '/__dsh_a2a/superagent/builder', auth)).status).toBe(405)
    expect((await call('POST', '/__dsh_a2a/superagent/builder', {}, { action: 'request', builder: 'b1', scene: 's', text: 't' })).status).toBe(401)
    expect((await call('POST', '/__dsh_a2a/superagent/builder', auth, { action: 'unknown' })).status).toBe(400)
    expect((await call('POST', '/__dsh_a2a/superagent/builder', auth, { action: 'request', builder: 'b1', scene: '', text: 't' })).status).toBe(400)
    expect((await call('POST', '/__dsh_a2a/superagent/builder', auth, { action: 'request', builder: 'b1', scene: 's', text: 't', plan: 'bad plan!' })).status).toBe(400)
    expect((await call('POST', '/__dsh_a2a/superagent/builder', auth, { action: 'request', builder: 'm1', scene: 's', text: 't' })).status).toBe(409)
    expect((await call('GET', '/__dsh_a2a/superagent/builder?view=thread', auth)).status).toBe(400)
    expect((await call('GET', '/__dsh_a2a/superagent/builder?view=thread&id=br-00000000', auth)).status).toBe(404)
    expect((await call('POST', '/__dsh_a2a/superagent/builder', auth, { action: 'answer', id: 'br-00000000', text: 'hi' })).status).toBe(404)
  })
})

describe('/__dsh_a2a/superagent/builder (#903 S3 blueprint diff, hash-bound review, withdraw)', () => {
  type Handler = (req: unknown, res: unknown) => void
  let handler: Handler = () => {}
  let tokenA = ''
  let tokenB = ''
  let reqFile = ''
  let auditFile = ''
  let reqStore!: BuilderRequestStore
  let browserOwner = false
  let nowMs = at.getTime()
  let ruleRev = 3
  let entries = new Map<string, StaffingEntry>()

  const makeEntry = (overrides: Partial<StaffingEntry> = {}): StaffingEntry => ({
    id: 'bp-s3',
    source: 'owner-local',
    by: { session: 'b1' },
    summary: 'Update ops rules',
    ops: [{ op: 'team.rules.set', params: { team: 't1', scope: 'team', value: [{ name: 'intake', text: 'new text', enabled: true }] } }],
    hash: 'a'.repeat(64),
    at: at.toISOString(),
    state: 'awaiting',
    cards: {},
    steps: [{ op: 'team.rules.set', state: 'pending' }],
    bases: { 't1|team': 3 },
    ...overrides,
  })

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'builder-face-s3-'))
    reqFile = join(dir, 'builder-requests.json')
    auditFile = join(dir, 'audit.jsonl')
    nowMs = at.getTime()
    ruleRev = 3
    browserOwner = false
    entries = new Map([['bp-s3', makeEntry()]])
    const store = join(dir, 'owner-delegates.json')
    configureOwnerDelegates(new OwnerDelegates(store, auditFile, () => new Date(nowMs)))
    tokenA = issueOwnerDelegate(store, 'coord-a', 30, {
      read: p => { try { return readFileSync(p, 'utf8') } catch { return undefined } },
      write: (p, t) => { writeFileSync(p, t) },
      random: () => ({ token: `dshod_${'a'.repeat(40)}`, id: 'da' }),
      now: () => at,
    }).token
    tokenB = issueOwnerDelegate(store, 'coord-b', 30, {
      read: p => { try { return readFileSync(p, 'utf8') } catch { return undefined } },
      write: (p, t) => { writeFileSync(p, t) },
      random: () => ({ token: `dshod_${'b'.repeat(40)}`, id: 'db' }),
      now: () => at,
    }).token
    reqStore = new BuilderRequestStore(reqFile, () => new Date(nowMs))
    registerBuilderFace({ register: (row: { handler: Handler }) => { handler = row.handler; return () => {} } } as never, {
      ctx: { effect: (fn: () => unknown) => fn(), get: () => ({ browserPeer: { id: 'owner' }, admit: () => (browserOwner ? { peer: { id: 'owner' } } : { rejection: 401 }) }) } as never,
      controlRoute: fn => fn,
      readJsonBody: (req, _res, use) => { use((req as unknown as { body?: Record<string, unknown> }).body ?? {}) },
      inventory,
      roster: () => [{ id: 'b1', live: true, joined: true }],
      requests: {
        store: reqStore,
        isBuilder: s => s === 'b1',
        deliver: () => ({ ok: true }),
        eventsOf: () => [],
        statusOf: () => 'idle',
      },
      blueprints: {
        getEntry: id => entries.get(id),
        teamRules: ref => (ref === 't1' ? { canvas: 'ops', rules: [{ name: 'intake', text: 'take ops tickets', enabled: true }], dispatch: 'by skill' } : undefined),
        // #968 I2 (#1040 review): the page gets the host's current canvases and sessions too, like the builder's own tool.
        diffContext: () => ({ canvases: { plain: ['member-a', 'member-b'] }, sessions: { 'joined-s': { joined: true, titlePinned: false } } }),
        ruleRevision: (teamId, scope) => (teamId === 't1' && scope === 'team' ? ruleRev : undefined),
        withdraw: (id, reason) => {
          const entry = entries.get(id)
          if (entry === undefined) return { ok: false, code: 'unknown', error: `no staffing change ${id}` }
          if (entry.state !== 'awaiting') return { ok: false, code: 'not-awaiting', error: `change ${id} is ${entry.state}` }
          entry.state = 'withdrawn'
          if (reason !== undefined && reason !== '') entry.reason = reason
          return { ok: true, entry }
        },
        now: () => nowMs,
        hostIdentity: () => ({ id: 'dsh@a1b2c3d4' }),
      },
    })
  })
  afterEach(() => { configureOwnerDelegates(undefined); rmSync(dir, { recursive: true, force: true }) })

  const call = (method: string, url: string, headers: Record<string, string> = {}, body?: Record<string, unknown>) =>
    new Promise<{ status: number; body: Record<string, unknown>; text: string }>((resolve) => {
      let status = 0
      handler({ method, url, headers, body, socket: { localPort: 3080 } }, {
        writeHead: (s: number) => { status = s },
        end: (text: string) => { resolve({ status, body: JSON.parse(text) as Record<string, unknown>, text }) },
      })
    })

  it('view=standing-preview (#852 B0) compares a hypothetical record with the blueprint, says it is not an authorization, and writes and runs nothing', async () => {
    const hash = 'a'.repeat(64)
    entries.set('bp-seat', makeEntry({ id: 'bp-seat', hash, ops: [{ op: 'session.seatName.set', params: { session: 'session-m1', name: 'Docs seat' } }], steps: [{ op: 'session.seatName.set', state: 'pending' }] }))
    const record = { version: 1, id: 'auth-1', proposalDigest: hash, host: { id: 'dsh@a1b2c3d4', generation: 'g1' }, builder: { session: 'b1', generation: 'bg1' }, action: 'session.seatName.set', target: { session: 'session-m1', sessionGeneration: 'sg1', resourceRevision: 'r1' }, params: { name: 'Docs seat' }, notBefore: nowMs - 1000, expiresAt: nowMs + 60_000, maxUses: 1, rate: { max: 1, windowMs: 60_000 }, confirmation: { by: 'browser-owner', challenge: 'ch-1', digest: hash } }
    const before = JSON.stringify([...entries.values()])
    const out = await call('GET', '/__dsh_a2a/superagent/builder?view=standing-preview&id=bp-seat&authorization=' + encodeURIComponent(JSON.stringify(record)), { [OWNER_DELEGATE_HEADER]: tokenA })
    expect(out.status).toBe(200)
    const preview = out.body.preview as { verdict: string; wouldExecute: boolean; standingAuthorization: string; notice: string; checks: Array<{ id: string; status: string }> }
    // This host reads no store, builder binding, generation or per-key revision, so those are unprovable and it is never a match here.
    expect(preview).toMatchObject({ preview: true, verdict: 'unprovable', wouldExecute: false, standingAuthorization: 'off' })
    expect(preview.notice).toContain('not an authorization')
    expect(preview.checks.filter(c => c.status === 'unprovable').map(c => c.id).sort()).toEqual(['builder-binding', 'host-binding', 'record-state', 'target-version'])
    expect(preview.checks.filter(c => c.status === 'fail')).toEqual([])
    expect(JSON.stringify([...entries.values()])).toBe(before)
    const wrong = await call('GET', '/__dsh_a2a/superagent/builder?view=standing-preview&id=bp-seat&authorization=' + encodeURIComponent(JSON.stringify({ ...record, host: { id: 'dsh@ffffffff', generation: 'g1' } })), { [OWNER_DELEGATE_HEADER]: tokenA })
    expect((wrong.body.preview as { verdict: string }).verdict).toBe('mismatch')
    const none = await call('GET', '/__dsh_a2a/superagent/builder?view=standing-preview&id=bp-seat', { [OWNER_DELEGATE_HEADER]: tokenA })
    expect((none.body.preview as { verdict: string; checks: Array<{ id: string }> }).verdict).toBe('mismatch')
    expect((none.body.preview as { checks: Array<{ id: string }> }).checks).toHaveLength(1)
  })

  it('view=standing-preview has the blueprint view\'s visibility: no caller is 401, an unknown blueprint is 404, a missing id is 400, and POST cannot reach it', async () => {
    expect((await call('GET', '/__dsh_a2a/superagent/builder?view=standing-preview&id=bp-s3')).status).toBe(401)
    expect((await call('GET', '/__dsh_a2a/superagent/builder?view=standing-preview&id=nope', { [OWNER_DELEGATE_HEADER]: tokenA })).status).toBe(404)
    expect((await call('GET', '/__dsh_a2a/superagent/builder?view=standing-preview', { [OWNER_DELEGATE_HEADER]: tokenA })).status).toBe(400)
    const post = await call('POST', '/__dsh_a2a/superagent/builder', { [OWNER_DELEGATE_HEADER]: tokenA }, { action: 'standing-preview', blueprint: 'bp-s3' })
    expect(post.status).toBeGreaterThanOrEqual(400)
  })

  it('the owner\'s blueprint page shows the current canvas and session state in the diff (#968 I2)', async () => {
    entries.set('bp-ctx', makeEntry({ id: 'bp-ctx', ops: [{ op: 'session.join', params: { session: 'joined-s' } }, { op: 'canvas.member.remove', params: { canvas: 'plain', member: 'member-a' } }] }))
    const shown = await call('GET', '/__dsh_a2a/superagent/builder?view=blueprint&id=bp-ctx', { [OWNER_DELEGATE_HEADER]: tokenA })
    expect(shown.status).toBe(200)
    const diff = (shown.body.blueprint as { diff: string[] }).diff
    expect(diff[0]).toContain('现在：已入网')
    expect(diff[1]).toContain('现在：member-a、member-b')
    expect(diff[1]!.split('\n')[2]).toBe('   改为：member-b')
  })

  it('reads blueprint diff, hash, thread link, records hash-bound review without executing, and persists across reload', async () => {
    const authA = { [OWNER_DELEGATE_HEADER]: tokenA }
    // Request a thread and record the exact immutable blueprint-to-thread binding
    const reqOut = await call('POST', '/__dsh_a2a/superagent/builder', authA, {
      action: 'request', builder: 'b1', scene: 'rules-update', plan: 'plan-s3', text: 'Update team rules',
    })
    expect(reqOut.status).toBe(200)
    const threadId = String(reqOut.body.id)
    expect(reqStore.bindBlueprint('bp-s3', threadId, 'b1')).toBe(true)

    const shown = await call('GET', '/__dsh_a2a/superagent/builder?view=blueprint&id=bp-s3', authA)
    expect(shown.status).toBe(200)
    const bp = shown.body.blueprint as Record<string, any>
    expect(bp.id).toBe('bp-s3')
    expect(bp.sha256).toBe('a'.repeat(64))
    expect(bp.threadId).toBe(threadId)
    expect(bp.plan).toBe('plan-s3')
    expect(bp.review).toBeNull()
    expect(bp.validity).toEqual({ valid: true, expired: false, staleRules: [], reasons: [] })
    expect(bp.diff[0]).toContain('take ops tickets')
    expect(bp.diff[0]).toContain('new text')

    // Hash mismatch is refused 409
    const badHash = await call('POST', '/__dsh_a2a/superagent/builder', authA, {
      action: 'review', blueprint: 'bp-s3', sha256: 'b'.repeat(64), verdict: 'pass',
    })
    expect(badHash.status).toBe(409)
    expect(badHash.body.code).toBe('hash-mismatch')
    expect(badHash.body.currentSha256).toBe('a'.repeat(64))

    // Matching hash records review; blueprint remains awaiting and unagreed (never executes!)
    const reviewed = await call('POST', '/__dsh_a2a/superagent/builder', authA, {
      action: 'review', blueprint: 'bp-s3', sha256: 'a'.repeat(64), verdict: 'pass', notes: 'LGTM',
    })
    expect(reviewed.status).toBe(200)
    expect(reviewed.body.review).toMatchObject({ blueprint: 'bp-s3', sha256: 'a'.repeat(64), verdict: 'pass', notes: 'LGTM', reviewer: { id: 'da', name: 'coord-a' } })
    expect(entries.get('bp-s3')?.state).toBe('awaiting')
    expect(entries.get('bp-s3')?.agreed).toBeUndefined()

    // Audit line written
    const audit = readFileSync(auditFile, 'utf8')
    expect(audit).toContain('builder.review')

    // Persistence across store reload + reviewStale flips true if hash changes
    const reloaded = new BuilderRequestStore(reqFile, () => new Date(nowMs))
    expect(reloaded.reviewOf('bp-s3')?.verdict).toBe('pass')
    entries.set('bp-s3', makeEntry({ hash: 'c'.repeat(64) }))
    const afterMutation = await call('GET', '/__dsh_a2a/superagent/builder?view=blueprint&id=bp-s3', authA)
    expect((afterMutation.body.blueprint as Record<string, unknown>).reviewStale).toBe(true)
  })

  it('refuses review when blueprint is expired (>72h), rule revision drifted, or no longer awaiting', async () => {
    const authA = { [OWNER_DELEGATE_HEADER]: tokenA }

    // Rule revision moved -> 409 stale-rules
    ruleRev = 4
    const stale = await call('POST', '/__dsh_a2a/superagent/builder', authA, {
      action: 'review', blueprint: 'bp-s3', sha256: 'a'.repeat(64), verdict: 'pass',
    })
    expect(stale.status).toBe(409)
    expect(stale.body.code).toBe('stale-rules')
    ruleRev = 3

    // Expired (>72h) -> 409 expired
    nowMs = at.getTime() + BLUEPRINT_REVIEW_TTL_MS + 1000
    const expired = await call('POST', '/__dsh_a2a/superagent/builder', authA, {
      action: 'review', blueprint: 'bp-s3', sha256: 'a'.repeat(64), verdict: 'pass',
    })
    expect(expired.status).toBe(409)
    expect(expired.body.code).toBe('expired')
    nowMs = at.getTime()

    // Non-awaiting -> 409 not-awaiting
    entries.set('bp-s3', makeEntry({ state: 'done' }))
    const done = await call('POST', '/__dsh_a2a/superagent/builder', authA, {
      action: 'review', blueprint: 'bp-s3', sha256: 'a'.repeat(64), verdict: 'pass',
    })
    expect(done.status).toBe(409)
    expect(done.body.code).toBe('not-awaiting')
  })

  it('allows only the explicitly bound requesting delegate to withdraw; isolates multi-thread same-builder blueprints and fails closed when unbound', async () => {
    const authA = { [OWNER_DELEGATE_HEADER]: tokenA }
    const authB = { [OWNER_DELEGATE_HEADER]: tokenB }

    entries.set('bp-a', makeEntry({ id: 'bp-a', at: '2026-11-25T00:01:00Z' }))
    entries.set('bp-b', makeEntry({ id: 'bp-b', at: '2026-11-25T00:02:00Z' }))
    entries.set('bp-unbound', makeEntry({ id: 'bp-unbound', at: '2026-11-25T00:03:00Z' }))

    // Delegate A opens thread A on builder b1, Delegate B opens thread B on the SAME builder b1
    const reqA = await call('POST', '/__dsh_a2a/superagent/builder', authA, {
      action: 'request', builder: 'b1', scene: 'cleanup-a', text: 'Draft blueprint A',
    })
    expect(reqA.status).toBe(200)
    const threadA = String(reqA.body.id)

    const reqB = await call('POST', '/__dsh_a2a/superagent/builder', authB, {
      action: 'request', builder: 'b1', scene: 'cleanup-b', text: 'Draft blueprint B',
    })
    expect(reqB.status).toBe(200)
    const threadB = String(reqB.body.id)

    // Without exact durable binding, BOTH delegates are refused 403 even though both have earlier threads on b1
    for (const auth of [authA, authB]) {
      const unbound = await call('POST', '/__dsh_a2a/superagent/builder', auth, { action: 'withdraw', blueprint: 'bp-unbound' })
      expect(unbound.status).toBe(403)
      expect(unbound.body.code).toBe('not-requester')
    }
    expect(entries.get('bp-unbound')?.state).toBe('awaiting')

    // Host records immutable exact bindings for bp-a -> threadA and bp-b -> threadB
    expect(reqStore.bindBlueprint('bp-a', threadA, 'b1')).toBe(true)
    expect(reqStore.bindBlueprint('bp-b', threadB, 'b1')).toBe(true)
    // Rebinding an already-bound blueprint to another thread is refused (write-once immutability)
    expect(reqStore.bindBlueprint('bp-a', threadB, 'b1')).toBe(false)
    // Cross-builder mismatch is refused
    expect(reqStore.bindBlueprint('bp-unbound', threadA, 'b-other')).toBe(false)
    // Reload from disk preserves exact immutable bindings
    const reloaded = new BuilderRequestStore(reqFile, () => new Date(nowMs))
    expect(reloaded.boundThreadForBlueprint('bp-a', 'b1')?.id).toBe(threadA)
    expect(reloaded.boundThreadForBlueprint('bp-b', 'b1')?.id).toBe(threadB)
    expect(reloaded.boundThreadForBlueprint('bp-unbound', 'b1')).toBeUndefined()

    // Multi-thread same-builder isolation: Delegate B cannot withdraw bp-a; Delegate A cannot withdraw bp-b
    const bOnA = await call('POST', '/__dsh_a2a/superagent/builder', authB, { action: 'withdraw', blueprint: 'bp-a' })
    expect(bOnA.status).toBe(403)
    expect(bOnA.body.code).toBe('not-requester')
    const aOnB = await call('POST', '/__dsh_a2a/superagent/builder', authA, { action: 'withdraw', blueprint: 'bp-b' })
    expect(aOnB.status).toBe(403)
    expect(aOnB.body.code).toBe('not-requester')
    expect(entries.get('bp-a')?.state).toBe('awaiting')
    expect(entries.get('bp-b')?.state).toBe('awaiting')

    // Each delegate can withdraw only its own bound blueprint
    const okA = await call('POST', '/__dsh_a2a/superagent/builder', authA, {
      action: 'withdraw', blueprint: 'bp-a', reason: 'superseded',
    })
    expect(okA.status).toBe(200)
    expect(okA.body).toEqual({ ok: true, id: 'bp-a', state: 'withdrawn', reason: 'superseded' })
    expect(entries.get('bp-a')?.state).toBe('withdrawn')

    // Second withdraw -> 409 not-awaiting
    const again = await call('POST', '/__dsh_a2a/superagent/builder', authA, { action: 'withdraw', blueprint: 'bp-a' })
    expect(again.status).toBe(409)
    expect(again.body.code).toBe('not-awaiting')

    // Delegate B withdraws bp-b
    const okB = await call('POST', '/__dsh_a2a/superagent/builder', authB, { action: 'withdraw', blueprint: 'bp-b' })
    expect(okB.status).toBe(200)
    expect(entries.get('bp-b')?.state).toBe('withdrawn')

    // Browser owner (not a delegate) can still withdraw unbound bp-unbound
    browserOwner = true
    const ownerWithdraw = await call('POST', '/__dsh_a2a/superagent/builder', {}, { action: 'withdraw', blueprint: 'bp-unbound', reason: 'owner cleanup' })
    expect(ownerWithdraw.status).toBe(200)
    expect(entries.get('bp-unbound')?.state).toBe('withdrawn')
  })

  it('extracts active delegate request id only when the latest non-neutral user turn is owner-delegate', () => {
    expect(delegateRequestIdFrom([
      { type: 'user/message', data: { source: { kind: 'owner-delegate', requestId: 'br-1111' } } },
    ])).toBe('br-1111')
    // A subsequent owner human turn clears delegate attribution
    expect(delegateRequestIdFrom([
      { type: 'user/message', data: { source: { kind: 'owner-delegate', requestId: 'br-1111' } } },
      { type: 'user/message', data: { source: { kind: 'user' } } },
    ])).toBeUndefined()
    // Latest delegate turn wins over an earlier delegate turn on the same builder session
    expect(delegateRequestIdFrom([
      { type: 'user/message', data: { source: { kind: 'owner-delegate', requestId: 'br-1111' } } },
      { type: 'user/message', data: { source: { kind: 'owner-delegate', requestId: 'br-2222' } } },
    ])).toBe('br-2222')
  })

  it('validates blueprint review and withdraw inputs and validity helper', () => {
    expect(validateBlueprintReviewInput({ blueprint: '', sha256: 'a'.repeat(64), verdict: 'pass' }).ok).toBe(false)
    expect(validateBlueprintReviewInput({ blueprint: 'bp-1', sha256: 'short', verdict: 'pass' }).ok).toBe(false)
    expect(validateBlueprintReviewInput({ blueprint: 'bp-1', sha256: 'a'.repeat(64), verdict: 'approve' }).ok).toBe(false)
    expect(validateBlueprintWithdrawInput({ blueprint: '' }).ok).toBe(false)
    const v = evaluateBlueprintValidity(
      { at: '2026-11-20T00:00:00Z', bases: { 't1|team': 1 } },
      () => 2,
      Date.parse('2026-11-25T00:00:00Z'),
    )
    expect(v.valid).toBe(false)
    expect(v.expired).toBe(true)
    expect(v.staleRules).toEqual(['t1|team (r1 -> r2)'])
  })
})
