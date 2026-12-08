// @vitest-environment node
/**
 * #1248 slice 3: a card withdrawn with an owner delegate, and a card an approver decided, keep their effect and are
 * recorded, and read, under that name instead of as the owner's own act.
 */
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { registerSuperagentFaces } from '../../src/faces/superagent.ts'
import { OUTBOUND_APPROVE } from '../../src/superagent/host/outbound.ts'
import { OwnerDelegates, issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import { configureOwnerDelegates } from '../../src/superagent/host/owner-proof.ts'
import { mkdtempSync } from '../temp-dirs.ts'

const PROXY = { name: 'sched' }
const QUESTION = '用哪种问候语？'
const DECISION = { level: 'P1' as const, options: ['正式', '口语'], recommended: '口语' }

async function makeTeam(approvers?: string[]) {
  const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
  const { routeItem, registerSuperagentTools } = await import('../../src/superagent/host/tools.ts')
  const sent: Array<[string, string]> = []
  const calls: string[][] = []
  const presets: Record<string, string> = { 'session-r': 'superagent-router', 'session-m': 'superagent-member', 'session-o': 'superagent-observer' }
  // The observer joins only for the approver case: with one on the team, a member's question waits on it before the owner.
  const host = new SuperagentHost({
    canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-m', ...(approvers !== undefined ? ['session-o'] : [])], remote: [] } : undefined,
    home: mkdtempSync(join(tmpdir(), 'sa-1248-withdraw-')),
    logger: { info: () => {}, warn: () => {} },
    presetOf: (id: string) => presets[id],
    sessionLoaded: () => true,
    bootSettled: () => true,
    deliverToSession: (id: string, text: string) => { sent.push([id, text]); return true },
    interval: () => () => {},
    memberTurn: () => ({ quiet: true, text: '' }),
    sessionName: (id: string) => id === 'session-o' ? '值班观察者' : id,
    handleOf: (id: string) => `dsh/${id}`,
    homeUrl: () => 'http://127.0.0.1:1',
    runCli: async (args: string[], env: NodeJS.ProcessEnv) => {
      calls.push(args)
      if (args[0] === 'init') { mkdirSync(env.A2A_CLI_HOME!, { recursive: true }); writeFileSync(join(env.A2A_CLI_HOME!, 'cli.json'), JSON.stringify({ handle: 'superagent-team/0123456789abcdef' })); return '{}' }
      if (args[0] === 'admission') return JSON.stringify({ admitted: true, rule: 'cli-deposit' })
      return args[0] === 'route' ? JSON.stringify({ delivered: true, task_id: args[args.indexOf('--task') + 1] }) : '{}'
    },
  } as never)
  expect(host.saveSettings({ canvas: 'team', router: 'session-r', sources: { a2a: true }, ...(approvers !== undefined ? { approvers } : {}) }, () => true, (id: string) => presets[id])).toMatchObject({ ok: true })
  host.start()
  const registered = new Map<string, { execute(a: unknown, e: unknown): Promise<Record<string, any>> }>()
  registerSuperagentTools({ tools: { register: (tool: { name: string }) => { registered.set(tool.name, tool as never) } } } as never, id => (host.roleOf(id) !== undefined ? host : undefined))
  const call = async (name: string, as: string, args: Record<string, unknown>) => await registered.get(name)!.execute(args, { agent: { id: as }, signal: new AbortController().signal })
  const asked = host.request('做事') as { triggerId: string }
  host.pass()
  const ticketId = (routeItem(host, { trigger_id: asked.triggerId, kind: 'accept', title: '做事', scope: 's', reason: 'r', member: 'session-m' } as never) as { ticket_id: string }).ticket_id
  await vi.waitFor(() => { expect(host.executor.bindingOf('session-m')?.ticketId).toBe(ticketId) })
  const ask = () => {
    expect(host.report('session-m', { state: 'blocked', summary: '等拍板', question: QUESTION, decision: DECISION }, ticketId)).toMatchObject({ ok: true })
    const card = host.decisionCards().find(row => row.ticketId === ticketId)!
    return { id: card.id, qv: host.questionVersionOfCard(card)! }
  }
  const toMember = () => sent.filter(([id]) => id === 'session-m').map(([, text]) => text).join('\n')
  const notes = () => host.store.tickets.get(ticketId)!.inputs.flatMap(input => input.kind === 'note' ? [input as unknown as { id: string; text: string; author?: string; delegate?: string }] : [])
  const propose = async () => {
    expect(await call('superagent_decision_propose', 'session-r', { question: '要不要补一页说明？', options: ['补', '不补'], recommended: '补', level: 'P2', reason: 'r', ticket_id: ticketId })).toMatchObject({ ok: true })
    return host.decisionCards().find(row => row.source === 'router')!.id
  }
  const holder = () => host.executor.list().find(b => b.ticketId === ticketId)!.member
  const outbound = async () => {
    const raised = await host.requestOutbound(holder(), { ticket_id: ticketId, address: 'dsh/aaaaaaaa', text: '请给我们接口数据', why: '工单要用' }) as { ok: boolean; card_id: string }
    expect(raised.ok).toBe(true)
    return raised.card_id
  }
  const withdraw = (id: string, proxy?: { name: string }, qv?: string, reason = '问早了') => host.decide(id, 'withdraw', undefined, reason, undefined, false, qv, proxy)
  const record = (id: string) => host.decisions.get(id)!.withdrawn as { by: string; delegate?: string } | undefined
  return { host, ticketId, sent, calls, ask, toMember, notes, propose, outbound, withdraw, record, call }
}

describe('#1248: a delegate\'s withdrawal keeps its effect and is read as the delegate\'s', () => {
  it('signs a member question card on the record, the ticket note, the member input and the reads', async () => {
    const m = await makeTeam()
    try {
      const { id, qv } = m.ask()
      expect(m.withdraw(id, PROXY, qv)).toMatchObject({ ok: true, state: 'withdrawn' })
      expect(m.record(id)).toMatchObject({ by: 'delegate', delegate: 'sched', reason: '问早了', questionVersion: qv })
      // Effect unchanged: the question is closed.
      expect(m.host.store.tickets.get(m.ticketId)!.attention).toBeUndefined()
      const note = m.notes().find(row => row.id === `withdraw-notice:${id}:${qv}`)!
      expect(note).toMatchObject({ author: 'delegate', delegate: 'sched' })
      expect(note.text).toBe(`[代理撤卡·sched ${id}@${qv}] 代理（sched）代属主已撤回问题卡 ${id}（原因：问早了）`)
      await vi.waitFor(() => { expect(m.toMember()).toContain(`[代理撤卡·sched ${id}@${qv}]`) })
      expect(m.toMember()).toContain('note from the owner\'s delegate')
      expect(m.toMember()).not.toContain('属主撤卡')
      expect(await m.call('superagent_read', 'session-r', { kind: 'card', card_id: id })).toMatchObject({ card: { withdrawn: { by: 'delegate', delegate: 'sched' } } })
      const again = m.host.decide(id, 'choose', '正式') as { error: string }
      expect(again).toMatchObject({ ok: false, now: { withdrawn: { by: 'delegate', delegate: 'sched' } } })
      expect(again.error).toContain('by the owner\'s delegate sched')
    } finally { await m.host.stop() }
  })

  it('leaves the owner\'s own withdrawal recorded and worded as the owner\'s', async () => {
    const m = await makeTeam()
    try {
      const { id, qv } = m.ask()
      expect(m.withdraw(id, undefined, qv)).toMatchObject({ ok: true })
      expect(m.record(id)).toMatchObject({ by: 'owner' })
      expect(m.record(id)).not.toHaveProperty('delegate')
      const note = m.notes().find(row => row.id === `withdraw-notice:${id}:${qv}`)!
      expect(note.author).toBe('owner')
      expect(note).not.toHaveProperty('delegate')
      expect(note.text).toBe(`[属主撤卡 ${id}@${qv}] 已撤回问题卡 ${id}（原因：问早了）`)
      const card = await m.call('superagent_read', 'session-r', { kind: 'card', card_id: id }) as { card: { withdrawn: Record<string, unknown> } }
      expect(card.card.withdrawn).toMatchObject({ by: 'owner' })
      expect(card.card.withdrawn).not.toHaveProperty('delegate')
      const again = m.host.decide(id, 'choose', '正式') as { error: string; now: { withdrawn: Record<string, unknown> } }
      expect(again.now.withdrawn).not.toHaveProperty('delegate')
      expect(again.error).toContain('by owner:')
    } finally { await m.host.stop() }
  })

  it.each([
    ['a delegate', PROXY, '已由代理（sched）代属主撤回'],
    ['the owner', undefined, '已被属主撤回'],
  ])('tells the holders of a router card who withdrew it: %s', async (_who, proxy, words) => {
    const m = await makeTeam()
    try {
      const id = await m.propose()
      expect(m.withdraw(id, proxy)).toMatchObject({ ok: true })
      expect(m.record(id)).toMatchObject(proxy === undefined ? { by: 'owner' } : { by: 'delegate', delegate: 'sched' })
      expect(m.notes().map(row => row.text)).toContain(`[决策卡停手注] 卡 ${id} ${words}（原因：问早了），停止按 ${id} 执行。`)
    } finally { await m.host.stop() }
  })

  it('records the delegate on a withdrawn outbound card, and nothing is sent', async () => {
    const m = await makeTeam()
    try {
      const id = await m.outbound()
      expect(m.withdraw(id, PROXY)).toMatchObject({ ok: true })
      expect(m.record(id)).toMatchObject({ by: 'delegate', delegate: 'sched' })
      await vi.waitFor(() => { expect((m.host.state().outbound as Array<{ state: string }>)[0]!.state).toBe('declined') })
      expect(m.calls.some(args => args[0] === 'route')).toBe(false)
    } finally { await m.host.stop() }
  })

  it('keeps the delegate when someone else finishes a withdrawal whose card save failed', async () => {
    const m = await makeTeam()
    try {
      const { id, qv } = m.ask()
      const spy = vi.spyOn(m.host.decisions, 'ownerWithdraw').mockImplementationOnce(() => { throw new Error('disk') })
      expect(m.withdraw(id, PROXY, qv)).toMatchObject({ ok: false, code: 'storage' })
      spy.mockRestore()
      expect(m.record(id)).toBeUndefined()
      expect(m.withdraw(id, undefined, qv)).toMatchObject({ ok: true, recovered: true })
      expect(m.record(id)).toMatchObject({ by: 'delegate', delegate: 'sched' })
    } finally { await m.host.stop() }
  })

  it('keeps the delegate on the archived card when the same question is asked again, and when that record is finished later', async () => {
    const m = await makeTeam()
    try {
      const { id, qv } = m.ask()
      const spy = vi.spyOn(m.host.decisions, 'ownerWithdraw').mockImplementationOnce(() => { throw new Error('disk') })
      expect(m.withdraw(id, PROXY, qv)).toMatchObject({ ok: false, code: 'storage' })
      spy.mockRestore()
      expect(m.ask().qv).not.toBe(qv)
      const archived = `${id}@${qv}`
      expect(m.record(archived)).toMatchObject({ by: 'delegate', delegate: 'sched', questionVersion: qv })
      // An archive that kept no withdrawal is filled from the ticket's note, still under the delegate.
      const book = m.host.decisions as unknown as { cards: Array<{ id: string; withdrawn?: unknown }> }
      book.cards = book.cards.map(card => { if (card.id !== archived) return card; const { withdrawn: _gone, ...rest } = card; return rest })
      expect(m.record(archived)).toBeUndefined()
      expect(m.withdraw(id, undefined, qv)).toMatchObject({ ok: true, recovered: true })
      expect(m.record(archived)).toMatchObject({ by: 'delegate', delegate: 'sched' })
    } finally { await m.host.stop() }
  })

  it.each(['ticket', 'router'] as const)('signs a reserved %s withdrawal with the delegate who completes it', async kind => {
    const m = await makeTeam()
    try {
      expect(m.host.saveSettings({ observerDecides: { maxLevel: 'P1', perHour: 4 } }, () => true, () => undefined)).toMatchObject({ ok: true })
      const target = kind === 'ticket' ? m.ask() : { id: await m.propose(), qv: undefined }
      // Nothing commits and the reservation cannot be released, so the next withdraw resumes it.
      const fail = kind === 'ticket'
        ? vi.spyOn(m.host.store, 'atomic').mockImplementationOnce(() => { throw new Error('disk') })
        : vi.spyOn(m.host.decisions, 'ownerWithdraw').mockImplementationOnce(() => { throw new Error('disk') })
      const release = vi.spyOn(m.host.decisions, 'releaseOwnerWithdrawReservation').mockImplementationOnce(() => { throw new Error('busy') })
      expect(m.withdraw(target.id, PROXY, target.qv)).toMatchObject({ ok: false, code: 'storage' })
      fail.mockRestore()
      release.mockRestore()
      expect(m.host.decisions.get(target.id)!.ownerDecisionAttempt).toMatchObject({ kind: 'withdraw' })
      expect(m.withdraw(target.id, PROXY, target.qv)).toMatchObject({ ok: true })
      expect(m.record(target.id)).toMatchObject({ by: 'delegate', delegate: 'sched' })
    } finally { await m.host.stop() }
  })

  it('records an approver\'s decision under the approver\'s name, with the same effect', async () => {
    const m = await makeTeam(['session-o'])
    try {
      const id = await m.outbound()
      expect(m.host.approverDecide('session-o', id, OUTBOUND_APPROVE, '对方是合作团队')).toMatchObject({ ok: true, approved: true })
      expect(m.host.decisions.get(id)!.decided).toMatchObject({ by: 'delegate', delegate: '值班观察者' })
      await vi.waitFor(() => { expect(m.calls.filter(args => args[0] === 'route')).toHaveLength(1) })
      expect(m.host.decide(id, 'choose', OUTBOUND_APPROVE)).toMatchObject({ ok: false, now: { decided: { by: 'delegate', delegate: '值班观察者' } } })
    } finally { await m.host.stop() }
  })

  it.each([
    ['a delegate', (token: string): Record<string, string> => ({ 'x-dsh-owner-delegate': token }), { by: 'delegate', delegate: 'ops-cli' }],
    ['the browser owner', (): Record<string, string> => ({ cookie: 'owner=ok' }), { by: 'owner' }],
  ])('records %s from the credential proven on POST /decisions withdraw', async (_who, headers, expected) => {
    const m = await makeTeam()
    const dir = mkdtempSync(join(tmpdir(), 'sa-1248-withdraw-face-'))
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
      const { id, qv } = m.ask()
      const req = new EventEmitter() as IncomingMessage
      req.method = 'POST'
      req.url = path
      req.headers = headers(issued.token)
      let payload = ''
      const res = { writeHead: () => res, end: (data?: string) => { payload = data ?? '' } } as unknown as ServerResponse
      handler!(req, res)
      req.emit('data', Buffer.from(JSON.stringify({ how: 'withdraw', id, reason: '问早了', questionVersion: qv })))
      req.emit('end')
      expect(JSON.parse(payload)).toMatchObject({ ok: true, state: 'withdrawn' })
      expect(m.record(id)).toMatchObject(expected)
      expect(m.record(id)!.delegate).toBe((expected as { delegate?: string }).delegate)
    } finally {
      configureOwnerDelegates(undefined)
      await m.host.stop()
    }
  })
})
