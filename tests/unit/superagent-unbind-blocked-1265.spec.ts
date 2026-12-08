// @vitest-environment node
/**
 * #1265: a ticket waiting on a person (person/blocked) can give its execution slot back and stay blocked.
 * The control action `unbind-blocked` takes the same owner proof as `supersede`; the card option 「摘绑定保持 blocked」
 * does the same thing; once a person answers, the ticket is dispatched anew to whichever seat is free.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readFileSync, writeFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { runOf } from '../../src/superagent/host/executor.ts'
import { ticketStage } from '../../src/superagent/upstream/dsh-superagent/src/core/index.ts'
import { offersUnbind, UNBIND_OPTION } from '../../src/superagent/host/decisions.ts'
import { OBSERVER_PRESET } from '../../src/superagent/host/role-tools.ts'
import { configureOwnerDelegates, configureOwnerRefusalAudit } from '../../src/superagent/host/owner-proof.ts'
import { OwnerRefusalAudit } from '../../src/superagent/host/owner-refusal-audit.ts'
import { OwnerDelegates, issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import { registerSuperagentFaces } from '../../src/faces/superagent.ts'

const BLOCKED = 'waiting for a person to supply the signed form'

async function makeTeam(opts: {
  home?: string
  local?: string[]
  memberTurn?: (member: string) => { quiet: boolean; text: string } | undefined
  autoApprove?: boolean
  now?: () => number
} = {}) {
  const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
  const { routeItem } = await import('../../src/superagent/host/tools.ts')
  const home = opts.home ?? mkdtempSync(join(tmpdir(), 'sa-1265-'))
  const workspace = mkdtempSync(join(tmpdir(), 'sa-1265-ws-'))
  const local = opts.local ?? ['session-r', 'session-m1']
  const presetOf = (id: string) => id === 'session-o' ? OBSERVER_PRESET : undefined
  let msgSeq = 0
  const delivered: Array<{ member: string; text: string; ticketId?: string; kind?: string }> = []
  const h = new SuperagentHost({
    canvasTeam: (name: string) => name === 'team' ? { local, remote: [] } : undefined,
    home,
    logger: { info: () => {}, warn: () => {} },
    deliverToSession: (member: string, text: string, meta?: { ticketId: string; kind: string }) => {
      delivered.push({ member, text, ...(meta !== undefined ? { ticketId: meta.ticketId, kind: meta.kind } : {}) })
      return { ok: true, messageId: `host-msg-${String(++msgSeq)}` }
    },
    interval: () => () => {},
    memberTurn: opts.memberTurn ?? (() => ({ quiet: true, text: '' })),
    sessionName: (id: string) => id,
    presetOf,
    workspaceOf: () => workspace,
  } as never)
  if (opts.home === undefined) expect(h.saveSettings({ canvas: 'team', router: 'session-r' }, () => true, presetOf)).toMatchObject({ ok: true })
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
  const ticket = (id: string) => h.store.tickets.get(id)!
  const stage = (id: string) => ticketStage(ticket(id))
  /** A ticket its member reported blocked, with the turn still open (the binding holds the slot). */
  const blocked = async (title: string, member = 'session-m1') => {
    const id = accept(title)
    const bound = await waitBound(member, id)
    h.executor.memberRead(member)
    // The run travels with the report: a seat that has had a run consumed is only heard on its current one.
    expect(h.report(member, { state: 'blocked', summary: BLOCKED }, id, undefined, runOf(bound))).toMatchObject({ ok: true })
    expect(stage(id)).toEqual({ stage: 'person', action: 'blocked' })
    return id
  }
  return { h, home, delivered, accept, waitBound, ticket, stage, blocked }
}

const unbind = (m: Awaited<ReturnType<typeof makeTeam>>, ticketId: string) => m.h.unbindBlocked({ ticketId, reason: 'owner frees the seat', actor: 'browser-owner' })
const slotsUsed = (m: Awaited<ReturnType<typeof makeTeam>>, member: string) => m.h.executor.slotStateOf(member).executionSlotsUsed
/** Later than the blocked report, so a person's message counts as an answer to it. */
const later = () => new Promise(resolve => setTimeout(resolve, 5))

