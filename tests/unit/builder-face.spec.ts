// @vitest-environment node
/** #903 S1: the owner's user scope reads this host's team builders — the inventory and the builder sessions — and nothing else. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { registerBuilderFace } from '../../src/faces/builder.ts'
import { BuilderRequestStore } from '../../src/superagent/host/builder-requests.ts'
import { builderSessions, type InventoryInput } from '../../src/superagent/host/builder-tools.ts'
import { OWNER_DELEGATE_HEADER, OwnerDelegates, issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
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

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'builder-face-s2-'))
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
      ctx: { effect: (fn: () => unknown) => fn(), get: () => ({ browserPeer: { id: 'owner' }, admit: () => ({ rejection: 401 }) }) } as never,
      controlRoute: fn => fn,
      readJsonBody: (req, _res, use) => { use((req as unknown as { body?: Record<string, unknown> }).body ?? {}) },
      inventory,
      roster: () => [{ id: 'b1', live: true, joined: true }],
      requests: {
        store: reqStore,
        isBuilder: s => s === 'b1',
        deliver: (session, message) => {
          delivered.push({ session, message })
          events.push({ type: 'user/message', time: at.getTime(), data: message })
          return { ok: true }
        },
        eventsOf: s => (s === 'b1' ? events : []),
        statusOf: s => (s === 'b1' ? 'idle' : 'offline'),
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
