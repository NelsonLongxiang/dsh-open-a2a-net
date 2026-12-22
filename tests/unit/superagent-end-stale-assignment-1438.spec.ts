// @vitest-environment node
/**
 * #1438: owner-only action `end-stale-assignment` ends a running assignment whose member session is dormant
 * (not loaded) or has been silent past the threshold without an active turn. Never wakes or loads the session,
 * binds to the exact live `run`, is idempotent by `operation_id`, frees the execution slot, writes an audit
 * record, and leaves whether the ticket itself stays open to be decided separately.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readFileSync, writeFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { runOf } from '../../src/superagent/host/executor.ts'
import { STALE_ASSIGNMENT_SILENT_MINUTES } from '../../src/superagent/host/index.ts'
import { ticketStage } from '../../src/superagent/upstream/dsh-superagent/src/core/index.ts'
import { configureOwnerDelegates, configureOwnerRefusalAudit } from '../../src/superagent/host/owner-proof.ts'
import { OwnerRefusalAudit } from '../../src/superagent/host/owner-refusal-audit.ts'
import { OwnerDelegates, issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import { registerSuperagentFaces } from '../../src/faces/superagent.ts'

async function makeTeam(opts: {
  home?: string
  local?: string[]
  maxConcurrent?: number
  nowMs?: () => number
  sessionLoaded?: (member: string) => boolean
  asleep?: (member: string) => boolean
  sessionBusy?: (member: string) => boolean | undefined
  memberTurn?: (member: string) => { quiet: boolean; text: string } | undefined
  cancelTurnResult?: boolean
} = {}) {
  const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
  const { routeItem } = await import('../../src/superagent/host/tools.ts')
  const home = opts.home ?? mkdtempSync(join(tmpdir(), 'sa-1438-'))
  const workspace = mkdtempSync(join(tmpdir(), 'sa-1438-ws-'))
  const local = opts.local ?? ['session-r', 'session-m1']
  let nowValue = opts.nowMs ? opts.nowMs() : Date.parse('2026-12-16T10:00:00.000Z')
  const now = () => new Date(opts.nowMs ? opts.nowMs() : nowValue).toISOString()
  const advanceMinutes = (minutes: number) => { nowValue += minutes * 60_000 }

  let msgSeq = 0
  const delivered: Array<{ member: string; text: string; ticketId?: string; kind?: string; run?: string; messageId?: string }> = []
  const cancelCalls: string[] = []
  const busyCalls: string[] = []
  const turnCalls: string[] = []
  const loadedMap = new Map<string, boolean>(local.map(id => [id, true]))
  const busyMap = new Map<string, boolean | undefined>(local.map(id => [id, false]))
  const turnMap = new Map<string, { quiet: boolean; text: string } | undefined>(local.map(id => [id, { quiet: true, text: '' }]))

  const h = new SuperagentHost({
    canvasTeam: (name: string) => name === 'team' ? { local, remote: [] } : undefined,
    home,
    logger: { info: () => {}, warn: () => {} },
    now,
    deliverToSession: (member: string, text: string, meta?: { ticketId: string; kind: string; run?: string }) => {
      const messageId = `host-msg-${String(++msgSeq)}`
      delivered.push({ member, text, messageId, ...(meta !== undefined ? { ticketId: meta.ticketId, kind: meta.kind, ...(meta.run !== undefined ? { run: meta.run } : {}) } : {}) })
      return { ok: true, messageId }
    },
    cancelTurn: (member: string) => {
      cancelCalls.push(member)
      return opts.cancelTurnResult ?? false
    },
    interval: () => () => {},
    sessionLoaded: (id: string) => (opts.sessionLoaded ? opts.sessionLoaded(id) : (loadedMap.get(id) ?? false)),
    asleep: (id: string) => opts.asleep?.(id) === true,
    sessionBusy: (id: string) => {
      busyCalls.push(id)
      return opts.sessionBusy ? opts.sessionBusy(id) : busyMap.get(id)
    },
    memberTurn: (id: string) => {
      turnCalls.push(id)
      return opts.memberTurn ? opts.memberTurn(id) : turnMap.get(id)
    },
    sessionName: (id: string) => id,
    presetOf: () => undefined,
    workspaceOf: () => workspace,
  } as never)

  if (opts.home === undefined) {
    expect(h.saveSettings({
      canvas: 'team',
      router: 'session-r',
      ...(opts.maxConcurrent !== undefined ? { maxConcurrent: opts.maxConcurrent } : {}),
    }, () => true, () => undefined)).toMatchObject({ ok: true })
  }
  h.start()

  const accept = (title: string): string => {
    const triggerId = (h.request(title) as { triggerId: string }).triggerId
    h.pass()
    const res = routeItem(h, { trigger_id: triggerId, kind: 'accept', title, scope: 's', reason: 'r' } as never) as { ok?: boolean; ticket_id: string }
    expect(res.ok).toBe(true)
    return res.ticket_id
  }

  const waitBound = async (member: string, ticketId: string) => {
    await vi.waitFor(() => {
      const b = h.executor.bindingOf(member)
      expect(b?.ticketId).toBe(ticketId)
      expect(b?.card).toBeUndefined()
    })
    return h.executor.bindingOf(member)!
  }

  /** Host-issued assignment message claimed into a numbered runtime turn -> binds (session, turn) = run. */
  const claim = (member: string, ticketId: string, turn: number): string => {
    const d = delivered.find(x => x.member === member && x.ticketId === ticketId && x.run !== undefined && x.kind !== 'stop')
    expect(d?.messageId).toBeTruthy()
    h.memberInboxClaimed(member, d!.messageId, turn)
    return d!.run!
  }

  return {
    h,
    claim,
    home,
    delivered,
    cancelCalls,
    busyCalls,
    turnCalls,
    loadedMap,
    busyMap,
    turnMap,
    advanceMinutes,
    accept,
    waitBound,
    ticket: (id: string) => h.store.tickets.get(id)!,
    stage: (id: string) => ticketStage(h.store.tickets.get(id)!),
    slotsUsed: (member: string) => h.executor.slotStateOf(member).executionSlotsUsed,
  }
}

