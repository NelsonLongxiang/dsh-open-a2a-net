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
import { ticketCardId } from '../../src/superagent/host/decisions.ts'
import { configureOwnerDelegates } from '../../src/superagent/host/owner-proof.ts'
import { OwnerDelegates, issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import { registerSuperagentFaces } from '../../src/faces/superagent.ts'

async function makeTeam() {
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
      expect(m.h.decisions.get(oldCard.id)?.withdrawn).toMatchObject({ by: 'owner', reason: 'old question dropped' })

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
})
