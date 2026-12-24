// @vitest-environment node
/**
 * gh#36: work a person sends from the workbench reaches whom it is for, and
 * its answer is seen. A session of this host gets it from the host itself,
 * whatever team it is in; the answer settles the ledger and is kept for the
 * page, and no other session hears of it.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'

import { execFile } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { apply, type Config } from '../../src/index.ts'
import { signCard } from '../../src/card.ts'
import { signOriginClaim } from '../../src/origin-claim.ts'
import { cliEnv } from './harness.ts'

class FakeAgentsService extends Service {
  map = new Map<string, Agent>()

  constructor(ctx: Context) {
    super(ctx, 'agents')
  }

  requireInitiator(): never {
    throw new Error('no initiator in this fiber')
  }

  roots(): Agent[] {
    return [...this.map.values()]
  }

  get(id: Agent['id']): Agent | undefined {
    return this.map.get(String(id))
  }
}

interface RelayAgent extends Agent { heard: string[]; say: (text: string) => void; host?: Context }

function makeAgent(id: string, name: string): RelayAgent {
  const agent = {
    id: SessionId(id),
    session: { events: [] as unknown[], title: name },
    heard: [] as string[],
    followup(message: unknown): void { this.steer(message) },
    steer(payload: unknown): void {
      const content = typeof payload === 'object' && payload !== null && 'content' in payload ? (payload as { content: Array<{ text?: string }> }).content : [{ type: 'text', text: String(payload) }]
      agent.heard.push(content.map(part => part.text ?? '').join(''))
      ;(agent as unknown as { session: { events: unknown[] } }).session.events.push({ type: 'user/message', data: { content } })
    },
    /** Its turn ends with these words. */
    say(text: string): void {
      ;(agent as unknown as { session: { events: unknown[] } }).session.events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } })
      agent.host?.emit('agent/status', { agent: agent as unknown as Agent, status: 'idle' })
    },
  } as unknown as RelayAgent
  return agent
}

interface Mounted { base: string; all: Record<'A' | 'B' | 'C' | 'D' | 'E' | 'F', RelayAgent>; ctx: Context; post: (path: string, body: unknown) => Promise<Record<string, unknown>>; ended: (taskId: unknown) => Promise<Record<string, unknown> | undefined>; sent: () => Promise<Array<Record<string, unknown>>>; answer: (agent: RelayAgent, text: string) => Promise<Record<string, unknown>>; dispose: () => Promise<void> }

