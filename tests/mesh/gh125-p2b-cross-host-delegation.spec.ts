// @vitest-environment node
/**
 * #125 P2b two-host loopback integration tests (real HTTP + real Ed25519 OriginClaim Sig2 + settlementAuth='enforce'):
 * - Cross-host explicit canvas handoff (`a2a_route` with `handoff_task_id`) carries the verified delegation chain
 *   over `/a2a/direct`, pins the receiving host's signed card `toPeerKey`/`toPeerHost`, records evidence in BOTH
 *   hosts' ledgers, revokes prior holders, and lets the remote chain tail settle back to the original caller;
 * - Covers both manual `[A2A receipt]` (`chain_role: 'delegated-member'`) and automatic turn-end receipt settlement,
 *   chained local+remote handoffs, and atomic rollback on remote delivery failure;
 * - Rejects forged or in-transit-tampered `handoff` records fail-closed (Sig2 break, unsigned, wrong `toPeerKey`,
 *   wrong `tail.from`, non-member canvas, hijacked `receipt_origin`, >4 hops) without steering, booking, or poisoning
 *   the receiver's idempotency store.
 */
import { describe, expect, it, vi, afterEach } from 'vitest'
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import type WebServer from '@deepseek-ai/dsh-host-webserver'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { apply, type Config } from '../../src/index.ts'
import { encodePublicKey, signCard } from '../../src/card.ts'
import { TaskLedger } from '../../src/task-ledger.ts'
import { signOriginClaim } from '../../src/origin-claim.ts'
import { cleanupBeforeTempDirs } from '../temp-dirs.ts'
import { bootWebServerContext, bootWithRetry, preseedNodeKey, reservePorts, runContext, tmpHome } from './harness.ts'

afterEach(() => { vi.restoreAllMocks() })

class MultiAgentsService extends Service {
  readonly list: Agent[] = []
  constructor(ctx: Context) { super(ctx, 'agents') }
  requireInitiator(): Agent { throw new Error('no initiator in this fiber') }
  roots(): Agent[] { return [...this.list] }
  get(id: Agent['id']): Agent | undefined { return this.list.find(a => a.id === id) }
}

interface TestSeat {
  readonly id: string
  readonly handle: string
  readonly agent: Agent
  readonly steered: string[]
}

function makeSeat(ctx: Context, agents: MultiAgentsService, team: string, hexId: string): TestSeat {
  const id = `session-${hexId}`
  const handle = `${team}/${hexId.slice(0, 8)}`
  const steered: string[] = []
  const pending: import('@deepseek-ai/dsh-llm').UserMessage[] = []
  const agent = {
    id: SessionId(id),
    session: { events: [] as unknown[] },
    steer: (payload: unknown) => {
      const text = typeof payload === 'string'
        ? payload
        : typeof payload === 'object' && payload !== null && 'content' in (payload as Record<string, unknown>)
          ? ((payload as { content: Array<{ text?: string }> }).content.map(c => c.text ?? '').join('\n'))
          : String(payload)
      steered.push(text)
      agent.session.events.push({ type: 'user/message', data: { content: [{ type: 'text', text }] } })
    },
    inbox: {
      nextTurn: pending,
      nextStep: [],
      remove: (msgId: unknown) => {
        const idx = pending.findIndex(m => m.id === msgId)
        if (idx < 0) return false
        pending.splice(idx, 1)
        return true
      },
    },
    followup: (payload: import('@deepseek-ai/dsh-llm').UserMessage) => {
      pending.push(payload)
      queueMicrotask(() => {
        const idx = pending.indexOf(payload)
        if (idx < 0) return
        pending.splice(idx, 1)
        ctx.emit('agent/inbox/claimed', { agent: agent as unknown as Agent, message: payload, turn: 1 })
        agent.steer(payload)
      })
    },
  } as unknown as Agent & { session: { events: unknown[] } }
  agents.list.push(agent)
  ctx.emit('agent/created', { agent })
  return { id, handle, agent, steered }
}

async function bootHost(opts: {
  name: string
  session: string
  team: string
  port?: number
  peers: string[]
  seatHexIds: readonly string[]
  onBound?: (baseUrl: string) => void
  settlementAuth?: Config['settlementAuth']
}) {
  const home = tmpHome()
  preseedNodeKey(home)
  const privPem = readFileSync(join(home, 'a2a', 'node-key.pem'), 'utf8')
  const privateKey = createPrivateKey(privPem)
  const publicKey = encodePublicKey(createPublicKey(privateKey))
  const ctx = await bootWebServerContext({ host: '127.0.0.1', port: opts.port ?? 0 })
  cleanupBeforeTempDirs(() => ctx.fiber.dispose())
  await ctx.plugin(MultiAgentsService)
  const agents = ctx.get('agents') as unknown as MultiAgentsService

  const seats = opts.seatHexIds.map(hex => makeSeat(ctx, agents, opts.team, hex))
  const baseUrl = `http://127.0.0.1:${String((ctx as unknown as { webServer: WebServer }).webServer.port)}`
  opts.onBound?.(baseUrl)
  apply(ctx, {
    apiKey: '',
    session: opts.session,
    team: opts.team,
    routeTimeoutMs: 4_000,
    flushTimeoutMs: 4_000,
    announce: true,
    forwardDirect: true,
    agentName: opts.name,
    peers: opts.peers,
    delegates: [],
    peerAllowlist: [],
    referralLearning: true,
    sessionNodes: true,
    teamScope: true,
    originClaimWindow: false,
    settlementAuth: opts.settlementAuth ?? 'enforce',
    stateColdRowsTtlMs: 5_000,
    cardCacheTtlMs: 60,
    cardCacheNegativeTtlMs: 40,
    remoteRowsTtlMs: 100,
    dshHome: home,
    cardTtlMs: 172_800_000,
    asyncNudgeDelayMs: 86_400_000,
  } as Config)

  const post = async (path: string, body: unknown) => {
    const res = await globalThis.fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { status: res.status, body: await res.json().catch(() => ({})) as Record<string, unknown> }
  }
  for (const seat of seats) {
    expect((await post('/__dsh_a2a/join', { id: seat.id })).status).toBe(200)
  }

  const route = async (
    from: TestSeat,
    args: { team: string; message: string; async?: boolean; handoff_task_id?: string },
  ) => await ctx.tools.get('a2a_route')!.execute(args, runContext(from.agent)) as Record<string, unknown>

  const readLedger = () => {
    const file = join(home, 'a2a', 'tasks.json')
    if (!existsSync(file)) return { tasks: [] as Array<Record<string, unknown>>, archived: [] as Array<Record<string, unknown>> }
    return JSON.parse(readFileSync(file, 'utf8')) as {
      tasks: Array<Record<string, unknown>>
      archived: Array<Record<string, unknown>>
      settlementRefusals?: Array<Record<string, unknown>>
    }
  }

  return {
    name: opts.name,
    session: opts.session,
    team: opts.team,
    home,
    baseUrl,
    privateKey,
    publicKey,
    ctx,
    agents,
    seats,
    post,
    route,
    readLedger,
    /** The book of what was sent from this host's pages, as it is on the disk. */
    readBook: () => (JSON.parse(readFileSync(join(home, 'a2a', 'sidebar-sends.json'), 'utf8')) as { sends: Array<Record<string, unknown>> }).sends,
    dispose: () => ctx.fiber.dispose(),
  }
}

