// @vitest-environment node
/**
 * #929 / #951 S1b: unit fault-injection & boundary tests for:
 * - atomic ticket withdrawal convergence: ticket store failure never reports ok:true, decision book failure never reports ok:true;
 * - retry recovery after decision book failure completes withdrawn state with zero duplicate holder notification and without disturbing a newer question;
 * - peer-channel special-card withdrawal refuses owner delegates (browser-owner-only boundary).
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { routeItem } from '../../src/superagent/host/tools.ts'
import { DECISION_PENDING_BY, decisionPendingAudience, ticketCardId } from '../../src/superagent/host/decisions.ts'
import { BlobStore, formatFileRef, parseFileRef } from '../../src/blob-store.ts'
import { configureOwnerDelegates } from '../../src/superagent/host/owner-proof.ts'
import { OwnerDelegates, issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import { registerSuperagentFaces } from '../../src/faces/superagent.ts'

async function makeTeam(extraDeps: Record<string, unknown> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'sa-withdraw-rec-'))
  const delivered: Array<{ member: string; text: string }> = []
  const h = new SuperagentHost({
    canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-m1'], remote: [] } : undefined,
    home,
    logger: { info: () => {}, warn: () => {} },
    deliverToSession: (member: string, text: string) => {
      delivered.push({ member, text })
      return true
    },
    interval: () => () => {},
    memberTurn: () => ({ quiet: true, text: '' }),
    sessionName: (id: string) => id,
    ...extraDeps,
  } as never)
  expect(h.saveSettings({ canvas: 'team', router: 'session-r' }, () => true, () => undefined)).toMatchObject({ ok: true })
  h.start()
  const triggerId = (h.request('Work on spec') as { triggerId: string }).triggerId
  h.pass()
  const res = routeItem(h, { trigger_id: triggerId, kind: 'accept', title: 'Spec task', scope: 's', reason: 'r', member: 'session-m1' } as never) as { ok?: boolean; ticket_id: string }
  expect(res.ok).toBe(true)
  const ticketId = res.ticket_id
  await vi.waitFor(() => {
    const b = h.executor.bindingOf('session-m1')
    expect(b?.ticketId).toBe(ticketId)
    expect(b?.card).toBeUndefined()
  })
  return { h, home, delivered, ticketId }
}

describe('#929 / #951 S1b withdrawal failure recovery & special-card boundaries', () => {
  // The owner withdrew this question; the same words asked again are a new generation and must reach the owner (#1013: never strand).
  const structured = { level: 'P1' as const, options: ['Option A', 'Option B'], recommended: 'Option A' }
  const askVariants: Array<[string, boolean, boolean]> = [
    ['structured then structured', true, true],
    ['plain then structured', false, true],
    ['structured then plain', true, false],
    ['plain then plain', false, false],
  ]
  for (const [name, firstStructured, againStructured] of askVariants) {
    it(`a withdrawn question asked again with the same words reaches the owner (${name})`, async () => {
      const m = await makeTeam()
      try {
        const question = 'Use option A or B?'
        const ask = (withDecision: boolean) => m.h.report('session-m1', {
          state: 'blocked', summary: 'Need clarification', question, ...(withDecision ? { decision: structured } : {}),
        }, m.ticketId)
        expect(ask(firstStructured)).toMatchObject({ ok: true })
        const first = m.h.decisionCards().find(c => c.ticketId === m.ticketId)!
        const qv1 = m.h.questionVersionOfCard(first)!
        expect(m.h.decide(first.id, 'withdraw', undefined, 'asked too early', undefined, false, qv1)).toMatchObject({ ok: true, state: 'withdrawn' })
        // The withdrawal records the generation it closed; a closed card is neither waiting nor an open ticket question.
        expect(m.h.decisions.get(first.id)?.withdrawn?.questionVersion).toBe(qv1)
        expect(m.h.decisions.open().some(c => c.id === first.id)).toBe(false)
        expect(m.h.decisionCards().filter(c => c.ticketId === m.ticketId)).toHaveLength(0)

        expect(ask(againStructured)).toMatchObject({ ok: true })
        const qv2 = m.h.store.tickets.get(m.ticketId)?.attention?.id
        expect(qv2).toBeDefined()
        expect(qv2).not.toBe(qv1)
        expect(m.h.decisionCards().filter(c => c.ticketId === m.ticketId)).toHaveLength(1)
      } finally {
        await m.h.stop()
      }
    })
  }

  it('deciding a card the owner already withdrew is refused and does not reopen it', async () => {
    const m = await makeTeam()
    try {
      expect(m.h.report('session-m1', { state: 'blocked', summary: 'Need clarification', question: 'Use option A or B?', decision: structured }, m.ticketId)).toMatchObject({ ok: true })
      const card = m.h.decisionCards().find(c => c.ticketId === m.ticketId)!
      const qv = m.h.questionVersionOfCard(card)!
      expect(m.h.decide(card.id, 'withdraw', undefined, 'asked too early', undefined, false, qv)).toMatchObject({ ok: true })
      const again = m.h.decide(card.id, 'choose', undefined, undefined, undefined, false, qv) as { ok?: boolean }
      expect(again.ok).toBe(false)
      expect(m.h.decisions.get(card.id)?.withdrawn).toBeDefined()
      expect(m.h.decisions.get(card.id)?.decided).toBeUndefined()
    } finally {
      await m.h.stop()
    }
  })

  it('never reports success when ticket store atomic save fails, leaves card waiting, and succeeds cleanly on retry', async () => {
    const m = await makeTeam()
    try {
      expect(m.h.report('session-m1', {
        state: 'blocked',
        summary: 'Need clarification',
        question: 'Use option A or B?',
        decision: { level: 'P1', options: ['Option A', 'Option B'], recommended: 'Option A' },
      }, m.ticketId)).toMatchObject({ ok: true })
      const card = m.h.decisionCards().find(c => c.ticketId === m.ticketId)!
      expect(card).toBeDefined()
      const qv = m.h.questionVersionOfCard(card)!

      // Inject ticket store failure during withdraw -> MUST fail closed (code: 'storage'), card stays waiting, no delivery!
      const atomicSpy = vi.spyOn(m.h.store, 'atomic').mockImplementationOnce(() => { throw new Error('disk write failed') })
      const failed = m.h.decide(card.id, 'withdraw', undefined, 'cancelled by owner', undefined, false, qv)
      atomicSpy.mockRestore()
      expect(failed).toMatchObject({ ok: false, code: 'storage' })
      expect(m.h.decisionCards().some(c => c.id === card.id)).toBe(true)
      expect(m.h.store.tickets.get(m.ticketId)?.attention?.id).toBe(qv)
      expect(m.delivered.some(d => d.member === 'session-m1' && d.text.includes(`[属主撤卡 ${card.id}`))).toBe(false)

      // Retry succeeds and delivers the notice to holder session-m1.
      const ok = m.h.decide(card.id, 'withdraw', undefined, 'cancelled by owner', undefined, false, qv)
      expect(ok).toMatchObject({ ok: true, id: card.id, state: 'withdrawn', ticket_id: m.ticketId })
      expect(m.h.store.tickets.get(m.ticketId)?.attention).toBeUndefined()
      await vi.waitFor(() => {
        expect(m.delivered.some(d => d.member === 'session-m1' && d.text.includes(`[属主撤卡 ${card.id}@${qv}]`) && d.text.includes('cancelled by owner'))).toBe(true)
      })
    } finally {
      await m.h.stop()
    }
  })

  it('recovers cleanly when decisions.ownerWithdraw fails after ticket commit: retry finishes withdrawal with zero duplicate notice and leaves a newer question untouched', async () => {
    const m = await makeTeam()
    try {
      expect(m.h.report('session-m1', {
        state: 'blocked',
        summary: 'First question',
        question: 'First obsolete question?',
        decision: { level: 'P1', options: ['Yes', 'No'], recommended: 'No' },
      }, m.ticketId)).toMatchObject({ ok: true })
      const oldCard = m.h.decisionCards().find(c => c.ticketId === m.ticketId)!
      const oldQv = m.h.questionVersionOfCard(oldCard)!

      // Inject failure in decisions.ownerWithdraw AFTER ticket side committed -> MUST fail closed (NOT ok: true)!
      const withdrawSpy = vi.spyOn(m.h.decisions, 'ownerWithdraw').mockImplementationOnce(() => { throw new Error('decisions.json full') })
      const failed = m.h.decide(oldCard.id, 'withdraw', undefined, 'old question dropped', undefined, false, oldQv)
      withdrawSpy.mockRestore()
      expect(failed).toMatchObject({ ok: false, code: 'storage' })
      expect(m.h.decisions.get(oldCard.id)?.withdrawn).toBeUndefined()

      // Ticket holder receives the single withdrawal notice from the committed ticket side.
      await vi.waitFor(() => {
        expect(m.delivered.filter(d => d.member === 'session-m1' && d.text.includes(`[属主撤卡 ${oldCard.id}@${oldQv}]`))).toHaveLength(1)
      })

      // Meanwhile, ticket holder asks a BRAND-NEW question (new generation)!
      expect(m.h.report('session-m1', {
        state: 'blocked',
        summary: 'New question',
        question: 'Brand new follow-up question?',
        decision: { level: 'P1', options: ['Keep', 'Change'], recommended: 'Keep' },
      }, m.ticketId)).toMatchObject({ ok: true })
      const newCardId = ticketCardId(m.ticketId, 'Brand new follow-up question?')
      const newAttentionId = m.h.store.tickets.get(m.ticketId)?.attention?.id
      expect(newAttentionId).toBeDefined()
      expect(newAttentionId).not.toBe(oldQv)

      // Retrying withdraw on OLD card recovers decisions.json without sending a second notice and without touching the NEW question!
      const recovered = m.h.decide(oldCard.id, 'withdraw', undefined, 'old question dropped')
      expect(recovered).toMatchObject({ ok: true, id: oldCard.id, state: 'withdrawn', recovered: true })
      // The recovered record names the generation it closed, so a later re-ask of the same words is not hidden by it.
      expect(m.h.decisions.get(oldCard.id)?.withdrawn).toMatchObject({ by: 'owner', reason: 'old question dropped', questionVersion: oldQv })

      // New question is 100% untouched and still waiting!
      expect(m.h.store.tickets.get(m.ticketId)?.attention?.id).toBe(newAttentionId)
      expect(m.h.decisionCards().some(c => c.id === newCardId)).toBe(true)

      // Zero duplicate withdrawal notice sent to holder!
      await new Promise(resolveWait => setTimeout(resolveWait, 50))
      expect(m.delivered.filter(d => d.member === 'session-m1' && d.text.includes(`[属主撤卡 ${oldCard.id}`))).toHaveLength(1)
    } finally {
      await m.h.stop()
    }
  })

  it('recovers a half-finished withdrawal after the same words were asked again: the archived record names the closed generation and the new question stays visible', async () => {
    const m = await makeTeam()
    try {
      const question = 'Use option A or B?'
      const ask = () => m.h.report('session-m1', { state: 'blocked', summary: 'Need clarification', question, decision: { level: 'P1', options: ['Option A', 'Option B'], recommended: 'Option A' } }, m.ticketId)
      expect(ask()).toMatchObject({ ok: true })
      const card = m.h.decisionCards().find(c => c.ticketId === m.ticketId)!
      const qv1 = m.h.questionVersionOfCard(card)!

      // The ticket side commits the withdrawal, then the decision book fails: the card is not yet recorded as withdrawn.
      const spy = vi.spyOn(m.h.decisions, 'ownerWithdraw').mockImplementationOnce(() => { throw new Error('decisions.json full') })
      expect(m.h.decide(card.id, 'withdraw', undefined, 'asked too early', undefined, false, qv1)).toMatchObject({ ok: false, code: 'storage' })
      spy.mockRestore()

      // The holder asks the very same question again (same card id, new generation).
      expect(ask()).toMatchObject({ ok: true })
      const qv2 = m.h.store.tickets.get(m.ticketId)?.attention?.id
      expect(qv2).toBeDefined()
      expect(qv2).not.toBe(qv1)

      // Retrying the old withdrawal finishes it on the archived generation and leaves the new question alone.
      const recovered = m.h.decide(card.id, 'withdraw', undefined, 'asked too early', undefined, false, qv1)
      expect(recovered).toMatchObject({ ok: true, state: 'withdrawn', recovered: true })
      const archived = m.h.decisions.get(`${card.id}@${qv1}`)
      expect(archived?.withdrawn).toMatchObject({ by: 'owner', questionVersion: qv1 })
      expect(m.h.store.tickets.get(m.ticketId)?.attention?.id).toBe(qv2)
      expect(m.h.decisionCards().filter(c => c.ticketId === m.ticketId)).toHaveLength(1)
    } finally {
      await m.h.stop()
    }
  })

  it('keeps peer-channel special-card withdrawal and file staging browser-owner-only (refuses owner delegates)', async () => {
    const m = await makeTeam()
    const delegatesDir = mkdtempSync(join(tmpdir(), 'sa-peer-wd-del-'))
    const storePath = join(delegatesDir, 'delegates.json')
    const io = {
      read: (p: string) => existsSync(p) ? readFileSync(p, 'utf8') : undefined,
      write: (p: string, text: string) => writeFileSync(p, text, 'utf8'),
      now: () => new Date(),
    }
    const decider = issueOwnerDelegate(storePath, 'decider', 7, { ...io, random: () => ({ id: 'del-dec', token: 'dshod_dec_token' }) }, ['team.read', 'decision.decide'])
    const full = issueOwnerDelegate(storePath, 'full', 7, { ...io, random: () => ({ id: 'del-full', token: 'dshod_full_token' }) })
    configureOwnerDelegates(new OwnerDelegates(storePath, join(delegatesDir, 'audit.jsonl')))

    // Seed a waiting peer-channel decision card directly on the host's decision book.
    const proposed = m.h.decisions.propose({
      source: 'peer-channel',
      by: 'session-r',
      question: 'Allow cross-team channel?',
      spec: { level: 'P0', options: ['Approve', 'Decline'], recommended: '' },
      at: m.h.now(),
    })
    expect(proposed.ok).toBe(true)
    const peerCardId = (proposed as { ok: true; id: string }).id

    let decisionsHandler: ((req: IncomingMessage, res: ServerResponse) => void) | undefined
    let fileHandler: ((req: IncomingMessage, res: ServerResponse) => void) | undefined
    const webServer = {
      register: (spec: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) => {
        if (spec.path === '/__dsh_a2a/superagent/decisions') decisionsHandler = spec.handler
        if (spec.path === '/__dsh_a2a/superagent/decisions/file') fileHandler = spec.handler
        return () => {}
      },
    }
    const connection = {
      browserPeer: { id: 'browser-owner' },
      admit: (req: Pick<IncomingMessage, 'headers'>) =>
        req.headers.cookie === 'owner=ok' ? { peer: { id: 'browser-owner' } } : { peer: { id: 'api-peer' } },
    }
    registerSuperagentFaces(webServer as never, {
      ctx: { effect: (fn: () => unknown) => { fn() }, get: (name: string) => name === 'connection' ? connection : undefined } as never,
      config: { team: 'dsh' } as never,
      superagentHost: m.h,
      superagentTeams: {
        get: () => m.h,
        decisionCards: () => m.h.decisionCards().map(c => ({ ...c, teamId: '', team: 'team' })),
        health: () => [],
        observerDecisionBoard: () => [],
      } as never,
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

    const call = async (handler: (req: IncomingMessage, res: ServerResponse) => void, url: string, body: string, headers: Record<string, string>) => {
      const req = new EventEmitter() as IncomingMessage
      req.method = 'POST'
      req.url = url
      req.headers = headers
      ;(req as unknown as { resume: () => void }).resume = () => {}
      let status = 0, payload = ''
      const res = {
        writeHead: (code: number) => { status = code; return res },
        end: (data?: string) => { payload = data ?? '' },
      } as unknown as ServerResponse
      handler(req, res)
      req.emit('data', Buffer.from(body))
      req.emit('end')
      return { status, body: JSON.parse(payload) as Record<string, unknown> }
    }

    try {
      // Both scoped decider delegate AND full owner delegate are refused on peer-channel withdraw and file staging!
      expect(await call(decisionsHandler!, '/__dsh_a2a/superagent/decisions', JSON.stringify({ teamId: '', id: peerCardId, how: 'withdraw', reason: 'delegate try' }), { 'x-dsh-owner-delegate': decider.token })).toMatchObject({ status: 403 })
      expect(await call(decisionsHandler!, '/__dsh_a2a/superagent/decisions', JSON.stringify({ teamId: '', id: peerCardId, how: 'withdraw', reason: 'full delegate try' }), { 'x-dsh-owner-delegate': full.token })).toMatchObject({ status: 403 })
      expect(await call(fileHandler!, `/__dsh_a2a/superagent/decisions/file?teamId=&id=${peerCardId}&name=a.txt`, 'bytes', { 'x-dsh-owner-delegate': full.token })).toMatchObject({ status: 403 })

      // Direct browser owner CAN withdraw the peer-channel card.
      expect(await call(decisionsHandler!, '/__dsh_a2a/superagent/decisions', JSON.stringify({ teamId: '', id: peerCardId, how: 'withdraw', reason: 'browser owner withdrew' }), { cookie: 'owner=ok' })).toMatchObject({ status: 200, body: { ok: true, state: 'withdrawn' } })
    } finally {
      configureOwnerDelegates(undefined)
      await m.h.stop()
    }
  })

  it('releases or resumes observer-armed withdraw reservation when ticket persistence fails', async () => {
    const m = await makeTeam()
    try {
      // Enable observer delegation so withdrawCard takes reserveOwnerDecision before writing ticket store.
      expect(m.h.saveSettings({ observerDecides: { maxLevel: 'P1', perHour: 4 } }, () => true, () => undefined)).toMatchObject({ ok: true })
      expect(m.h.report('session-m1', {
        state: 'blocked',
        summary: 'Need approval',
        question: 'Deploy v2?',
        decision: { level: 'P1', options: ['Deploy', 'Hold'], recommended: 'Hold' },
      }, m.ticketId)).toMatchObject({ ok: true })
      const card = m.h.decisionCards().find(c => c.ticketId === m.ticketId)!
      const qv = m.h.questionVersionOfCard(card)!

      // Fault A: ticket store fails -> reservation is released cleanly, card stays waiting and ownerDecisionAttempt is cleared.
      const atomicSpyA = vi.spyOn(m.h.store, 'atomic').mockImplementationOnce(() => { throw new Error('disk full A') })
      expect(m.h.decide(card.id, 'withdraw', undefined, 'abort deploy', undefined, false, qv)).toMatchObject({ ok: false, code: 'storage' })
      atomicSpyA.mockRestore()
      expect(m.h.decisions.get(card.id)?.ownerDecisionAttempt).toBeUndefined()
      expect(m.h.decisionCards().some(c => c.id === card.id)).toBe(true)

      // Fault B: ticket store fails AND releasing reservation ALSO fails -> reservation stays as kind:'withdraw',
      // and retrying withdraw resumes it cleanly to converge to `withdrawn`!
      const atomicSpyB = vi.spyOn(m.h.store, 'atomic').mockImplementationOnce(() => { throw new Error('disk full B') })
      const releaseSpy = vi.spyOn(m.h.decisions, 'releaseOwnerWithdrawReservation').mockImplementationOnce(() => { throw new Error('decisions book busy') })
      expect(m.h.decide(card.id, 'withdraw', undefined, 'abort deploy', undefined, false, qv)).toMatchObject({ ok: false, code: 'storage' })
      atomicSpyB.mockRestore()
      releaseSpy.mockRestore()
      expect(m.h.decisions.get(card.id)?.ownerDecisionAttempt).toMatchObject({ kind: 'withdraw', reason: 'abort deploy' })

      // Retrying withdraw resumes the reserved withdrawal and completes cleanly.
      const resumed = m.h.decide(card.id, 'withdraw', undefined, 'abort deploy', undefined, false, qv)
      expect(resumed).toMatchObject({ ok: true, id: card.id, state: 'withdrawn', ticket_id: m.ticketId })
      expect(m.h.decisions.get(card.id)?.withdrawn).toMatchObject({ by: 'owner', reason: 'abort deploy' })
      expect(m.h.decisions.get(card.id)?.ownerDecisionAttempt).toBeUndefined()
      expect(m.h.store.tickets.get(m.ticketId)?.attention).toBeUndefined()
      await vi.waitFor(() => {
        expect(m.delivered.filter(d => d.member === 'session-m1' && d.text.includes(`[属主撤卡 ${card.id}@${qv}]`))).toHaveLength(1)
      })
    } finally {
      await m.h.stop()
    }
  })

  it('recovers exact persisted withdrawal fact when the EXACT SAME question text opens a new generation without touching the new question or duplicating notice', async () => {
    const m = await makeTeam()
    try {
      const sameQuestion = 'Should we proceed with rollout?'
      expect(m.h.report('session-m1', {
        state: 'blocked',
        summary: 'First rollout check',
        question: sameQuestion,
        decision: { level: 'P1', options: ['Proceed', 'Wait'], recommended: 'Wait' },
      }, m.ticketId)).toMatchObject({ ok: true })
      const cardV1 = m.h.decisionCards().find(c => c.ticketId === m.ticketId)!
      const qv1 = m.h.questionVersionOfCard(cardV1)!

      // Ticket side commits withdrawal of qv1 with original reason, but decisions.ownerWithdraw fails.
      const withdrawSpy = vi.spyOn(m.h.decisions, 'ownerWithdraw').mockImplementationOnce(() => { throw new Error('decisions write error') })
      expect(m.h.decide(cardV1.id, 'withdraw', undefined, 'original-v1-reason', undefined, false, qv1)).toMatchObject({ ok: false, code: 'storage' })
      withdrawSpy.mockRestore()
      const persistedNote = m.h.store.tickets.get(m.ticketId)!.inputs.find(i => i.id === `withdraw-notice:${cardV1.id}:${qv1}`)!
      expect(persistedNote).toBeDefined()
      await vi.waitFor(() => {
        expect(m.delivered.filter(d => d.member === 'session-m1' && d.text.includes(`[属主撤卡 ${cardV1.id}@${qv1}]`))).toHaveLength(1)
      })

      // Member re-asks the EXACT SAME question text -> new generation qv2 sharing the same card ID!
      expect(m.h.report('session-m1', {
        state: 'blocked',
        summary: 'Second rollout check',
        question: sameQuestion,
        decision: { level: 'P1', options: ['Proceed', 'Wait'], recommended: 'Wait' },
      }, m.ticketId)).toMatchObject({ ok: true })
      const cardV2 = m.h.decisionCards().find(c => c.ticketId === m.ticketId)!
      const qv2 = m.h.questionVersionOfCard(cardV2)!
      expect(cardV2.id).toBe(cardV1.id)
      expect(qv2).not.toBe(qv1)

      // Prior v1 withdrawal was durably archived with exact original fact, while v2 stays open.
      expect(m.h.decisions.get(`${cardV1.id}@${qv1}`)?.withdrawn).toMatchObject({ at: persistedNote.at, reason: 'original-v1-reason', by: 'owner' })

      // Retrying withdraw of qv1 (even with different caller reason) recovers exact persisted v1 fact, leaves v2 open, and sends ZERO duplicate notice!
      const recovered = m.h.decide(cardV1.id, 'withdraw', undefined, 'different-retry-reason', undefined, false, qv1)
      expect(recovered).toMatchObject({
        ok: true,
        id: cardV1.id,
        state: 'withdrawn',
        questionVersion: qv1,
        recovered: true,
        reason: 'original-v1-reason',
        at: persistedNote.at,
      })
      expect(m.h.store.tickets.get(m.ticketId)?.attention?.id).toBe(qv2)
      expect(m.h.decisionCards().find(c => c.id === cardV2.id)).toBeDefined()
      expect(m.h.questionVersionOfCard(m.h.decisionCards().find(c => c.id === cardV2.id)!)).toBe(qv2)
      await new Promise(resolveWait => setTimeout(resolveWait, 50))
      expect(m.delivered.filter(d => d.member === 'session-m1' && d.text.includes(`[属主撤卡 ${cardV1.id}`))).toHaveLength(1)
    } finally {
      await m.h.stop()
    }
  })

  it('never leaks visible canvas grants on pre-commit failure, never rolls back committed attachments when decisions.decide fails, recovers post-commit grant failure, and discards mid-upload stale files', async () => {
    const blobDir = mkdtempSync(join(tmpdir(), 'sa-blob-rec-'))
    const blobStore = new BlobStore(blobDir)
    const ownOrigin = 'http://127.0.0.1:43210'
    const targetCanvas = 'dsh/canvas/team'
    let failGrantOnce = false

    const m = await makeTeam({
      decisionTeamId: '',
      verifyDecisionFiles: ({ files, teamId, cardId, questionVersion, canvas }: { files: readonly { ref: string; name: string; sha256: string; size: number }[]; teamId: string; cardId: string; questionVersion?: string; canvas: string }) => {
        if (canvas === '') return { ok: false, code: 'file-not-granted', error: 'no canvas' }
        const pendingTo = decisionPendingAudience(teamId, cardId, questionVersion)
        const grants = blobStore.list()
        for (const f of files) {
          const parsed = parseFileRef(f.ref)
          if (parsed === undefined || parsed.sha256 !== f.sha256 || parsed.from !== ownOrigin) return { ok: false, code: 'file-not-granted', error: 'bad ref' }
          const live = grants.find(g => g.sha256 === f.sha256 && g.to === targetCanvas && g.size === f.size)
          if (live !== undefined && blobStore.read(live) !== undefined) continue
          const pending = grants.find(g => g.sha256 === f.sha256 && g.to === pendingTo && g.by === DECISION_PENDING_BY && g.size === f.size)
          if (pending === undefined || blobStore.read(pending) === undefined) return { ok: false, code: 'file-not-granted', error: 'not staged' }
        }
        return { ok: true }
      },
      grantDecisionFiles: ({ files, teamId, cardId, questionVersion, canvas }: { files: readonly { ref: string; name: string; sha256: string; size: number }[]; teamId: string; cardId: string; questionVersion?: string; canvas: string }) => {
        if (failGrantOnce) { failGrantOnce = false; return { ok: false, code: 'file-stage-failed', error: 'simulated blob grant write error' } }
        if (canvas === '') return { ok: false, code: 'file-not-granted', error: 'no canvas' }
        const pendingTo = decisionPendingAudience(teamId, cardId, questionVersion)
        const grants = blobStore.list()
        for (const f of files) {
          const live = grants.find(g => g.sha256 === f.sha256 && g.to === targetCanvas && g.size === f.size)
          if (live !== undefined && blobStore.read(live) !== undefined) continue
          const pending = grants.find(g => g.sha256 === f.sha256 && g.to === pendingTo && g.by === DECISION_PENDING_BY && g.size === f.size)
          const bytes = pending === undefined ? undefined : blobStore.read(pending)
          if (bytes === undefined) return { ok: false, code: 'file-not-granted', error: 'missing pending' }
          const staged = blobStore.stage(bytes, { name: f.name, to: targetCanvas, by: 'control' })
          if (!staged.ok) return { ok: false, code: 'file-stage-failed', error: staged.error }
        }
        for (const f of files) blobStore.revoke(f.sha256, pendingTo, DECISION_PENDING_BY)
        return { ok: true }
      },
      discardPendingDecisionFiles: ({ files, teamId, cardId, questionVersion }: { files: readonly { sha256: string }[]; teamId: string; cardId: string; questionVersion?: string }) => {
        const pendingTo = decisionPendingAudience(teamId, cardId, questionVersion)
        for (const f of files) blobStore.revoke(f.sha256, pendingTo, DECISION_PENDING_BY)
      },
    })

    const stagePending = (cardId: string, qv: string, name: string, content: string) => {
      const staged = blobStore.stage(Buffer.from(content, 'utf8'), { name, to: decisionPendingAudience('', cardId, qv), by: DECISION_PENDING_BY })
      expect(staged.ok).toBe(true)
      if (!staged.ok) throw new Error('stage failed')
      return { sha256: staged.sha256, ref: formatFileRef({ sha256: staged.sha256, size: staged.size, name: staged.name, from: ownOrigin }) }
    }

    try {
      // Question 1: test missing questionVersion, pre-commit ticket failure, AND post-commit decisions.decide failure!
      expect(m.h.report('session-m1', {
        state: 'blocked',
        summary: 'Need artifact 1',
        question: 'Provide artifact 1?',
        decision: { level: 'P1', options: ['Default', 'Attach'], recommended: 'Default', inputs: { Attach: { kind: 'file', prompt: 'Attach file' } } },
      }, m.ticketId)).toMatchObject({ ok: true })
      const c1 = m.h.decisionCards().find(c => c.ticketId === m.ticketId)!
      const qv1 = m.h.questionVersionOfCard(c1)!

      // (a) Missing questionVersion on ticket attachment answer -> refused, zero canvas grant!
      const fMissing = stagePending(c1.id, qv1, 'no-qv.txt', 'must-not-grant-without-qv')
      expect(m.h.answer(m.ticketId, '', 'Attach', [fMissing.ref])).toMatchObject({ ok: false, code: 'stale' })
      expect(blobStore.grantFor(fMissing.sha256, [targetCanvas])).toBeUndefined()

      // (b) Pre-commit ticket store failure -> ZERO newly visible canvas grants!
      const fPreFail = stagePending(c1.id, qv1, 'prefail.txt', 'must-not-leak-on-ticket-fail')
      const atomicSpy = vi.spyOn(m.h.store, 'atomic').mockImplementationOnce(() => { throw new Error('ticket write failed') })
      expect(m.h.answer(m.ticketId, '', 'Attach', [fPreFail.ref], qv1)).toMatchObject({ ok: false, code: 'refused' })
      atomicSpy.mockRestore()
      expect(blobStore.grantFor(fPreFail.sha256, [targetCanvas])).toBeUndefined()

      // (c) Post-commit decisions.decide failure -> ticket committed + canvas grant created and NEVER rolled back!
      const fBookFail = stagePending(c1.id, qv1, 'committed.txt', 'committed-answer-payload-v1')
      const decideSpy = vi.spyOn(m.h.decisions, 'decide').mockImplementationOnce(() => { throw new Error('decisions book write error') })
      const bookFailOut = m.h.answer(m.ticketId, '', 'Attach', [fBookFail.ref], qv1)
      decideSpy.mockRestore()
      expect(bookFailOut).toMatchObject({ ok: false, code: 'storage', retryable: true })
      // Canvas grant MUST remain live and readable for the already-committed ticket answer!
      const liveGrant1 = blobStore.grantFor(fBookFail.sha256, [targetCanvas])
      expect(liveGrant1).toBeDefined()
      expect(Buffer.from(blobStore.read(liveGrant1!)!).toString('utf8')).toBe('committed-answer-payload-v1')
      const triggerCountBefore = m.h.store.tickets.get(m.ticketId)!.inputs.filter(i => i.kind === 'trigger').length

      // Retrying completes decisions.json without duplicating the ticket trigger or revoking the grant!
      const rec1 = m.h.decide(c1.id, 'choose', 'Attach', undefined, [fBookFail.ref], false, qv1)
      expect(rec1).toMatchObject({ ok: true, recovered: true, ticket_id: m.ticketId })
      expect(m.h.decisions.get(c1.id)?.decided).toBeDefined()
      expect(m.h.store.tickets.get(m.ticketId)!.inputs.filter(i => i.kind === 'trigger')).toHaveLength(triggerCountBefore)
      expect(blobStore.grantFor(fBookFail.sha256, [targetCanvas])).toBeDefined()

      // Question 2: test post-commit grantDecisionFiles failure -> pending preserved -> retry converges to readable canvas grant!
      expect(m.h.report('session-m1', {
        state: 'blocked',
        summary: 'Need artifact 2',
        question: 'Provide artifact 2?',
        decision: { level: 'P1', options: ['Default', 'Attach'], recommended: 'Default', inputs: { Attach: { kind: 'file', prompt: 'Attach file 2' } } },
      }, m.ticketId)).toMatchObject({ ok: true })
      const c2 = m.h.decisionCards().find(c => c.ticketId === m.ticketId)!
      const qv2 = m.h.questionVersionOfCard(c2)!
      const fGrantFail = stagePending(c2.id, qv2, 'grant-retry.txt', 'committed-then-grant-retried')
      failGrantOnce = true
      expect(m.h.answer(m.ticketId, '', 'Attach', [fGrantFail.ref], qv2)).toMatchObject({ ok: false, code: 'storage', retryable: true })
      // Not granted to canvas yet, pending still preserved so retry can promote it without re-uploading.
      expect(blobStore.grantFor(fGrantFail.sha256, [targetCanvas])).toBeUndefined()
      const trigCountQ2 = m.h.store.tickets.get(m.ticketId)!.inputs.filter(i => i.kind === 'trigger').length
      const rec2 = m.h.answer(m.ticketId, '', 'Attach', [fGrantFail.ref], qv2)
      expect(rec2).toMatchObject({ ok: true, recovered: true, ticket_id: m.ticketId })
      const liveGrant2 = blobStore.grantFor(fGrantFail.sha256, [targetCanvas])
      expect(liveGrant2).toBeDefined()
      expect(Buffer.from(blobStore.read(liveGrant2!)!).toString('utf8')).toBe('committed-then-grant-retried')
      expect(m.h.store.tickets.get(m.ticketId)!.inputs.filter(i => i.kind === 'trigger')).toHaveLength(trigCountQ2)

      // Question 3: mid-upload target invalidation on POST /__dsh_a2a/superagent/decisions/file persists ZERO blobs!
      expect(m.h.report('session-m1', {
        state: 'blocked',
        summary: 'Need artifact 3',
        question: 'Provide artifact 3?',
        decision: { level: 'P1', options: ['Default', 'Attach'], recommended: 'Default', inputs: { Attach: { kind: 'file', prompt: 'Attach file 3' } } },
      }, m.ticketId)).toMatchObject({ ok: true })
      const c3 = m.h.decisionCards().find(c => c.ticketId === m.ticketId)!
      const qv3 = m.h.questionVersionOfCard(c3)!

      let fileHandler: ((req: IncomingMessage, res: ServerResponse) => void) | undefined
      const webServer = {
        register: (spec: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) => {
          if (spec.path === '/__dsh_a2a/superagent/decisions/file') fileHandler = spec.handler
          return () => {}
        },
      }
      const connection = { browserPeer: { id: 'browser-owner' }, admit: () => ({ peer: { id: 'browser-owner' } }) }
      registerSuperagentFaces(webServer as never, {
        ctx: { effect: (fn: () => unknown) => { fn() }, get: (name: string) => name === 'connection' ? connection : undefined } as never,
        config: { team: 'dsh' } as never,
        superagentHost: m.h,
        superagentTeams: {
          get: () => m.h,
          decisionCards: () => m.h.decisionCards().map(c => ({ ...c, teamId: '', team: 'team', questionVersion: m.h.questionVersionOfCard(c) })),
          health: () => [],
          observerDecisionBoard: () => [],
        } as never,
        controlRoute: handler => handler,
        readJsonBody: () => {},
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
        blobStore,
        ownOrigin: () => ownOrigin,
      })

      const grantsBeforeUpload = blobStore.list().length
      const req = new EventEmitter() as IncomingMessage
      req.method = 'POST'
      req.url = `/__dsh_a2a/superagent/decisions/file?teamId=&id=${encodeURIComponent(c3.id)}&ticketId=${encodeURIComponent(m.ticketId)}&questionVersion=${encodeURIComponent(qv3)}&name=raced.txt`
      req.headers = { cookie: 'owner=ok' }
      ;(req as unknown as { resume: () => void }).resume = () => {}
      let status = 0, payload = ''
      const res = {
        writeHead: (code: number) => { status = code; return res },
        end: (data?: string) => { payload = data ?? '' },
      } as unknown as ServerResponse
      fileHandler!(req, res)
      req.emit('data', Buffer.from('raced-upload-payload', 'utf8'))
      // Card is withdrawn BEFORE the upload stream completes!
      expect(m.h.decide(c3.id, 'withdraw', undefined, 'withdrawn mid-upload', undefined, false, qv3)).toMatchObject({ ok: true, state: 'withdrawn' })
      req.emit('end')
      expect(status).toBe(409)
      expect(JSON.parse(payload)).toMatchObject({ ok: false, code: 'stale' })
      expect(blobStore.list()).toHaveLength(grantsBeforeUpload)
    } finally {
      await m.h.stop()
    }
  })

  it('pins committed attachment grant target across config changes and completes cleanly on restart without widening visibility', async () => {
    const blobDir = mkdtempSync(join(tmpdir(), 'sa-blob-cfg-'))
    const blobStore = new BlobStore(blobDir)
    const ownOrigin = 'http://127.0.0.1:43211'
    let failGrantOnce = false

    const makeDeps = (home: string) => ({
      canvasTeam: (name: string) => (name === 'team' || name === 'other-team') ? { local: ['session-r', 'session-m1'], remote: [] } : undefined,
      home,
      decisionTeamId: '',
      logger: { info: () => {}, warn: () => {} },
      deliverToSession: () => true,
      interval: () => () => {},
      memberTurn: () => ({ quiet: true, text: '' }),
      sessionName: (id: string) => id,
      verifyDecisionFiles: ({ files, teamId, cardId, questionVersion, canvas }: { files: readonly { ref: string; name: string; sha256: string; size: number }[]; teamId: string; cardId: string; questionVersion?: string; canvas: string }) => {
        if (canvas === '') return { ok: false, code: 'file-not-granted', error: 'no canvas' }
        const targetTo = `dsh/canvas/${canvas}`
        const pendingTo = decisionPendingAudience(teamId, cardId, questionVersion)
        const grants = blobStore.list()
        for (const f of files) {
          const parsed = parseFileRef(f.ref)
          if (parsed === undefined || parsed.sha256 !== f.sha256 || parsed.from !== ownOrigin) return { ok: false, code: 'file-not-granted', error: 'bad ref' }
          const live = grants.find(g => g.sha256 === f.sha256 && g.to === targetTo && g.size === f.size)
          if (live !== undefined && blobStore.read(live) !== undefined) continue
          const pending = grants.find(g => g.sha256 === f.sha256 && g.to === pendingTo && g.by === DECISION_PENDING_BY && g.size === f.size)
          if (pending === undefined || blobStore.read(pending) === undefined) return { ok: false, code: 'file-not-granted', error: 'not staged' }
        }
        return { ok: true }
      },
      grantDecisionFiles: ({ files, teamId, cardId, questionVersion, canvas }: { files: readonly { ref: string; name: string; sha256: string; size: number }[]; teamId: string; cardId: string; questionVersion?: string; canvas: string }) => {
        if (failGrantOnce) { failGrantOnce = false; return { ok: false, code: 'file-stage-failed', error: 'simulated post-commit grant error' } }
        if (canvas === '') return { ok: false, code: 'file-not-granted', error: 'no canvas' }
        const targetTo = `dsh/canvas/${canvas}`
        const pendingTo = decisionPendingAudience(teamId, cardId, questionVersion)
        const grants = blobStore.list()
        for (const f of files) {
          const live = grants.find(g => g.sha256 === f.sha256 && g.to === targetTo && g.size === f.size)
          if (live !== undefined && blobStore.read(live) !== undefined) continue
          const pending = grants.find(g => g.sha256 === f.sha256 && g.to === pendingTo && g.by === DECISION_PENDING_BY && g.size === f.size)
          const bytes = pending === undefined ? undefined : blobStore.read(pending)
          if (bytes === undefined) return { ok: false, code: 'file-not-granted', error: 'missing pending' }
          const staged = blobStore.stage(bytes, { name: f.name, to: targetTo, by: 'control' })
          if (!staged.ok) return { ok: false, code: 'file-stage-failed', error: staged.error }
        }
        for (const f of files) blobStore.revoke(f.sha256, pendingTo, DECISION_PENDING_BY)
        return { ok: true }
      },
      discardPendingDecisionFiles: ({ files, teamId, cardId, questionVersion }: { files: readonly { sha256: string }[]; teamId: string; cardId: string; questionVersion?: string }) => {
        const pendingTo = decisionPendingAudience(teamId, cardId, questionVersion)
        for (const f of files) blobStore.revoke(f.sha256, pendingTo, DECISION_PENDING_BY)
      },
    })

    const home = mkdtempSync(join(tmpdir(), 'sa-cfg-restart-'))
    const h1 = new SuperagentHost(makeDeps(home) as never)
    expect(h1.saveSettings({ canvas: 'team', router: 'session-r' }, () => true, () => undefined)).toMatchObject({ ok: true })
    h1.start()
    const trigId = (h1.request('Config-drift attachment recovery') as { triggerId: string }).triggerId
    h1.pass()
    const ticketId = (routeItem(h1, { trigger_id: trigId, kind: 'accept', title: 'Cfg task', scope: 's', reason: 'r', member: 'session-m1' } as never) as { ticket_id: string }).ticket_id
    await vi.waitFor(() => { expect(h1.executor.bindingOf('session-m1')?.ticketId).toBe(ticketId) })

    expect(h1.report('session-m1', {
      state: 'blocked',
      summary: 'Need secret file',
      question: 'Attach scoped config file?',
      decision: { level: 'P1', options: ['Skip', 'Attach'], recommended: 'Skip', inputs: { Attach: { kind: 'file', prompt: 'Attach' } } },
    }, ticketId)).toMatchObject({ ok: true })
    const card = h1.decisionCards().find(c => c.ticketId === ticketId)!
    const qv = h1.questionVersionOfCard(card)!
    const staged = blobStore.stage(Buffer.from('team-only-secret-bytes', 'utf8'), { name: 'cfg.txt', to: decisionPendingAudience('', card.id, qv), by: DECISION_PENDING_BY })
    expect(staged.ok).toBe(true)
    if (!staged.ok) throw new Error('stage failed')
    const fileRef = formatFileRef({ sha256: staged.sha256, size: staged.size, name: staged.name, from: ownOrigin })

    // Commit ticket answer on canvas 'team', but post-commit grant fails once.
    failGrantOnce = true
    expect(h1.answer(ticketId, '', 'Attach', [fileRef], qv)).toMatchObject({ ok: false, code: 'storage', retryable: true })
    expect(blobStore.grantFor(staged.sha256, ['dsh/canvas/team'])).toBeUndefined()
    expect(blobStore.grantFor(staged.sha256, ['dsh/canvas/other-team'])).toBeUndefined()

    // Change team canvas setting to 'other-team' BEFORE recovery!
    expect(h1.saveSettings({ canvas: 'other-team', router: 'session-r' }, () => true, () => undefined)).toMatchObject({ ok: true })

    // Retry MUST refuse to grant to 'other-team' and keep explicit reconcile-pending state!
    const blockedRetry = h1.decide(card.id, 'choose', 'Attach', undefined, [fileRef], false, qv)
    expect(blockedRetry).toMatchObject({ ok: false, code: 'reconcile-pending', reconcileRequired: true, originalCanvas: 'team', currentCanvas: 'other-team' })
    expect(blobStore.grantFor(staged.sha256, ['dsh/canvas/other-team'])).toBeUndefined()
    expect(h1.pendingAttachmentReconcilesView()).toEqual([
      expect.objectContaining({ ticketId, cardId: card.id, questionVersion: qv, originalCanvas: 'team', currentCanvas: 'other-team' }),
    ])
    await h1.stop()

    // Restart with changed canvas 'other-team' -> boot recovery MUST ALSO refuse widening visibility!
    const h2 = new SuperagentHost(makeDeps(home) as never)
    h2.start()
    expect(blobStore.grantFor(staged.sha256, ['dsh/canvas/other-team'])).toBeUndefined()
    expect(h2.pendingAttachmentReconcilesView()).toEqual([
      expect.objectContaining({ ticketId, cardId: card.id, originalCanvas: 'team', currentCanvas: 'other-team' }),
    ])

    // Restore original canvas 'team' and restart -> boot recovery automatically promotes ONLY to 'dsh/canvas/team' and finalizes decision book with zero duplicate triggers!
    expect(h2.saveSettings({ canvas: 'team', router: 'session-r' }, () => true, () => undefined)).toMatchObject({ ok: true })
    const trigCountBeforeRestart = h2.store.tickets.get(ticketId)!.inputs.filter(i => i.kind === 'trigger').length
    await h2.stop()

    const h3 = new SuperagentHost(makeDeps(home) as never)
    try {
      h3.start()
      const finalGrant = blobStore.grantFor(staged.sha256, ['dsh/canvas/team'])
      expect(finalGrant).toBeDefined()
      expect(Buffer.from(blobStore.read(finalGrant!)!).toString('utf8')).toBe('team-only-secret-bytes')
      expect(blobStore.grantFor(staged.sha256, ['dsh/canvas/other-team'])).toBeUndefined()
      expect(h3.decisions.get(card.id)?.decided).toBeDefined()
      expect(h3.pendingAttachmentReconcilesView()).toEqual([])
      expect(h3.store.tickets.get(ticketId)!.inputs.filter(i => i.kind === 'trigger')).toHaveLength(trigCountBeforeRestart)
    } finally {
      await h3.stop()
    }
  })
})
