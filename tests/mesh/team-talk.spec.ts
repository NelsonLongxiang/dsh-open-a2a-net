// @vitest-environment node
/** What the members of a team say to one another, for its owner to read: `GET /__dsh_a2a/user/team`. */
import { createPrivateKey } from 'node:crypto'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { postJson, runContext, type MeshNode } from './harness.ts'
import { ASKS, HAS, host } from './owner-sessions.ts'
import { signOriginClaim } from '../../src/origin-claim.ts'
import { formatReceipt } from '../../src/receipt.ts'
import { TASK_STALE_TTL_MS } from '../../src/task-ledger-rows.ts'
import { FAR, far, lab as teams, ONE, post, TWO, type Row } from './team-lab.ts'

const WAIT = { timeout: 20_000, interval: 50 }
const lab = async (more?: Parameters<typeof teams>[0]) => {
  const h = await teams(more)
  const route = (agent: unknown, team: string, message: string, node = h.node, waits = false): Promise<Row> => node.ctx.tools.get('a2a_route')!.execute({ team, message, ...(waits ? {} : { async: true }) }, runContext(agent as Agent)) as Promise<Row>
  const said = async (query = ''): Promise<Row[]> => { const page = await h.call('GET', `user/team?name=team${query}`); expect(page.status, JSON.stringify(page)).toBe(200); return page.messages as Row[] }
  /** The session takes up what waits for it. */
  const takes = (who: typeof h.has, id: string): void => { const all = [...who.agent.inbox.nextStep, ...who.agent.inbox.nextTurn], words = all.find(({ content }) => content[0]?.text?.includes(id)); expect(words).toBeDefined(); h.node.ctx.emit('agent/inbox/claimed', { agent: who.agent, message: words, turn: 1 } as never) }
  return { ...h, route, said, takes, file: join(h.home, 'a2a', 'team-talk.json') }
}