async function bootTwoHosts(teamB = 'beta', morePeersOfA: readonly string[] = [], settlementAuth: Config['settlementAuth'] = 'enforce') {
  const [hostA, hostB] = await bootWithRetry(async () => {
    const [portA, portB] = await reservePorts(2)
    const urlA = `http://127.0.0.1:${String(portA)}`
    const urlB = `http://127.0.0.1:${String(portB)}`
    const a = await bootHost({
      name: 'HostA',
      session: 'host-a-sess',
      team: 'alpha',
      port: portA,
      peers: [urlB, ...morePeersOfA],
      seatHexIds: ['0000111100000001', 'aaaa111100000002', 'aaaa222200000003'],
      settlementAuth,
    })
    try {
      const b = await bootHost({
        name: 'HostB',
        session: 'host-b-sess',
        team: teamB,
        port: portB,
        peers: [urlA],
        seatHexIds: ['bbbb222200000004', 'bbbb333300000005'],
        settlementAuth,
      })
      return [a, b] as const
    } catch (error) {
      await a.dispose()
      throw error
    }
  })
  const [callerA, memberA, memberA2] = hostA.seats as [TestSeat, TestSeat, TestSeat]
  const [memberB, otherB] = hostB.seats as [TestSeat, TestSeat]

  // Compose canvas `alpha/canvas/ops` on Host A with local members + verified remote memberB (and otherB).
  expect((await hostA.post('/__dsh_a2a/canvas', { action: 'create', name: 'ops' })).body.ok).toBe(true)
  for (const id of [callerA.id, memberA.id, memberA2.id]) {
    expect((await hostA.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id })).body.ok).toBe(true)
  }
  expect((await hostA.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: memberB.handle, peer: hostB.baseUrl })).body.ok).toBe(true)
  expect((await hostA.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: otherB.handle, peer: hostB.baseUrl })).body.ok).toBe(true)

  // Bilateral operator-established canvas link on Host B (N3/N4 cross-host admission requires both hosts' operators to link).
  expect((await hostB.post('/__dsh_a2a/canvas', { action: 'create', name: 'ops' })).body.ok).toBe(true)
  for (const id of [memberB.id, otherB.id]) {
    expect((await hostB.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id })).body.ok).toBe(true)
  }
  for (const handle of [callerA.handle, memberA.handle, memberA2.handle]) {
    expect((await hostB.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: handle, peer: hostA.baseUrl })).body.ok).toBe(true)
  }

  // Warm peer cards in both directions (wait briefly past cardCacheTtlMs so both hosts see current published canvasOrg).
  await new Promise(resolve => setTimeout(resolve, 90))
  return { hostA, hostB, callerA, memberA, memberA2, memberB, otherB }
}

