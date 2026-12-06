// @vitest-environment node
/**
 * #952 P2 (docs/design/952-host-pairing-and-origin-claim-convergence.md §5): a team with NO `approvers` configured. The browser
 * owner can still decide an outbound card (no deadlock); nobody else can: not an observer, not the router, not the asking member.
 * The design says the default approver is the owner and the owner's authorized delegate, never an observer or a member, and that
 * the answer goes back to the original ticket.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdirSync, writeFileSync } from 'node:fs'
import { OUTBOUND_APPROVE, OUTBOUND_DECLINE } from '../../src/superagent/host/outbound.ts'

async function team(approvers?: string[]) {
  const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
  const { routeItem, registerSuperagentTools } = await import('../../src/superagent/host/tools.ts')
  const calls: string[][] = []
  const presets: Record<string, string> = { 'session-o': 'superagent-observer' }
  const h = new SuperagentHost({
    canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-m', 'session-o'], remote: [] } : undefined, home: mkdtempSync(join(tmpdir(), 'sa-out-default-')), logger: { info: () => {}, warn: () => {} },
    deliverToSession: () => true, interval: () => () => {}, memberTurn: () => ({ quiet: true, text: '' }), sessionName: (id: string) => id, presetOf: (id: string) => presets[id], handleOf: (id: string) => `dsh/${id}`, homeUrl: () => 'http://127.0.0.1:1',
    runCli: async (args: string[], env: NodeJS.ProcessEnv) => {
      calls.push(args)
      if (args[0] === 'init') { mkdirSync(env.A2A_CLI_HOME!, { recursive: true }); writeFileSync(join(env.A2A_CLI_HOME!, 'cli.json'), JSON.stringify({ handle: 'superagent-team/0123456789abcdef' })); return '{}' }
      if (args[0] === 'admission') return JSON.stringify({ admitted: true, rule: 'cli-deposit' })
      return args[0] === 'route' ? JSON.stringify({ delivered: true, task_id: args[args.indexOf('--task') + 1] }) : '{}'
    },
  } as never)
  expect(h.saveSettings({ canvas: 'team', router: 'session-r', sources: { a2a: true }, ...(approvers !== undefined ? { approvers } : {}) }, () => true)).toMatchObject({ ok: true })
  h.start()
  const asked = h.request('需要对方团队的数据') as { triggerId: string }
  h.pass()
  const ticket = (routeItem(h, { trigger_id: asked.triggerId, kind: 'accept', title: '数据', scope: 's', reason: 'r', member: 'session-m' } as never) as { ticket_id: string }).ticket_id
  await vi.waitFor(() => { expect(h.executor.list().find(b => b.ticketId === ticket)?.member).toBeDefined() })
  const holder = h.executor.list().find(b => b.ticketId === ticket)!.member
  const raise = async (text: string) => await h.requestOutbound(holder, { ticket_id: ticket, address: 'dsh/aaaaaaaa', text, why: '工单要用' }) as { ok: boolean; card_id: string }
  const registered = new Map<string, { execute(a: unknown, e: unknown): Promise<Record<string, any>> }>()
  registerSuperagentTools({ tools: { register: (tool: { name: string }) => { registered.set(tool.name, tool as never) } } } as never, id => (h.roleOf(id) !== undefined ? h : undefined))
  const read = async (as: string) => await registered.get('a2a_ticket_read')!.execute({ kind: 'outbound' }, { agent: { id: as }, signal: new AbortController().signal })
  return { h, calls, holder, ticket, raise, read }
}

describe('#952 P2: outbound cards when the team names no approvers', () => {
  it('the card reaches the owner\'s pending list, and the owner approves it with one decision: the exact text goes out once', async () => {
    const t = await team()
    expect(t.h.settings.approvers ?? []).toEqual([])
    const raised = await t.raise('请给我们接口数据')
    expect(raised.ok).toBe(true)
    expect(t.h.decisionCards().find(c => c.id === raised.card_id)).toMatchObject({ source: 'outbound', level: 'P0' })
    expect(t.calls.some(a => a[0] === 'route')).toBe(false)
    expect(t.h.decide(raised.card_id, 'choose', OUTBOUND_APPROVE, '属主批准')).toMatchObject({ ok: true, approved: true })
    await vi.waitFor(() => { expect(t.calls.some(a => a[0] === 'route' && a[1] === 'dsh/aaaaaaaa')).toBe(true) })
    expect(t.calls.find(a => a[0] === 'route')!.at(-1)).toBe('[来自 superagent 团队 team 的请求 · 工单「数据」]\n请给我们接口数据')
    await vi.waitFor(() => { expect((t.h.state().outbound as Array<{ state: string }>)[0]!.state).toBe('sent') })
    expect(t.h.decide(raised.card_id, 'choose', OUTBOUND_DECLINE)).toMatchObject({ ok: false })
    expect(t.calls.filter(a => a[0] === 'route')).toHaveLength(1)
    await t.h.stop()
  })

  it('the owner can decline: nothing goes out and the ticket is told', async () => {
    const t = await team()
    const raised = await t.raise('不该发出去的话')
    expect(t.h.decide(raised.card_id, 'choose', OUTBOUND_DECLINE, '不需要')).toMatchObject({ ok: true, approved: false })
    await vi.waitFor(() => { expect((t.h.state().outbound as Array<{ state: string }>)[0]!.state).toBe('declined') })
    expect(t.calls.some(a => a[0] === 'route')).toBe(false)
    await t.h.stop()
  })

  it('nobody else may decide it: not the observer, the router or the asking member, and none of them can even list the waiting card', async () => {
    const t = await team()
    const raised = await t.raise('请给我们接口数据')
    for (const who of ['session-o', 'session-r', t.holder]) {
      expect(t.h.approverDecide(who, raised.card_id, OUTBOUND_APPROVE, '我来批'), who).toMatchObject({ ok: false })
    }
    expect(t.h.approverDecide('session-o', raised.card_id, OUTBOUND_APPROVE, '我来批')).toMatchObject({ code: 'not-approver' })
    expect(await t.read('session-o')).toMatchObject({ code: 'not-approver' })
    expect(await t.read('session-r')).toMatchObject({ ok: false })
    expect(t.calls.some(a => a[0] === 'route')).toBe(false)
    expect(t.h.decisionCards().find(c => c.id === raised.card_id)).toBeDefined()
    await t.h.stop()
  })

  it('naming an observer in approvers is what lets that observer decide: the default does not widen by itself', async () => {
    const named = await team(['session-o'])
    const raised = await named.raise('请给我们接口数据')
    expect(await named.read('session-o')).toMatchObject({ ok: true, cards: [expect.objectContaining({ id: raised.card_id })] })
    expect(named.h.approverDecide('session-o', raised.card_id, OUTBOUND_APPROVE, '对方是合作团队')).toMatchObject({ ok: true, approved: true })
    await named.h.stop()
    const router = await team(['session-r'])
    const raised3 = await router.raise('请给我们接口数据')
    expect(router.h.approverDecide('session-r', raised3.card_id, OUTBOUND_APPROVE, '总工来批')).toMatchObject({ ok: false, code: 'not-approver' })
    expect(router.calls.some(c => c[0] === 'route')).toBe(false)
    await router.h.stop()
    const none = await team()
    const raised2 = await none.raise('请给我们接口数据')
    expect(none.h.approverDecide('session-o', raised2.card_id, OUTBOUND_APPROVE, '对方是合作团队')).toMatchObject({ code: 'not-approver' })
    await none.h.stop()
  })
})
