// @vitest-environment node
/** R2-1: actual Host split/report -> router tool -> A2aSource.send -> sendReply -> CLI receipt.
 * Definitions only until the project's authorized gate runs. Never synthesize sent/answered state in these tests.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { cleanupBeforeTempDirs, mkdtempSync } from '../temp-dirs.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { registerSuperagentTools, splitRequest } from '../../src/superagent/host/tools.ts'
import { configureOwnerDelegates, deliverableScoreProof } from '../../src/superagent/host/owner-proof.ts'
const caller = 'fixture/0123456789abcdef', task = 'direct-integration-timing-0001', text = 'INTEGRATED delivery'
afterEach(() => configureOwnerDelegates(undefined))
async function fixture(alwaysFail = false, members: [string, string] = ['member', 'member']) {
  const home = mkdtempSync(join(tmpdir(), 'delivery-integration-send-'))
  let clock = Date.parse('2026-11-25T00:00:00Z'), attempts = 0, successes = 0
  const calls: string[][] = []
  const deps = { home, canvasTeam: () => ({ local: ['router', ...new Set(members)], remote: [] }),
    canvasLabel: () => 'Team', peerTeamAddress: () => 'fixture/canvas/team@01234567',
    homeUrl: () => 'http://127.0.0.1:1', sessionLoaded: () => true, sessionName: (s: string) => s,
    logger: { info() {}, warn() {} }, interval: () => () => {}, deliverToSession: () => true,
    now: () => new Date(clock).toISOString(),
    runCli: async (args: string[]) => {
      calls.push(args)
      if (args[0] === 'admission') return JSON.stringify({ admitted: true, rule: 'cli-deposit' })
      if (args[0] === 'receipt' && args.includes('--artifacts') && args.at(-1)?.includes(text)) {
        attempts++
        // The real first-result artifact is already assembled, but public/score reads remain closed in flight.
        expect(host.deliverableRows()).toEqual([])
        expect(host.deliverables.resolve(out.ticket_id)).toBeUndefined()
        if (alwaysFail || attempts === 1) throw Error('injected receipt transport failure')
        successes++
      }
      return '{}'
    } }
  let host = new SuperagentHost(deps as never)
  cleanupBeforeTempDirs(() => host.stop())
  expect(host.saveSettings({ canvas: 'team', router: 'router', sources: { a2a: true }, acceptMode: 'auto', bots: { a2a: [caller] },
    rules: [{ name: 'work', text: 'Take explicitly addressed requests.' }] }, () => true)).toMatchObject({ ok: true })
  host.engine.receive({ id: 'original-trigger', source: 'a2a', actor: { source: 'a2a', id: caller }, threads: [{ source: 'a2a', id: 'context' }],
    human: false, addressed: 'direct', at: deps.now(), text: '请分成两项：甲与乙',
    channel: { source: 'a2a', thread: 'a2a:context', address: { caller, task, context: 'context' } }, meta: { proof: 'origin-claim', admission: 'cli-deposit', taskId: task } } as never)
  host.pass()
  const out = splitRequest(host, { trigger_id: 'original-trigger', title: 'two parts', scope: 'two parts', reason: 'explicit split', rules: ['work'], asked: '请分成两项',
    parts: [{ title: 'A', scope: 'A', member: members[0] }, { title: 'B', scope: 'B', member: members[1] }] }) as { ok: boolean; ticket_id: string; parts: string[] }
  expect(out.ok).toBe(true)
  // One member executes the two parts sequentially; never invent two concurrent bindings for one member.
  for (const [index, child] of out.parts.entries()) {
    await vi.waitFor(() => { host.pass(); expect(host.executor.bindingFor(members[index]!, child)).toBeDefined() })
    expect(host.report(members[index]!, { state: 'ready', summary: 'part ' + index, deliverable: { result: 'part-' + index + '.md', to: 'owner' } }, child)).toMatchObject({ ok: true })
  }
  host.pass()
  expect(host.store.tickets.get(out.ticket_id)?.ended?.outcome).toBe('completed')
  const tools = new Map<string, { execute(a: unknown, e: unknown): Promise<Record<string, unknown>> }>()
  registerSuperagentTools({ tools: { register: (t: { name: string }) => tools.set(t.name, t as never) } } as never, id => host.roleOf(id) ? host : undefined)
  expect(await tools.get('superagent_reply')!.execute({ purpose: 'result', ticket_id: out.ticket_id, text, deliverable: { result: 'integrated.md', to: 'owner' } }, { agent: { id: 'router' } })).toMatchObject({ ok: true, integrationPending: true, code: members[0] === members[1] ? 'integration-result-pending' : 'member-attribution-pending' })
  const reply = () => host.store.messages.list().find(r => r.message.ticketId === out.ticket_id && r.message.text === text)!
  const privateState = () => {
    expect(host.deliverableRows()).toEqual([])
    expect(host.deliverables.list()).toEqual([])
    expect(host.deliverables.forSession('member')).toEqual([])
    expect(host.deliverables.forTicket(out.ticket_id)).toEqual([])
    expect(host.deliverables.resolve(out.ticket_id)).toBeUndefined()
    expect(host.scoreDeliverable({}, out.ticket_id, 5, '', '')).toMatchObject({ ok: false, code: 'deliverable' })
  }
  const restart = async () => { await host.stop(); host = new SuperagentHost(deps as never); cleanupBeforeTempDirs(() => host.stop()) }
  return { get host() { return host }, root: out.ticket_id, calls, reply, privateState, restart,
    advance: (ms: number) => { clock += ms }, attempts: () => attempts, successes: () => successes }
}
describe('integration publication follows its formal result', () => {
  it('sends the integrated result of a split two members worked on, with no artifact, while its row waits for R5 (#1537)', async () => {
    const f = await fixture(false, ['member', 'member-two'])
    f.privateState()
    await vi.waitFor(() => { f.host.pass(); expect(f.reply().status).toBe('sent') })
    expect(f.host.a2a.answered(task)).toBe(true)
    const receipts = f.calls.filter(a => a[0] === 'receipt' && a.at(-1)?.includes(text))
    expect(receipts).toHaveLength(1)
    expect(receipts[0]).not.toContain('--artifacts') // no row to point at until R5 approves a mixed-member attribution
    expect(f.host.integrationProblem(f.root)).toBeUndefined()
    f.privateState()
    // #1550: the result is out, so the two members' declarations hold no pending slot; the integration keeps them for R5.
    expect(f.host.deliverables.hasPendingTicket(f.root)).toBe(false)
    expect(f.host.deliverables.integration(f.root)?.projected).toBe(true)
    expect(new Set(f.host.deliverables.integration(f.root)?.declarations.map(p => p.memberSession))).toEqual(new Set(['member', 'member-two']))
    await f.restart()
    f.host.pass(); await Promise.resolve()
    expect(f.host.store.messages.list().filter(r => r.message.ticketId === f.root && r.message.text === text)).toHaveLength(1)
    f.privateState()
  })

  it('stays private after a failed send and restart, retries one root artifact, then allows actual owner scoring', async () => {
    const f = await fixture()
    f.privateState()
    expect(f.reply().status).toBe('pending')
    // An unrelated fallback cannot claim the private root artifact while the router reply is pending.
    await expect(f.host.a2a.send({ ...f.reply().message, id: 'unrelated-fallback', kind: 'notice' } as never)).rejects.toThrow()
    f.host.pass()
    await vi.waitFor(() => { expect(f.attempts()).toBe(1); expect(f.reply().retry).toBeDefined(); expect(f.host.a2a.health['a2a-reply']?.state).toBe('error') })
    expect(f.successes()).toBe(0); f.privateState()
    expect(f.reply().status).toBe('pending')
    await f.restart(); f.privateState()
    f.advance(31_000)
    await vi.waitFor(() => { f.host.pass(); expect(f.reply().status).toBe('sent') })
    expect(f.host.a2a.answered(task)).toBe(true)
    expect(f.successes()).toBe(1)
    const receipts = f.calls.filter(a => a[0] === 'receipt' && a.includes('--artifacts') && a.at(-1)?.includes(text))
    expect(receipts).toHaveLength(2) // failed attempt plus one successful retry, not two successful receipts
    for (const a of receipts) expect(JSON.parse(a[a.indexOf('--artifacts') + 1]!)).toEqual([{ kind: 'deliverable', id: f.root, title: 'integrated.md' }])
    expect(f.host.deliverableRows()).toMatchObject([{ deliverableId: f.root, memberSession: 'member', result: 'integrated.md' }])
    configureOwnerDelegates({ check: () => ({ ok: false, reason: 'fixture' }) as never, audit: () => true })
    const proof = deliverableScoreProof({ browserPeer: { id: 'owner' }, admit: () => ({ peer: { id: 'owner' } }) },
      { method: 'POST', url: '/__dsh_a2a/superagent/deliverables', headers: {} }, { team: 'primary', id: f.root, score: 5, reason: '', feedback: '' })
    if (!proof.ok) throw Error(proof.code)
    expect(f.host.scoreDeliverable(proof.capability, f.root, 5, '', '')).toMatchObject({ ok: true })
    await f.restart()
    expect(f.host.deliverableRows()).toMatchObject([{ deliverableId: f.root, ownerScore: 5 }])
    f.host.pass(); await Promise.resolve()
    expect(f.successes()).toBe(1)
    expect(f.host.store.messages.list().filter(r => r.message.ticketId === f.root && r.message.text === text)).toHaveLength(1)
  })
  it('remains private after the actual retry path drops a result unsent for 24 hours, including after restart', async () => {
    const f = await fixture(true)
    f.host.pass()
    await vi.waitFor(() => { expect(f.attempts()).toBe(1); expect(f.reply().retry).toBeDefined(); expect(f.host.a2a.health['a2a-reply']?.state).toBe('error') })
    f.privateState()
    f.advance(25 * 3_600_000)
    await vi.waitFor(() => { f.host.pass(); expect(f.reply().status).toBe('dropped') })
    expect(f.reply().reason).toBe('reply-unsent-24h')
    expect(f.successes()).toBe(0); f.privateState()
    expect(f.host.integrationProblem(f.root)).toContain('reply-unsent-24h')
    await f.restart(); f.privateState()
    expect(f.host.integrationProblem(f.root)).toContain('reply-unsent-24h')
  })
})