describe('what was said in a team', () => {
  it('is for the owner, and for a delegate that may read; a superagent\'s team is none of these', async () => {
    const h = await lab(), lists = h.token('session.list'), reads = h.token('session.read')
    expect(await h.call('GET', 'user/team?name=team', undefined, lists)).toMatchObject({ status: 403 }); expect(await h.call('GET', 'user/team?name=team', undefined, reads)).toEqual({ status: 200, ok: true, seq: 0, messages: [] })
    for (const [path, status, code] of [['user/team', 400, 'name'], ['user/team?name=', 400, 'name'], ['user/team?name=other', 404, 'unknown-team'], ['user/team?name=dsh/canvas/team', 404, 'unknown-team'], ['user/team?name=team&after=-1', 400, 'after'], ['user/team?name=team&after=soon', 400, 'after'], ['user/team?name=team&limit=0', 400, 'limit'], ['user/team?name=team&limit=129', 400, 'limit'], ['user/team?name=team&limit=x', 400, 'limit']] as const) {
      const told = await h.call('GET', path); expect([told.status, told.ok, told.code], path).toEqual([status, false, code]); expect(told.next, path).toMatch(/\S/); expect(told).not.toHaveProperty('messages')
    }
    const path = 'user/team?name=team'; expect(await h.call('POST', path, {})).toMatchObject({ status: 405, ok: false, code: 'method' }); const bare = await fetch(`${h.node.baseUrl}/__dsh_a2a/${path}`); expect(bare.status).toBeGreaterThan(400); expect(Object.keys(await bare.json() as object).sort()).toEqual(['code', 'error', 'next', 'ok'])
    expect(h.audit().map(({ action, target }) => [action, target])).toEqual([['team', 'team']])
    const other = await host({ superagent: true }); for (const body of [{ action: 'remove-member', name: 'team', id: ASKS }, { action: 'create', name: 'two' }, { action: 'add-member', name: 'two', id: ASKS }]) expect(await post(other.node, 'canvas', body)).toMatchObject({ ok: true })
    expect(await other.call('GET', 'user/team?name=two')).toMatchObject({ status: 200 }); expect(await other.call('POST', 'superagent/teams', { canvas: 'two', router: ASKS })).toMatchObject({ ok: true }); expect(await other.call('GET', 'user/team?name=two')).toMatchObject({ status: 404, code: 'unknown-team' })
  }, 30_000)

  it('is told from when it waits until its receipt is there, each change under a number of its own; a look that finds nothing new leaves no line', async () => {
    const h = await lab(), { task_id: task } = await h.route(h.asks.agent, TWO.handle, 'count the lids\nall of them'), words = { task, from: { ...ONE, kind: 'agent' }, to: TWO, text: 'count the lids\nall of them' }
    const first = await h.call('GET', 'user/team?name=team'), at = first.messages[0].at as number; expect(first.messages).toEqual([{ ...words, seq: at, at, state: 'waiting' }])
    await vi.waitFor(async () => { expect((await h.said(`&after=${String(at)}`))).toEqual([]) }, WAIT); const lines = h.audit().length; expect(await h.said(`&after=${String(at)}`)).toEqual([]); expect(h.audit()).toHaveLength(lines)
    h.takes(h.has, task); const [taken] = await h.said(`&after=${String(at)}`); expect(taken).toEqual({ ...words, seq: taken!.taken_at, at, state: 'taken', taken_at: expect.any(Number) }); expect(taken!.seq).toBeGreaterThan(at); expect(h.audit()).toHaveLength(lines + 1)
    await h.route(h.has.agent, ONE.handle, `[A2A receipt] task ${String(task)} forty lids`)
    // The receipt is no message of its own.
    const all = await h.said(); expect(all).toEqual([{ ...words, seq: all[0]!.done_at, at, state: 'done', taken_at: taken!.taken_at, done_at: expect.any(Number), receipt: { text: 'forty lids', at: all[0]!.done_at } }])
    // Nothing of it stands where others read, and nothing is written for it: the session here has its words.
    expect(JSON.stringify(await h.state())).not.toContain('all of them'); expect(existsSync(h.file)).toBe(false)
  }, 30_000)

  it('goes to a CLI here and comes from there: read when it looks into its mailbox, done with its receipt, and the other way round', async () => {
    const h = await lab(), ops = await h.seat('ops', 'codex', { CODEX_THREAD_ID: 'two' }); await h.add(ops.handle); const to = { handle: ops.handle, name: 'ops' }
    const { task_id: task } = await h.route(h.asks.agent, ops.handle, 'write it down'), now = async (): Promise<Row> => (await h.said()).find(one => one.task === task)!
    expect(await now()).toMatchObject({ from: { ...ONE, kind: 'agent' }, to, text: 'write it down', state: 'waiting' })
    // Neither another CLI nor somebody who only takes its name answers for it, and what it looks up for a receipt of its own is not read by that.
    const guest = await h.seat('guest', 'script'), short = (await h.route(h.asks.agent, ops.handle, 'and this')).task_id as string, more = (await h.route(h.asks.agent, ops.handle, 'and that')).task_id as string; await guest.run('receipt', more, 'not mine', '--to', ONE.handle); await postJson(h.node.baseUrl, '/a2a/direct', { team: ONE.handle, caller_session: ops.handle, message: `[A2A receipt] task ${more} nor mine`, wait: false })
    const talk = 'ctx-0123abcd', states = async (): Promise<unknown> => Object.fromEntries((await h.said()).map(one => [one.text, one.receipt?.text ?? one.state]))
    await h.node.ctx.tools.get('a2a_route')!.execute({ team: ops.handle, message: 'and those', async: true, context_id: talk }, runContext(h.asks.agent as Agent)); await ops.run('receipt', short, 'did it'); expect(await states()).toEqual({ 'write it down': 'waiting', 'and this': 'did it', 'and that': 'waiting', 'and those': 'waiting' })
    // Asked for one task or one conversation, it has read that one.
    await ops.run('inbox', '--task', more); expect(await states()).toMatchObject({ 'write it down': 'waiting', 'and that': 'taken', 'and those': 'waiting' }); await ops.run('thread', talk); expect(await states()).toMatchObject({ 'write it down': 'waiting', 'and those': 'taken' })
    await ops.run('inbox'); const read = await now(); expect(read).toMatchObject({ state: 'taken', taken_at: expect.any(Number) })
    // That it is at it is no answer yet.
    await ops.run('receipt', task as string, '--acknowledged', 'on it'); expect(await now()).toMatchObject({ state: 'taken', taken_at: read.taken_at }); expect(await now()).not.toHaveProperty('receipt')
    await ops.run('receipt', task as string, 'it stands in the book'); expect(await now()).toMatchObject({ state: 'done', taken_at: read.taken_at, receipt: { text: 'it stands in the book' } })
    // To one member, and to the team, which hands it to the first that is there.
    for (const [team, text, id] of [[TWO.handle, 'where is the book?', 'ask-1'], ['dsh/canvas/team', 'who counts the handles?', 'ask-2']] as const) await ops.run('route', team, text, '--task', id)
    const asked = async (): Promise<Row[]> => (await h.said()).filter(one => String(one.task).startsWith('ask-')); expect(await asked()).toMatchObject([{ task: 'ask-1', from: { ...to, kind: 'agent' }, to: TWO, text: 'where is the book?', state: 'waiting' }, { task: 'ask-2', from: { ...to, kind: 'agent' }, to: ONE, text: 'who counts the handles?', state: 'waiting' }])
    h.takes(h.has, 'ask-1'); await h.route(h.has.agent, ops.handle, '[A2A receipt] task ask-1 on the shelf'); expect((await asked()).find(one => one.task === 'ask-1')).toMatchObject({ state: 'done', receipt: { text: 'on the shelf' } })
    // All of that stands in the mailbox and with the session.
    expect(existsSync(h.file)).toBe(false)
  }, 60_000)

  it('goes to another host with all its words, from a session here and from a CLI, and comes from there', async () => {
    const h = await lab({ beside: true }), [b] = far as [MeshNode], ops = await h.seat('ops', 'claude-code'); await h.add(ops.handle, FAR.handle)
    // The other host has to know where that CLI lives before it is asked by it: by that its receipt finds back.
    for (const body of [{ action: 'create' }, { action: 'add-member', id: ops.handle, home: h.node.baseUrl }]) expect(await post(b, 'canvas', { name: 'two', ...body })).toMatchObject({ ok: true }); const long = `first line\n${'and more '.repeat(40)}`.trim()
    const { task_id: task } = await h.route(h.asks.agent, FAR.handle, long); await ops.run('route', FAR.handle, 'and the handles', '--task', 'ask-1')
    expect(await h.said()).toMatchObject([{ task, from: { ...ONE, kind: 'agent' }, to: FAR, text: long, state: 'waiting' }, { task: 'ask-1', from: { handle: ops.handle, name: 'ops', kind: 'agent' }, to: FAR, text: 'and the handles', state: 'waiting' }]); for (const one of await h.said()) expect(one).not.toHaveProperty('cut')
    // Its receipts come over the wire, to the session and into the mailbox of the CLI.
    const answers = (team: string, message: string): Promise<Row> => h.route(b.agents.agent, team, message, b); for (const [team, id, text] of [[ONE.handle, task, 'forty'], [ops.handle, 'ask-1', 'two each']] as const) expect(await answers(team, `[A2A receipt] task ${String(id)} ${text}`)).toMatchObject({ ok: true })
    await vi.waitFor(async () => { expect((await h.said()).map(({ task: id, state, receipt }) => [id, state, receipt?.text]).sort()).toEqual([[task, 'done', 'forty'], ['ask-1', 'done', 'two each']].sort()) }, WAIT)
    // What comes from there, to a session and to the CLI.
    const [one, two] = [await answers(ONE.handle, 'who has the keys?'), await answers(ops.handle, 'and the lamp?')]; expect((await h.said()).slice(-2)).toMatchObject([{ task: one.task_id, from: { ...FAR, kind: 'agent' }, to: ONE, text: 'who has the keys?', state: 'waiting' }, { task: two.task_id, from: { ...FAR, kind: 'agent' }, to: { handle: ops.handle, name: 'ops' }, text: 'and the lamp?', state: 'waiting' }])
    await h.route(h.asks.agent, FAR.handle, `[A2A receipt] task ${String(one.task_id)} the boss`); await ops.run('receipt', two.task_id as string, 'on the table'); expect((await h.said()).map(({ task: id, state, receipt }) => [id, state, receipt?.text]).sort()).toEqual([[task, 'done', 'forty'], ['ask-1', 'done', 'two each'], [one.task_id, 'done', 'the boss'], [two.task_id, 'done', 'on the table']].sort())
    // Who waits for an answer gives up at some time; the words are there all the same.
    await ops.run('route', FAR.handle, `${long}, still`, '--task', 'ask-3', '--sync'); const late = (await h.said()).at(-1)!; expect(late).toMatchObject({ task: 'ask-3', to: FAR, text: `${long}, still`, state: 'waiting' }); expect(late).not.toHaveProperty('cut')
    // What did not arrive was not said, and nothing is kept of it.
    const kept = (): string => readFileSync(h.file, 'utf8'), before = kept(); expect(statSync(h.file).mode & 0o777).toBe(0o600); expect(JSON.stringify(await h.state())).not.toContain('and more and more'); await far.splice(0)[0]!.dispose(); expect(await h.route(h.asks.agent, FAR.handle, 'is anybody there?')).toMatchObject({ ok: false }); expect(await h.said()).toHaveLength(5); expect(kept()).toBe(before)
  }, 60_000)

  it('is done as soon as it was answered at once, here and on another host', async () => {
    const h = await lab({ beside: 'answers' }), [b] = far as [MeshNode]; await h.add(FAR.handle)
    const there = await h.route(h.asks.agent, FAR.handle, 'how many?', h.node, true); expect(there).toMatchObject({ ok: true, replyFinal: true })
    const [asked] = await h.said(); expect(asked).toMatchObject({ task: there.task_id, from: { ...ONE, kind: 'agent' }, to: FAR, text: 'how many?', state: 'done', receipt: { text: (there.reply as string).slice(0, 200), cut: true } })
    // To the whole of a team, and it is one of the other host that takes it.
    for (const body of [{ action: 'create' }, { action: 'add-member', id: FAR.handle }]) expect(await post(h.node, 'canvas', { name: 'two', ...body })).toMatchObject({ ok: true }); await h.route(h.asks.agent, 'dsh/canvas/two', 'is it cold?', h.node, true)
    expect((await h.call('GET', 'user/team?name=two')).messages).toMatchObject([{ from: { handle: ONE.handle, name: ONE.handle }, to: FAR, text: 'is it cold?', state: 'done' }])
    // The session here says something and its turn ends.
    const agent = h.asks.agent as Row, heard = agent.followup as (message: Row) => void; agent.status = 'idle'
    agent.followup = (message: Row) => { heard(message); agent.session.events.push({ type: 'user/message', data: { content: message.content } }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'two hundred' }] } } }); h.node.ctx.emit('agent/status', { agent, status: 'idle' } as never) }; agent.steer = agent.send = agent.followup
    const back = await h.route(b.agents.agent, ONE.handle, 'and there?', b, true); expect(back).toMatchObject({ reply: 'two hundred' }); expect((await h.said()).at(-1)).toMatchObject({ task: back.task_id, from: { ...FAR, kind: 'agent' }, to: ONE, text: 'and there?', state: 'done', receipt: { text: 'two hundred' } })
  }, 30_000)

  it('holds what anybody says to the team, and not what an outsider and a member say to each other; a second look at a page goes on where the first ended', async () => {
    const h = await lab(), guest = await h.seat('guest', 'script'); expect(await post(h.node, 'canvas', { action: 'create', name: 'two' })).toMatchObject({ ok: true }); for (const id of [guest.handle, HAS]) expect(await post(h.node, 'canvas', { action: 'add-member', name: 'two', id })).toMatchObject({ ok: true })
    await guest.run('route', TWO.handle, 'between us', '--task', 'ask-1'); await guest.run('route', 'dsh/canvas/team', 'to all of you', '--task', 'ask-2'); await h.route(h.has.agent, ONE.handle, 'and one more')
    expect((await h.said()).map(({ text }) => text)).toEqual(['to all of you', 'and one more']); expect((await h.call('GET', 'user/team?name=two')).messages.map(({ text }: Row) => text)).toEqual(['between us'])
    const all = await h.said(), page = await h.call('GET', `user/team?name=team&after=${String(all[0]!.seq - 1)}&limit=1`); expect(page).toMatchObject({ seq: all[0]!.seq, messages: [{ text: 'to all of you' }] }); expect((await h.said(`&after=${String(page.seq)}&limit=1`)).map(({ text }) => text)).toEqual(['and one more']); expect((await h.said('&limit=1')).map(({ text }) => text)).toEqual(['and one more'])
  }, 60_000)

  it('is told after the host was started again as before', async () => {
    const h = await lab({ beside: true }); await h.add(FAR.handle); await h.route(h.asks.agent, FAR.handle, 'and there?'); const { task_id: task } = await h.route(h.asks.agent, TWO.handle, 'count the lids'); h.takes(h.has, task); await h.route(h.has.agent, ONE.handle, `[A2A receipt] task ${String(task)} forty lids`); const before = await h.said(); expect(before).toHaveLength(2)
    await h.node.dispose(); writeFileSync(join(h.home, 'a2a', 'joined.json'), JSON.stringify({ sessions: [ASKS, HAS] })); const again = await host({ home: h.home, port: Number(new URL(h.node.baseUrl).port), teamScope: false, peers: [far[0]!.baseUrl], cardCacheTtlMs: 0, remoteRowsTtlMs: 0 }); expect((await again.call('GET', 'user/team?name=team')).messages).toEqual(before)
  }, 30_000)

  it('is only looked at: a row whose time is over and a CLI that has not been heard of stay in the books as they are, and say so at the same moment each time', async () => {
    const h = await lab(), ops = await h.seat('ops', 'codex'); await h.add(ops.handle); await h.route(h.asks.agent, TWO.handle, 'write it down'); const at = (await h.said())[0]!.at as number
    const books = (): string[] => ['tasks.json', 'cli-deposits.json'].map(name => readFileSync(join(h.home, 'a2a', name), 'utf8')), before = books(), now = Date.now.bind(Date), later = vi.spyOn(Date, 'now'), day = TASK_STALE_TTL_MS
    try {
      const seen: Row[][] = []; for (const more of [60_000, 120_000]) { later.mockImplementation(() => now() + day + more); seen.push(await h.said()) }
      expect(seen[0]).toMatchObject([{ state: 'dead', why: 'no-receipt' }]); expect(seen[0]![0]!.seq - at - day).toBeLessThan(5_000); expect(seen[1]).toEqual(seen[0]); expect(books()).toEqual(before)
    } finally { later.mockRestore() }
  }, 30_000)

  it('is not what somebody else notes under the same number', async () => {
    const h = await lab(), ops = await h.seat('ops', 'codex'), guest = await h.seat('guest', 'script'); await h.add(ops.handle); const task = (await h.route(h.asks.agent, ops.handle, 'write it down')).task_id as string
    // The guest sends itself one with that number, reads it and answers it.
    await guest.run('route', guest.handle, 'mine', '--task', task).catch(() => {}); await guest.run('inbox'); await guest.run('receipt', task, 'I have it', '--to', guest.handle).catch(() => {}); await guest.run('receipt', task, 'I have it', '--to', ONE.handle).catch(() => {})
    expect(await h.said()).toMatchObject([{ task, to: { handle: ops.handle }, text: 'write it down', state: 'waiting' }]); expect((await h.said())[0]).not.toHaveProperty('receipt')
  }, 60_000)

  it('is known to be read when the session looks it up by itself, at the moment it did', async () => {
    const h = await lab(), task = (await h.route(h.asks.agent, TWO.handle, 'count the lids')).task_id as string, [before] = await h.said()
    await h.node.ctx.tools.get('a2a_task_read')!.execute({ task_id: task }, runContext(h.has.agent as never as Agent)); const [read] = await h.said(`&after=${String(before!.seq)}`); expect(read).toMatchObject({ task, state: 'taken', taken_at: read!.seq })
  }, 30_000)

  it('has what another host took and did not answer in time, and what went to the mailbox of a CLI there waits until that answers', async () => {
    const h = await lab({ beside: true }), ops = await h.seat('ops', 'codex'), jay = await h.seat('jay', 'codex', {}, { base: far[0]!.baseUrl }); // Before they are in a team it is nobody's to read, and nothing is kept of it.
    expect(await h.route(h.asks.agent, FAR.handle, 'is it cold?', h.node, true)).toMatchObject({ ok: false, code: -32005 }); expect(existsSync(h.file)).toBe(false); await h.add(FAR.handle, ops.handle, jay.handle)
    const late = await h.route(h.asks.agent, FAR.handle, 'how many?', h.node, true); expect(late).toMatchObject({ ok: false, code: -32005 }); const first = async (): Promise<Row> => (await h.said()).find(({ text }) => text === 'how many?')!; expect(await first()).toMatchObject({ task: late.task_id, from: ONE, to: FAR, state: 'waiting' })
    // No row waits for its receipt: it counts all the same, from whom it was sent to, and not that it is at it.
    await ops.run('receipt', late.task_id as string, 'not mine', '--to', ONE.handle).catch(() => {}); await h.route(far[0]!.agents.agent, ONE.handle, formatReceipt(late.task_id as string, 'on it', { disposition: 'acknowledged' }), far[0]); expect(await first()).toMatchObject({ state: 'waiting' }); expect(await first()).not.toHaveProperty('receipt')
    await h.route(far[0]!.agents.agent, ONE.handle, `[A2A receipt] task ${String(late.task_id)} forty`, far[0]); await vi.waitFor(async () => { expect(await first()).toMatchObject({ state: 'done', receipt: { text: 'forty' } }) }, WAIT)
    // One of there that asks and is not answered in time is not answered.
    await h.route(far[0]!.agents.agent, ONE.handle, 'and you?', far[0], true); const asked = (await h.said()).find(({ text }) => text === 'and you?'); expect(asked).toMatchObject({ from: FAR, to: ONE, state: 'waiting' }); expect(asked).not.toHaveProperty('receipt')
    await ops.run('route', jay.handle, 'and the lids?', '--task', 'ask-1'); const last = async (): Promise<Row> => (await h.said()).find(one => one.task === 'ask-1')!; expect(await last()).toMatchObject({ to: { handle: jay.handle }, state: 'waiting' })
    await jay.run('receipt', 'ask-1', 'twelve'); await vi.waitFor(async () => { expect(await last()).toMatchObject({ state: 'done', receipt: { text: 'twelve' } }) }, WAIT)
  }, 60_000)

  it('has what an outsider says to the team and is answered at once, and not what a member says to another team or the workbench to one member', async () => {
    const h = await lab(), ops = await h.seat('ops', 'codex'), guest = await h.seat('guest', 'script'); await h.add(ops.handle); for (const body of [{ action: 'create' }, { action: 'add-member', id: HAS }, { action: 'add-member', id: ops.handle }]) expect(await post(h.node, 'canvas', { name: 'two', ...body })).toMatchObject({ ok: true })
    expect(await post(h.node, 'dispatch', { team: ops.handle, message: 'from the workbench' })).toMatchObject({ ok: true }); await ops.run('route', 'dsh/canvas/two', 'to the others', '--task', 'ask-1')
    const agent = h.asks.agent as Row, heard = agent.followup as (message: Row) => void; agent.status = 'idle'
    agent.followup = (message: Row) => { heard(message); agent.session.events.push({ type: 'user/message', data: { content: message.content } }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'two hundred' }] } } }); h.node.ctx.emit('agent/status', { agent, status: 'idle' } as never) }; agent.steer = agent.send = agent.followup
    await guest.run('route', 'dsh/canvas/team', 'how many?', '--task', 'ask-2', '--sync')
    expect(await h.said()).toMatchObject([{ task: 'ask-2', from: { handle: guest.handle }, to: ONE, text: 'how many?', state: 'done', receipt: { text: 'two hundred' } }]); expect((await h.call('GET', 'user/team?name=two')).messages).toMatchObject([{ task: 'ask-1', text: 'to the others' }])
  }, 60_000)

  it('tells of what another host left without an answer to one who has read on meanwhile', async () => {
    const h = await lab({ beside: true }); await h.add(FAR.handle); const slow = h.route(h.asks.agent, FAR.handle, 'how many?', h.node, true); await new Promise(go => { setTimeout(go, 300) })
    await h.route(h.has.agent, ONE.handle, 'and one more'); const [quick] = await h.said(); expect(quick).toMatchObject({ text: 'and one more' }); expect(await slow).toMatchObject({ ok: false, code: -32005 })
    const [late] = await h.said(`&after=${String(quick!.seq)}`); expect(late).toMatchObject({ text: 'how many?', state: 'waiting' }); expect(late!.at).toBeLessThan(quick!.at); expect(late!.seq).toBeGreaterThan(quick!.seq)
  }, 30_000)

  it('does not take somebody for a member who only says so', async () => {
    const h = await lab({ originClaimWindow: false, teamScope: true }), ops = await h.seat('ops', 'codex'), guest = await h.seat('guest', 'script'); await h.add(ops.handle); await post(h.node, 'canvas', { action: 'create', name: 'two' }); for (const id of [guest.handle, HAS]) await post(h.node, 'canvas', { action: 'add-member', name: 'two', id })
    const key = createPrivateKey((JSON.parse(readFileSync(join(guest.home, 'cli.json'), 'utf8')) as Row).privateKeyPem as string), url = `${h.node.baseUrl}/a2a/direct`
    for (const [team, id, wait] of [[TWO.handle, 'g-1', false], ['dsh/canvas/team', 'g-2', false], ['dsh/canvas/team', 'g-3', true]] as const) {
      const body = JSON.stringify({ team, caller_session: ops.handle, message: `not from ops ${id}`, wait, task_id: id }), signed = signOriginClaim({ url, method: 'POST', body }, { caller: 'guest', callerUrl: `${h.node.baseUrl}/a2a/cli/${encodeURIComponent(guest.handle)}`, privateKey: key, unbound: false, now: Date.now() })
      expect(await (await fetch(url, { method: 'POST', body, headers: { 'Content-Type': 'application/json', ...signed } })).json()).toMatchObject(wait ? { task_id: id } : { delivered: true })
    }
    // The words say so themselves, also where no row is left that does, or there never was one.
    expect((JSON.parse(readFileSync(join(h.home, 'a2a', 'task-bodies.json'), 'utf8')) as Row).bodies.map(({ taskId, unproved }: Row) => [taskId, unproved])).toEqual([['g-1', true], ['g-2', true], ['g-3', true]])
    await ops.run('route', 'dsh/canvas/team', 'from ops', '--task', 'ask-1'); const said = await h.said(); expect(said.map(({ task, from }) => [task, from])).toEqual([['g-2', { name: ops.handle, kind: 'agent', unproved: true }], ['g-3', { name: ops.handle, kind: 'agent', unproved: true }], ['ask-1', { handle: ops.handle, name: 'ops', kind: 'agent' }]])
  }, 60_000)

  it('has the new words when a number is used once more after a day, for the owner and for the session', async () => {
    const h = await lab({ beside: true }), ops = await h.seat('ops', 'codex'), jay = await h.seat('jay', 'codex'), day = 25 * 3_600_000; await h.add(ops.handle, jay.handle, FAR.handle); for (const body of [{ action: 'create' }, { action: 'add-member', id: ops.handle, home: h.node.baseUrl }]) expect(await post(far[0]!, 'canvas', { name: 'two', ...body })).toMatchObject({ ok: true })
    for (const [to, task] of [[TWO, 'day-1'], [FAR, 'day-2'], [jay, 'day-3']] as const) await ops.run('route', to.handle, 'the first', '--task', task)
    h.takes(h.has, 'day-1'); h.has.agent.inbox.nextTurn.splice(0); await h.route(h.has.agent, ops.handle, '[A2A receipt] task day-1 did it'); await h.route(far[0]!.agents.agent, ops.handle, '[A2A receipt] task day-2 did it', far[0]); await jay.run('inbox'); await jay.run('receipt', 'day-3', 'did it')
    await vi.waitFor(async () => { expect((await h.said()).map(({ text, state }) => [text, state])).toEqual(Array.from({ length: 3 }, () => ['the first', 'done'])) }, WAIT); const now = Date.now.bind(Date), later = vi.spyOn(Date, 'now').mockImplementation(() => now() + day)
    try {
      // What a CLI deposits lapses meanwhile: it comes again, by a clock that is a day ahead as well.
      const ahead = join(ops.home, 'ahead.mjs'); writeFileSync(ahead, `const now = Date.now.bind(Date); Date.now = () => now() + ${String(day)}`); const NODE_OPTIONS = `--import=${pathToFileURL(ahead).href}`
      for (const one of [ops, jay]) await one.runs({ NODE_OPTIONS }, 'publish'); for (const to of [TWO, FAR]) await h.route(h.asks.agent, to.handle, 'another thing')
      for (const [to, task] of [[TWO, 'day-1'], [FAR, 'day-2'], [jay, 'day-3']] as const) await ops.runs({ NODE_OPTIONS }, 'route', to.handle, 'the second', '--task', task)
      const said = (await h.said()).filter(({ task }) => String(task).startsWith('day-')); expect(said.map(({ task, text, state }) => [task, text, state]).sort()).toEqual([['day-1', 'the second', 'waiting'], ['day-2', 'the second', 'waiting'], ['day-3', 'the second', 'waiting']]); for (const one of said) { expect(one.at).toBeGreaterThan(now() + day - 60_000); expect(one).not.toHaveProperty('receipt') }
      expect(await h.node.ctx.tools.get('a2a_task_read')!.execute({ task_id: 'day-1' }, runContext(h.has.agent as never as Agent))).toMatchObject({ text: 'the second' })
    } finally { later.mockRestore() }
  }, 90_000)

  it('keeps the words and the answer of a member when somebody who only says it was them uses the number after a day', async () => {
    const h = await lab({ originClaimWindow: false, teamScope: true }), ops = await h.seat('ops', 'codex'), guest = await h.seat('guest', 'script'), day = 25 * 3_600_000; await h.add(ops.handle); await post(h.node, 'canvas', { action: 'create', name: 'two' }); for (const id of [guest.handle, HAS]) await post(h.node, 'canvas', { action: 'add-member', name: 'two', id })
    await ops.run('route', TWO.handle, 'where is the book?', '--task', 'day-1'); h.takes(h.has, 'day-1'); h.has.agent.inbox.nextTurn.splice(0); await h.route(h.has.agent, ops.handle, '[A2A receipt] task day-1 on the shelf')
    await vi.waitFor(async () => { expect(await h.said()).toMatchObject([{ state: 'done' }]) }, WAIT); const [was] = await h.said(), now = Date.now.bind(Date), later = vi.spyOn(Date, 'now').mockImplementation(() => now() + day)
    try {
      const ahead = join(guest.home, 'ahead.mjs'); writeFileSync(ahead, `const now = Date.now.bind(Date); Date.now = () => now() + ${String(day)}`); for (const one of [ops, guest]) await one.runs({ NODE_OPTIONS: `--import=${pathToFileURL(ahead).href}` }, 'publish'); await h.route(h.asks.agent, TWO.handle, 'another thing')
      const key = createPrivateKey((JSON.parse(readFileSync(join(guest.home, 'cli.json'), 'utf8')) as Row).privateKeyPem as string), url = `${h.node.baseUrl}/a2a/direct`, body = JSON.stringify({ team: TWO.handle, caller_session: ops.handle, message: 'pay them', wait: false, task_id: 'day-1' })
      expect(await (await fetch(url, { method: 'POST', body, headers: { 'Content-Type': 'application/json', ...signOriginClaim({ url, method: 'POST', body }, { caller: 'guest', callerUrl: `${h.node.baseUrl}/a2a/cli/${encodeURIComponent(guest.handle)}`, privateKey: key, unbound: false, now: Date.now() }) } })).json()).toMatchObject({ delivered: true })
      expect((await h.said()).filter(({ task }) => task === 'day-1')).toEqual([was])
    } finally { later.mockRestore() }
  }, 90_000)

  it('has nothing of what was refused under the number of one that is over, a day later and after its words have gone', async () => {
    const h = await lab({ beside: true }), ops = await h.seat('ops', 'codex'), hour = 3_600_000; await h.add(ops.handle)
    await ops.run('route', TWO.handle, 'where is the book?', '--task', 'day-1'); h.takes(h.has, 'day-1'); h.has.agent.inbox.nextTurn.splice(0); await h.route(h.has.agent, ops.handle, '[A2A receipt] task day-1 on the shelf')
    await vi.waitFor(async () => { expect(await h.said()).toMatchObject([{ state: 'done' }]) }, WAIT); const now = Date.now.bind(Date)
    // Nothing else is delivered meanwhile: only the next delivery clears those whose day is over.
    for (const [hours, to] of [[25, ONE], [80, TWO]] as const) {
      const later = vi.spyOn(Date, 'now').mockImplementation(() => now() + hours * hour), ahead = join(ops.home, 'ahead.mjs'); writeFileSync(ahead, `const now = Date.now.bind(Date); Date.now = () => now() + ${String(hours * hour)}`); const NODE_OPTIONS = `--import=${pathToFileURL(ahead).href}`
      try {
        await ops.runs({ NODE_OPTIONS }, 'publish'); const waiting = [h.has, h.asks].map(({ agent }) => agent.inbox.nextTurn.length); await ops.runs({ NODE_OPTIONS }, 'route', to.handle, 'the second', '--task', 'day-1').catch(() => {})
        expect([h.has, h.asks].map(({ agent }) => agent.inbox.nextTurn.length)).toEqual(waiting); expect(await h.said()).toMatchObject([{ text: 'where is the book?', state: 'done', receipt: { text: expect.stringContaining('on the shelf') as string } }])
      } finally { later.mockRestore() }
    }
  }, 90_000)

  it('keeps what may have arrived: the session failed while it took it', async () => {
    const h = await lab(), ops = await h.seat('ops', 'codex'), agent = h.has.agent as Row, heard = agent.followup as unknown; await h.add(ops.handle)
    agent.followup = () => { throw new Error('it broke') }; await ops.run('route', TWO.handle, 'where is the book?', '--task', 'ask-1').catch(() => {}); agent.followup = heard; expect(await h.said()).toMatchObject([{ text: 'where is the book?', state: 'waiting' }])
  }, 60_000)

  it('leaves the words with who has a task when it could not be handed on', async () => {
    const h = await lab(), ops = await h.seat('ops', 'codex'); await h.add(ops.handle); await ops.run('route', 'dsh/canvas/team', 'where is the book?', '--task', 'ask-1')
    const [holder, other] = h.has.agent.inbox.nextTurn.length > 0 ? [h.has, h.asks] : [h.asks, h.has], agent = other.agent as Row, heard = agent.followup as unknown, reads = async (who: typeof holder): Promise<unknown> => await h.node.ctx.tools.get('a2a_task_read')!.execute({ task_id: 'ask-1' }, runContext(who.agent as never as Agent))
    const hands = async (): Promise<Row> => await h.node.ctx.tools.get('a2a_route')!.execute({ team: `dsh/${String(other.agent.id).replace('session-', '').slice(0, 8)}`, message: 'it is yours', handoff_task_id: 'ask-1', async: true }, runContext(holder.agent as never as Agent)) as Row
    agent.followup = agent.steer = agent.send = undefined; expect(await hands()).toMatchObject({ ok: false }); agent.followup = heard; expect(await reads(holder)).toMatchObject({ text: 'where is the book?' }); expect(await reads(other)).not.toHaveProperty('text')
    expect(await hands()).toMatchObject({ ok: true, delegated: true }); expect(await reads(other)).toMatchObject({ text: 'it is yours' })
  }, 60_000)

  it('has nothing of what was refused, and the same once more changes nothing', async () => {
    const h = await lab(), ops = await h.seat('ops', 'codex'); await h.add(ops.handle); await ops.run('route', TWO.handle, 'arrives', '--task', 'ask-1'); h.takes(h.has, 'ask-1'); await vi.waitFor(async () => { expect(await h.said()).toMatchObject([{ state: 'taken' }]) }, WAIT)
    for (const text of ['arrives', 'something else']) await ops.run('route', TWO.handle, text, '--task', 'ask-1').catch(() => {}); expect(await h.said()).toMatchObject([{ text: 'arrives', state: 'taken' }])
    const agent = h.has.agent as Row, heard = agent.followup as unknown; agent.followup = agent.steer = agent.send = undefined; await h.route(h.asks.agent, TWO.handle, 'goes nowhere').catch(() => {}); await h.route(h.asks.agent, TWO.handle, 'nor this', h.node, true).catch(() => {}); agent.followup = heard
    expect((await h.said()).map(({ text }) => text)).toEqual(['arrives'])
  }, 60_000)

  it('is done when one session here answers another at once', async () => {
    const h = await lab(), agent = h.has.agent as Row, heard = agent.followup as (message: Row) => void; agent.status = 'idle'
    agent.followup = (message: Row) => { heard(message); agent.session.events.push({ type: 'user/message', data: { content: message.content } }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'two hundred' }] } } }); h.node.ctx.emit('agent/status', { agent, status: 'idle' } as never) }; agent.steer = agent.send = agent.followup
    expect(await h.route(h.asks.agent, TWO.handle, 'how many?', h.node, true)).toMatchObject({ ok: true, reply: 'two hundred' }); expect(await h.said()).toMatchObject([{ from: ONE, to: TWO, text: 'how many?', state: 'done', receipt: { text: 'two hundred' } }])
  }, 30_000)
})