describe('#1265 unbind-blocked', () => {
  it('frees the slot of a running blocked ticket, keeps it blocked, records who and when, and lets the seat take the next ticket', async () => {
    const m = await makeTeam()
    try {
      const first = await m.blocked('first')
      const next = m.accept('next')
      expect(slotsUsed(m, 'session-m1')).toBe(1)
      const run = runOf(m.h.executor.bindingOf('session-m1')!)

      const out = unbind(m, first)
      expect(out).toMatchObject({ ok: true, unbound: true, member: 'session-m1', record: { kind: 'unbind-blocked', actor: 'browser-owner', ticketId: first } })
      expect((out.record as { at: string }).at).toMatch(/^\d{4}-/)
      expect(m.stage(first)).toEqual({ stage: 'person', action: 'blocked' })
      expect(m.h.executor.list().some(b => b.ticketId === first)).toBe(false)
      expect(m.ticket(first).inputs.some(i => i.kind === 'note' && i.text.includes('browser-owner') && i.text.includes('执行绑定'))).toBe(true)
      expect(m.h.executor.checkRun('session-m1', first, run)).toMatchObject({ ok: false, reason: 'run-consumed' })
      expect(m.h.report('session-m1', { state: 'ready', summary: 'late' }, first, undefined, run)).not.toMatchObject({ ok: true, stage: { stage: 'person', action: 'review' } })
      await m.waitBound('session-m1', next)
      expect(m.stage(first)).toEqual({ stage: 'person', action: 'blocked' })
      // A second call answers from what is already done.
      expect(unbind(m, first)).toMatchObject({ ok: true, unbound: false, member: 'session-m1' })
    } finally { await m.h.stop() }
  })

  it('unbinds a parked blocked ticket too, so a host note no longer calls the old seat back to it', async () => {
    const m = await makeTeam()
    try {
      const id = await m.blocked('parked')
      m.h.executor.memberIdle('session-m1', { quiet: true, text: '' })
      expect(slotsUsed(m, 'session-m1')).toBe(0)
      expect(m.h.executor.slotStateOf('session-m1').parkedTickets.map(p => p.ticketId)).toEqual([id])
      expect(unbind(m, id)).toMatchObject({ ok: true, unbound: true })
      expect(m.h.executor.slotStateOf('session-m1').parkedTickets).toEqual([])
      const sent = m.delivered.length
      m.h.noteAs(id, 'a host fact', 'host')
      m.h.pass()
      await later()
      expect(m.delivered.slice(sent).filter(d => d.ticketId === id)).toEqual([])
      expect(m.stage(id)).toEqual({ stage: 'person', action: 'blocked' })
    } finally { await m.h.stop() }
  })

  it('refuses a ticket that is not person/blocked, and a seat whose turn is not known to be over', async () => {
    const working = await makeTeam()
    try {
      const id = working.accept('working')
      await working.waitBound('session-m1', id)
      expect(unbind(working, id)).toMatchObject({ ok: false, code: 'not-blocked' })
      expect(working.h.report('session-m1', { state: 'waiting', summary: 'later' }, id)).toMatchObject({ ok: true })
      expect(unbind(working, id)).toMatchObject({ ok: false, code: 'not-blocked' })
      expect(unbind(working, 'ticket-none')).toMatchObject({ ok: false, code: 'ticket-not-open' })
      expect(working.h.unbindBlocked({ ticketId: id, reason: '  ', actor: 'browser-owner' })).toMatchObject({ ok: false, code: 'reason' })
      expect(slotsUsed(working, 'session-m1')).toBe(1)
    } finally { await working.h.stop() }

    for (const [turn, code] of [[{ quiet: false, text: '' }, 'background-jobs-active'], [undefined, 'turn-state-unknown']] as const) {
      const m = await makeTeam({ memberTurn: () => turn })
      try {
        const id = await m.blocked('busy')
        expect(unbind(m, id)).toMatchObject({ ok: false, code })
        expect(slotsUsed(m, 'session-m1')).toBe(1)
      } finally { await m.h.stop() }
    }
  })

  it('refuses a ticket whose member reported failed rather than blocked', async () => {
    const m = await makeTeam()
    try {
      const id = m.accept('failed')
      await m.waitBound('session-m1', id)
      m.h.executor.memberRead('session-m1')
      expect(m.h.report('session-m1', { state: 'failed', summary: 'cannot be done' }, id)).toMatchObject({ ok: true })
      expect(unbind(m, id)).toMatchObject({ ok: false, code: 'not-blocked' })
      expect(slotsUsed(m, 'session-m1')).toBe(1)
    } finally { await m.h.stop() }
  })

  it('refuses while anything about the Assignment is still on its way, and keeps the binding', async () => {
    const m = await makeTeam()
    try {
      const id = await m.blocked('in-flight')
      const binding = m.h.executor.bindingOf('session-m1')!
      const inner = m.h.executor as unknown as { delivering: Set<string>; resuming: Set<string>; background: Map<string, number> }
      const refused = (code: string) => {
        expect(unbind(m, id)).toMatchObject({ ok: false, code })
        expect(m.h.executor.bindingOf('session-m1')).toBe(binding)
      }

      for (const card of ['sending', 'unknown'] as const) {
        binding.card = card
        refused('assignment-in-flight')
      }
      delete binding.card
      binding.deferredAssign = true
      refused('assignment-in-flight')
      delete binding.deferredAssign

      inner.delivering.add(binding.assignmentId)
      refused('inputs-in-flight')
      inner.delivering.delete(binding.assignmentId)

      inner.resuming.add(binding.assignmentId)
      refused('turn-resuming')
      inner.resuming.delete(binding.assignmentId)

      // The executor has its own background check, apart from the host's reading of the member's turn.
      inner.background.set('session-m1', 1)
      expect(m.h.executor.unbindable(id)).toMatchObject({ ok: false, code: 'background-jobs-active' })
      inner.background.delete('session-m1')

      const pending = vi.spyOn(m.h.deliverables, 'hasPendingTicket').mockImplementation(ticketId => ticketId === id)
      refused('delivery-unconfirmed')
      pending.mockRestore()

      expect(unbind(m, id)).toMatchObject({ ok: true, unbound: true })
    } finally { await m.h.stop() }
  })

  it('reads the option only on a router or observer card about a ticket', () => {
    const card = { options: [UNBIND_OPTION, '继续等'], relatedTicketId: 't' }
    for (const source of ['router', 'observer'] as const) expect(offersUnbind({ ...card, source })).toBe(true)
    for (const source of ['ticket', 'health', 'tool', 'outbound', 'staffing', 'sender', 'peer-channel', 'blueprint'] as const) expect(offersUnbind({ ...card, source })).toBe(false)
    expect(offersUnbind({ source: 'router', options: card.options })).toBe(false)
    expect(offersUnbind({ ...card, source: 'router', options: ['继续等', '先停'] })).toBe(false)
  })

  it('dispatches the ticket anew once a person answers, to a seat free at that time, carrying the answer', async () => {
    const m = await makeTeam({ local: ['session-r', 'session-m1', 'session-m2'] })
    try {
      const id = await m.blocked('answered')
      const first = m.ticket(id).assignments.at(-1)!.id
      expect(unbind(m, id)).toMatchObject({ ok: true, unbound: true })
      const other = m.accept('takes-m1')
      await m.waitBound('session-m1', other)
      await later()
      expect(m.h.answer(id, 'the signed form is attached')).toMatchObject({ ok: true })
      await m.waitBound('session-m2', id)
      expect(m.ticket(id).assignments.at(-1)!.id).not.toBe(first)
      expect(m.ticket(id).assignments.find(a => a.id === first)).toMatchObject({ state: 'ended' })
      await vi.waitFor(() => { expect(m.delivered.some(d => d.member === 'session-m2' && d.text.includes('the signed form is attached'))).toBe(true) })
      expect(m.h.executor.isUnbound(first)).toBe(false)
    } finally { await m.h.stop() }
  })

  it('stays unbound across a restart, and still dispatches when the answer comes after it', async () => {
    const before = await makeTeam()
    const id = await before.blocked('restart')
    expect(unbind(before, id)).toMatchObject({ ok: true, unbound: true })
    const assignment = before.ticket(id).assignments.at(-1)!.id
    await before.h.stop()

    const after = await makeTeam({ home: before.home })
    try {
      after.h.pass()
      await later()
      expect(after.h.executor.list().filter(b => b.ticketId === id)).toEqual([])
      // Restart recovery neither parks it back on its old seat nor calls it lost, and no pass dispatches it early.
      expect(after.h.executor.slotStateOf('session-m1').parkedTickets).toEqual([])
      expect(after.ticket(id).delivery).toBeUndefined()
      expect(after.ticket(id).assignments.at(-1)!.id).toBe(assignment)
      expect(after.delivered.filter(d => d.ticketId === id)).toEqual([])
      expect(after.h.executor.isUnbound(assignment)).toBe(true)
      expect(after.stage(id)).toEqual({ stage: 'person', action: 'blocked' })
      expect(after.h.answer(id, 'here it is')).toMatchObject({ ok: true })
      await after.waitBound('session-m1', id)
    } finally { await after.h.stop() }
  })

  it('lets a person retry an unbound blocked ticket', async () => {
    const m = await makeTeam()
    try {
      const id = await m.blocked('retried')
      expect(unbind(m, id)).toMatchObject({ ok: true })
      m.h.retryTicket(id)
      expect(m.ticket(id).delivery).toBeUndefined()
      // The retry does not describe the ticket as having lost its seat: it was unbound on purpose.
      expect(m.ticket(id).inputs.filter(i => i.kind === 'note' && i.text.includes('no active or parked seat binding'))).toEqual([])
      await m.waitBound('session-m1', id)
    } finally { await m.h.stop() }
  })

  it('card option: the owner choosing it frees the seat for the next ticket; another option does not', async () => {
    const m = await makeTeam()
    try {
      const id = await m.blocked('card')
      const next = m.accept('queued-behind')
      const spec = { level: 'P1' as const, options: [UNBIND_OPTION, '继续等'], recommended: UNBIND_OPTION }
      expect(m.h.proposeDecision('router', 'session-r', '这张单怎么办', spec, 'r')).toMatchObject({ ok: false, code: 'ticket' })

      const keep = m.h.proposeDecision('router', 'session-r', '这张单先放着吗', spec, 'r', undefined, { relatedTicketId: id }) as { id: string }
      expect(m.h.decide(keep.id, 'choose', '继续等')).toMatchObject({ ok: true })
      expect(slotsUsed(m, 'session-m1')).toBe(1)

      const card = m.h.proposeDecision('router', 'session-r', '这张单怎么办', spec, 'r', undefined, { relatedTicketId: id }) as { id: string }
      const out = m.h.decide(card.id, 'choose', UNBIND_OPTION)
      expect(out).toMatchObject({ ok: true, unbind: { ok: true, unbound: true, record: { actor: 'owner-decision' } } })
      await m.waitBound('session-m1', next)
      expect(m.stage(id)).toEqual({ stage: 'person', action: 'blocked' })
    } finally { await m.h.stop() }
  })

  it('card option: refused before the decision is consumed when the ticket cannot be unbound', async () => {
    const m = await makeTeam()
    try {
      const id = m.accept('still-working')
      await m.waitBound('session-m1', id)
      const card = m.h.proposeDecision('router', 'session-r', '摘掉吗', { level: 'P1', options: [UNBIND_OPTION, '继续等'], recommended: UNBIND_OPTION }, 'r', undefined, { relatedTicketId: id }) as { id: string }
      expect(m.h.decide(card.id, 'choose', UNBIND_OPTION)).toMatchObject({ ok: false, code: 'not-blocked' })
      expect(m.h.decisionCards().some(c => c.id === card.id)).toBe(true)
      expect(slotsUsed(m, 'session-m1')).toBe(1)
    } finally { await m.h.stop() }
  })

  it('face: the control action and the card option take a browser owner or a full owner delegate, never a scoped one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-1265-delegates-'))
    const storePath = join(dir, 'owner-delegates.json')
    const io = {
      read: (p: string) => { try { return readFileSync(p, 'utf8') } catch { return undefined } },
      write: (p: string, text: string) => { writeFileSync(p, text, { mode: 0o600 }) },
      now: () => new Date(),
    }
    const full = issueOwnerDelegate(storePath, 'full', 7, { ...io, random: () => ({ id: 'del-full', token: 'dshod_full_token' }) })
    const scoped = issueOwnerDelegate(storePath, 'scoped', 7, { ...io, random: () => ({ id: 'del-scoped', token: 'dshod_scoped_token' }) }, ['decision.decide'])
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
    const post = (path: string, body: Record<string, unknown>, headers: Record<string, string>) => {
      const req = new EventEmitter() as IncomingMessage
      req.method = 'POST'
      req.url = path
      req.headers = headers
      let status = 0
      let payload = ''
      const res = { writeHead: (code: number) => { status = code; return res }, end: (data?: string) => { payload = data ?? '' } } as unknown as ServerResponse
      routes.get(path)!(req, res)
      req.emit('data', Buffer.from(JSON.stringify(body)))
      req.emit('end')
      return { status, body: JSON.parse(payload) as Record<string, unknown> }
    }
    const control = '/__dsh_a2a/superagent'
    const decisions = '/__dsh_a2a/superagent/decisions'
    const asFull = { 'x-dsh-owner-delegate': full.token }
    const asScoped = { 'x-dsh-owner-delegate': scoped.token }
    try {
      const one = await m.blocked('one', 'session-m1')
      const two = await m.blocked('two', 'session-m2')
      expect(post(control, { action: 'unbind-blocked', ticket_id: one, reason: 'r' }, { 'x-api-key': 'k' })).toMatchObject({ status: 403, body: { code: 'owner-proof' } })
      expect(post(control, { action: 'unbind-blocked', ticket_id: one, reason: 'r' }, asScoped)).toMatchObject({ status: 403, body: { code: 'owner-delegate-scope' } })
      expect(slotsUsed(m, 'session-m1')).toBe(1)
      expect(post(control, { action: 'unbind-blocked', ticket_id: one, reason: 'r' }, asFull)).toMatchObject({ status: 200, body: { ok: true, unbound: true, record: { actor: 'delegate:del-full' } } })
      expect(readFileSync(audit, 'utf8')).toContain('ticket.unbind-blocked')

      // A full delegate deciding the card is the same act, and leaves an audit line naming the card.
      const three = await m.blocked('three', 'session-m1')
      const delegated = m.h.proposeDecision('router', 'session-r', '摘掉第三张吗', { level: 'P2', options: [UNBIND_OPTION, '继续等'], recommended: UNBIND_OPTION }, 'r', undefined, { relatedTicketId: three }) as { id: string }
      // Its record names the delegate (#1248), not the owner.
      expect(post(decisions, { id: delegated.id, how: 'choose', option: UNBIND_OPTION }, asFull)).toMatchObject({ status: 200, body: { ok: true, unbind: { ok: true, unbound: true, record: { actor: 'delegate:full' } } } })
      const line = readFileSync(audit, 'utf8').split('\n').find(row => row.includes(delegated.id) && row.includes('ticket.unbind-blocked'))
      expect(line).toContain(three)

      const card = m.h.proposeDecision('router', 'session-r', '摘掉第二张吗', { level: 'P2', options: [UNBIND_OPTION, '继续等'], recommended: UNBIND_OPTION }, 'r', undefined, { relatedTicketId: two }) as { id: string }
      expect(post(decisions, { id: card.id, how: 'approve' }, asScoped)).toMatchObject({ status: 403, body: { code: 'owner-delegate-scope' } })
      // The refused decision leaves its line in the owner surface's refusal trace (#1213).
      expect(readFileSync(refusals, 'utf8').split('\n').filter(Boolean).map(row => JSON.parse(row) as Record<string, unknown>).filter(row => row.path === decisions)).toEqual([expect.objectContaining({ status: 403, code: 'owner-delegate-scope', cred: 'delegate' })])
      expect(post(decisions, { id: card.id, how: 'choose', option: 'o1' }, asScoped)).toMatchObject({ status: 403, body: { code: 'owner-delegate-scope' } })
      expect(slotsUsed(m, 'session-m2')).toBe(1)
      expect(post(decisions, { id: card.id, how: 'choose', option: UNBIND_OPTION }, { cookie: 'owner=ok' })).toMatchObject({ status: 200, body: { ok: true, unbind: { ok: true, unbound: true, record: { actor: 'owner-decision' } } } })
      expect(slotsUsed(m, 'session-m2')).toBe(0)
    } finally {
      configureOwnerDelegates(undefined)
      configureOwnerRefusalAudit(undefined)
      await m.h.stop()
    }
  })

  it('only the owner decides such a card: the observer refusal and the automatic approval both leave it', async () => {
    const { observerRefusal } = await import('../../src/superagent/host/observer-decisions.ts')
    const base = { id: 'd-1', question: 'q', source: 'router', by: 'session-r', at: '2026-01-01T00:00:00.000Z', level: 'P2', options: [UNBIND_OPTION, '继续等'], recommended: UNBIND_OPTION, relatedTicketId: 't',
      observerBinding: { generation: 'g', createdAt: '2026-01-02T00:00:00.000Z', proposer: 'session-r', target: { kind: 'router-receipt', session: 'session-r' } } }
    const check = { observer: true, approver: true, identityKnown: true, paused: false, pending: true, targetAvailable: true, used: 0, session: 'session-o', now: Date.parse('2026-01-03T00:00:00.000Z'), rule: { armedAt: '2026-01-01T00:00:00.000Z', maxLevel: 'P2', perHour: 5 } }
    expect(observerRefusal(base as never, check as never)).toBe('owner-only')
    expect(observerRefusal({ ...base, relatedTicketId: undefined } as never, check as never)).toBeUndefined()

    const m = await makeTeam()
    try {
      const id = await m.blocked('auto')
      expect(m.h.saveSettings({ autoApprove: { enabled: true, sources: ['router'], levels: ['P2'], afterMinutes: 15, perHour: 5 } }, () => true, () => undefined)).toMatchObject({ ok: true })
      const spec = { level: 'P2' as const, recommended: UNBIND_OPTION, options: [UNBIND_OPTION, '继续等'] }
      const guarded = m.h.proposeDecision('router', 'session-r', '自动摘吗', spec, 'r', undefined, { relatedTicketId: id }) as { id: string }
      const plain = m.h.proposeDecision('router', 'session-r', '别的事', { level: 'P2', recommended: '好', options: ['好', '不'] }, 'r') as { id: string }
      const realNow = Date.now()
      vi.useFakeTimers({ toFake: ['Date'] })
      try {
        vi.setSystemTime(realNow + 30 * 60_000)
        expect(m.h.autoApproveCards()).toBe(1)
      } finally { vi.useRealTimers() }
      const book = (m.h as unknown as { decisions: { get(id: string): { decided?: unknown } | undefined } }).decisions
      expect(book.get(guarded.id)?.decided).toBeUndefined()
      expect(book.get(plain.id)?.decided).toBeDefined()
      expect(slotsUsed(m, 'session-m1')).toBe(1)
    } finally { await m.h.stop() }
  })
})