/** A and B are the team 「pair」, C and D the team 「books」, E is a team of its own, F has none; they joined in this order. */
async function mount(before?: (home: string) => void, more: Partial<Config> = {}): Promise<Mounted> {
  const home = mkdtempSync(join(tmpdir(), 'gh36-'))
  before?.(home)
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(TimerService)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(FakeAgentsService)
  const agents = ctx.get('agents') as unknown as FakeAgentsService
  const seat = (letter: string): RelayAgent => makeAgent(`session-${letter.repeat(8)}11111111`, `席位-${letter}`)
  const all = { A: seat('a'), B: seat('b'), C: seat('c'), D: seat('d'), E: seat('e'), F: seat('f') }
  for (const agent of Object.values(all)) { agents.map.set(String(agent.id), agent); agent.host = ctx }
  apply(ctx, {
    apiKey: '',
    session: 'host-gh36',
    team: 'dsh',
    teamScope: true,
    routeTimeoutMs: 5_000,
    flushTimeoutMs: 300_000,
    announce: true,
    agentName: 'gh36-host',
    peers: [],
    delegates: [],
    sessionNodes: true,
    dshHome: home,
    cardTtlMs: 172_800_000,
    teamJoinAllowlist: ['*'],
    ...more,
  } as Config)
  for (const agent of Object.values(all)) ctx.emit('agent/created', { agent: agent as unknown as Agent })
  const base = `http://127.0.0.1:${String((ctx as unknown as { webServer: { port: number } }).webServer.port)}`
  const post = async (path: string, body: unknown): Promise<Record<string, unknown>> =>
    await (await globalThis.fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json() as Record<string, unknown>
  for (const agent of Object.values(all)) await post('/__dsh_a2a/join', { id: String(agent.id) })
  for (const [name, member] of [['pair', all.A], ['pair', all.B], ['books', all.C], ['books', all.D], ['alone', all.E]] as const) {
    expect(await post('/__dsh_a2a/canvas', { action: 'add-member', name, id: String(member.id) })).toMatchObject({ ok: true })
  }
  const state = async () => await (await globalThis.fetch(`${base}/__dsh_a2a/state`)).json() as { archived: Array<Record<string, unknown>>; sent: Array<Record<string, unknown>> }
  const ended = async (taskId: unknown): Promise<Record<string, unknown> | undefined> => (await state()).archived.find(row => row.taskId === taskId)
  const answer = async (agent: RelayAgent, text: string): Promise<Record<string, unknown>> =>
    await ctx.tools.get('a2a_route')!.execute({ team: 'dsh', message: text }, { agent, signal: new AbortController().signal } as never) as Record<string, unknown>
  return { base, all, ctx, post, ended, sent: async () => (await state()).sent, answer, dispose: async () => { await ctx.fiber.dispose() } }
}

beforeEach(() => {
  vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') })
})
afterEach(() => { vi.unstubAllGlobals() })

describe('gh#36 work sent from the workbench', () => {
  it.each([
    ['a team', 'a receipt', 'dsh/canvas/books', 'C'],
    ['a team of one', 'a receipt', 'dsh/canvas/alone', 'E'],
    ['one of a team', 'its own words', 'dsh/bbbbbbbb', 'B'],
    ['one that has no team', 'its own words', 'dsh/ffffffff', 'F'],
  ] as const)('%s gets it from the host itself and answers with %s: the answer is on the page, and nobody else hears a word', async (_, how, team, taker) => {
    const m = await mount()
    try {
      const sent = await m.post('/__dsh_a2a/dispatch', { team, message: '核对九月的单子' })
      expect(sent, JSON.stringify(sent)).toMatchObject({ ok: true })
      expect(String(sent.reply)).not.toContain('not network-routable')
      const agent = m.all[taker]
      expect(agent.heard).toEqual([expect.stringMatching(/ from "dsh" \(routed to [^)]+\) sent:\n\n核对九月的单子\n[\s\S]*a2a_route \{ team: "dsh"/)])
      expect(await m.sent()).toEqual([{ taskId: sent.task_id, address: team, brief: '核对九月的单子', at: expect.any(String), ended: false }])
      if (how === 'a receipt') expect(await m.answer(agent, `[A2A receipt] task ${String(sent.task_id)} 对完了，差两单`)).toMatchObject({ ok: true })
      else agent.say('对完了，差两单')
      await vi.waitFor(async () => { expect(await m.ended(sent.task_id)).toMatchObject({ endedBy: 'receipt', summary: expect.stringContaining('对完了，差两单') }) }, { timeout: 5_000 })
      expect(await m.sent()).toMatchObject([{ taskId: sent.task_id, ended: true, last: { from: `dsh/${taker.toLowerCase().repeat(8)}`, summary: expect.stringContaining('对完了，差两单'), settled: true } }])
      expect(Object.entries(m.all).map(([who, other]) => [who, other.heard.length])).toEqual(Object.keys(m.all).map(who => [who, who === taker ? 1 : 0]))
    } finally {
      await m.dispose()
    }
  }, 30_000)

  /** A command-line client on the canvas 「books」. */
  async function client(m: Mounted, name: string, uuid: string, more: object = {}) {
    const { privateKey } = generateKeyPairSync('ed25519'), handle = `${name}/${uuid}`, home = mkdtempSync(join(tmpdir(), 'gh36-cli-'))
    const card = signCard({ name, session: `cli-${name}`, team: handle, capabilities: { harness: 'script', route: true, async: true, ...more }, expiresAt: Date.now() + 172_800_000 } as never, privateKey)
    expect(await m.post('/__dsh_a2a/cli-deposit', { action: 'publish', card: JSON.stringify(card) })).toMatchObject({ ok: true })
    expect(await m.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'books', id: handle })).toMatchObject({ ok: true })
    writeFileSync(join(home, 'cli.json'), JSON.stringify({ name, uuid, handle, home: m.base, privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }) }), { mode: 0o600 })
    return { handle, privateKey, run: async (...args: string[]) => await promisify(execFile)(process.execPath, [join(process.cwd(), 'cli/a2a.mjs'), ...args], { env: cliEnv(home) }).then(out => out.stdout, (e: { stdout: string; stderr: string }) => e.stdout + e.stderr) }
  }

  it.each([['that owes receipts', { owes: true }], ['that only polls', {}]] as const)('a mailbox of a command-line client %s: its answer is on the page, somebody else cannot give it, and nobody is woken', async (_, owes) => {
    const m = await mount()
    try {
      const desk = await client(m, 'desk-cli', 'aabbccddeeff0011', owes), other = await client(m, 'other-cli', '1100ffeeddccbbaa')
      const sent = await m.post('/__dsh_a2a/dispatch', { team: desk.handle, message: '核对九月的单子' }), task = String(sent.task_id)
      expect(sent, JSON.stringify(sent)).toMatchObject({ ok: true })
      expect(await m.sent()).toMatchObject([{ taskId: task, address: desk.handle, ended: false }])
      // It went out under the name of the one who joined that team last.
      const receipt = (words: string): [string, string] => ['dsh/dddddddd', `[A2A receipt] task ${task} ${words}`]
      const colleague = async (words: string): Promise<unknown> => await other.run('route', ...receipt(words))
      // The same colleague under the mailbox's name.
      const poser = async (words: string): Promise<unknown> => {
        const url = `${m.base}/a2a/direct`, [team, message] = receipt(words), body = JSON.stringify({ team, message, caller_session: desk.handle, wait: false })
        const claim = signOriginClaim({ url, method: 'POST', body }, { caller: 'other-cli', callerUrl: `${m.base}/a2a/cli/${encodeURIComponent(other.handle)}`, privateKey: other.privateKey, unbound: false, now: Date.now() })
        const out: unknown = await (await globalThis.fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...claim }, body })).json()
        expect(out, JSON.stringify(out)).toMatchObject({ delivered: true })
        return out
      }
      const says = async (answers: Array<(words: string) => Promise<unknown>>, words: string, seen: object): Promise<void> => { for (const answer of answers) { const said = await answer(words); expect(await m.sent(), JSON.stringify(said)).toMatchObject([{ taskId: task, ...seen }]) } }
      await says([colleague], '我替它做了', { ended: false, last: { from: other.handle, summary: '我替它做了', settled: false } })
      // Its question counts, and is not yet its answer.
      const asked = { last: { from: desk.handle, disposition: 'attention', summary: '按含税价对吗？', settled: true } }
      await says([async words => await desk.run('receipt', task, '--attention', words)], '按含税价对吗？', asked)
      await says([colleague], '我替它答了', { ...asked, beside: [{ from: other.handle, summary: '我替它答了', settled: false }] })
      const answered = { ended: true, last: { from: desk.handle, summary: '对完了，差两单', settled: true } }
      await says([async words => await desk.run('route', ...receipt(words))], '对完了，差两单', answered)
      // What it asks after its answer is beside the answer, and both stay, whoever speaks next.
      const more = { from: desk.handle, disposition: 'attention', summary: '下个月也照这样？', settled: true }
      await says([async words => await desk.run('receipt', task, '--attention', '--question-id', 'q2', words)], '下个月也照这样？', { ...answered, beside: [more] })
      await says([colleague, poser], '还是我做的', { ...answered, beside: [more, { summary: '还是我做的', settled: false }] })
      expect(Object.values(m.all).flatMap(agent => agent.heard)).toEqual([])
    } finally {
      await m.dispose()
    }
  }, 30_000)

  it('what the ledger refuses is not the answer on the page either: under enforce, a mailbox cannot settle what it owes', async () => {
    const m = await mount(undefined, { settlementAuth: 'enforce' })
    try {
      const desk = await client(m, 'desk-cli', 'aabbccddeeff0011', { owes: true })
      const task = String((await m.post('/__dsh_a2a/dispatch', { team: desk.handle, message: '核对九月的单子' })).task_id)
      await desk.run('receipt', task, '对完了，差两单')
      expect(await m.sent()).toMatchObject([{ taskId: task, ended: false, last: { from: desk.handle, summary: '对完了，差两单', settled: false } }])
    } finally {
      await m.dispose()
    }
  }, 30_000)

  it.each(['', ', also after it was taken back'])('work that was handed on is answered by the colleague who has it now, and by nobody else%s', async when => {
    const m = await mount()
    try {
      const { C, D } = m.all, task = String((await m.post('/__dsh_a2a/dispatch', { team: 'dsh/canvas/books', message: '核对九月的单子' })).task_id)
      expect(await m.ctx.tools.get('a2a_route')!.execute({ team: 'dsh/dddddddd', message: '你来核对', handoff_task_id: task }, { agent: C, signal: new AbortController().signal } as never)).toMatchObject({ ok: true })
      if (when !== '') expect(await m.post('/__dsh_a2a/tasks/cancel', { task_id: task, reason: '不用了' })).toMatchObject({ outcome: 'cleared' })
      // Under the id of a step the ledger has no row: whose work it is it says all the same.
      const step = (words: string): string => `[A2A receipt] task progress-${task}-1 ${words}\n${JSON.stringify({ disposition: 'progress' })}`
      expect(await m.answer(C, step('我在做'))).toMatchObject({ ok: true })
      expect(await m.sent()).toMatchObject([{ taskId: task, last: { from: 'dsh/cccccccc', summary: '我在做', settled: false } }])
      expect(await m.answer(D, step('在对了'))).toMatchObject({ ok: true })
      expect(await m.sent()).toMatchObject([{ taskId: task, last: { from: 'dsh/dddddddd', summary: '在对了', settled: true } }])
      expect((await m.sent())[0]).not.toHaveProperty('beside')
      expect(await m.answer(C, `[A2A receipt] task ${task} 是我做的`)).toMatchObject({ ok: false })
      expect(await m.answer(D, `[A2A receipt] task ${task} 对完了`)).toMatchObject({ ok: true })
      expect(await m.sent()).toMatchObject([{ taskId: task, ended: true, last: { from: 'dsh/dddddddd', summary: '对完了', settled: true } }])
    } finally {
      await m.dispose()
    }
  }, 30_000)

  it('what is sent to one who is archived, or to a team where nobody else is, is refused with that reason', async () => {
    const m = await mount(), clock = vi.spyOn(Date, 'now')
    try {
      m.ctx.provide('workspaceRegistry', { archivedSessionIds: [m.all.E, m.all.F].map(agent => String(agent.id)) } as never)
      for (const team of ['dsh/ffffffff', 'dsh/canvas/alone']) {
        const at = Date.now()
        clock.mockImplementation(() => at + 6_000)
        expect(await m.post('/__dsh_a2a/dispatch', { team, message: '核对九月的单子' })).toMatchObject({ ok: false, error: expect.stringContaining('it is archived') })
      }
      expect(await m.sent()).toEqual([])
    } finally {
      clock.mockRestore()
      await m.dispose()
    }
  }, 30_000)

  it('a word in between, an answer after a day and one to work that was taken back are on the page too; nobody but the one who has the work can answer it', async () => {
    const m = await mount(), clock = vi.spyOn(Date, 'now')
    try {
      const { B, C } = m.all
      const ask = async (): Promise<string> => { const sent = await m.post('/__dsh_a2a/dispatch', { team: 'dsh/bbbbbbbb', message: '核对九月的单子' }); expect(sent, JSON.stringify(sent)).toMatchObject({ ok: true }); return String(sent.task_id) }
      const page = async (task: string) => (await m.sent()).find(row => row.taskId === task)
      const first = await ask()
      expect(await m.answer(C, `[A2A receipt] task ${first} 是我做的`)).toMatchObject({ ok: false })
      expect(await page(first)).not.toHaveProperty('last')
      expect(await m.answer(B, `[A2A receipt] task ${first} 收到，下午给\n${JSON.stringify({ disposition: 'acknowledged' })}`)).toMatchObject({ ok: true })
      expect(await page(first)).toMatchObject({ ended: false, last: { disposition: 'acknowledged', summary: '收到，下午给' } })
      expect(await m.ended(first)).toBeUndefined()
      const start = Date.now()
      clock.mockImplementation(() => start + 25 * 3_600_000)
      expect(await m.answer(B, `[A2A receipt] task ${first} 对完了，晚了一天`)).toMatchObject({ ok: true })
      expect(await page(first)).toMatchObject({ ended: true, last: { disposition: 'result', summary: '对完了，晚了一天', settled: true } })
      const second = await ask()
      expect(await page(second)).toMatchObject({ ended: false })
      expect(await m.post('/__dsh_a2a/tasks/abandon', { task_id: second })).toMatchObject({ outcome: 'cleared' })
      expect(await page(second)).toMatchObject({ ended: true })
      expect(await m.answer(B, `[A2A receipt] task ${second} 还是做完了`)).toMatchObject({ ok: true })
      expect(await page(second)).toMatchObject({ last: { summary: '还是做完了' } })
      expect(await m.ended(second)).toMatchObject({ endedBy: 'abandoned' })
    } finally {
      clock.mockRestore()
      await m.dispose()
    }
  }, 30_000)

  it('its own words that are too long for a receipt end where they were cut', async () => {
    const m = await mount()
    try {
      expect(await m.post('/__dsh_a2a/dispatch', { team: 'dsh/ffffffff', message: '核对九月的单子' })).toMatchObject({ ok: true })
      m.all.F.say('单'.repeat(201))
      await vi.waitFor(async () => { expect((await m.sent())[0]).toMatchObject({ ended: true, last: { summary: `${'单'.repeat(199)}… (auto)` } }) }, { timeout: 5_000 })
    } finally {
      await m.dispose()
    }
  }, 30_000)

  it.each(['far/eeeeeeee', 'desk-cli/aabbccddeeff0011'])('a late word from a session of another host, on work for %s that no ledger knows any more, is shown beside what counted: nothing tells whose it is', async address => {
    const at = new Date().toISOString(), booked = { taskId: 'direct-0a1b2c3d', session: '', sender: 'dsh/dddddddd', address, brief: '核对', at, returns: [{ at, from: address, disposition: 'acknowledged', summary: '在办了', settled: true }] }
    const m = await mount(home => { mkdirSync(join(home, 'a2a')); writeFileSync(join(home, 'a2a', 'sidebar-sends.json'), JSON.stringify({ sends: [booked] })) }, { teamScope: false, originClaimWindow: true })
    try {
      const said = await m.post('/a2a/direct', { team: booked.sender, message: `[A2A receipt] task ${booked.taskId} 对完了，差两单`, caller_session: 'far/eeeeeeee', wait: false })
      expect(said, JSON.stringify(said)).toMatchObject({ delivered: true })
      expect(await m.sent()).toMatchObject([{ taskId: booked.taskId, ended: false, last: { from: address, summary: '在办了', settled: true }, beside: [{ from: 'far/eeeeeeee', summary: '对完了，差两单', settled: false }] }])
    } finally {
      await m.dispose()
    }
  }, 30_000)

  it.each([['dsh/bbbbbbbb', {}], ['dsh/canvas/pair', { to: 'dsh/bbbbbbbb' }]] as const)('a late answer of a session here, on work for %s that no ledger knows any more, is on the page: the page knows who got it', async (address, got) => {
    const booked = { taskId: 'direct-0a1b2c3d', session: '', sender: 'dsh', address, ...got, brief: '核对', at: new Date().toISOString(), returns: [], owed: true }
    const m = await mount(home => { mkdirSync(join(home, 'a2a')); writeFileSync(join(home, 'a2a', 'sidebar-sends.json'), JSON.stringify({ sends: [booked] })) })
    try {
      const says = async (agent: RelayAgent, words: string): Promise<void> => { const said = await m.answer(agent, `[A2A receipt] task ${booked.taskId} ${words}`); expect(said, JSON.stringify(said)).toMatchObject({ ok: true }) }
      await says(m.all.B, '对完了，差两单')
      const answered = { ended: true, last: { from: 'dsh/bbbbbbbb', summary: '对完了，差两单', settled: true } }
      expect(await m.sent()).toMatchObject([answered])
      await says(m.all.C, '是我做的')
      expect(await m.sent()).toMatchObject([{ ...answered, beside: [{ from: 'dsh/cccccccc', summary: '是我做的', settled: false }] }])
      expect(Object.values(m.all).flatMap(agent => agent.heard)).toEqual([])
    } finally {
      await m.dispose()
    }
  }, 30_000)

  it.each([['who took it over, when it was handed on', 'D'], ['who got it, whoever answered for it', 'C']] as const)('once the ledger has forgotten such work, the page knows %s and had said a word', async (_case, has) => {
    let home = '', task = ''
    const before = await mount(at => { home = at }, { teamScope: false, originClaimWindow: true })
    try {
      task = String((await before.post('/__dsh_a2a/dispatch', { team: 'dsh/canvas/books', message: '核对九月的单子' })).task_id)
      const { sender } = (JSON.parse(readFileSync(join(home, 'a2a', 'sidebar-sends.json'), 'utf8')) as { sends: Array<{ sender: string }> }).sends[0]!
      if (has === 'D') {
        expect(await before.ctx.tools.get('a2a_route')!.execute({ team: 'dsh/dddddddd', message: '你来核对', handoff_task_id: task }, { agent: before.all.C, signal: new AbortController().signal } as never)).toMatchObject({ ok: true })
        expect(await before.answer(before.all.D, `[A2A receipt] task ${task} 在对了\n${JSON.stringify({ disposition: 'acknowledged' })}`)).toMatchObject({ ok: true })
      } else expect(await before.post('/a2a/direct', { team: sender, message: `[A2A receipt] task ${task} 替它答一句`, caller_session: 'far/eeeeeeee', wait: false })).toMatchObject({ delivered: true })
      expect(await before.sent()).toMatchObject([{ last: { from: has === 'D' ? 'dsh/dddddddd' : 'far/eeeeeeee', settled: true } }])
    } finally {
      await before.dispose()
    }
    const book = readFileSync(join(home, 'a2a', 'sidebar-sends.json'), 'utf8')
    const m = await mount(at => { mkdirSync(join(at, 'a2a')); writeFileSync(join(at, 'a2a', 'sidebar-sends.json'), book) })
    try {
      const other = has === 'D' ? 'C' : 'D'
      expect(await m.answer(m.all[other], `[A2A receipt] task ${task} 是我做的`)).toMatchObject({ ok: true })
      expect((await m.sent())[0]).toMatchObject({ last: { settled: true }, beside: [{ from: `dsh/${other.toLowerCase().repeat(8)}`, summary: '是我做的', settled: false }] })
      expect(await m.answer(m.all[has], `[A2A receipt] task ${task} 对完了，差两单`)).toMatchObject({ ok: true })
      expect(await m.sent()).toMatchObject([{ taskId: task, last: { from: `dsh/${has.toLowerCase().repeat(8)}`, summary: '对完了，差两单', settled: true } }])
    } finally {
      await m.dispose()
    }
  }, 30_000)

  it('the page is given the twenty latest, and one that is in no ledger any more is not awaited', async () => {
    const booked = Array.from({ length: 25 }, (_, n) => ({ taskId: `direct-${String(n)}`, session: '', sender: 'dsh', address: 'dsh/bbbbbbbb', brief: '核对', at: new Date().toISOString(), returns: [], ...(n === 24 ? { owed: true } : {}) }))
    const m = await mount(home => { mkdirSync(join(home, 'a2a')); writeFileSync(join(home, 'a2a', 'sidebar-sends.json'), JSON.stringify({ sends: booked })) })
    try {
      expect((await m.sent()).map(work => [work.taskId, work.ended])).toEqual(Array.from({ length: 20 }, (_, n) => [`direct-${String(24 - n)}`, n === 0]))
    } finally {
      await m.dispose()
    }
  }, 30_000)
})