/** The two hosts, and a third one whose session is in host A's team too. */
async function bootThreeHosts(mode: Config['settlementAuth']) {
  const hosts = await bootWithRetry(async () => {
    const [port] = await reservePorts(1), two = await bootTwoHosts('beta', [`http://127.0.0.1:${String(port)}`], mode)
    try { return { ...two, hostC: await bootHost({ name: 'HostC', session: 'host-c-sess', team: 'gamma', port: port!, peers: [two.hostA.baseUrl], seatHexIds: ['cccc444400000006'], settlementAuth: mode }) } } catch (error) { await two.hostB.dispose(); await two.hostA.dispose(); throw error }
  })
  const { hostA, hostB, hostC } = hosts, stranger = hostC.seats[0]!
  expect((await hostA.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: stranger.handle, peer: hostC.baseUrl })).body.ok).toBe(true)
  expect((await hostC.post('/__dsh_a2a/canvas', { action: 'create', name: 'ops' })).body.ok).toBe(true)
  for (const seat of [{ id: stranger.id }, ...hostA.seats.map(({ handle }) => ({ id: handle, peer: hostA.baseUrl }))]) expect((await hostC.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', ...seat })).body.ok).toBe(true)
  return { ...hosts, stranger, dispose: async () => { await hostC.dispose(); await hostB.dispose(); await hostA.dispose() } }
}

/** Work a person sends from the page of `from` to `team` at `at`: who has it there, and the name its answer goes to. */
async function fromPage(from: Awaited<ReturnType<typeof bootHost>>, at: Awaited<ReturnType<typeof bootHost>>, team: string) {
  const sent = (await from.post('/__dsh_a2a/dispatch', { team, message: 'the page asks' })).body
  expect(sent, JSON.stringify(sent)).toMatchObject({ ok: true })
  const heard = (seat: TestSeat): string | undefined => seat.steered.find(text => text.includes('the page asks'))
  const has = await vi.waitFor(() => { const seat = at.seats.find(heard); expect(seat).toBeDefined(); return seat! })
  const state = async () => await (await globalThis.fetch(`${from.baseUrl}/__dsh_a2a/state`)).json() as { sent: unknown[]; tasks: Array<{ taskId: string }> }
  return { task: String(sent.task_id), has, back: /a2a_route \{ team: "([^"]+)"/.exec(heard(has)!)![1]!, state }
}

describe('#125 P2b cross-host explicit canvas delegation (two-host loopback)', () => {

  // Two hosts have the same name by default.
  it.each(['beta', 'alpha'].flatMap(teamB => ['at once', 'after a day', 'with a question first', 'with a question first, after a day'].map(when => [teamB, when] as const)))("work from this host's page that was handed on to another host, %s, is answered on that page %s: nobody is loaded here by then", async (teamB, when) => {
    const { hostA, hostB, memberB, otherB } = await bootTwoHosts(teamB), clock = vi.spyOn(Date, 'now')
    try {
      const sent = (await hostA.post('/__dsh_a2a/dispatch', { team: 'alpha/canvas/ops', message: 'the page asks' })).body
      expect(sent, JSON.stringify(sent)).toMatchObject({ ok: true })
      const task = String(sent.task_id), has = hostA.seats.find(seat => seat.steered.some(text => text.includes('the page asks')))!
      expect(await hostA.route(has, { team: memberB.handle, message: 'yours now', handoff_task_id: task })).toMatchObject({ ok: true, delegated: true, cross_host: true })
      for (const { agent } of hostA.seats) { hostA.agents.list.splice(hostA.agents.list.indexOf(agent), 1); hostA.ctx.emit('agent/disposed', { agent }) }
      expect(memberB.steered.at(-1)).toContain('a2a_route { team: "alpha"')
      const page = async (of = hostA) => await (await globalThis.fetch(`${of.baseUrl}/__dsh_a2a/state`)).json() as Record<'sent' | 'archived' | 'tasksDead', Array<Record<string, unknown>>>
      const answer = async (words: string, envelope?: object, who = memberB) => await hostB.route(who, { team: 'alpha', message: `[A2A receipt] task ${task} ${words}${envelope === undefined ? '' : `\n${JSON.stringify(envelope)}`}` })
      if (when.includes('after a day')) {
        const start = Date.now()
        clock.mockImplementation(() => start + 25 * 3_600_000)
        for (const host of [hostA, hostB]) expect((await page(host)).tasksDead.map(row => row.taskId)).toEqual([task])
      }
      if (when.startsWith('with a question')) {
        const question = ['is this with tax?', { disposition: 'attention', question: { id: 'q1', text: 'is this with tax?' } }] as const
        expect(await answer(...question, otherB)).toMatchObject({ ok: false })
        expect(await answer(...question)).toMatchObject({ ok: true })
        expect((await page()).sent).toMatchObject([{ taskId: task, ended: false, last: { from: memberB.handle, disposition: 'attention', question: 'is this with tax?', settled: true } }])
        expect(hostA.readBook()).toMatchObject([{ taskId: task, to: memberB.handle }]) // who has it now, for when the ledger has forgotten the row
      }
      expect(await answer('did it')).toMatchObject({ ok: true })
      const shown = await page()
      expect(shown.sent).toMatchObject([{ taskId: task, address: 'alpha/canvas/ops', ended: true, last: { from: memberB.handle, summary: 'did it', settled: true } }])
      for (const host of [hostA, hostB]) expect((await page(host)).archived.find(row => row.taskId === task)).toMatchObject({ endedBy: 'receipt', summary: 'did it' })
    } finally {
      clock.mockRestore()
      await hostB.dispose()
      await hostA.dispose()
    }
  }, 60_000)

  // Who may settle for others is `settlementAuth`: only `enforce` keeps the ledger from taking the word of one it was not told of.
  it.each((['observe', 'off', 'enforce'] as const).flatMap(mode => (['a colleague it was handed on to there', 'somebody of a third host'] as const).map(who => [who, mode] as const)))("work from this host's page to a team of another host, answered by %s: that counts on the page as it does in the ledger (%s)", async (who, mode) => {
    const { hostA, hostB, hostC, stranger, dispose } = await bootThreeHosts(mode)
    try {
      const { task, has, back, state } = await fromPage(hostA, hostB, 'beta/canvas/ops'), colleague = hostB.seats.find(seat => seat !== has)!
      const [host, says] = who === 'somebody of a third host' ? [hostC, stranger] : [hostB, colleague]
      if (says === colleague) expect(await hostB.route(has, { team: colleague.handle, message: 'yours now', handoff_task_id: task })).toMatchObject({ ok: true, delegated: true })
      for (const [words, disposition] of [['on it', 'acknowledged'], ['did it', 'result']]) {
        const told = JSON.stringify(await host.route(says, { team: back, message: `[A2A receipt] task ${task} ${words}\n${JSON.stringify({ disposition })}` }))
        expect(/settlement_?refused/i.test(told), told).toBe(mode === 'enforce')
        const { sent, tasks } = await state(), over = mode !== 'enforce' && disposition === 'result'
        expect(sent).toMatchObject([{ taskId: task, ended: over, last: { from: says.handle, disposition, summary: words, settled: mode !== 'enforce' } }])
        expect(tasks.some(row => row.taskId === task)).toBe(!over)
      }
    } finally { await dispose() }
  }, 60_000)

  it.each([
    ['one', 'had answered', 'enforce'], ['one', 'had not, and it was taken back', 'off'],
    // Under enforce the ledger refuses the answer of a team there: which of them got the work is known there alone.
    ['a team', 'had answered', 'off'], ['a team', 'had not, and it was taken back', 'enforce'],
    // The workbench lists the other host itself as well.
    ['nobody in particular', 'had not, and it was taken back', 'observe'],
  ] as const)("work from this host's page to %s on another host, answered by somebody else when that one %s: that is not verified, and never stands in front of the answer (%s)", async (whom, when, mode) => {
    const { hostA, hostB, hostC, memberB, otherB, stranger, dispose } = await bootThreeHosts(mode)
    try {
      const { task, has, back, state } = await fromPage(hostA, hostB, { one: memberB.handle, 'a team': 'beta/canvas/ops', 'nobody in particular': 'beta' }[whom])
      const answer = async (host: typeof hostA, who: TestSeat, words: string) => { const said = await host.route(who, { team: back, message: `[A2A receipt] task ${task} ${words}` }); expect(said, JSON.stringify(said)).toMatchObject({ ok: true }) }
      if (when === 'had answered') {
        // A question that leaves the work open stands too, where the ledger takes no word of somebody else.
        if (mode === 'enforce') {
          await answer(hostB, has, `one thing first\n${JSON.stringify({ disposition: 'attention', question: { id: 'q1', text: 'with tax?' } })}`)
          await hostC.route(stranger, { team: back, message: `[A2A receipt] task ${task} I did it` })
          expect((await state()).sent).toMatchObject([{ taskId: task, ended: false, last: { from: has.handle, question: 'with tax?', settled: true } }])
        }
        await answer(hostB, has, 'did it')
        await answer(hostC, stranger, 'I did it')
      } else {
        expect((await hostA.post('/__dsh_a2a/tasks/cancel', { task_id: task, reason: 'not needed' })).body).toMatchObject({ outcome: 'cleared' })
        for (const [host, who] of [[hostC, stranger], ...(whom === 'one' ? [[hostB, otherB] as const] : [])] as const) {
          await answer(host, who, 'I did it')
          expect((await state()).sent).toMatchObject([{ taskId: task, ended: true, last: { from: who.handle, summary: 'I did it', settled: false } }])
        }
        // Late as it is, the word of the one who has the work counts.
        await answer(hostB, has, 'did it')
      }
      expect((await state()).sent).toMatchObject([{ taskId: task, ended: true, last: { from: has.handle, summary: 'did it', settled: true } }])
    } finally { await dispose() }
  }, 60_000)

  it('propagates delegation chain across hosts, records evidence in both ledgers, enforces single active holder, and settles as delegated-member', async () => {
    const { hostA, hostB, callerA, memberA, memberA2, memberB, otherB } = await bootTwoHosts()
    try {
      // 1. Caller A dispatches async task to alpha/canvas/ops -> delivered locally to memberA on Host A.
      const dispatched = await hostA.route(callerA, { team: 'alpha/canvas/ops', message: 'cross-host audit', async: true })
      expect(dispatched, JSON.stringify(dispatched)).toMatchObject({ ok: true })
      const taskId = String(dispatched.task_id)
      await new Promise(resolve => setTimeout(resolve, 25))
      expect(hostA.readLedger().tasks.find(t => t.taskId === taskId)).toMatchObject({
        team: 'alpha/canvas/ops',
        deliveredTo: memberA.handle,
        status: 'pending',
      })

      // 2. #139 baseline: un-delegated remote memberB on Host B tries to settle -> MUST be refused (`settler-off-chain`) on Host A!
      const preReceipt = await hostB.route(memberB, { team: callerA.handle, message: `[A2A receipt] task ${taskId} un-delegated remote attempt`, async: true })
      expect(preReceipt, JSON.stringify(preReceipt)).toMatchObject({ settlementRefused: true })
      expect(hostA.readLedger().tasks.find(t => t.taskId === taskId)?.status).toBe('pending')

      // 3. Chained handoff: memberA -> memberA2 (same-host hop 1), then memberA2 -> memberB (cross-host hop 2, without async flag!).
      const hop1 = await hostA.route(memberA, { team: memberA2.handle, message: 'local hop to A2', handoff_task_id: taskId })
      expect(hop1).toMatchObject({ ok: true, task_id: taskId, delegated: true })

      const hop2 = await hostA.route(memberA2, { team: memberB.handle, message: 'cross-host handoff to Host B', handoff_task_id: taskId })
      expect(hop2, JSON.stringify(hop2)).toMatchObject({ ok: true, task_id: taskId, delegated: true, cross_host: true })
      await new Promise(resolve => setTimeout(resolve, 35))

      // #224: each host counts it for the one who holds it now.
      const queued = async (host: { baseUrl: string }, seat: TestSeat) => (await globalThis.fetch(`${host.baseUrl}/__dsh_a2a/state`).then(r => r.json()) as { sessions: Array<{ id: string; queued?: number }> })
        .sessions.find(row => row.id === seat.id)?.queued
      expect(await Promise.all([queued(hostA, memberA2), queued(hostB, memberB)])).toEqual([0, 1])

      // Verify memberB on Host B received the task with receiptHint pointing back to callerA!
      expect(memberB.steered.some(text => text.includes(taskId) && text.includes(callerA.handle) && text.includes(`[A2A receipt] task ${taskId}`))).toBe(true)

      // Verify BOTH Host A and Host B ledgers hold the full 2-hop delegation evidence chain!
      const rowA = hostA.readLedger().tasks.find(t => t.taskId === taskId)
      expect(rowA?.delegations).toHaveLength(2)
      expect((rowA?.delegations as Array<Record<string, unknown>>)[0]).toMatchObject({
        from: memberA.handle,
        to: memberA2.handle,
        canvas: 'alpha/canvas/ops',
        proof: 'in-process',
        by: 'holder',
      })
      expect((rowA?.delegations as Array<Record<string, unknown>>)[1]).toMatchObject({
        from: memberA2.handle,
        to: memberB.handle,
        canvas: 'alpha/canvas/ops',
        toPeerKey: hostB.publicKey,
        toPeerHost: hostB.session,
        proof: 'origin-claim',
        by: 'holder',
      })

      const rowB = hostB.readLedger().tasks.find(t => t.taskId === taskId)
      expect(rowB).toMatchObject({
        taskId,
        team: 'alpha/canvas/ops',
        direction: 'inbound',
        deliveredTo: memberA.handle,
        status: 'pending',
      })
      expect(rowB?.delegations).toHaveLength(2)
      expect((rowB?.delegations as Array<Record<string, unknown>>)[1]).toMatchObject({
        from: memberA2.handle,
        to: memberB.handle,
        toPeerKey: hostB.publicKey,
        toPeerHost: hostB.session,
        toSessionId: memberB.id,
        proof: 'origin-claim',
      })

      // 4. Single-active-holder enforcement: former holder memberA2 (Host A) and un-delegated otherB (Host B) are BOTH refused!
      await hostA.route(memberA2, { team: callerA.handle, message: `[A2A receipt] task ${taskId} stale claim by A2`, async: true })
      expect(hostA.readLedger().tasks.find(t => t.taskId === taskId)?.status).toBe('pending')

      const otherBAttempt = await hostB.route(otherB, { team: callerA.handle, message: `[A2A receipt] task ${taskId} forged by otherB`, async: true })
      expect(otherBAttempt.settlementRefused).toBe(true)
      expect(hostA.readLedger().tasks.find(t => t.taskId === taskId)?.status).toBe('pending')

      // 4b. I6: an inbound remote canvas task on Host B cannot be handed off cross-host in 2-host P2b.
      const inboundFromA = await hostA.route(callerA, { team: 'beta/canvas/ops', message: 'inbound task on Host B', async: true })
      expect(inboundFromA, JSON.stringify(inboundFromA)).toMatchObject({ ok: true })
      const inboundTaskId = String(inboundFromA.task_id)
      await new Promise(resolve => setTimeout(resolve, 35))
      const bounceBack = await hostB.route(memberB, { team: memberA.handle, message: 'cross-host handoff from inbound row', handoff_task_id: inboundTaskId })
      expect(bounceBack, JSON.stringify(bounceBack)).toMatchObject({ ok: false, code: 'cross-host-handoff-unsupported' })

      // 5. Delegated tail memberB on Host B sends [A2A receipt] back to callerA on Host A -> BOTH ledgers settle & archive!
      const receiptMsg = `[A2A receipt] task ${taskId} verified on Host B`
      const settled = await hostB.route(memberB, { team: callerA.handle, message: receiptMsg, async: true })
      expect(settled, JSON.stringify(settled)).toMatchObject({ ok: true })
      const receiptTransportId = String(settled.task_id)
      await new Promise(resolve => setTimeout(resolve, 40))

      expect(callerA.steered.some(text => text.includes(`[A2A receipt] task ${taskId}`) && text.includes('verified on Host B'))).toBe(true)

      const ledgerA = hostA.readLedger()
      expect(ledgerA.tasks.find(t => t.taskId === taskId)).toBeUndefined()
      const archivedA = ledgerA.archived.find(r => r.taskId === taskId)
      expect(archivedA).toMatchObject({
        taskId,
        endedBy: 'receipt',
        summary: 'verified on Host B',
        settledBy: { caller: memberB.handle, chain_role: 'delegated-member' },
      })
      expect(archivedA?.delegations).toHaveLength(2)

      const ledgerB = hostB.readLedger()
      expect(ledgerB.tasks.find(t => t.taskId === taskId)).toBeUndefined()
      const archivedB = ledgerB.archived.find(r => r.taskId === taskId)
      expect(archivedB).toMatchObject({
        taskId,
        endedBy: 'receipt',
        summary: 'verified on Host B',
        settledBy: { caller: memberB.handle, chain_role: 'delegated-member' },
      })
      expect(archivedB?.delegations).toHaveLength(2)

      // 6. I1: replaying the exact settled receipt from delegated tail Host B (authorized by toPeerKey, NOT row.peerKey)
      // MUST succeed idempotently (HTTP 200) instead of returning HTTP 409 idempotency conflict.
      const replayPayload = JSON.stringify({
        team: callerA.handle,
        message: receiptMsg,
        caller_session: memberB.handle,
        wait: false,
        task_id: receiptTransportId,
        callback: memberB.handle,
      })
      const replayHeaders = signOriginClaim(
        { url: `${hostA.baseUrl}/a2a/direct`, method: 'POST', body: replayPayload },
        { caller: 'beta', callerUrl: hostB.baseUrl, privateKey: hostB.privateKey, unbound: false, now: Date.now() },
      )
      const replayRes = await globalThis.fetch(`${hostA.baseUrl}/a2a/direct`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...replayHeaders },
        body: replayPayload,
      })
      expect(replayRes.status).toBe(200)
      const replayJson = await replayRes.json() as Record<string, unknown>
      expect(replayJson, JSON.stringify(replayJson)).toMatchObject({ routed: true, delivered: true })
    } finally {
      await hostB.dispose()
      await hostA.dispose()
    }
  }, 60_000)

  it('reminds nobody of this host of a task that is with another host now, whoever here had it: the one who has it is reminded there', async () => {
    const { hostA, hostB, callerA, memberA, memberA2, memberB } = await bootTwoHosts()
    const clock = vi.spyOn(Date, 'now')
    try {
      // One is handed over by who had it first, the other by who took it over from that one.
      for (const chain of [[memberA], [memberA, memberA2]]) {
        const sent = await hostA.route(callerA, { team: 'alpha/canvas/ops', message: 'cross-host audit', async: true })
        expect(sent, JSON.stringify(sent)).toMatchObject({ ok: true })
        const over = async (from: TestSeat, to: TestSeat) => await hostA.route(from, { team: to.handle, message: 'yours now', handoff_task_id: String(sent.task_id) })
        if (chain.length > 1) expect(await over(memberA, memberA2)).toMatchObject({ ok: true, delegated: true })
        expect(await over(chain.at(-1)!, memberB)).toMatchObject({ ok: true, delegated: true, cross_host: true })
      }
      for (const { agent } of [...hostA.seats, ...hostB.seats]) Object.assign(agent, { status: 'idle' })
      const start = Date.now()
      for (const hours of [3, 6, 9]) {
        clock.mockImplementation(() => start + hours * 3_600_000)
        for (const host of [hostA, hostB]) host.ctx.emit('agent/status', { agent: host.seats[0]!.agent, status: 'idle' })
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      const reminders = (seat: TestSeat): number => seat.steered.filter(text => text.startsWith('[A2A reconciliation reminder]')).length
      expect(hostA.seats.map(reminders)).toEqual([0, 0, 0])
      expect(reminders(memberB)).toBeGreaterThan(0)
    } finally {
      clock.mockRestore()
      await hostB.dispose()
      await hostA.dispose()
    }
  }, 60_000)

  it('settles cross-host handoff via remote auto-receipt and rolls back Host A delegation on remote refusal', async () => {
    const { hostA, hostB, callerA, memberA, memberB } = await bootTwoHosts()
    try {
      // Part 1: Auto-receipt from remote delegated tail settles both hosts.
      const d1 = await hostA.route(callerA, { team: 'alpha/canvas/ops', message: 'auto-receipt cross-host', async: true })
      expect(d1.ok).toBe(true)
      const taskId1 = String(d1.task_id)
      await new Promise(resolve => setTimeout(resolve, 25))
      const more = async () => await hostA.route(callerA, { team: memberA.handle, message: 'one more', async: true })
      for (let i = 0; i < 2; i++) expect(await more()).toMatchObject({ ok: true })

      const handoff1 = await hostA.route(memberA, { team: memberB.handle, message: 'handle and finish', handoff_task_id: taskId1 })
      expect(handoff1, JSON.stringify(handoff1)).toMatchObject({ ok: true, task_id: taskId1, delegated: true, cross_host: true })
      await new Promise(resolve => setTimeout(resolve, 35))
      // #224: it has arrived, so memberA has room for another third.
      const third = await more()
      expect(third).toMatchObject({ ok: true })
      expect((await hostA.post('/__dsh_a2a/tasks/abandon', { task_id: third.task_id })).status).toBe(200)

      // memberB completes its turn with a plain assistant reply (no manual a2a_route) -> auto-receipt settles both hosts!
      ;(memberB.agent as unknown as { session: { events: unknown[] } }).session.events.push({
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: 'Host B auto summary' }] } },
      })
      hostB.ctx.emit('agent/status', { agent: memberB.agent, status: 'idle' })

      await vi.waitFor(() => {
        expect(hostA.readLedger().archived.find(r => r.taskId === taskId1)?.endedBy).toBe('receipt')
        expect(hostB.readLedger().archived.find(r => r.taskId === taskId1)?.endedBy).toBe('receipt')
      }, { timeout: 5_000, interval: 40 })
      expect(callerA.steered.some(t => t.includes(`[A2A receipt] task ${taskId1}`) && t.includes('Host B auto summary'))).toBe(true)

      // Part 2: Rollback on Host A when Host B refuses delivery (memberB disposed / cold un-wakeable).
      const d2 = await hostA.route(callerA, { team: 'alpha/canvas/ops', message: 'rollback cross-host', async: true })
      expect(d2.ok).toBe(true)
      const taskId2 = String(d2.task_id)
      await new Promise(resolve => setTimeout(resolve, 25))

      const idx = hostB.agents.list.indexOf(memberB.agent)
      if (idx >= 0) hostB.agents.list.splice(idx, 1)
      hostB.ctx.emit('agent/disposed', { agent: memberB.agent })

      // #224: while it is on its way it keeps its place with memberA as well, who has three, not four, when it comes back.
      let fail = (_error: Error): void => {}
      const resolveAgent = vi.fn(() => new Promise((_resolve, reject) => { fail = reject }))
      hostB.ctx.provide('sessionController', { resolveAgent } as never)
      const handing = hostA.route(memberA, { team: memberB.handle, message: 'try handoff to dead B', handoff_task_id: taskId2 })
      await vi.waitFor(() => expect(resolveAgent).toHaveBeenCalled(), { timeout: 5_000 })
      expect(await more()).toMatchObject({ ok: false, code: -32009 })
      fail(new Error('cannot load'))
      const failed = await handing
      expect(failed.ok).toBe(false)
      expect(hostA.readLedger().tasks.find(t => t.taskId === taskId2)?.delegations).toBeUndefined()

      // It can only go under its own id, so the host that refused it takes it when it is handed on again.
      hostB.agents.list.push(memberB.agent)
      hostB.ctx.emit('agent/created', { agent: memberB.agent })
      // Host B gives it to memberB but cannot write that down: memberB is still the one who holds it.
      vi.spyOn(TaskLedger.prototype, 'trackInbound').mockImplementationOnce(() => { throw new Error('disk full') })
      const again = await hostA.route(memberA, { team: memberB.handle, message: 'try again', handoff_task_id: taskId2 })
      expect(again, JSON.stringify(again)).toMatchObject({ ok: true, task_id: taskId2, delegated: true, cross_host: true, receiverBookkeeping: 'failed' })
      expect(memberB.steered.filter(t => t.includes('try again'))).toHaveLength(1)
      expect(await hostB.route(memberB, { team: callerA.handle, message: `[A2A receipt] task ${taskId2} done by B`, async: true })).toMatchObject({ ok: true })
      expect(hostA.readLedger().archived.find(t => t.taskId === taskId2)).toMatchObject({ endedBy: 'receipt', summary: 'done by B' })
    } finally {
      await hostB.dispose()
      await hostA.dispose()
    }
  }, 60_000)

  it('rejects tampered and forged cross-host handoff payloads fail-closed without steering, booking, or poisoning idempotency', async () => {
    const { hostA, hostB, callerA, memberA, memberB } = await bootTwoHosts()
    const nativeFetch = globalThis.fetch.bind(globalThis)
    try {
      const dispatched = await hostA.route(callerA, { team: 'alpha/canvas/ops', message: 'tamper test task', async: true })
      expect(dispatched.ok).toBe(true)
      const taskId = String(dispatched.task_id)
      await new Promise(resolve => setTimeout(resolve, 25))

      const signDirect = (payload: Record<string, unknown>) => {
        const body = JSON.stringify(payload)
        const claimHeaders = signOriginClaim(
          { url: `${hostB.baseUrl}/a2a/direct`, method: 'POST', body },
          { caller: 'alpha', callerUrl: hostA.baseUrl, privateKey: hostA.privateKey, unbound: false, now: Date.now() },
        )
        return { body, headers: { 'Content-Type': 'application/json', ...claimHeaders } }
      }

      const validHop = {
        from: memberA.handle,
        to: memberB.handle,
        canvas: 'alpha/canvas/ops',
        toPeerKey: hostB.publicKey,
        toPeerHost: hostB.session,
        at: Date.now(),
        proof: 'origin-claim',
        by: 'holder',
      }
      const baseBody = (handoff: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
        team: memberB.handle,
        message: 'forged handoff',
        caller_session: memberA.handle,
        wait: false,
        task_id: taskId,
        callback: callerA.handle,
        handoff,
        ...extra,
      })
      const baseHandoff = (overrides: Record<string, unknown> = {}) => ({
        task_id: taskId,
        canvas: 'alpha/canvas/ops',
        delivered_to: memberA.handle,
        receipt_target: callerA.handle,
        receipt_origin: hostA.baseUrl,
        delegations: [validHop],
        ...overrides,
      })

      // 1. Unsigned handoff (no OriginClaim headers) -> refused!
      const unsignedRes = await (await nativeFetch(`${hostB.baseUrl}/a2a/direct`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(baseBody(baseHandoff())),
      })).json() as Record<string, unknown>
      expect(unsignedRes, JSON.stringify(unsignedRes)).toMatchObject({ task_status: 'TASK_STATE_FAILED' })

      // 2. In-transit tampering: sign valid body, then mutate `handoff.receipt_target` without re-signing -> Sig2 rejects!
      const signedOriginal = signDirect(baseBody(baseHandoff()))
      const tamperedBody = signedOriginal.body.replace(callerA.handle, 'alpha/99999999')
      const tamperedRes = await (await nativeFetch(`${hostB.baseUrl}/a2a/direct`, {
        method: 'POST',
        headers: signedOriginal.headers,
        body: tamperedBody,
      })).json() as Record<string, unknown>
      expect(tamperedRes.delivered).toBe(false)
      expect(String(tamperedRes.error)).toMatch(/untrusted-origin|OriginClaim/i)

      // 3. Signed forgery with wrong `toPeerKey` (replay of a handoff meant for another host) -> refused!
      const wrongKeyReq = signDirect(baseBody(baseHandoff({
        delegations: [{ ...validHop, toPeerKey: 'wrong-host-public-key' }],
      })))
      const wrongKeyRes = await (await nativeFetch(`${hostB.baseUrl}/a2a/direct`, {
        method: 'POST',
        headers: wrongKeyReq.headers,
        body: wrongKeyReq.body,
      })).json() as Record<string, unknown>
      expect(wrongKeyRes).toMatchObject({ delivered: false, handoff_code: 'invalid-delegation' })

      // 4. Signed forgery with `tail.from` !== authenticated `caller_session` -> refused (`not-current-holder`)!
      const wrongFromReq = signDirect(baseBody(baseHandoff(), { caller_session: callerA.handle }))
      const wrongFromRes = await (await nativeFetch(`${hostB.baseUrl}/a2a/direct`, {
        method: 'POST',
        headers: wrongFromReq.headers,
        body: wrongFromReq.body,
      })).json() as Record<string, unknown>
      expect(wrongFromRes).toMatchObject({ delivered: false, handoff_code: 'not-current-holder' })

      // 5. Signed forgery naming a fake canvas not in Host A's signed canvasOrg -> refused (`target-not-in-canvas`)!
      const fakeCanvasReq = signDirect(baseBody(baseHandoff({
        canvas: 'alpha/canvas/nonexistent',
        delegations: [{ ...validHop, canvas: 'alpha/canvas/nonexistent' }],
      })))
      const fakeCanvasRes = await (await nativeFetch(`${hostB.baseUrl}/a2a/direct`, {
        method: 'POST',
        headers: fakeCanvasReq.headers,
        body: fakeCanvasReq.body,
      })).json() as Record<string, unknown>
      expect(fakeCanvasRes).toMatchObject({ delivered: false, handoff_code: 'target-not-in-canvas' })

      // 6. Signed forgery with hijacked `receipt_origin` (SSRF / return-lane hijack) -> refused (`invalid-delegation`)!
      const hijackOriginReq = signDirect(baseBody(baseHandoff({
        receipt_origin: 'http://127.0.0.1:1',
      })))
      const hijackOriginRes = await (await nativeFetch(`${hostB.baseUrl}/a2a/direct`, {
        method: 'POST',
        headers: hijackOriginReq.headers,
        body: hijackOriginReq.body,
      })).json() as Record<string, unknown>
      expect(hijackOriginRes).toMatchObject({ delivered: false, handoff_code: 'invalid-delegation' })

      // 7. Signed forgery exceeding HANDOFF_MAX_HOPS (5 hops) -> refused (`handoff-hop-limit`)!
      const overCapReq = signDirect(baseBody(baseHandoff({
        delegations: [
          { from: memberA.handle, to: 'alpha/11111111', canvas: 'alpha/canvas/ops', at: 1, proof: 'in-process', by: 'holder' },
          { from: 'alpha/11111111', to: 'alpha/22222222', canvas: 'alpha/canvas/ops', at: 2, proof: 'in-process', by: 'holder' },
          { from: 'alpha/22222222', to: 'alpha/33333333', canvas: 'alpha/canvas/ops', at: 3, proof: 'in-process', by: 'holder' },
          { from: 'alpha/33333333', to: 'alpha/44444444', canvas: 'alpha/canvas/ops', at: 4, proof: 'in-process', by: 'holder' },
          { from: 'alpha/44444444', to: memberB.handle, canvas: 'alpha/canvas/ops', toPeerKey: hostB.publicKey, at: 5, proof: 'origin-claim', by: 'holder' },
        ],
      })))
      const overCapRes = await (await nativeFetch(`${hostB.baseUrl}/a2a/direct`, {
        method: 'POST',
        headers: overCapReq.headers,
        body: overCapReq.body,
      })).json() as Record<string, unknown>
      expect(overCapRes).toMatchObject({ delivered: false, handoff_code: 'handoff-hop-limit' })

      // 7b. W12: audience-bound OriginClaim v2 WITHOUT body-bound Sig3 (`claim.bodyBound !== true`) -> refused!
      const nonBodyBoundPayload = JSON.stringify(baseBody(baseHandoff()))
      const sig2OnlyHeaders = signOriginClaim(
        { url: `${hostB.baseUrl}/a2a/direct`, method: 'POST' },
        { caller: 'alpha', callerUrl: hostA.baseUrl, privateKey: hostA.privateKey, unbound: false, now: Date.now() },
      )
      const sig2OnlyRes = await (await nativeFetch(`${hostB.baseUrl}/a2a/direct`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...sig2OnlyHeaders },
        body: nonBodyBoundPayload,
      })).json() as Record<string, unknown>
      expect(sig2OnlyRes, JSON.stringify(sig2OnlyRes)).toMatchObject({ delivered: false, handoff_code: 'invalid-delegation' })

      // 7c. W11: synchronous handoff (`wait: true`) -> refused (`invalid-delegation`)!
      const syncHandoffReq = signDirect(baseBody(baseHandoff(), { wait: true }))
      const syncHandoffRes = await (await nativeFetch(`${hostB.baseUrl}/a2a/direct`, {
        method: 'POST',
        headers: syncHandoffReq.headers,
        body: syncHandoffReq.body,
      })).json() as Record<string, unknown>
      expect(syncHandoffRes, JSON.stringify(syncHandoffRes)).toMatchObject({ delivered: false, handoff_code: 'invalid-delegation' })

      // 7d. W13: handoff targeting a deposited CLI mailbox on Host B -> refused (`cross-host-handoff-unsupported`)!
      const cliKeys = generateKeyPairSync('ed25519')
      const cliHandle = 'cli-sink/1111222233334444'
      const cliCard = signCard({
        name: 'cli-sink',
        session: cliHandle,
        team: cliHandle,
        capabilities: { harness: 'script', route: true, async: true },
        expiresAt: Date.now() + 3_600_000,
      }, cliKeys.privateKey)
      expect((await hostB.post('/__dsh_a2a/cli-deposit', { action: 'publish', card: JSON.stringify(cliCard) })).body.ok).toBe(true)
      const cliTargetReq = signDirect(baseBody(
        baseHandoff({ delegations: [{ ...validHop, to: cliHandle }] }),
        { team: cliHandle },
      ))
      const cliTargetRes = await (await nativeFetch(`${hostB.baseUrl}/a2a/direct`, {
        method: 'POST',
        headers: cliTargetReq.headers,
        body: cliTargetReq.body,
      })).json() as Record<string, unknown>
      expect(cliTargetRes, JSON.stringify(cliTargetRes)).toMatchObject({ delivered: false, handoff_code: 'cross-host-handoff-unsupported' })

      // 7e. W5: tail.from is admitted by Host B (via a separate canvas) but is NOT a member of `alpha/canvas/ops` -> refused!
      const outsiderA = makeSeat(hostA.ctx, hostA.agents, 'alpha', 'aaaa999900000009')
      expect((await hostA.post('/__dsh_a2a/join', { id: outsiderA.id })).status).toBe(200)
      expect((await hostB.post('/__dsh_a2a/canvas', { action: 'create', name: 'side' })).body.ok).toBe(true)
      expect((await hostB.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'side', id: outsiderA.handle, peer: hostA.baseUrl })).body.ok).toBe(true)
      const outsiderFromReq = signDirect(baseBody(
        baseHandoff({
          delivered_to: outsiderA.handle,
          delegations: [{ ...validHop, from: outsiderA.handle }],
        }),
        { caller_session: outsiderA.handle },
      ))
      const outsiderFromRes = await (await nativeFetch(`${hostB.baseUrl}/a2a/direct`, {
        method: 'POST',
        headers: outsiderFromReq.headers,
        body: outsiderFromReq.body,
      })).json() as Record<string, unknown>
      expect(outsiderFromRes, JSON.stringify(outsiderFromRes)).toMatchObject({ delivered: false, handoff_code: 'target-not-in-canvas' })

      // 7f. W14: receiver resolves target to a session whose handle !== tail.to (`team = beta/canvas/ops` resolves to memberB) -> refused!
      // 7g. W15: handoff missing locally on Host B (`beta/dead0000`) MUST NOT invoke `forwardMiss` (`not forwarded` absent).
      // Use a signed mock peer whose card advertises `mock/canvas/ops` containing `mock/11111111`, `beta/canvas/ops`, and `beta/dead0000`
      // so validateWireHandoff passes and execution reaches deliverInto (W14) and no-match miss handling (W15) on Host B.
      const mockSenderKeys = generateKeyPairSync('ed25519')
      const mockSenderHandle = 'mock/11111111'
      let urlB2 = ''
      const mockSenderCardCore = {
        ...signCard({
          name: 'mock-sender',
          session: 'mock-sender-sess',
          team: 'mock',
          capabilities: { route: true, async: true, taskHandoff: true },
          expiresAt: Date.now() + 3_600_000,
        }, mockSenderKeys.privateKey),
        sessionTeams: [{ team: mockSenderHandle, name: 'mock-caller', description: '' }],
        canvasOrg: [{ name: 'ops', team: 'mock/canvas/ops', members: [mockSenderHandle, 'beta/canvas/ops', 'beta/dead0000'] }],
      }
      const mockSenderServer: Server = createServer((req, res) => {
        if (req.url?.startsWith('/.well-known/agent-card.json') || req.url?.startsWith('/a2a/card')) {
          const payload = JSON.stringify({ ...mockSenderCardCore, peers: urlB2 ? [urlB2] : [] })
          res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
          res.end(payload)
          return
        }
        res.writeHead(404)
        res.end()
      })
      await new Promise<void>(resolve => mockSenderServer.listen(0, '127.0.0.1', resolve))
      const mockSenderUrl = `http://127.0.0.1:${String((mockSenderServer.address() as AddressInfo).port)}`
      try {
        // Seed mockSender as a linked peer on Host B via a dedicated Host B2 so N3/N4 admission admits mock/11111111.
        const hostB2 = await bootHost({
          name: 'HostB2',
          session: 'host-b2-sess',
          team: 'beta',
          peers: [mockSenderUrl],
          seatHexIds: ['bbbb222200000004'],
          onBound: (baseUrl) => { urlB2 = baseUrl },
        })
        const [memberB2] = hostB2.seats as [TestSeat]
        try {
          expect((await hostB2.post('/__dsh_a2a/canvas', { action: 'create', name: 'ops' })).body.ok).toBe(true)
          expect((await hostB2.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: memberB2.id })).body.ok).toBe(true)
          const addMock = await hostB2.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: mockSenderHandle, peer: mockSenderUrl })
          expect(addMock.body.ok, JSON.stringify(addMock.body)).toBe(true)
          await new Promise(resolve => setTimeout(resolve, 90))

          const signFromMock = (payload: Record<string, unknown>) => {
            const body = JSON.stringify(payload)
            const claimHeaders = signOriginClaim(
              { url: `${hostB2.baseUrl}/a2a/direct`, method: 'POST', body },
              { caller: 'mock', callerUrl: mockSenderUrl, privateKey: mockSenderKeys.privateKey, unbound: false, now: Date.now() },
            )
            return { body, headers: { 'Content-Type': 'application/json', ...claimHeaders } }
          }

          const w14TaskId = `${taskId}-w14`
          const w14Req = signFromMock({
            team: 'beta/canvas/ops',
            message: 'w14 unexpected session',
            caller_session: mockSenderHandle,
            wait: false,
            task_id: w14TaskId,
            callback: mockSenderHandle,
            handoff: {
              task_id: w14TaskId,
              canvas: 'mock/canvas/ops',
              delivered_to: mockSenderHandle,
              receipt_target: mockSenderHandle,
              receipt_origin: mockSenderUrl,
              delegations: [{
                from: mockSenderHandle,
                to: 'beta/canvas/ops',
                canvas: 'mock/canvas/ops',
                toPeerKey: hostB2.publicKey,
                toPeerHost: hostB2.session,
                at: Date.now(),
                proof: 'origin-claim',
                by: 'holder',
              }],
            },
          })
          const w14Res = await (await nativeFetch(`${hostB2.baseUrl}/a2a/direct`, {
            method: 'POST',
            headers: w14Req.headers,
            body: w14Req.body,
          })).json() as Record<string, unknown>
          expect(w14Res, JSON.stringify(w14Res)).toMatchObject({ task_status: 'TASK_STATE_FAILED' })
          expect(String(w14Res.error)).toContain('resolved to unexpected session')
          expect(memberB2.steered).toHaveLength(0)

          const w15TaskId = `${taskId}-w15`
          const w15Req = signFromMock({
            team: 'beta/dead0000',
            message: 'w15 no-forward on miss',
            caller_session: mockSenderHandle,
            wait: false,
            task_id: w15TaskId,
            callback: mockSenderHandle,
            handoff: {
              task_id: w15TaskId,
              canvas: 'mock/canvas/ops',
              delivered_to: mockSenderHandle,
              receipt_target: mockSenderHandle,
              receipt_origin: mockSenderUrl,
              delegations: [{
                from: mockSenderHandle,
                to: 'beta/dead0000',
                canvas: 'mock/canvas/ops',
                toPeerKey: hostB2.publicKey,
                toPeerHost: hostB2.session,
                at: Date.now(),
                proof: 'origin-claim',
                by: 'holder',
              }],
            },
          })
          const w15Res = await (await nativeFetch(`${hostB2.baseUrl}/a2a/direct`, {
            method: 'POST',
            headers: w15Req.headers,
            body: w15Req.body,
          })).json() as Record<string, unknown>
          expect(w15Res, JSON.stringify(w15Res)).toMatchObject({ task_status: 'TASK_STATE_FAILED' })
          expect(w15Res.forwarded).toBeUndefined()
          expect(String(w15Res.error)).not.toContain('not forwarded')
          expect(hostB2.readLedger().tasks).toHaveLength(0)
        } finally {
          await hostB2.dispose()
        }
      } finally {
        await new Promise<void>(resolve => mockSenderServer.close(() => resolve()))
      }

      // Confirm NONE of the attacks steered memberB or created any ledger row on Host B!
      expect(memberB.steered).toHaveLength(0)
      expect(hostB.readLedger().tasks).toHaveLength(0)

      // 8. None of the rejected forgeries poisoned Host B's idempotency store: the genuine handoff for `taskId` still succeeds!
      const genuine = await hostA.route(memberA, { team: memberB.handle, message: 'genuine handoff after forgeries', handoff_task_id: taskId })
      expect(genuine, JSON.stringify(genuine)).toMatchObject({ ok: true, task_id: taskId, delegated: true, cross_host: true })
      await new Promise(resolve => setTimeout(resolve, 35))
      expect(hostB.readLedger().tasks.find(t => t.taskId === taskId)?.delegations).toHaveLength(1)
    } finally {
      await hostB.dispose()
      await hostA.dispose()
    }
  }, 60_000)

  it('enforces sender-side owner-key pinning (I4), taskHandoff capability gate (I5), and handoff_accepted confirmation rollback (I2)', async () => {
    let urlA = ''
    const startMockPeer = async (opts: {
      team: string
      session: string
      seatHandle: string
      advertiseHandoff: boolean
      confirmHandoffAccepted: boolean
    }) => {
      const keys = generateKeyPairSync('ed25519')
      const publicKey = encodePublicKey(keys.publicKey)
      let directHits = 0
      let closed = false
      const cardCore = {
        ...signCard({
          name: opts.session,
          session: opts.session,
          team: opts.team,
          capabilities: { route: true, async: true, canvasMemberProvenance: true, ...(opts.advertiseHandoff ? { taskHandoff: true } : {}) },
          expiresAt: Date.now() + 3_600_000,
        }, keys.privateKey),
        sessionTeams: [{ team: opts.seatHandle, name: 'mock-seat', description: '' }],
      }
      const server: Server = createServer((req, res) => {
        if (req.url?.startsWith('/.well-known/agent-card.json') || req.url?.startsWith('/a2a/card')) {
          const payload = JSON.stringify({ ...cardCore, peers: urlA ? [urlA] : [] })
          res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
          res.end(payload)
          return
        }
        if (req.url === '/a2a/direct' && req.method === 'POST') {
          let raw = ''
          req.on('data', chunk => { raw += String(chunk) })
          req.on('end', () => {
            directHits += 1
            const parsed = JSON.parse(raw || '{}') as { task_id?: string; team?: string }
            const payload = JSON.stringify({
              routed: true,
              delivered: true,
              team: parsed.team ?? opts.seatHandle,
              session: opts.session,
              task_id: parsed.task_id ?? 'mock-task',
              task_status: 'TASK_STATE_DELIVERED',
              receipt: 'routed',
              ...(opts.confirmHandoffAccepted ? { handoff_accepted: true } : {}),
            })
            res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
            res.end(payload)
          })
          return
        }
        res.writeHead(404)
        res.end()
      })
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      const { port } = server.address() as AddressInfo
      return {
        url: `http://127.0.0.1:${String(port)}`,
        publicKey,
        get directHits() { return directHits },
        close: () => closed ? Promise.resolve() : new Promise<void>(resolve => { closed = true; server.close(() => resolve()) }),
      }
    }

    const pinnedHandle = 'beta/cccc1111'
    const legacyHandle = 'beta/dddd2222'
    const silentHandle = 'beta/eeee3333'
    const mockGood = await startMockPeer({ team: 'beta', session: 'good-b', seatHandle: pinnedHandle, advertiseHandoff: true, confirmHandoffAccepted: true })
    const mockRogue = await startMockPeer({ team: 'beta', session: 'rogue-c', seatHandle: pinnedHandle, advertiseHandoff: true, confirmHandoffAccepted: true })
    const mockLegacy = await startMockPeer({ team: 'beta', session: 'legacy-b', seatHandle: legacyHandle, advertiseHandoff: false, confirmHandoffAccepted: true })
    const mockSilent = await startMockPeer({ team: 'beta', session: 'silent-b', seatHandle: silentHandle, advertiseHandoff: true, confirmHandoffAccepted: false })
    const hostA = await bootHost({
      name: 'HostA-Guards',
      session: 'host-a-guards',
      team: 'alpha',
      peers: [mockRogue.url, mockGood.url, mockLegacy.url, mockSilent.url],
      seatHexIds: ['0000111100000001', 'aaaa111100000002'],
      onBound: (baseUrl) => { urlA = baseUrl },
    })
    const [callerA, memberA] = hostA.seats as [TestSeat, TestSeat]
    try {
      expect((await hostA.post('/__dsh_a2a/canvas', { action: 'create', name: 'ops' })).body.ok).toBe(true)
      expect((await hostA.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: callerA.id })).body.ok).toBe(true)
      expect((await hostA.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: memberA.id })).body.ok).toBe(true)
      // Pin pinnedHandle strictly to mockGood's ownerKey on canvas `ops`; add legacyHandle & silentHandle pinned to their respective mocks.
      const addGood = await hostA.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: pinnedHandle, peer: mockGood.url })
      expect(addGood.body.ok, JSON.stringify(addGood.body)).toBe(true)
      const addLegacy = await hostA.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: legacyHandle, peer: mockLegacy.url })
      expect(addLegacy.body.ok, JSON.stringify(addLegacy.body)).toBe(true)
      const addSilent = await hostA.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: silentHandle, peer: mockSilent.url })
      expect(addSilent.body.ok, JSON.stringify(addSilent.body)).toBe(true)

      // Also pin the same bare handle to mockRogue's different key in an UNRELATED canvas `other`,
      // so directoryPeerCandidates resolves the rogue-qualified ref to mockRogue; ONLY ops's pinnedOwnerKey guard (I4) blocks it.
      expect((await hostA.post('/__dsh_a2a/canvas', { action: 'create', name: 'other' })).body.ok).toBe(true)
      expect((await hostA.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'other', id: memberA.id })).body.ok).toBe(true)
      const addRogueOther = await hostA.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'other', id: pinnedHandle, peer: mockRogue.url })
      expect(addRogueOther.body.ok, JSON.stringify(addRogueOther.body)).toBe(true)
      const rogueQualifiedRef = (addRogueOther.body.members as string[]).find(m => m.startsWith(`${pinnedHandle}@`))!
      expect(rogueQualifiedRef).toBeTruthy()
      await new Promise(resolve => setTimeout(resolve, 90))

      const dispatched = await hostA.route(callerA, { team: 'alpha/canvas/ops', message: 'sender-side guard check', async: true })
      expect(dispatched.ok).toBe(true)
      const taskId = String(dispatched.task_id)
      await new Promise(resolve => setTimeout(resolve, 25))

      // I4: directory candidate mockRogue has wrong publicKey vs `ops` canvas-pinned mockGood.publicKey -> MUST be refused, zero wire hits!
      const rogueRes = await hostA.route(memberA, { team: rogueQualifiedRef, message: 'handoff to impersonator', handoff_task_id: taskId })
      expect(rogueRes, JSON.stringify(rogueRes)).toMatchObject({ ok: false, code: 'cross-host-handoff-unsupported' })
      expect(mockRogue.directHits).toBe(0)
      expect(hostA.readLedger().tasks.find(t => t.taskId === taskId)?.delegations).toBeUndefined()

      // I5: legacy peer lacking capabilities.taskHandoff -> MUST be refused BEFORE wire dispatch, zero wire hits!
      const legacyRes = await hostA.route(memberA, { team: legacyHandle, message: 'handoff to legacy peer', handoff_task_id: taskId })
      expect(legacyRes, JSON.stringify(legacyRes)).toMatchObject({ ok: false, code: 'cross-host-handoff-unsupported' })
      expect(mockLegacy.directHits).toBe(0)
      expect(hostA.readLedger().tasks.find(t => t.taskId === taskId)?.delegations).toBeUndefined()

      // I2: peer advertises taskHandoff:true but omits handoff_accepted:true in /a2a/direct response -> MUST refuse AND roll back ledger!
      const silentRes = await hostA.route(memberA, { team: silentHandle, message: 'handoff without confirmation', handoff_task_id: taskId })
      expect(silentRes, JSON.stringify(silentRes)).toMatchObject({ ok: false, code: 'cross-host-handoff-unsupported' })
      expect(mockSilent.directHits).toBe(1)
      expect(hostA.readLedger().tasks.find(t => t.taskId === taskId)?.delegations).toBeUndefined()
    } finally {
      await hostA.dispose()
      await Promise.all([mockGood.close(), mockRogue.close(), mockLegacy.close(), mockSilent.close()])
    }
  }, 60_000)
})
