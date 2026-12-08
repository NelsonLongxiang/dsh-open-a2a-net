// @vitest-environment node
/**
 * #1248 slice 2: answers and decisions taken with an owner delegate keep the owner's effect and are recorded, and read, as
 * the delegate's.
 */
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { registerSuperagentFaces } from '../../src/faces/superagent.ts'
import { candidateCard } from '../../src/superagent/host/cards.ts'
import { assignmentCard } from '../../src/superagent/host/executor.ts'
import { proxySignature } from '../../src/superagent/host/note-author.ts'
import { OwnerDelegates, issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import { configureOwnerDelegates } from '../../src/superagent/host/owner-proof.ts'
import { mkdtempSync } from '../temp-dirs.ts'

const PROXY = { name: 'sched' }
const SIGNED = '代理（sched）代属主作答'

async function makeTeam() {
  const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
  const { routeItem, registerSuperagentTools } = await import('../../src/superagent/host/tools.ts')
  const sent: Array<[string, string]> = []
  const presetOf = (id: string) => id === 'session-r' ? 'superagent-router' : 'superagent-member'
  const host = new SuperagentHost({
    canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-m'], remote: [] } : undefined,
    home: mkdtempSync(join(tmpdir(), 'sa-1248-answer-')),
    logger: { info: () => {}, warn: () => {} },
    presetOf,
    sessionLoaded: () => true,
    bootSettled: () => true,
    deliverToSession: (id: string, text: string) => { sent.push([id, text]); return true },
    interval: () => () => {},
    memberTurn: () => ({ quiet: true, text: '' }),
    sessionName: (id: string) => id,
  } as never)
  expect(host.saveSettings({ canvas: 'team', router: 'session-r' }, () => true, presetOf)).toMatchObject({ ok: true })
  host.start()
  const registered = new Map<string, { execute(a: unknown, e: unknown): Promise<Record<string, any>> }>()
  registerSuperagentTools({ tools: { register: (tool: { name: string }) => { registered.set(tool.name, tool as never) } } } as never, id => (host.roleOf(id) !== undefined ? host : undefined))
  const call = async (name: string, as: string, args: Record<string, unknown>) => await registered.get(name)!.execute(args, { agent: { id: as }, signal: new AbortController().signal })
  const asked = host.request('做事') as { triggerId: string }
  host.pass()
  const ticketId = (routeItem(host, { trigger_id: asked.triggerId, kind: 'accept', title: '做事', scope: 's', reason: 'r' } as never) as { ticket_id: string }).ticket_id
  await vi.waitFor(() => { expect(host.executor.bindingOf('session-m')?.ticketId).toBe(ticketId) })
  const ask = (question: string, withCard: boolean) => {
    expect(host.report('session-m', { state: 'waiting', summary: '等拍板', question, ...(withCard ? { decision: { level: 'P1' as const, options: ['正式', '口语'], recommended: '口语' } } : {}) })).toMatchObject({ ok: true })
    host.memberIdle('session-m')
  }
  const toMember = () => sent.filter(([id]) => id === 'session-m').map(([, text]) => text).join('\n')
  const triggerInput = async () => {
    const read = await call('superagent_read', 'session-r', { kind: 'ticket', ticket_id: ticketId })
    return (read.ticket.inputs as Array<{ kind: string; author?: string; delegate?: string; human?: boolean; triggerId?: string }>).filter(input => input.kind === 'trigger' && input.triggerId !== asked.triggerId).at(-1)!
  }
  const card = () => host.store.tickets.get(ticketId)!.attention === undefined ? undefined : host.decisionCards().find(row => row.ticketId === ticketId)
  return { host, ticketId, sent, ask, toMember, triggerInput, card, call }
}

describe('#1248: a delegate\'s answer keeps its effect and is read as the delegate\'s', () => {
  it('signs the delegate\'s card decision on the record, the member card and the router\'s read', async () => {
    const m = await makeTeam()
    try {
      m.ask('用哪种问候语？', true)
      await vi.waitFor(() => { expect(m.card()).toBeDefined() })
      const id = m.card()!.id
      expect(m.host.decide(id, 'choose', '正式', undefined, undefined, false, undefined, PROXY)).toMatchObject({ ok: true })
      expect(m.host.decisions.get(id)!.decided).toMatchObject({ by: 'delegate', delegate: 'sched' })
      // Effect unchanged: the question is answered and the input still counts as a person-level answer.
      expect(m.host.store.tickets.get(m.ticketId)!.attention).toBeUndefined()
      expect(await m.triggerInput()).toMatchObject({ human: true, author: 'delegate', delegate: 'sched' })
      await vi.waitFor(() => { expect(m.toMember()).toContain(SIGNED) })
    } finally { await m.host.stop() }
  })

  it('writes the member card so a delegate\'s answer cannot be read as the owner\'s ruling', async () => {
    const m = await makeTeam()
    try {
      m.ask('先发草稿吗？', false)
      expect(m.host.answer(m.ticketId, '发', undefined, undefined, undefined, PROXY)).toMatchObject({ ok: true })
      await vi.waitFor(() => { expect(m.toMember()).toContain('发') })
      const line = m.toMember().split('\n').find(row => row.startsWith('- trigger ') && row.includes('sched'))!
      expect(line).toContain(`· ${SIGNED} · message from the owner's delegate sched`)
      expect(line).toContain("NOT the owner's own words — do not record it as the owner's ruling")
      expect(line).not.toContain('(a person)')
      expect(line).not.toContain('workbench:owner')
    } finally { await m.host.stop() }
  })

  it('leaves the browser owner\'s answer unsigned and a person\'s', async () => {
    const m = await makeTeam()
    try {
      m.ask('用哪种问候语？', true)
      await vi.waitFor(() => { expect(m.card()).toBeDefined() })
      const id = m.card()!.id
      expect(m.host.decide(id, 'choose', '正式')).toMatchObject({ ok: true })
      expect(m.host.decisions.get(id)!.decided!.by).toBeUndefined()
      expect(await m.triggerInput()).toMatchObject({ human: true })
      expect((await m.triggerInput()).author).toBeUndefined()
      await vi.waitFor(() => { expect(m.toMember()).toContain('message from workbench:owner (a person)') })
      expect(m.toMember()).not.toContain('代属主作答')
    } finally { await m.host.stop() }
  })

  it('carries the delegate through user answer --option', async () => {
    const m = await makeTeam()
    try {
      m.ask('用哪种问候语？', true)
      await vi.waitFor(() => { expect(m.card()).toBeDefined() })
      const id = m.card()!.id
      expect(m.host.answer(m.ticketId, '', '正式', undefined, undefined, PROXY)).toMatchObject({ ok: true })
      expect(m.host.decisions.get(id)!.decided).toMatchObject({ by: 'delegate', delegate: 'sched' })
    } finally { await m.host.stop() }
  })

  it('keeps the delegate on a decision record finished after a failed save', async () => {
    const m = await makeTeam()
    try {
      m.ask('用哪种问候语？', true)
      await vi.waitFor(() => { expect(m.card()).toBeDefined() })
      const id = m.card()!.id
      const spy = vi.spyOn(m.host.decisions, 'decide').mockImplementationOnce(() => { throw new Error('disk') })
      expect(m.host.decide(id, 'choose', '正式', undefined, undefined, false, undefined, PROXY)).toMatchObject({ ok: false, code: 'storage' })
      spy.mockRestore()
      expect(m.host.decisions.get(id)!.decided).toBeUndefined()
      // The retry finishes the record from what was committed, whoever retries.
      expect(m.host.decide(id, 'choose', '正式')).toMatchObject({ ok: true })
      expect(m.host.decisions.get(id)!.decided).toMatchObject({ by: 'delegate', delegate: 'sched' })
    } finally { await m.host.stop() }
  })

  it('still clears a question left waiting after a delegate answered it, as after the owner', async () => {
    const m = await makeTeam()
    try {
      m.ask('用哪种问候语？', true)
      await vi.waitFor(() => { expect(m.card()).toBeDefined() })
      const question = m.host.store.tickets.get(m.ticketId)!.attention!
      expect(m.host.decide(m.card()!.id, 'choose', '正式', undefined, undefined, false, undefined, PROXY)).toMatchObject({ ok: true })
      m.host.store.tickets.save({ ...m.host.store.tickets.get(m.ticketId)!, attention: question })
      m.host.pass()
      await vi.waitFor(() => { expect(m.host.store.tickets.get(m.ticketId)!.attention).toBeUndefined() })
    } finally { await m.host.stop() }
  })

  it('names the delegate on the request a ticketless card files, to the router and in the assignment', async () => {
    const m = await makeTeam()
    try {
      const proposed = await m.call('superagent_decision_propose', 'session-r', { question: '要不要补一页说明？', options: ['补', '不补'], recommended: '补', level: 'P2', reason: 'r', ticket_id: m.ticketId })
      expect(proposed).toMatchObject({ ok: true })
      const id = m.host.decisionCards().find(row => row.source === 'router')!.id
      const out = m.host.decide(id, 'choose', '补', undefined, undefined, false, undefined, PROXY) as { ok: boolean; trigger_id: string }
      expect(out).toMatchObject({ ok: true })
      expect(m.host.decisions.get(id)!.decided).toMatchObject({ by: 'delegate', delegate: 'sched' })
      const notices = m.host.store.tickets.get(m.ticketId)!.inputs.flatMap(input => input.kind === 'note' ? [input.text] : [])
      expect(notices.some(text => text.includes(`卡 ${id} 已由${SIGNED}，决为「补」`))).toBe(true)
      expect(notices.some(text => text.includes('已由属主决为'))).toBe(false)
      // Reading the card, and trying to decide it again, both name the delegate.
      expect(await m.call('superagent_read', 'session-r', { kind: 'card', card_id: id })).toMatchObject({ card: { decided: { by: 'delegate', delegate: 'sched' } } })
      expect(m.host.decide(id, 'choose', '不补')).toMatchObject({ ok: false, now: { decided: { by: 'delegate', delegate: 'sched' } } })
      const trigger = m.host.store.triggers.get(out.trigger_id)!
      m.host.pass()
      const routed = candidateCard(m.host.engine.candidate(out.trigger_id)!)
      expect(routed).toContain(`${SIGNED} (the owner's delegate, NOT the owner's own words)`)
      const assigned = assignmentCard({ id: 't', title: 'x', origin: { triggerId: trigger.id }, mandate: { scope: 's', strength: 'direct', basis: { via: 'v' }, actor: trigger.actor } } as never, () => trigger)
      expect(assigned).toContain(`${proxySignature('sched')}: the request text below is the delegate's, NOT the owner's own words`)
    } finally { await m.host.stop() }
  })

  it.each([
    ['a delegate', (token: string): Record<string, string> => ({ 'x-dsh-owner-delegate': token }), 'delegate'],
    ['the browser owner', (): Record<string, string> => ({ cookie: 'owner=ok' }), undefined],
  ])('records %s from the credential proven on POST /decisions', async (_who, headers, by) => {
    const m = await makeTeam()
    const dir = mkdtempSync(join(tmpdir(), 'sa-1248-decide-'))
    const storePath = join(dir, 'delegates.json')
    const issued = issueOwnerDelegate(storePath, 'ops-cli', 7, {
      read: p => existsSync(p) ? readFileSync(p, 'utf8') : undefined,
      write: (p, text) => writeFileSync(p, text, 'utf8'),
      now: () => new Date(),
      random: () => ({ id: 'del-1', token: 'test-delegate-token' }),
    })
    configureOwnerDelegates(new OwnerDelegates(storePath, join(dir, 'audit.jsonl')))
    let handler: ((req: IncomingMessage, res: ServerResponse) => void) | undefined
    const path = '/__dsh_a2a/superagent/decisions'
    registerSuperagentFaces({ register: (spec: { path: string; handler: typeof handler }) => { if (spec.path === path) handler = spec.handler; return () => {} } } as never, {
      ctx: {
        effect: (fn: () => unknown) => { fn() },
        get: (name: string) => name === 'connection' ? {
          browserPeer: { id: 'browser-owner' },
          admit: (req: Pick<IncomingMessage, 'headers'>) => ({ peer: { id: req.headers.cookie === 'owner=ok' ? 'browser-owner' : 'api-peer' } }),
        } : undefined,
      } as never,
      config: {} as never,
      superagentHost: m.host,
      superagentTeams: { get: () => m.host, decisionCards: () => [] } as never,
      controlRoute: h => h,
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
    try {
      m.ask('用哪种问候语？', true)
      await vi.waitFor(() => { expect(m.card()).toBeDefined() })
      const id = m.card()!.id
      const req = new EventEmitter() as IncomingMessage
      req.method = 'POST'
      req.url = path
      req.headers = headers(issued.token)
      let payload = ''
      const res = { writeHead: () => res, end: (data?: string) => { payload = data ?? '' } } as unknown as ServerResponse
      handler!(req, res)
      req.emit('data', Buffer.from(JSON.stringify({ how: 'choose', id, option: '正式' })))
      req.emit('end')
      expect(JSON.parse(payload)).toMatchObject({ ok: true })
      const decided = m.host.decisions.get(id)!.decided!
      expect(decided.by).toBe(by)
      expect(decided.delegate).toBe(by === undefined ? undefined : 'ops-cli')
    } finally {
      configureOwnerDelegates(undefined)
      await m.host.stop()
    }
  })
})
