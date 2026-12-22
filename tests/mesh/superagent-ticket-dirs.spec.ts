// @vitest-environment node
/** #1420 slice 1: the owner's read-only ticket-directory view, over real HTTP and a real directory tree. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { request } from 'node:http'
import { mkdirSync, rmSync, writeFileSync, existsSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { LayoutStore } from '../../src/layout-store.ts'
import { registerAdminFaces } from '../../src/faces/admin.ts'
import { liveSeatCwds, registerSuperagentFaces, superagentFaceRefusalNext, type SuperagentFaceDeps } from '../../src/faces/superagent.ts'
import { OWNER_DELEGATE_HEADER } from '../../src/superagent/host/owner-delegate.ts'
import { TicketDirRetirer, type TicketDirRetireReport } from '../../src/superagent/host/ticket-dir-retire.ts'
import { ticketDirPurger } from '../../src/superagent/host/ticket-dir-purge.ts'
import { ticketDirsView, type TicketLedgerEntry } from '../../src/superagent/host/ticket-dirs.ts'
import { configureOwnerDelegates } from '../../src/superagent/host/owner-proof.ts'
import { TaskLedger } from '../../src/task-ledger.ts'
import { MockGuiConnection } from './harness.ts'

const ORIGIN = 'https://dsh.example.test:18443'
const PATH = '/__dsh_a2a/superagent/ticket-dirs'
const contexts: Context[] = []
const dirs: string[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const OPEN = 'a'.repeat(32), ENDED = 'b'.repeat(32), ARCHIVED = 'c'.repeat(32), STRAY = 'd'.repeat(32), WORKTREE = 'e'.repeat(32)

async function fixture(extra: Partial<SuperagentFaceDeps> = {}) {
  const ws = mkdtempSync(join(tmpdir(), 'a2a-ticket-dirs-route-'))
  dirs.push(ws)
  for (const name of [OPEN, ENDED, ARCHIVED, STRAY, 'project']) mkdirSync(join(ws, name))
  mkdirSync(join(ws, 'project', '.worktrees', WORKTREE), { recursive: true })
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(MockGuiConnection, { origin: ORIGIN })
  const forEach = vi.fn((visit: (ticket: { id: string; ended?: { at: string; outcome: string } }) => void) => {
    visit({ id: OPEN })
    visit({ id: ENDED, ended: { at: '2026-12-10T00:00:00.000Z', outcome: 'completed' } })
  })
  const archivedTickets = vi.fn(() => new Map([[ARCHIVED, { endedAt: '2026-11-01T00:00:00.000Z', outcome: 'dropped' }]]))
  const capturedWorkspaces = vi.fn((): string[] => [])
  const team = { store: { tickets: { forEach } }, archivedTickets, executor: { capturedWorkspaces }, decide: vi.fn() }
  const sessionNodes = new Map<string, unknown>([
    ['session-member', { session: { header: { cwd: ws } } }],
    ['session-headerless', { session: {} }],
  ])
  const deps = {
    ctx, config: { team: 'dsh' }, superagentHost: team, sessionNodes,
    superagentTeams: { get: () => team, rows: () => [{ id: '', primary: true, open: false }], all: () => [team], decisionCards: () => [], health: () => [] },
    controlRoute: (handler: (req: IncomingMessage, res: ServerResponse) => void) => (req: IncomingMessage, res: ServerResponse) => {
      if (req.headers['x-fixture-control-denied'] === '1') { res.writeHead(403, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, code: 'control-refused' })); return }
      handler(req, res)
    },
    readJsonBody: (req: IncomingMessage, _res: ServerResponse, use: (body: Record<string, unknown>) => void) => {
      let body = ''; req.on('data', part => { body += String(part) }); req.on('end', () => use(JSON.parse(body)))
    },
    seatCwds: () => liveSeatCwds(sessionNodes as never),
    ...extra,
  } as unknown as SuperagentFaceDeps
  registerSuperagentFaces(ctx.webServer, deps)
  const send = (path: string, body?: Record<string, unknown>, headers: Record<string, string> = {}) => new Promise<{ status: number; text: string; data: any }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: ctx.webServer.port, path, method: body === undefined ? 'GET' : 'POST',
      headers: { host: new URL(ORIGIN).host, origin: ORIGIN, 'content-type': 'application/json', cookie: 'dsh-auth-test=1', ...headers } }, (res) => {
      let text = ''; res.on('data', part => { text += String(part) }); res.on('end', () => { let data: unknown; try { data = JSON.parse(text) } catch { data = text }; resolve({ status: res.statusCode!, text, data }) })
    })
    req.once('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body))
  })
  return { ws, ctx, send, reads: [forEach, archivedTickets, capturedWorkspaces] }
}

describe('#1420 GET /__dsh_a2a/superagent/ticket-dirs', () => {
  it('opens only to the browser owner and reads nothing before that', async () => {
    const f = await fixture()
    const blocked = await f.send(PATH, undefined, { 'x-fixture-control-denied': '1' })
    const unauthenticated = await f.send(PATH, undefined, { cookie: '', 'x-api-key': 'fixture-key' })
    const nonOwner = await f.send(PATH, undefined, { cookie: 'fixture-api-operator=1' })
    const write = await f.send(PATH, {})
    expect([blocked.status, unauthenticated.status, nonOwner.status, write.status]).toEqual([403, 401, 403, 405])
    expect(write.data).toMatchObject({ ok: false, code: 'method' })
    for (const read of f.reads) expect(read).not.toHaveBeenCalled()
  })

  it('refuses an owner delegate header without browser login', async () => {
    const f = await fixture()
    configureOwnerDelegates({
      check: token => token === 'fixture-owner-delegate' ? { ok: true, id: 'd-fixture', name: 'fixture-delegate' } : { ok: false, reason: 'unknown' },
      audit: vi.fn(() => true),
    })
    try {
      const delegated = await f.send(PATH, undefined, { cookie: '', [OWNER_DELEGATE_HEADER]: 'fixture-owner-delegate' })
      expect(delegated).toMatchObject({ status: 401, data: { ok: false, code: 'owner-proof' } })
      for (const read of f.reads) expect(read).not.toHaveBeenCalled()
    } finally {
      configureOwnerDelegates(undefined)
    }
  })

  it('lists the ticket directories under a live seat\'s cwd, classified against live and archived tickets', async () => {
    const f = await fixture()
    const reply = await f.send(PATH)
    expect(reply.status).toBe(200)
    const byId = Object.fromEntries((reply.data.rows as { ticketId: string }[]).map(row => [row.ticketId, row]))
    expect(byId[OPEN]).toEqual({ ticketId: OPEN, path: join(f.ws, OPEN), root: f.ws, layout: 'root', state: 'open', team: '' })
    expect(byId[ENDED]).toMatchObject({ layout: 'root', state: 'ended', team: '', endedAt: '2026-12-10T00:00:00.000Z', outcome: 'completed' })
    expect(byId[ARCHIVED]).toMatchObject({ layout: 'root', state: 'ended', endedAt: '2026-11-01T00:00:00.000Z', outcome: 'dropped' })
    expect(byId[STRAY]).toEqual({ ticketId: STRAY, path: join(f.ws, STRAY), root: f.ws, layout: 'root', state: 'unknown' })
    expect(byId[WORKTREE]).toMatchObject({ path: join(f.ws, 'project', '.worktrees', WORKTREE), layout: 'worktree', state: 'unknown' })
    expect(reply.data.counts).toEqual({ total: 5, open: 1, ended: 2, unknown: 2, root: 4, worktree: 1, ticketDir: 0 })
    expect(reply.data.roots).toEqual([{ path: f.ws, readable: true, entries: 5, ticketDirs: 5 }])
    expect(reply.data.truncated).toBe(false)
    expect(typeof reply.data.at).toBe('string')
  })

  it('validates limit, cuts the rows at it and keeps the counts whole', async () => {
    const f = await fixture()
    for (const bad of ['0', '-1', 'abc', '5001', '1.5']) {
      const refused = await f.send(`${PATH}?limit=${bad}`)
      expect(refused).toMatchObject({ status: 400, data: { ok: false, code: 'ticket-dirs-limit', next: superagentFaceRefusalNext('ticket-dirs-limit') } })
    }
    const cut = await f.send(`${PATH}?limit=2`)
    expect(cut.status).toBe(200)
    expect(cut.data.rows).toHaveLength(2)
    expect(cut.data).toMatchObject({ truncated: true, counts: { total: 5 } })
  })

  it('puts the last retirement pass beside each row: what it decided and what its purge took (#1420 slices 2b, 2c)', async () => {
    let ws = ''
    const report = (): TicketDirRetireReport => ({
      mode: 'act', at: '2026-12-16T00:00:00.000Z', finishedAt: '2026-12-16T00:00:01.000Z', processScan: true,
      counts: { total: 2, planned: 0, done: 1, skipped: 0, failed: 0, blocked: 0, byAction: { 'note-end': 1 }, kept: {} },
      rows: [
        { ticketId: ENDED, path: join(ws, ENDED), layout: 'root', action: 'note-end', reason: '', status: 'done', detail: '' },
        { ticketId: OPEN, path: join(ws, OPEN), layout: 'root', action: 'keep', reason: 'open', status: 'kept', detail: '' },
      ],
      purge: {
        mode: 'act',
        counts: { directories: 1, planned: 0, done: 1, skipped: 0, failed: 0, kept: { tracked: 1 }, removedEntries: 9, freedBytes: 4096 },
        rows: [
          { ticketId: ENDED, path: join(ws, ENDED), reason: '', targets: [
            { class: 'middleware', path: join(ws, ENDED, 'node_modules'), repo: '', status: 'done', detail: '', removedEntries: 9, freedBytes: 4096 },
            { class: 'tmp', path: join(ws, ENDED, 'tmp'), repo: join(ws, ENDED), status: 'kept', detail: 'tracked', removedEntries: 0, freedBytes: 0 },
          ] },
          { ticketId: OPEN, path: join(ws, OPEN), reason: 'open', targets: [] },
        ],
      },
    })
    const f = await fixture({ ticketDirRetire: report })
    ws = f.ws
    const reply = await f.send(PATH)
    expect(reply.status).toBe(200)
    const byId = Object.fromEntries((reply.data.rows as { ticketId: string }[]).map(row => [row.ticketId, row]))
    expect(byId[ENDED]).toMatchObject({
      retire: { action: 'note-end', status: 'done' },
      purge: { targets: [
        { class: 'middleware', path: join(ws, ENDED, 'node_modules'), status: 'done', removedEntries: 9, freedBytes: 4096 },
        { class: 'tmp', path: join(ws, ENDED, 'tmp'), status: 'kept', detail: 'tracked' },
      ] },
    })
    expect(byId[ENDED].purge.targets[1]).not.toHaveProperty('removedEntries')
    expect(byId[OPEN]).toMatchObject({ retire: { action: 'keep', status: 'kept', reason: 'open' }, purge: { reason: 'open' } })
    expect(byId[STRAY]).not.toHaveProperty('retire')
    expect(byId[STRAY]).not.toHaveProperty('purge')
    expect(reply.data.retire).toMatchObject({ mode: 'act', processScan: true, counts: { done: 1 } })
    expect(reply.data.purge).toEqual({ mode: 'act', counts: { directories: 1, planned: 0, done: 1, skipped: 0, failed: 0, kept: { tracked: 1 }, removedEntries: 9, freedBytes: 4096 } })
    // Without the purge, no purge is shown.
    const g = await fixture({ ticketDirRetire: () => ({ ...report(), purge: undefined }) })
    ws = g.ws
    const bare = await g.send(PATH)
    expect(bare.data).not.toHaveProperty('purge')
    expect((bare.data.rows as Record<string, unknown>[]).some(row => 'purge' in row)).toBe(false)
  })

  it('shows the latest real pass and stops reporting prior removals on a repeat pass', async () => {
    let retirer: TicketDirRetirer | undefined
    const f = await fixture({ ticketDirRetire: () => retirer?.report() })
    const root = realpathSync(f.ws)
    const path = join(root, ENDED)
    mkdirSync(join(path, 'node_modules'))
    writeFileSync(join(path, 'node_modules', 'rebuild.js'), 'generated')
    writeFileSync(join(path, 'notes.md'), 'keep')
    const ledger = new Map<string, TicketLedgerEntry>([[ENDED, { state: 'ended', team: '', createdAt: '2026-12-10T00:00:00.000Z', endedAt: '2026-12-10T01:00:00.000Z', outcome: 'completed' }]])
    let now = Date.now() + 72 * 3_600_000
    retirer = new TicketDirRetirer({
      mode: () => 'report',
      rows: () => ticketDirsView({ roots: [root], ledger, limit: 5000, now: new Date(now).toISOString() }).rows,
      seatCwds: () => [], processIds: async () => new Set(), scheduledIds: async () => new Set(), now: () => now,
      purge: ticketDirPurger(() => 'act'),
    })
    const first = await retirer.pass()
    expect(first?.purge?.counts).toMatchObject({ done: 1, removedEntries: 2 })
    const initial = await f.send(PATH)
    expect(initial.status).toBe(200)
    expect(initial.data.purge.counts).toMatchObject({ done: 1, removedEntries: 2 })
    expect(initial.data.rows.find((r: { ticketId: string }) => r.ticketId === ENDED)?.purge.targets).toMatchObject([{ status: 'done', removedEntries: 2 }])
    now += 1
    await retirer.pass()
    const next = await f.send(PATH)
    expect(next.status).toBe(200)
    expect(next.data.purge.counts).toMatchObject({ done: 0, removedEntries: 0, freedBytes: 0 })
    expect(next.data.rows.find((r: { ticketId: string }) => r.ticketId === ENDED)?.purge).toMatchObject({ reason: 'nothing-to-purge' })
    expect(retirer.state().purge).toMatchObject({ purgedToday: 1, freedBytesToday: first!.purge!.counts.freedBytes })
    expect(existsSync(join(path, 'node_modules'))).toBe(false)
    expect(readFileSync(join(path, 'notes.md'), 'utf8')).toBe('keep')
  }, 60_000)

  it('exposes multi-pass and UTC cross-day counters on GET /__dsh_a2a/state alongside the directory view, and omits ticketDirs when off', async () => {
    const DAY = 24 * 3_600_000, HOUR = 3_600_000
    const T1 = '1'.repeat(32), T2 = '2'.repeat(32), T3 = '3'.repeat(32)
    let retirer: TicketDirRetirer | undefined
    const f = await fixture({ ticketDirRetire: () => retirer?.report() })
    const adminHome = mkdtempSync(join(tmpdir(), 'a2a-ticket-dirs-admin-'))
    dirs.push(adminHome)
    const registerAdmin = (ctx: Context, home: string, ticketDirs?: () => ReturnType<TicketDirRetirer['state']> | undefined) => {
      registerAdminFaces(ctx.webServer, {
        ctx,
        config: { team: 'dsh', peers: [], delegates: [], announce: false, isolated: false, sessionNodes: true, settlementAuth: 'observe', stateColdRowsTtlMs: 5_000 },
        logger: { info: () => {}, warn: () => {} },
        home, session: 'test-host', lanIp: '127.0.0.1', PLUGIN_VERSION: '0.8.10', indexUrl: import.meta.url,
        controlRoute: (handler: (req: IncomingMessage, res: ServerResponse) => void) => handler,
        controlTrustedWithoutKey: () => true,
        readJsonBody: (_req: IncomingMessage, _res: ServerResponse, use: (b: Record<string, unknown>) => void) => { use({}) },
        peerStore: { list: () => [] }, peerLinkState: () => ({}), originClaimHeaders: () => ({}), refreshRemoteRows: async () => [],
        joinedSessions: { has: () => false, list: () => [], add: () => {}, remove: () => {}, isCorrupt: () => false },
        exposureStore: { get: () => undefined, list: () => [] },
        cliDeposits: { directoryRows: () => [], mailStats: () => ({ handles: 0, queued: 0, dropped: 0, truncated: 0 }) },
        canvasStore: { onChange: () => () => {}, hasTeam: () => false, list: () => [], teams: () => [] },
        layoutStore: new LayoutStore(join(adminHome, 'canvas-layout.json')),
        taskLedger: new TaskLedger(join(adminHome, 'tasks.json')),
        authorizationView: () => [], idempotencyStore: { size: () => 0, stats: () => ({}) },
        inFlightRoutes: [], recentActivity: [], teamAuditRing: [], reportRing: [],
        sessionNodes: new Map(), liveRoots: new Map(), mountSessionNode: () => {}, coldJoinedIds: () => [],
        prewarmStatus: { state: 'idle', failed: [] }, reconcileStatus: { rows: [] },
        id8: (s: string) => s.slice(0, 8), sessionLabelOf: (s: string) => s, sessionTeamOf: () => '',
        ownCanvasHandleOf: () => '', localSessionOfHandle: () => undefined, canvasTeamsOfSession: () => [],
        nodeMetadataOf: () => ({}), canvasTeamOf: () => undefined, archivedSessionFilter: () => () => false,
        pruneArchivedJoins: () => {}, pruneCanvasMemberships: () => {}, canvasMigrationState: () => ({}),
        a2aDirPrivacy: () => ({}), cardCache: new Map(), remoteRowsCache: { rows: [] },
        legacyInboundCount: 0, unboundInboundCount: 0, boundMissInboundCount: 0, boundMissRecent: [],
        claimRejectsInboundCount: 0, claimRejectsRecent: [], ownCardUrl: 'http://127.0.0.1:3080',
        ownCanvasFingerprint: '11223344', ownerSeatNames: {}, ownerTeamScope: false, ownerAnnounceRestartPending: false,
        ...(ticketDirs !== undefined ? { ticketDirs } : {}),
      } as never)
    }
    registerAdmin(f.ctx, adminHome, () => retirer?.state())

    const root = realpathSync(f.ws)
    const ledger = new Map<string, TicketLedgerEntry>()
    const addEnded = (id: string) => {
      const p = join(root, 'a2a-tickets', '2026-11', id)
      mkdirSync(join(p, 'node_modules'), { recursive: true })
      writeFileSync(join(p, 'notes.md'), 'keep')
      writeFileSync(join(p, 'node_modules', 'pkg.js'), 'generated-' + id.slice(0, 4))
      ledger.set(id, { state: 'ended', team: '', createdAt: '2026-11-01T00:00:00.000Z', endedAt: '2026-11-01T01:00:00.000Z', outcome: 'completed' })
    }
    const clock = new Date(Date.now() + 72 * HOUR)
    clock.setUTCHours(12, 0, 0, 0)
    let now = clock.getTime()
    retirer = new TicketDirRetirer({
      mode: () => 'act',
      rows: () => ticketDirsView({ roots: [root], ledger, limit: 5000, now: new Date(now).toISOString() }).rows,
      seatCwds: () => [], processIds: async () => new Set(), scheduledIds: async () => new Set(), now: () => now,
      purge: ticketDirPurger(() => 'act'),
    })

    // Pass 1 (day 1, 12:00Z)
    addEnded(T1)
    const p1 = await retirer.pass()
    const bytes1 = p1!.purge!.counts.freedBytes
    expect(bytes1).toBeGreaterThan(0)
    const s1 = await f.send('/__dsh_a2a/state')
    expect(s1.status).toBe(200)
    expect(s1.data.ticketDirs).toEqual({
      mode: 'act', lastPassAt: new Date(now).toISOString(), directories: 6, blocked: 0, retiredToday: 1,
      purge: { mode: 'act', planned: 0, purgedToday: 1, freedBytesToday: bytes1 },
    })
    const d1 = await f.send(PATH)
    expect(d1.status).toBe(200)
    expect(d1.data.retire).toMatchObject({ mode: 'act', counts: { done: 1 } })
    expect(d1.data.purge).toMatchObject({ mode: 'act', counts: { done: 1, freedBytes: bytes1 } })

    // Pass 2 (day 1, 13:00Z): accumulates same-day counters and replaces the directory view report.
    now += HOUR
    addEnded(T2)
    const p2 = await retirer.pass()
    const bytes2 = p2!.purge!.counts.freedBytes
    expect(bytes2).toBeGreaterThan(0)
    const s2 = await f.send('/__dsh_a2a/state')
    expect(s2.status).toBe(200)
    expect(s2.data.ticketDirs).toEqual({
      mode: 'act', lastPassAt: new Date(now).toISOString(), directories: 7, blocked: 0, retiredToday: 2,
      purge: { mode: 'act', planned: 0, purgedToday: 2, freedBytesToday: bytes1 + bytes2 },
    })
    const d2 = await f.send(PATH)
    expect(d2.status).toBe(200)
    expect(d2.data.retire).toMatchObject({ finishedAt: new Date(now).toISOString(), counts: { done: 1 } })
    expect(d2.data.purge).toMatchObject({ counts: { done: 1, freedBytes: bytes2 } })

    // Cross UTC midnight before pass 3: admin state immediately zeroes daily counters while keeping lastPassAt.
    const lastPassBeforeRollover = new Date(now).toISOString()
    now += DAY
    const rolled = await f.send('/__dsh_a2a/state')
    expect(rolled.status).toBe(200)
    expect(rolled.data.ticketDirs).toEqual({
      mode: 'act', lastPassAt: lastPassBeforeRollover, directories: 7, blocked: 0, retiredToday: 0,
      purge: { mode: 'act', planned: 0, purgedToday: 0, freedBytesToday: 0 },
    })

    // Pass 3 (day 2): counts start fresh on admin state and the directory view shows pass 3.
    addEnded(T3)
    const p3 = await retirer.pass()
    const bytes3 = p3!.purge!.counts.freedBytes
    expect(bytes3).toBeGreaterThan(0)
    const s3 = await f.send('/__dsh_a2a/state')
    expect(s3.status).toBe(200)
    expect(s3.data.ticketDirs).toEqual({
      mode: 'act', lastPassAt: new Date(now).toISOString(), directories: 8, blocked: 0, retiredToday: 1,
      purge: { mode: 'act', planned: 0, purgedToday: 1, freedBytesToday: bytes3 },
    })
    const d3 = await f.send(PATH)
    expect(d3.status).toBe(200)
    expect(d3.data.retire).toMatchObject({ finishedAt: new Date(now).toISOString(), counts: { done: 1 } })
    expect(d3.data.purge).toMatchObject({ counts: { done: 1, freedBytes: bytes3 } })

    // When retirement is off (ticketDirs callback returns undefined), GET /__dsh_a2a/state omits ticketDirs.
    const offFixture = await fixture()
    registerAdmin(offFixture.ctx, adminHome, () => undefined)
    const offState = await offFixture.send('/__dsh_a2a/state')
    expect(offState.status).toBe(200)
    expect('ticketDirs' in offState.data).toBe(false)
  }, 60_000)

  it('answers 503 without the failure text when the tickets cannot be read', async () => {
    const f = await fixture()
    f.reads[0]!.mockImplementationOnce(() => { throw new Error('/fixture-hidden/team/state.json') })
    const failure = await f.send(PATH)
    expect(failure).toMatchObject({ status: 503, data: { ok: false, code: 'ticket-dirs-unavailable', next: superagentFaceRefusalNext('ticket-dirs-unavailable') } })
    expect(failure.text).not.toContain('/fixture-hidden/team/state.json')
  })
})
