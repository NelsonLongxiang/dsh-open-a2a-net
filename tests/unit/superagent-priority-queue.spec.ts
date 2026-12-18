// @vitest-environment node
/** #965 + #929: auditable pre-dispatch queue priority, bounded priority quota, qualified seat designation, restart persistence, and owner-proof authorization. */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { PRIORITY_QUOTA } from '../../src/superagent/host/executor.ts'
import { OBSERVER_PRESET } from '../../src/superagent/host/role-tools.ts'
import { configureOwnerDelegates } from '../../src/superagent/host/owner-proof.ts'
import { OwnerDelegates, issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import { registerSuperagentFaces } from '../../src/faces/superagent.ts'

async function makeTeam(opts: {
  home?: string
  local?: string[]
  observers?: string[]
  repos?: Record<string, string>
  deliver?: (member: string, text: string) => boolean | Promise<boolean>
  memberAccepting?: (id: string) => boolean
} = {}) {
  const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
  const { routeItem } = await import('../../src/superagent/host/tools.ts')
  const home = opts.home ?? mkdtempSync(join(tmpdir(), 'sa-priority-'))
  const local = opts.local ?? ['session-r', 'session-m1']
  const presetOf = (id: string) => opts.observers?.includes(id) ? OBSERVER_PRESET : undefined
  const delivered: Array<{ member: string; text: string }> = []
  const h = new SuperagentHost({
    canvasTeam: (name: string) => name === 'team' ? { local, remote: [] } : undefined,
    home,
    memberAccepting: opts.memberAccepting,
    logger: { info: () => {}, warn: () => {} },
    deliverToSession: (member: string, text: string) => {
      delivered.push({ member, text })
      return opts.deliver ? opts.deliver(member, text) : true
    },
    interval: () => () => {},
    memberTurn: () => ({ quiet: true, text: '' }),
    sessionName: (id: string) => id,
    presetOf,
  } as never)
  if (opts.home === undefined) {
    expect(h.saveSettings({
      canvas: 'team',
      router: 'session-r',
      ...(opts.repos !== undefined ? { repos: opts.repos } : {}),
    }, () => true, presetOf)).toMatchObject({ ok: true })
  }
  h.start()
  const accept = (title: string, extra: Record<string, unknown> = {}): string => {
    const triggerId = (h.request(title) as { triggerId: string }).triggerId
    h.pass()
    const res = routeItem(h, { trigger_id: triggerId, kind: 'accept', title, scope: 's', reason: 'r', ...extra } as never) as { ok?: boolean; ticket_id: string }
    expect(res.ok).toBe(true)
    return res.ticket_id
  }
  return { h, home, delivered, accept }
}

describe('#1472 acceptance during dispatch', () => {
  it('skips an unavailable member and still permits an explicit owner designation', async () => {
    const m = await makeTeam({ local: ['session-r', 'session-m1', 'session-m2'], memberAccepting: id => id !== 'session-m1' })
    try {
      const regular = m.accept('regular work')
      await vi.waitFor(() => expect(m.h.executor.bindingOf('session-m2')?.ticketId).toBe(regular))
      expect(m.h.executor.bindingOf('session-m1')).toBeUndefined()
      expect(m.h.membersView().members.find(row => row.sessionId === 'session-m1')?.accepting).toBe(false)
      expect(m.delivered.some(row => row.text.includes('已关闭接单，不可派单'))).toBe(true)
      const named = m.accept('owner selected seat')
      expect(m.h.assignTicket(named, 'session-m1')).toMatchObject({ ok: false, code: 'member-accept' })
      expect(m.h.scheduleTicket({ ticketId: named, member: 'session-m1', reason: 'owner designated', actor: 'browser-owner' })).toMatchObject({ ok: true })
      await vi.waitFor(() => expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(named))
    } finally { await m.h.stop() }
  })
})

describe('#965 / #929 host queue priority and qualified seat scheduling', () => {
  it('launches promoted priority ticket ahead of waiting normal tickets while preserving normal FIFO; title/note alone does not reorder', async () => {
    const m = await makeTeam({ local: ['session-r', 'session-m1'] })
    const t0 = m.accept('busy-0')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(t0) })

    const n1 = m.accept('normal-1')
    const n2 = m.accept('normal-2')
    const p1 = m.accept('URGENT: priority-1')
    // Adding a note does not change queue priority or position.
    m.h.engine.note(p1, 'please prioritize this ticket')
    expect(m.h.executor.queued().map(q => q.ticketId)).toEqual([n1, n2, p1])
    expect(m.h.executor.priorityOf(p1)).toBe('normal')

    const promoted = m.h.scheduleTicket({
      ticketId: p1,
      priority: 'priority',
      reason: 'integration fast-track review',
      actor: 'browser-owner',
      approval: 'card-1144',
    })
    expect(promoted).toMatchObject({
      ok: true,
      ticket_id: p1,
      changed: true,
      priority: 'priority',
      before: { priority: 'normal' },
      after: { priority: 'priority' },
      queue_ahead: 0,
    })
    expect(m.h.executor.queued().map(q => ({ id: q.ticketId, priority: q.priority }))).toEqual([
      { id: p1, priority: 'priority' },
      { id: n1, priority: 'normal' },
      { id: n2, priority: 'normal' },
    ])
    expect(m.h.executor.queueAhead(p1)).toBe(0)
    expect(m.h.executor.queueAhead(n1)).toBe(1)
    expect(m.h.executor.queueAhead(n2)).toBe(2)

    // Release seat -> priority ticket launches first, then normal tickets keep FIFO order.
    m.h.engine.stopTicket(t0, 'done')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(p1) })

    m.h.engine.stopTicket(p1, 'done')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(n1) })

    m.h.engine.stopTicket(n1, 'done')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(n2) })

    await m.h.stop()
  })

  it('bounds consecutive priority launches by PRIORITY_QUOTA so waiting normal tickets are not starved', async () => {
    const MAX_TEST_QUOTA = 10
    expect(PRIORITY_QUOTA, `PRIORITY_QUOTA must stay bounded (<= ${MAX_TEST_QUOTA}) to prevent starving normal tickets`).toBeGreaterThanOrEqual(1)
    expect(PRIORITY_QUOTA, `PRIORITY_QUOTA must stay bounded (<= ${MAX_TEST_QUOTA}) to prevent starving normal tickets`).toBeLessThanOrEqual(MAX_TEST_QUOTA)
    const m = await makeTeam({ local: ['session-r', 'session-m1'] })
    const t0 = m.accept('busy-0')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(t0) })

    const n1 = m.accept('normal-1')
    const n2 = m.accept('normal-2')
    const prios: string[] = []
    for (let i = 1; i <= PRIORITY_QUOTA + 1; i++) {
      const id = m.accept(`prio-${i}`)
      expect(m.h.scheduleTicket({ ticketId: id, priority: 'priority', reason: `urgent ${i}`, actor: 'browser-owner' })).toMatchObject({ ok: true, priority: 'priority' })
      prios.push(id)
    }

    const launched: string[] = []
    let running = t0
    for (let step = 0; step < PRIORITY_QUOTA + 3; step++) {
      m.h.engine.stopTicket(running, 'done')
      await vi.waitFor(() => {
        const cur = m.h.executor.bindingOf('session-m1')?.ticketId
        expect(cur).toBeDefined()
        expect(cur).not.toBe(running)
      })
      running = m.h.executor.bindingOf('session-m1')!.ticketId
      launched.push(running)
    }

    // First PRIORITY_QUOTA launches are priority tickets in FIFO order, then n1 gets a guaranteed slot before the next priority ticket.
    expect(launched).toEqual([...prios.slice(0, PRIORITY_QUOTA), n1, prios[PRIORITY_QUOTA]!, n2])
    await m.h.stop()
  }, 15_000)

  it('dispatches immediately to a designated qualified idle seat, reports member-busy on a busy seat, refuses unqualified/excluded/running/in-flight requests', async () => {
    let releaseInFlight: ((ok: boolean) => void) | undefined
    const m = await makeTeam({
      local: ['session-r', 'session-m1', 'session-m2', 'session-m3', 'session-obs'],
      observers: ['session-obs'],
      repos: { 'session-m1': 'org/repo-a', 'session-m2': 'org/repo-a', 'session-m3': 'org/repo-b' },
      deliver: (member, text) => {
        if (member === 'session-m3' && text.includes('[superagent assignment]')) {
          return new Promise<boolean>(resolve => { releaseInFlight = resolve })
        }
        return true
      },
    })
    let inFlightTicket = ''

    // Fill session-m1 (repo-a) with t0.
    const t0 = m.accept('busy-on-m1', { repo: 'org/repo-a', member: 'session-m1' })
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(t0) })

    // Running ticket cannot be preempted or prioritized.
    expect(m.h.scheduleTicket({ ticketId: t0, priority: 'priority', reason: 'try preempt', actor: 'browser-owner' })).toMatchObject({ ok: false, code: 'ticket-not-queued' })
    expect(m.h.scheduleTicket({ ticketId: t0, member: 'session-m2', reason: 'try preempt', actor: 'browser-owner' })).toMatchObject({ ok: false, code: 'ticket-not-queued' })

    // Queue t1 named for busy session-m1 -> waiting with member-busy.
    const t1 = m.accept('queued-on-m1', { repo: 'org/repo-a', member: 'session-m1' })
    await vi.waitFor(() => { expect(m.h.queueOf(t1)).toMatchObject({ reason: 'member-busy', member: 'session-m1' }) })

    // Refuse invalid reason, invalid priority, unknown seat, observer seat, wrong-repo seat.
    expect(m.h.scheduleTicket({ ticketId: t1, priority: 'priority', reason: '   ', actor: 'browser-owner' })).toMatchObject({ ok: false, code: 'invalid-reason' })
    expect(m.h.scheduleTicket({ ticketId: t1, priority: 'urgent', reason: 'bad', actor: 'browser-owner' })).toMatchObject({ ok: false, code: 'invalid-priority' })
    expect(m.h.scheduleTicket({ ticketId: t1, member: 'session-unknown', reason: 'bad', actor: 'browser-owner' })).toMatchObject({ ok: false, code: 'member' })
    expect(m.h.scheduleTicket({ ticketId: t1, member: 'session-obs', reason: 'bad', actor: 'browser-owner' })).toMatchObject({ ok: false, code: 'member' })
    expect(m.h.scheduleTicket({ ticketId: t1, member: 'session-m3', reason: 'wrong repo', actor: 'browser-owner' })).toMatchObject({ ok: false, code: 'member-repo-mismatch' })

    // Credential-excluded seat is refused.
    const tExcl = m.accept('excluded-ticket', { repo: 'org/repo-a', member: 'session-m1' })
    vi.spyOn(m.h as unknown as { credentialExcluded: (id: string) => string[] }, 'credentialExcluded').mockImplementation(id => id === tExcl ? ['session-m2'] : [])
    expect(m.h.scheduleTicket({ ticketId: tExcl, member: 'session-m2', reason: 'try excluded', actor: 'browser-owner' })).toMatchObject({ ok: false, code: 'excluded' })

    // Designating qualified idle seat session-m2 for t1 dispatches immediately without touching t0 on session-m1.
    const reassigned = m.h.scheduleTicket({ ticketId: t1, priority: 'priority', member: 'session-m2', reason: 'free non-author reviewer', actor: 'browser-owner', approval: 'card-1145' })
    expect(reassigned).toMatchObject({ ok: true, priority: 'priority', member_id: 'session-m2', changed: true })
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-m2')?.ticketId).toBe(t1) })
    expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(t0)

    // Designating a busy seat keeps the ticket queued and reports member-busy.
    const t2 = m.accept('wait-for-m2', { repo: 'org/repo-a', member: 'session-m1' })
    const toBusy = m.h.scheduleTicket({ ticketId: t2, member: 'session-m2', reason: 'wait for m2', actor: 'browser-owner' })
    expect(toBusy).toMatchObject({ ok: true, member_id: 'session-m2', queue: { reason: 'member-busy', member: 'session-m2' } })

    // An assignment whose card is currently in flight cannot be rescheduled.
    const triggerInFlight = (m.h.request('in-flight-repo-b') as { triggerId: string }).triggerId
    m.h.pass()
    const { routeItem } = await import('../../src/superagent/host/tools.ts')
    inFlightTicket = 'pending'
    // Intercept assignment on session-m3 while in flight.
    const res3 = routeItem(m.h, { trigger_id: triggerInFlight, kind: 'accept', title: 'in-flight-repo-b', scope: 's', reason: 'r', repo: 'org/repo-b', member: 'session-m3' } as never) as { ticket_id: string }
    inFlightTicket = res3.ticket_id
    await vi.waitFor(() => { expect(m.h.executor.list().some(b => b.ticketId === inFlightTicket && b.card === 'sending')).toBe(true) })
    expect(m.h.scheduleTicket({ ticketId: inFlightTicket, priority: 'priority', reason: 'mid-flight', actor: 'browser-owner' })).toMatchObject({ ok: false, code: 'assignment-in-flight' })
    releaseInFlight?.(true)
    await vi.waitFor(() => { expect(m.h.executor.list().some(b => b.ticketId === inFlightTicket && b.card === undefined)).toBe(true) })

    await m.h.stop()
  })

  it('persists priority, revocation, seat designation and audit trail across restart, and is idempotent without double dispatch', async () => {
    const m1 = await makeTeam({ local: ['session-r', 'session-m1', 'session-m2'] })
    const t0 = m1.accept('busy-m1', { member: 'session-m1' })
    const t0b = m1.accept('busy-m2', { member: 'session-m2' })
    await vi.waitFor(() => {
      expect(m1.h.executor.bindingOf('session-m1')?.ticketId).toBe(t0)
      expect(m1.h.executor.bindingOf('session-m2')?.ticketId).toBe(t0b)
    })

    const n1 = m1.accept('normal-1')
    const p1 = m1.accept('priority-after-restart')

    // Promote + designate session-m1.
    const first = m1.h.scheduleTicket({ ticketId: p1, priority: 'priority', member: 'session-m1', reason: 'fast-track', actor: 'delegate:d-1', approval: 'card-77' })
    expect(first).toMatchObject({ ok: true, changed: true, priority: 'priority', member_id: 'session-m1' })

    // Identical repeat is idempotent: no duplicate audit entry, no duplicate dispatch.
    const repeat = m1.h.scheduleTicket({ ticketId: p1, priority: 'priority', member: 'session-m1', reason: 'fast-track', actor: 'delegate:d-1', approval: 'card-77' })
    expect(repeat).toMatchObject({ ok: true, changed: false, idempotent: true, priority: 'priority', member_id: 'session-m1' })
    expect(m1.h.executor.schedulingAuditList(p1)).toHaveLength(1)

    // Revoke back to normal + clear seat, then promote again for restart verification.
    const revoked = m1.h.scheduleTicket({ ticketId: p1, priority: 'normal', member: null, reason: 'hold off', actor: 'browser-owner' })
    expect(revoked).toMatchObject({ ok: true, changed: true, priority: 'normal', member_id: null, before: { priority: 'priority', member: 'session-m1' }, after: { priority: 'normal' } })
    const rePromoted = m1.h.scheduleTicket({ ticketId: p1, priority: 'priority', member: 'session-m1', reason: 're-approved', actor: 'browser-owner', approval: 'card-78' })
    expect(rePromoted).toMatchObject({ ok: true, changed: true, priority: 'priority', member_id: 'session-m1' })
    expect(m1.h.executor.schedulingAuditList(p1)).toHaveLength(3)

    const home = m1.home
    await m1.h.stop()

    // Restart a brand-new host against the same home directory.
    const m2 = await makeTeam({ home, local: ['session-r', 'session-m1', 'session-m2'] })
    expect(m2.h.executor.priorityOf(p1)).toBe('priority')
    expect(m2.h.executor.memberOfTicket(p1)).toEqual({ member: 'session-m1', named: true, ownerNamed: true })
    const audit = m2.h.executor.schedulingAuditList(p1)
    expect(audit).toHaveLength(3)
    expect(audit[0]).toMatchObject({ ticketId: p1, actor: 'delegate:d-1', reason: 'fast-track', approval: 'card-77', before: { priority: 'normal' }, after: { priority: 'priority', member: 'session-m1' } })
    expect(audit[1]).toMatchObject({ ticketId: p1, actor: 'browser-owner', reason: 'hold off', before: { priority: 'priority', member: 'session-m1' }, after: { priority: 'normal' } })
    expect(audit[2]).toMatchObject({ ticketId: p1, actor: 'browser-owner', reason: 're-approved', approval: 'card-78', before: { priority: 'normal' }, after: { priority: 'priority', member: 'session-m1' } })

    const state = m2.h.state() as { executor: { schedulingAudit: unknown[]; priorities: Record<string, { priority: string }> }; tickets: Array<{ id: string; priority: string }> }
    expect(state.executor.priorities[p1]?.priority).toBe('priority')
    expect(state.executor.schedulingAudit).toHaveLength(3)
    expect(state.tickets.find(t => t.id === p1)?.priority).toBe('priority')
    expect(state.tickets.find(t => t.id === n1)?.priority).toBe('normal')

    // Stop busy ticket on session-m1 -> p1 launches exactly once on session-m1 ahead of n1.
    m2.h.engine.stopTicket(t0, 'done')
    await vi.waitFor(() => { expect(m2.h.executor.bindingOf('session-m1')?.ticketId).toBe(p1) })
    const p1Assigns = m2.delivered.filter(d => d.text.includes('[superagent assignment]') && d.text.includes(p1))
    expect(p1Assigns).toHaveLength(1)
    expect(p1Assigns[0]!.member).toBe('session-m1')

    await m2.h.stop()
  })

  it('HTTP control face refuses bare control key, scoped session-only delegate, and invalid delegate, and accepts browser owner and full owner delegate with audit', async () => {
    const m = await makeTeam({ local: ['session-r', 'session-m1'] })
    const t0 = m.accept('busy-0')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(t0) })
    const t1 = m.accept('queued-1')

    const delegatesDir = mkdtempSync(join(tmpdir(), 'sa-priority-delegates-'))
    const storePath = join(delegatesDir, 'delegates.json')
    const io = {
      read: (p: string) => existsSync(p) ? readFileSync(p, 'utf8') : undefined,
      write: (p: string, text: string) => writeFileSync(p, text, 'utf8'),
      now: () => new Date(),
    }
    const fullIssued = issueOwnerDelegate(storePath, 'ops-owner-cli', 7, { ...io, random: () => ({ id: 'del-full', token: 'dshod_full_token' }) })
    const scopedIssued = issueOwnerDelegate(storePath, 'scoped-session-cli', 7, { ...io, random: () => ({ id: 'del-scoped', token: 'dshod_scoped_token' }) }, ['session.read', 'session.prompt'])
    const fullDelegate = { id: fullIssued.record.id, token: fullIssued.token }
    const sessionOnly = { id: scopedIssued.record.id, token: scopedIssued.token }
    const delegates = new OwnerDelegates(storePath, join(delegatesDir, 'audit.jsonl'))
    configureOwnerDelegates(delegates)

    let routeHandler: ((req: IncomingMessage, res: ServerResponse) => void) | undefined
    const webServer = {
      register: (spec: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) => {
        if (spec.path === '/__dsh_a2a/superagent') routeHandler = spec.handler
        return () => {}
      },
    }
    const connection = {
      browserPeer: { id: 'browser-owner' },
      admit: (req: Pick<IncomingMessage, 'headers'>) =>
        req.headers.cookie === 'owner=ok' ? { peer: { id: 'browser-owner' } } : { peer: { id: 'api-key-peer' } },
    }
    const ctx = {
      effect: (fn: () => unknown) => { fn() },
      get: (name: string) => name === 'connection' ? connection : undefined,
    }
    registerSuperagentFaces(webServer as never, {
      ctx: ctx as never,
      config: {} as never,
      superagentHost: m.h,
      superagentTeams: { get: () => m.h } as never,
      controlRoute: handler => handler,
      readJsonBody: (req, _res, use) => {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => use(JSON.parse(Buffer.concat(chunks).toString('utf8'))))
      },
      recordActivity: () => {},
      routeTrunk: async () => ({}),
      sessionNodes: new Map(),
      sessionPresetOf: () => undefined,
      sessionTeamOf: () => '',
      joinedSessions: { has: () => true },
      archivedSessionFilter: () => undefined,
      verifyOriginClaim: async () => ({ ok: false, reason: 'none' }) as never,
      fetchPeerCard: async () => undefined,
      peerStore: { list: () => [] },
      cardCache: new Map(),
      ownCanvasFingerprint: 'fp',
      peerAdmissionLinkState: () => ({ link: 'stranger', verified: false }),
      blobStore: {} as never,
    })

    const post = async (body: Record<string, unknown>, headers: Record<string, string> = {}) => {
      const req = new EventEmitter() as IncomingMessage
      req.method = 'POST'
      req.url = '/__dsh_a2a/superagent'
      req.headers = headers
      let status = 0
      let payload = ''
      const res = {
        writeHead: (code: number) => { status = code; return res },
        end: (data?: string) => { payload = data ?? '' },
      } as unknown as ServerResponse
      routeHandler!(req, res)
      req.emit('data', Buffer.from(JSON.stringify(body)))
      req.emit('end')
      return { status, body: JSON.parse(payload) as Record<string, unknown> }
    }

    try {
      // 1. Bare control key (API peer, no browser owner / no delegate) -> 403 owner-proof.
      const bare = await post({ action: 'priority', ticket_id: t1, priority: 'priority', reason: 'bare key' }, { 'x-api-key': 'control-key' })
      expect(bare.status).toBe(403)
      expect(bare.body).toMatchObject({ ok: false, code: 'owner-proof' })
      expect(m.h.executor.priorityOf(t1)).toBe('normal')

      // 2. Scoped session-only delegate -> 403 owner-delegate-scope.
      const scoped = await post({ action: 'priority', ticket_id: t1, priority: 'priority', reason: 'scoped' }, { 'x-dsh-owner-delegate': sessionOnly.token })
      expect(scoped.status).toBe(403)
      expect(scoped.body).toMatchObject({ ok: false, code: 'owner-delegate-scope' })
      expect(m.h.executor.priorityOf(t1)).toBe('normal')

      // 3. Invalid delegate -> 403 owner-delegate.
      const badDel = await post({ action: 'priority', ticket_id: t1, priority: 'priority', reason: 'bad' }, { 'x-dsh-owner-delegate': 'dshod_invalid' })
      expect(badDel.status).toBe(403)
      expect(badDel.body).toMatchObject({ ok: false, code: 'owner-delegate' })
      expect(m.h.executor.priorityOf(t1)).toBe('normal')

      // 4. Full owner delegate succeeds and records delegate actor.
      const byDelegate = await post({ action: 'priority', ticket_id: t1, priority: 'priority', reason: 'delegate promote', approval: 'card-9' }, { 'x-dsh-owner-delegate': fullDelegate.token })
      expect(byDelegate.status).toBe(200)
      expect(byDelegate.body).toMatchObject({ ok: true, ticket_id: t1, priority: 'priority', changed: true })
      expect(m.h.executor.schedulingAuditList(t1).at(-1)).toMatchObject({ actor: `delegate:${fullDelegate.id}`, reason: 'delegate promote', approval: 'card-9' })

      // 5. Direct browser owner succeeds and records browser-owner actor.
      const byBrowser = await post({ action: 'priority', ticket_id: t1, priority: 'normal', reason: 'owner demote' }, { cookie: 'owner=ok' })
      expect(byBrowser.status).toBe(200)
      expect(byBrowser.body).toMatchObject({ ok: true, ticket_id: t1, priority: 'normal', changed: true })
      expect(m.h.executor.schedulingAuditList(t1).at(-1)).toMatchObject({ actor: 'browser-owner', reason: 'owner demote' })
    } finally {
      configureOwnerDelegates(undefined)
      await m.h.stop()
    }
  })

  it('rolls back priority, designated seat, and audit trail when persistence fails in applyScheduling', async () => {
    const m = await makeTeam({ local: ['session-r', 'session-m1', 'session-m2'] })
    const t0 = m.accept('busy-m1', { member: 'session-m1' })
    const t0b = m.accept('busy-m2', { member: 'session-m2' })
    await vi.waitFor(() => {
      expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(t0)
      expect(m.h.executor.bindingOf('session-m2')?.ticketId).toBe(t0b)
    })
    const q1 = m.accept('queued-rollback', { member: 'session-m1' })
    expect(m.h.executor.priorityOf(q1)).toBe('normal')
    expect(m.h.executor.memberOfTicket(q1)).toEqual({ member: 'session-m1', named: true })
    expect(m.h.executor.schedulingAuditList(q1)).toHaveLength(0)

    const saveSpy = vi.spyOn(m.h.executor as unknown as { save: () => void }, 'save').mockImplementation(() => {
      throw new Error('disk full')
    })
    try {
      expect(() => m.h.scheduleTicket({
        ticketId: q1,
        priority: 'priority',
        member: 'session-m2',
        reason: 'should roll back',
        actor: 'browser-owner',
      })).toThrow('disk full')
      expect(m.h.executor.priorityOf(q1)).toBe('normal')
      expect(m.h.executor.memberOfTicket(q1)).toEqual({ member: 'session-m1', named: true })
      expect(m.h.executor.schedulingAuditList(q1)).toHaveLength(0)
    } finally {
      saveSpy.mockRestore()
      await m.h.stop()
    }
  })

  it('queue rows name the designated seat, and only a seat somebody named that may still take the ticket', async () => {
    const m = await makeTeam({ local: ['session-r', 'session-m1'] })
    const t0 = m.accept('busy-m1', { member: 'session-m1' })
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(t0) })
    const named = m.accept('named', { member: 'session-m1' })
    const preferred = m.accept('preferred')
    const members = (m.h.executor as unknown as { ticketMembers: Record<string, { member: string; named: boolean }> }).ticketMembers
    members[preferred] = { member: 'session-m1', named: false }
    const row = (id: string) => m.h.executor.queued().find(q => q.ticketId === id)!
    expect(row(named)).toMatchObject({ reason: 'member-busy', designated: 'session-m1' })
    // A retry preference waits for the same member, but nobody designated it.
    expect(row(preferred)).toMatchObject({ reason: 'member-busy', member: 'session-m1' })
    expect(row(preferred)).not.toHaveProperty('designated')
    // The owner took this work off the named seat: free() no longer keeps the ticket for it.
    vi.spyOn(m.h as unknown as { credentialExcluded: (id: string) => string[] }, 'credentialExcluded').mockImplementation(id => id === named ? ['session-m1'] : [])
    expect(row(named)).toMatchObject({ reason: 'all-excluded' })
    expect(row(named)).not.toHaveProperty('designated')
    await m.h.stop()
  })

  it('clearing designated seat alongside a priority change preserves a non-named retry seat preference (D7)', async () => {
    const m = await makeTeam({ local: ['session-r', 'session-m1'] })
    const t0 = m.accept('busy-m1', { member: 'session-m1' })
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(t0) })
    const q1 = m.accept('retry-preferred')
    // Simulate a D7 non-named seat preference recorded from a previous attempt.
    ;(m.h.executor as unknown as { ticketMembers: Record<string, { member: string; named: boolean }> }).ticketMembers[q1] = { member: 'session-m1', named: false }

    const res = m.h.scheduleTicket({
      ticketId: q1,
      priority: 'priority',
      member: null,
      reason: 'promote without wiping retry preference',
      actor: 'browser-owner',
    })
    expect(res).toMatchObject({ ok: true, changed: true, priority: 'priority' })
    expect(m.h.executor.memberOfTicket(q1)).toEqual({ member: 'session-m1', named: false })
    await m.h.stop()
  })
})