describe('#1438 end-stale-assignment', () => {
  it('ends a dormant (unloaded) member assignment without loading or waking it, frees the slot, keeps the ticket open, and writes audit records', async () => {
    const m = await makeTeam()
    try {
      const ticketId = m.accept('dormant-ticket')
      const binding = await m.waitBound('session-m1', ticketId)
      const run = runOf(binding)
      expect(m.slotsUsed('session-m1')).toBe(1)

      // Queue a second ticket while session-m1 holds the slot, then unload session-m1 (dormant).
      const waitingTicket = m.accept('waiting-while-dormant')
      expect(waitingTicket).toBeTruthy()
      m.loadedMap.set('session-m1', false)
      const deliveredBefore = m.delivered.length
      const cancelBefore = m.cancelCalls.length
      const busyBefore = m.busyCalls.length
      const turnBefore = m.turnCalls.length

      const out = m.h.endStaleAssignment({
        operationId: 'op-dormant-1',
        ticketId,
        run,
        reason: 'member session unloaded and silent',
        actor: 'browser-owner',
      })
      expect(out).toMatchObject({
        ok: true,
        committed: true,
        status: 'completed',
        reconciled: true,
        ended: true,
        idempotent: false,
        released_slot: true,
        ticket_id: ticketId,
        assignment_id: binding.assignmentId,
        run,
        ended_reason: 'stale',
        member: 'session-m1',
        member_loaded: false,
        record: {
          kind: 'stale-assignment',
          operationId: 'op-dormant-1',
          status: 'completed',
          ticketId,
          assignmentId: binding.assignmentId,
          run,
          member: 'session-m1',
          actor: 'browser-owner',
          reason: 'member session unloaded and silent',
          endedReason: 'stale',
        },
      })

      // Wait a microtask tick to ensure launch() did not touch the dormant session.
      await new Promise(resolve => setTimeout(resolve, 10))

      // Slot is freed, assignment is ended with endedReason='stale', ticket stays open.
      expect(m.slotsUsed('session-m1')).toBe(0)
      expect(m.h.executor.list().some(b => b.ticketId === ticketId)).toBe(false)
      const t = m.ticket(ticketId)
      expect(t.ended).toBeUndefined()
      expect(t.assignments.find(a => a.id === binding.assignmentId)).toMatchObject({
        state: 'ended',
        endedReason: 'stale',
      })
      expect(m.stage(ticketId)).toEqual({ stage: 'idle' })

      // Dormant session was NEVER delivered to, cancelled, or probed for live turn state.
      expect(m.delivered.slice(deliveredBefore).filter(d => d.member === 'session-m1')).toEqual([])
      expect(m.cancelCalls.slice(cancelBefore)).toEqual([])
      expect(m.busyCalls.slice(busyBefore)).toEqual([])
      expect(m.turnCalls.slice(turnBefore)).toEqual([])

      // Audit record persists in executor.slotReleases and host audit note is on the ticket.
      expect(m.h.executor.slotReleaseRecords(ticketId)).toEqual([
        expect.objectContaining({
          kind: 'stale-assignment',
          operationId: 'op-dormant-1',
          ticketId,
          assignmentId: binding.assignmentId,
          run,
          actor: 'browser-owner',
          endedReason: 'stale',
        }),
      ])
      expect(t.inputs.some(i => i.kind === 'note' && i.id === 'stale-assignment-notice:op-dormant-1' && i.text.includes('browser-owner'))).toBe(true)

      // Late report on the ended run is reconciled-only (stale: true) and does not alter the ticket.
      expect(m.h.executor.checkRun('session-m1', ticketId, run)).toMatchObject({ ok: false, stale: true, reason: 'run-consumed' })
      expect(m.h.report('session-m1', { state: 'ready', summary: 'late' }, ticketId, undefined, run)).toMatchObject({ stale: true })
      expect(m.stage(ticketId)).toEqual({ stage: 'idle' })

      // Once the owner actually loads session-m1 again later, it resumes taking queued work normally.
      m.loadedMap.set('session-m1', true)
      m.h.executor.launch()
      await m.waitBound('session-m1', waitingTicket)
      expect(m.slotsUsed('session-m1')).toBe(1)
    } finally {
      await m.h.stop()
    }
  })

  it('ends the assignment of a member that sleeps, which runs nothing, and the next ticket goes to it', async () => {
    const asleep = new Set<string>()
    const m = await makeTeam({ asleep: id => asleep.has(id) })
    try {
      const ticketId = m.accept('held-by-a-sleeper')
      const run = runOf(await m.waitBound('session-m1', ticketId))
      const next = m.accept('waiting')
      // It counts as loaded, since work wakes it; there is no turn to read.
      asleep.add('session-m1'); m.turnMap.set('session-m1', undefined)
      const end = () => m.h.endStaleAssignment({ operationId: 'op-asleep-1', ticketId, run, reason: 'nothing came of it', actor: 'browser-owner' })
      expect(end()).toMatchObject({ ok: true, ended: true, member_loaded: false, released_slot: true })
      expect(end()).toMatchObject({ ok: true, idempotent: true, member_loaded: false })
      await m.waitBound('session-m1', next)
    } finally {
      await m.h.stop()
    }
  })

  it('supports endedReason="superseded" and dispatches queued work to another loaded seat without waking the dormant seat', async () => {
    const m = await makeTeam({ local: ['session-r', 'session-m1', 'session-m2'], maxConcurrent: 1 })
    try {
      const first = m.accept('first')
      const binding = await m.waitBound('session-m1', first)
      const second = m.accept('second')
      expect(m.slotsUsed('session-m1')).toBe(1)
      expect(m.slotsUsed('session-m2')).toBe(0)

      m.loadedMap.set('session-m1', false)
      const deliveredBefore = m.delivered.length

      const out = m.h.endStaleAssignment({
        operationId: 'op-sup-1',
        ticketId: first,
        run: runOf(binding),
        reason: 'handed off to another seat',
        endedReason: 'superseded',
        actor: 'browser-owner',
      })
      expect(out).toMatchObject({ ok: true, ended: true, ended_reason: 'superseded', released_slot: true })
      expect(m.ticket(first).assignments.find(a => a.id === binding.assignmentId)).toMatchObject({ state: 'ended', endedReason: 'superseded' })

      // Loaded session-m2 picks up the waiting ticket once the maxConcurrent slot opens, while dormant session-m1 is untouched.
      await m.waitBound('session-m2', second)
      expect(m.delivered.slice(deliveredBefore).filter(d => d.member === 'session-m1')).toEqual([])
      expect(m.slotsUsed('session-m1')).toBe(0)
      expect(m.slotsUsed('session-m2')).toBe(1)
    } finally {
      await m.h.stop()
    }
  })

  it('refuses a wrong run with stale-run and leaves the running assignment untouched', async () => {
    const m = await makeTeam()
    try {
      const ticketId = m.accept('run-check')
      const binding = await m.waitBound('session-m1', ticketId)
      m.loadedMap.set('session-m1', false)

      const out = m.h.endStaleAssignment({
        operationId: 'op-wrong-run',
        ticketId,
        run: 'run-does-not-match',
        reason: 'wrong run test',
        actor: 'browser-owner',
      })
      expect(out).toMatchObject({ ok: false, code: 'stale-run' })
      expect(m.slotsUsed('session-m1')).toBe(1)
      expect(m.ticket(ticketId).assignments.find(a => a.id === binding.assignmentId)?.state).toBe('running')
      expect(m.h.executor.slotReleaseRecords(ticketId)).toEqual([])
    } finally {
      await m.h.stop()
    }
  })

  it('refuses a loaded member with an active turn or active background jobs, even past the silence threshold', async () => {
    const m = await makeTeam()
    try {
      const ticketId = m.accept('active-member')
      const binding = await m.waitBound('session-m1', ticketId)
      const run = runOf(binding)
      m.advanceMinutes(STALE_ASSIGNMENT_SILENT_MINUTES + 30)

      // Loaded + active turn -> refused with active-turn
      m.busyMap.set('session-m1', true)
      expect(m.h.endStaleAssignment({
        operationId: 'op-active-turn',
        ticketId,
        run,
        reason: 'try ending active turn',
        actor: 'browser-owner',
      })).toMatchObject({ ok: false, code: 'active-turn' })
      expect(m.slotsUsed('session-m1')).toBe(1)

      // Loaded + idle turn + background jobs running -> refused with background-jobs-active
      m.busyMap.set('session-m1', false)
      m.turnMap.set('session-m1', { quiet: false, text: '' })
      expect(m.h.endStaleAssignment({
        operationId: 'op-bg-jobs',
        ticketId,
        run,
        reason: 'try ending with bg jobs',
        actor: 'browser-owner',
      })).toMatchObject({ ok: false, code: 'background-jobs-active' })
      expect(m.slotsUsed('session-m1')).toBe(1)

      // Loaded + unreadable turn state -> refused with turn-state-unknown
      m.turnMap.set('session-m1', undefined)
      expect(m.h.endStaleAssignment({
        operationId: 'op-unknown-turn',
        ticketId,
        run,
        reason: 'try ending with unknown turn state',
        actor: 'browser-owner',
      })).toMatchObject({ ok: false, code: 'turn-state-unknown' })
      expect(m.slotsUsed('session-m1')).toBe(1)
    } finally {
      await m.h.stop()
    }
  })

  it('enforces the silence threshold for a loaded, idle, quiet member and allows once silent past threshold', async () => {
    const m = await makeTeam()
    try {
      const ticketId = m.accept('loaded-silent')
      const binding = await m.waitBound('session-m1', ticketId)
      const run = runOf(binding)
      m.busyMap.set('session-m1', false)
      m.turnMap.set('session-m1', { quiet: true, text: '' })

      // 59 minutes silent: still refused with not-stale
      m.advanceMinutes(STALE_ASSIGNMENT_SILENT_MINUTES - 1)
      expect(m.h.endStaleAssignment({
        operationId: 'op-too-soon',
        ticketId,
        run,
        reason: 'still within silence window',
        actor: 'browser-owner',
      })).toMatchObject({ ok: false, code: 'not-stale' })
      expect(m.slotsUsed('session-m1')).toBe(1)

      // At 60 minutes silent: allowed!
      m.advanceMinutes(1)
      const out = m.h.endStaleAssignment({
        operationId: 'op-silent-ok',
        ticketId,
        run,
        reason: 'loaded seat silent past threshold',
        actor: 'browser-owner',
      })
      expect(out).toMatchObject({ ok: true, ended: true, released_slot: true, member_loaded: true, ended_reason: 'stale' })
      expect(m.slotsUsed('session-m1')).toBe(0)
      expect(m.ticket(ticketId).assignments.find(a => a.id === binding.assignmentId)).toMatchObject({ state: 'ended', endedReason: 'stale' })
    } finally {
      await m.h.stop()
    }
  })

  it('is idempotent by operation_id, refuses conflicting operation_id reuse, and rejects invalid ended_reason', async () => {
    const m = await makeTeam()
    try {
      const ticketId = m.accept('idempotent-ticket')
      const binding = await m.waitBound('session-m1', ticketId)
      const run = runOf(binding)
      m.loadedMap.set('session-m1', false)

      expect(m.h.endStaleAssignment({
        operationId: 'op-bad-reason',
        ticketId,
        run,
        reason: 'bad ended reason',
        endedReason: 'bogus',
        actor: 'browser-owner',
      })).toMatchObject({ ok: false, code: 'ended-reason' })

      const first = m.h.endStaleAssignment({
        operationId: 'op-idem-1',
        ticketId,
        run,
        reason: 'dormant session',
        actor: 'browser-owner',
      })
      expect(first).toMatchObject({ ok: true, ended: true, idempotent: false, released_slot: true })

      const replay = m.h.endStaleAssignment({
        operationId: 'op-idem-1',
        ticketId,
        run,
        reason: 'dormant session',
        actor: 'browser-owner',
      })
      expect(replay).toMatchObject({
        ok: true,
        ended: false,
        idempotent: true,
        released_slot: false,
        record: { id: (first.record as { id: string }).id, operationId: 'op-idem-1' },
      })

      // Same operation_id with different parameters -> operation-conflict
      expect(m.h.endStaleAssignment({
        operationId: 'op-idem-1',
        ticketId,
        run: 'other-run',
        reason: 'conflict',
        actor: 'browser-owner',
      })).toMatchObject({ ok: false, code: 'operation-conflict' })
      expect(m.h.endStaleAssignment({
        operationId: 'op-idem-1',
        ticketId,
        run,
        endedReason: 'superseded',
        reason: 'conflict endedReason',
        actor: 'browser-owner',
      })).toMatchObject({ ok: false, code: 'operation-conflict' })

      // New operation_id against already-consumed run -> run-already-consumed
      expect(m.h.endStaleAssignment({
        operationId: 'op-idem-2',
        ticketId,
        run,
        reason: 'second op on same run',
        actor: 'browser-owner',
      })).toMatchObject({ ok: false, code: 'run-already-consumed' })
    } finally {
      await m.h.stop()
    }
  })

  it('recovers a committed-pending-reconcile stale-assignment record on retry or host restart without rebinding the dormant member', async () => {
    const m = await makeTeam()
    const home = m.home
    let ticketId = ''
    let assignmentId = ''
    let run = ''
    try {
      ticketId = m.accept('crash-recovery')
      const binding = await m.waitBound('session-m1', ticketId)
      assignmentId = binding.assignmentId
      run = runOf(binding)
      m.loadedMap.set('session-m1', false)

      // Inject a transient ticket-store save failure during alignment.
      const origSave = m.h.store.tickets.save.bind(m.h.store.tickets)
      let failOnce = true
      m.h.store.tickets.save = (t) => {
        if (failOnce) { failOnce = false; throw new Error('disk full during alignment') }
        origSave(t)
      }

      const pending = m.h.endStaleAssignment({
        operationId: 'op-recover-1',
        ticketId,
        run,
        reason: 'dormant crash test',
        actor: 'browser-owner',
      })
      expect(pending).toMatchObject({
        ok: true,
        committed: true,
        status: 'committed-pending-reconcile',
        reconciled: false,
        retry_reconcile: true,
      })
      expect(m.h.executor.hasPendingReconcile()).toBe(true)
      expect(m.h.executor.pendingStaleAssignments()).toHaveLength(1)
    } finally {
      await m.h.stop()
    }

    // Restart on the same home with session-m1 still unloaded: startup reconciles the assignment cleanly.
    const restarted = await makeTeam({ home, sessionLoaded: () => false })
    try {
      expect(restarted.h.executor.hasPendingReconcile()).toBe(false)
      expect(restarted.slotsUsed('session-m1')).toBe(0)
      expect(restarted.ticket(ticketId).ended).toBeUndefined()
      expect(restarted.ticket(ticketId).assignments.find(a => a.id === assignmentId)).toMatchObject({
        state: 'ended',
        endedReason: 'stale',
      })
      expect(restarted.h.executor.slotReleaseByOperation('op-recover-1')).toMatchObject({
        kind: 'stale-assignment',
        status: 'completed',
      })
      expect(restarted.delivered.filter(d => d.member === 'session-m1')).toEqual([])
    } finally {
      await restarted.h.stop()
    }
  })

  it('HTTP /__dsh_a2a/superagent gates end-stale-assignment behind browserOwnerProof and writes delegate audit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-1438-delegates-'))
    const storePath = join(dir, 'owner-delegates.json')
    const io = {
      read: (p: string) => { try { return readFileSync(p, 'utf8') } catch { return undefined } },
      write: (p: string, text: string) => { writeFileSync(p, text, { mode: 0o600 }) },
      now: () => new Date(),
    }
    const full = issueOwnerDelegate(storePath, 'full', 7, { ...io, random: () => ({ id: 'del-full', token: 'dshod_full_1438' }) })
    const scoped = issueOwnerDelegate(storePath, 'scoped', 7, { ...io, random: () => ({ id: 'del-scoped', token: 'dshod_scoped_1438' }) }, ['decision.decide'])
    const audit = join(dir, 'audit.jsonl')
    configureOwnerDelegates(new OwnerDelegates(storePath, audit))
    const refusals = join(dir, 'refusals.jsonl')
    configureOwnerRefusalAudit(new OwnerRefusalAudit(refusals))

    const m = await makeTeam({ local: ['session-r', 'session-m1', 'session-m2'] })
    const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
    const connection = {
      browserPeer: { id: 'browser-owner' },
      admit: (req: Pick<IncomingMessage, 'headers'>) => (req.headers.cookie === 'owner=ok' ? { peer: { id: 'browser-owner' } } : { peer: { id: 'api-key-peer' } }),
    }
    registerSuperagentFaces({ register: (spec: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) => { routes.set(spec.path, spec.handler); return () => {} } } as never, {
      ctx: { effect: (fn: () => unknown) => { fn() }, get: (name: string) => name === 'connection' ? connection : undefined } as never,
      config: {} as never,
      superagentHost: m.h,
      superagentTeams: { get: () => m.h, decisionCards: () => m.h.decisionCards() } as never,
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

    const post = (body: Record<string, unknown>, headers: Record<string, string>) => {
      const req = new EventEmitter() as IncomingMessage
      req.method = 'POST'
      req.url = '/__dsh_a2a/superagent'
      req.headers = headers
      let status = 0
      let payload = ''
      const res = { writeHead: (code: number) => { status = code; return res }, end: (data?: string) => { payload = data ?? '' } } as unknown as ServerResponse
      routes.get('/__dsh_a2a/superagent')!(req, res)
      req.emit('data', Buffer.from(JSON.stringify(body)))
      req.emit('end')
      return { status, body: JSON.parse(payload) as Record<string, unknown> }
    }

    try {
      const t1 = m.accept('http-one')
      const b1 = await m.waitBound('session-m1', t1)
      const t2 = m.accept('http-two')
      const b2 = await m.waitBound('session-m2', t2)
      const queued = m.accept('http-queued')
      expect(queued).toBeTruthy()
      m.loadedMap.set('session-m1', false)
      m.loadedMap.set('session-m2', false)
      const deliveredBefore = m.delivered.length

      // Bare API key and scoped delegate are both refused with 403.
      expect(post({ action: 'end-stale-assignment', operation_id: 'op-http-1', ticket_id: t1, run: runOf(b1), reason: 'bare' }, { 'x-api-key': 'k' })).toMatchObject({ status: 403, body: { code: 'owner-proof' } })
      expect(post({ action: 'end-stale-assignment', operation_id: 'op-http-1', ticket_id: t1, run: runOf(b1), reason: 'scoped' }, { 'x-dsh-owner-delegate': scoped.token })).toMatchObject({ status: 403, body: { code: 'owner-delegate-scope' } })
      expect(m.slotsUsed('session-m1')).toBe(1)

      // Full owner delegate succeeds and writes delegate audit.
      expect(post({ action: 'end-stale-assignment', operation_id: 'op-http-1', ticket_id: t1, run: runOf(b1), reason: 'dormant via delegate' }, { 'x-dsh-owner-delegate': full.token })).toMatchObject({
        status: 200,
        body: { ok: true, ended: true, released_slot: true, record: { kind: 'stale-assignment', actor: 'delegate:del-full', endedReason: 'stale' } },
      })
      expect(readFileSync(audit, 'utf8')).toContain('ticket.end-stale-assignment')
      expect(m.slotsUsed('session-m1')).toBe(0)

      // Browser owner succeeds directly too.
      expect(post({ action: 'end-stale-assignment', operation_id: 'op-http-2', ticket_id: t2, run: runOf(b2), reason: 'dormant via browser', ended_reason: 'superseded', force: true }, { cookie: 'owner=ok' })).toMatchObject({
        status: 200,
        body: { ok: true, ended: true, released_slot: true, record: { kind: 'stale-assignment', actor: 'browser-owner', endedReason: 'superseded', force: true } },
      })
      expect(m.slotsUsed('session-m2')).toBe(0)

      // Neither dormant session was woken or delivered to (even though a third ticket was queued!).
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(m.delivered.slice(deliveredBefore).filter(d => d.member === 'session-m1' || d.member === 'session-m2')).toEqual([])
    } finally {
      configureOwnerDelegates(undefined)
      configureOwnerRefusalAudit(undefined)
      await m.h.stop()
    }
  })

  it('owner force=true ends a running assignment with an active turn, cancels the turn, and holds the slot until the old turn idles', async () => {
    const m = await makeTeam({ cancelTurnResult: true })
    try {
      const t1 = m.accept('active-running-ticket')
      const b1 = await m.waitBound('session-m1', t1)
      const run = runOf(b1)
      const t2 = m.accept('queued-behind-active')
      m.busyMap.set('session-m1', true)
      m.turnMap.set('session-m1', { quiet: true, text: 'running tools' })
      // The host attributes the active turn (turn 1) to this assignment's run.
      expect(m.claim('session-m1', t1, 1)).toBe(run)
      expect(m.h.activeTurnRunOf('session-m1', t1)).toBe(run)

      // Without force, the active turn still refuses.
      expect(m.h.endStaleAssignment({
        operationId: 'op-active-no-force', ticketId: t1, run, reason: 'must not end without force', actor: 'browser-owner',
      })).toMatchObject({ ok: false, code: 'active-turn' })
      expect(m.slotsUsed('session-m1')).toBe(1)
      expect(m.cancelCalls).toEqual([])

      // Wrong run is refused with stale-run even with force.
      expect(m.h.endStaleAssignment({
        operationId: 'op-active-wrong-run', ticketId: t1, run: 'wrong-run', reason: 'wrong run', actor: 'browser-owner', force: true,
      })).toMatchObject({ ok: false, code: 'stale-run' })

      const out = m.h.endStaleAssignment({
        operationId: 'op-active-force', ticketId: t1, run, reason: 'owner ends the running assignment', actor: 'browser-owner', force: true,
      })
      expect(out).toMatchObject({
        ok: true, ended: true, released_slot: true, reconciled: true,
        ended_reason: 'stale', member_loaded: true,
        record: { kind: 'stale-assignment', operationId: 'op-active-force', force: true, cancelRequested: true },
      })
      expect(m.cancelCalls).toEqual(['session-m1'])
      expect(m.slotsUsed('session-m1')).toBe(0)
      expect(m.ticket(t1).assignments.at(-1)).toMatchObject({ state: 'ended', endedReason: 'stale' })
      // The old turn has not emitted idle yet: the queued ticket must not start on m1 until it does.
      m.h.pass()
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(m.ticket(t2).assignments.at(-1)?.state).toBe('pending')
      expect(m.slotsUsed('session-m1')).toBe(0)

      // Same operationId + force=true is idempotent; reusing operationId without force is a conflict.
      expect(m.h.endStaleAssignment({
        operationId: 'op-active-force', ticketId: t1, run, reason: 'owner ends the running assignment', actor: 'browser-owner', force: true,
      })).toMatchObject({ ok: true, idempotent: true, record: { operationId: 'op-active-force' } })
      expect(m.cancelCalls).toEqual(['session-m1'])
      expect(m.h.endStaleAssignment({
        operationId: 'op-active-force', ticketId: t1, run, reason: 'owner ends the running assignment', actor: 'browser-owner',
      })).toMatchObject({ ok: false, code: 'operation-conflict' })

      // The cancelled turn settles with the consumed run: the hold clears and the queued ticket can now bind.
      m.busyMap.set('session-m1', false)
      m.turnMap.set('session-m1', { quiet: true, text: 'cancelled' })
      m.h.memberIdle('session-m1', run)
      await m.waitBound('session-m1', t2)
      expect(m.slotsUsed('session-m1')).toBe(1)
    } finally {
      await m.h.stop()
    }
  })

  it('owner force=true on a loaded busy member records cancelRequested=false when the host cannot cancel the turn', async () => {
    const m = await makeTeam({ cancelTurnResult: false })
    try {
      const ticketId = m.accept('busy-no-cancel')
      const binding = await m.waitBound('session-m1', ticketId)
      const run = runOf(binding)
      m.busyMap.set('session-m1', true)
      expect(m.claim('session-m1', ticketId, 1)).toBe(run)
      const out = m.h.endStaleAssignment({
        operationId: 'op-force-no-cancel', ticketId, run, reason: 'end busy assignment', actor: 'browser-owner', force: true,
      })
      expect(out).toMatchObject({ ok: true, ended: true, record: { force: true, cancelRequested: false } })
      expect(m.cancelCalls).toEqual(['session-m1'])
      expect(m.slotsUsed('session-m1')).toBe(0)
    } finally {
      await m.h.stop()
    }
  })

  it('regression 1: a force end does not cancel a loaded member busy with a personal (unattributed) turn', async () => {
    const m = await makeTeam({ cancelTurnResult: true })
    try {
      const ticketId = m.accept('personal-turn-ticket')
      const binding = await m.waitBound('session-m1', ticketId)
      const run = runOf(binding)
      m.busyMap.set('session-m1', true)
      // The current numbered turn came from a personal (non-superagent) message the host does not recognize:
      // the turn exists in openTurns but carries no run attribution.
      m.h.memberInboxClaimed('session-m1', 'personal-msg-7', 7)
      expect(m.h.activeTurnRunOf('session-m1')).toBeUndefined()
      const out = m.h.endStaleAssignment({
        operationId: 'op-personal-turn', ticketId, run, reason: 'end while personal turn active', actor: 'browser-owner', force: true,
      })
      expect(out).toMatchObject({ ok: true, ended: true, record: { force: true, cancelRequested: false } })
      expect(m.cancelCalls).toEqual([])
      expect(m.slotsUsed('session-m1')).toBe(0)
    } finally {
      await m.h.stop()
    }
  })

  it('regression 2: an idle for an older consumed run does not release the next force-end pause', async () => {
    const m = await makeTeam({ cancelTurnResult: true, maxConcurrent: 1 })
    try {
      const t1 = m.accept('first-force')
      const b1 = await m.waitBound('session-m1', t1)
      const run1 = runOf(b1)
      m.busyMap.set('session-m1', true)
      m.turnMap.set('session-m1', { quiet: true, text: 'running 1' })
      expect(m.claim('session-m1', t1, 1)).toBe(run1)
      expect(m.h.endStaleAssignment({
        operationId: 'op-older-force', ticketId: t1, run: run1, reason: 'force end first', actor: 'browser-owner', force: true,
      })).toMatchObject({ ok: true, ended: true, record: { cancelRequested: true } })
      expect(m.cancelCalls).toEqual(['session-m1'])
      // First cancelled turn settles with its own run: pause clears and next ticket binds.
      m.busyMap.set('session-m1', false)
      m.turnMap.set('session-m1', { quiet: true, text: 'first settled' })
      m.h.memberIdle('session-m1', run1)
      const t2 = m.accept('second-force')
      const b2 = await m.waitBound('session-m1', t2)
      const run2 = runOf(b2)
      const t3 = m.accept('third-queued')
      expect(t3).toBeTruthy()

      // Second assignment runs in turn 2 and gets force-ended too.
      m.busyMap.set('session-m1', true)
      m.turnMap.set('session-m1', { quiet: true, text: 'running 2' })
      expect(m.claim('session-m1', t2, 2)).toBe(run2)
      expect(m.h.endStaleAssignment({
        operationId: 'op-newer-force', ticketId: t2, run: run2, reason: 'force end second', actor: 'browser-owner', force: true,
      })).toMatchObject({ ok: true, ended: true, record: { cancelRequested: true } })
      expect(m.cancelCalls).toEqual(['session-m1', 'session-m1'])

      // A late idle for the OLDER consumed run must NOT release the newer pause.
      m.h.memberIdle('session-m1', run1)
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(m.ticket(t3).assignments.at(-1)?.state).toBe('pending')
      expect(m.slotsUsed('session-m1')).toBe(0)

      // The newer turn's own idle releases it and the queued ticket binds.
      m.busyMap.set('session-m1', false)
      m.turnMap.set('session-m1', { quiet: true, text: 'second settled' })
      m.h.memberIdle('session-m1', run2)
      await m.waitBound('session-m1', t3)
      expect(m.slotsUsed('session-m1')).toBe(1)
    } finally {
      await m.h.stop()
    }
  })
})
