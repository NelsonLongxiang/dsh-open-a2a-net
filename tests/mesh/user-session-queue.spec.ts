// @vitest-environment node
/** The owner sees what waits for a session, and takes a word back before the session has it. Who asked for work that is taken back hears of it. */
import { spawn } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { bootNode, cliEnv, postJson, reservePorts, runContext, tmpHome, warned } from './harness.ts'
import { ASKS, asleep, HAS, host, words } from './owner-sessions.ts'
import { signCard } from '../../src/card.ts'

const route = (node: { ctx: { tools: { get(name: string): any } } }, agent: unknown, args: object): Promise<Record<string, any>> => node.ctx.tools.get('a2a_route').execute(args, runContext(agent as never))
/** Take back what waits for a session as soon as something does. */
async function takeWhatWaits(h: Awaited<ReturnType<typeof host>>, id = HAS): Promise<void> {
  await vi.waitFor(async () => { expect((await h.queue(id)).items).toHaveLength(1) }, { timeout: 8_000 })
  expect(await h.takeBack((await h.queue(id)).items[0].key, { id })).toMatchObject({ status: 200, withdrawn: true })
}

it('shows what waits for a session in the order the session will have it, and since when', async () => {
  const h = await host()
  h.has.put('next-turn', words('w1', 'first\n  this', 'user')); h.has.put('next-step', words('n1', '[SCHEDULE CHANGE]', 'schedule')); h.has.put('next-turn', words('w2', '字'.repeat(4001), 'user'))
  h.has.put('next-turn', { ...words('w3', 'look', 'user'), content: [{ type: 'text', text: 'look' }, { type: 'image' }] })
  // A turn took the first ones and did not get as far as a step: they are put back.
  h.has.splice('next-turn', 0, 1); h.has.splice('next-turn', 0, 0, words('w1', 'first\n  this', 'user'))
  expect(await h.queue()).toEqual({ status: 200, ok: true, id: HAS, items: [
    { key: 'n1', when: 'now', text: '[SCHEDULE CHANGE]', source: { kind: 'schedule' }, at: 1001 }, { key: 'w1', when: 'next', text: 'first\n  this', source: { kind: 'user' }, at: 1000 },
    { key: 'w2', when: 'next', text: `${'字'.repeat(4000)}…`, cut: true, source: { kind: 'user' }, at: 1002 }, { key: 'w3', when: 'next', text: 'look\n[image]', source: { kind: 'user' }, at: 1003 },
  ] })
  expect((await h.queue(ASKS)).items).toEqual([])
  expect(h.audit().at(-1)).toMatchObject({ action: 'queue', target: ASKS, entries: 0 })
  expect((await h.call('GET', 'user/sessions')).sessions.find((row: { id: string }) => row.id === HAS)).toMatchObject({ queued: 4, live: true })
})

it('is for whoever may see to a session\'s queue', async () => {
  const h = await host()
  h.has.put('next-turn', words('w1', 'first', 'user'))
  const sees = h.token('session.queue'), reads = h.token('session.list', 'session.read', 'session.prompt', 'session.stop')
  for (const refused of [await h.queue(HAS, reads), await h.takeBack('w1', {}, reads)]) expect(refused).toMatchObject({ status: 403, code: 'owner-delegate-scope' })
  expect(h.has.heard()).toEqual(['first'])
  expect((await h.queue(HAS, sees)).items).toHaveLength(1); expect(await h.takeBack('w1', {}, sees)).toMatchObject({ status: 200, withdrawn: true })
  expect(await h.call('GET', 'user/sessions', undefined, sees)).toMatchObject({ status: 403 })
})

it('takes back the one that is named, once, and says when it is too late', async () => {
  const h = await host()
  for (const id of ['w1', 'w2', 'w3']) h.has.put('next-turn', words(id, `say ${id}`, 'user'))
  const once = { request_id: 'press-1' }
  expect(await h.takeBack('w2', once)).toEqual({ status: 200, ok: true, id: HAS, key: 'w2', withdrawn: true })
  expect(h.has.heard()).toEqual(['say w1', 'say w3'])
  expect(await h.takeBack('w2', once)).toMatchObject({ status: 200, withdrawn: true, replayed: true })
  expect(await h.takeBack('w3', once)).toMatchObject({ status: 409, code: 'request-id-conflict' })
  expect(await h.takeBack('w2')).toMatchObject({ status: 409, code: 'taken' })
  expect(await h.takeBack('w9')).toMatchObject({ status: 409, code: 'taken' })
  expect(await h.takeBack('w3', { action: 'edit' })).toMatchObject({ status: 400, code: 'action' }); expect(await h.takeBack(undefined)).toMatchObject({ status: 400, code: 'key' }); expect(await h.takeBack('w3', { id: 'x' })).toMatchObject({ status: 400, code: 'id' })
  expect(await h.takeBack('w3', { id: 'session-ffffffffffffffff' })).toMatchObject({ status: 404, code: 'unknown-session' }); expect(await h.queue('session-ffffffffffffffff')).toMatchObject({ status: 404, code: 'unknown-session' })
  // The session takes it while the host is asked for it.
  h.controller.updateQueue.mockImplementationOnce(async () => { h.has.remove('w3'); throw Object.assign(new Error('gone'), { code: 'session/queue-item-not-found' }) })
  expect(await h.takeBack('w3')).toMatchObject({ status: 409, code: 'taken' })
  h.controller.updateQueue.mockImplementationOnce(async () => { throw new Error('the host is on its way out') })
  expect(await h.takeBack('w1')).toMatchObject({ status: 500, code: 'withdraw-failed', error: expect.stringContaining('on its way out') })
  expect(h.has.heard()).toEqual(['say w1'])
  // Every request leaves a line, one that was refused before anything was done too.
  const refused = (code: string): unknown[] => [undefined, undefined, code]
  expect(h.audit().filter(line => line.action === 'queue-withdraw').map(line => [line.key, line.phase, line.code])).toEqual([
    ['w2', 'accepted', undefined], ...['request-id-conflict', 'taken', 'taken', 'action', 'key', 'id', 'unknown-session'].map(refused),
    ['w3', 'accepted', undefined], ['w3', 'refused', 'taken'], ['w1', 'accepted', undefined], ['w1', 'failed', 'withdraw-failed']])
  expect(h.audit().filter(line => line.action === 'queue')).toEqual([expect.objectContaining({ target: 'session-ffffffffffffffff', outcome: 'refused', code: 'unknown-session' })])
  // And one whose body says nothing.
  for (const [body, status, code] of [['{', 400, 'bad-body'], [JSON.stringify({ id: HAS, key: 'x'.repeat(10_000) }), 413, 'body-too-large']] as const) {
    expect((await fetch(`${h.node.baseUrl}/__dsh_a2a/user/session/queue`, { method: 'POST', headers: { 'X-DSH-Owner-Delegate': h.token(), 'Content-Type': 'application/json' }, body })).status).toBe(status)
    await vi.waitFor(() => { expect(h.audit().at(-1)).toMatchObject({ action: 'queue-withdraw', outcome: 'refused', code }) })
  }
})

it('names what a superagent team says about a ticket, or about a request its router is to decide on, and does not take it back alone', async () => {
  const about = ['assignment] ticket t-1 «Export»', 'input] ticket t-1 «Export»\nand a button', '] ticket t-1: your last turn failed', 'report] ticket t-1 «Export» · ready', 'candidate] eval e-2 · strength 3'].map(text => `[superagent${text.startsWith(']') ? '' : ' '}${text}`)
  const named = ['t-1', 't-1', 't-1', 't-1', 'e-2'], alone = '[superagent health] 健康自检：ticket t-1 waits long', tickets = (items: Array<{ ticket?: string }>): unknown[] => items.map(({ ticket }) => ticket)
  // Of one that is loaded; what the owner typed is theirs, whatever it begins with.
  const h = await host()
  for (const [n, text] of [...about, alone].entries()) h.has.put('next-turn', words(`w${String(n)}`, text, 'a2a-relay'))
  h.has.put('next-turn', words('own', `${about[0]!}: what is this?`, 'user')); h.has.put('next-turn', words('quotes', `[A2A direct] (task a) …: ${about[0]!}`, 'a2a-relay'))
  const { items } = await h.queue()
  expect(tickets(items)).toEqual([...named, undefined, undefined, undefined])
  for (const { key, ticket } of items.slice(0, 5)) expect(await h.takeBack(key)).toMatchObject({ status: 409, code: 'ticket', error: expect.stringContaining(` ${String(ticket)},`), next: expect.any(String) })
  for (const { key } of items.slice(5)) expect(await h.takeBack(key)).toMatchObject({ status: 200, withdrawn: true })
  expect(h.has.heard()).toEqual(about)
  // Of one that sleeps, in its log or said to it since: also after a restart, when the team itself does not know any more.
  const asleepNow = await asleep({ kept: about.slice(2), stored: { 'next-turn': about.slice(0, 2).map((text, n) => words(`w${String(n)}`, text, 'a2a-relay')) } })
  await vi.waitFor(async () => { expect(tickets((await asleepNow.queue()).items)).toEqual(named) })
  for (const { key } of (await asleepNow.queue()).items) expect(await asleepNow.takeBack(key)).toMatchObject({ status: 409, code: 'ticket' })
  expect(asleepNow.kept()).toEqual(about.slice(2))
})

it('takes nothing back when the audit line cannot be written', async () => {
  const h = await host(), audit = join(h.home, 'a2a', 'owner-delegates-audit.jsonl')
  h.has.put('next-turn', words('w1', 'first', 'user')); await h.queue()
  rmSync(audit); mkdirSync(audit)
  expect(await h.takeBack('w1')).toMatchObject({ status: 503, code: 'audit' }); expect(h.has.heard()).toEqual(['first'])
})

it('tells who asked for work that is taken back that it was not taken up', async () => {
  const h = await host(), sent = await route(h.node, h.asks.agent, { team: 'dsh/bbbbbbbb', message: 'count the boxes', async: true }), [work] = (await h.queue()).items
  expect(work).toMatchObject({ when: 'next', source: { kind: 'a2a-relay' }, text: expect.stringContaining(`(task ${String(sent.task_id)})`) })
  expect(await h.takeBack(work.key)).toMatchObject({ status: 200, withdrawn: true })
  await vi.waitFor(() => { expect(h.asks.heard()).toEqual([expect.stringMatching(new RegExp(`\\[A2A receipt\\] task ${String(sent.task_id)} not taken up`))]) })
  const { tasks, archived } = await h.state()
  expect(tasks).toEqual([]); expect(archived).toEqual([expect.objectContaining({ taskId: sent.task_id, outcome: 'rejected', endedBy: 'receipt' })])
  // From a page: its answer is shown there.
  const { task_id } = await h.call('POST', 'dispatch', { team: 'dsh/bbbbbbbb', message: 'and the lids' })
  await takeWhatWaits(h)
  await vi.waitFor(async () => { expect((await h.state()).sent).toEqual([expect.objectContaining({ taskId: task_id, ended: true, last: expect.objectContaining({ outcome: 'rejected', summary: expect.stringContaining('not taken up') }) })]) })
})

it.each(['this', 'another'])('says so at once to a session of %s host that waits for the answer', async where => {
  const ports = await reservePorts(2), [here, there] = ports.map(port => `http://127.0.0.1:${String(port)}`), more = { peers: [there!], port: ports[0]!, teamScope: false }
  const far = where === 'this' ? undefined : await bootNode({ name: 'B', session: 'far-host', team: 'far', agentId: 'session-cccccccc55556666', silent: true, sessionNodes: true, port: ports[1]!, peers: [here!], teamScope: false })
  if (far !== undefined) { onTestFinished(() => far.dispose()); await postJson(far.baseUrl, '/__dsh_a2a/join', { id: 'session-cccccccc55556666' }) }
  const h = await host(more), ask = (message: string) => { const asked = route(far ?? h.node, far?.agents.agent ?? h.asks.agent, { team: 'dsh/bbbbbbbb', message }); return (ms = 2_000) => Promise.race([asked, new Promise(resolve => setTimeout(resolve, ms, 'nothing came'))]) }
  const boxes = ask('count the boxes'), lids = ask('and the lids')
  await vi.waitFor(async () => { expect((await h.queue()).items).toHaveLength(2) }, { timeout: 8_000 })
  await h.takeBack((await h.queue()).items.find((item: { text: string }) => item.text.includes('lids')).key)
  // By the call itself, as an answer: a failure would have the work offered to somebody else.
  const said = { ok: true, task_status: 'TASK_STATE_REJECTED', reply: expect.stringContaining('not taken up') }
  expect(await lids()).toMatchObject(said); expect(await boxes(100)).toBe('nothing came')
  await takeWhatWaits(h); expect(await boxes()).toMatchObject(said)
  expect(far?.steered ?? h.asks.heard()).toEqual([]); expect(await h.state()).toMatchObject({ tasks: [], archived: [] })
}, 30_000)

it.each(['dsh/bbbbbbbb', 'dsh/canvas/team'])('says so by a receipt to a session that has waited for the answer of %s as long as it could', async team => {
  const h = await host({ flushTimeoutMs: 300_000 }), turns = async (): Promise<void> => { for (let n = 0; n < 40; n++) await new Promise(resolve => setImmediate(resolve)) }
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); onTestFinished(() => { vi.useRealTimers() })
  const asked = route(h.node, h.asks.agent, { team, message: 'count the boxes' })
  await turns(); expect(h.has.heard()).toHaveLength(1); await vi.advanceTimersByTimeAsync(180_000)
  const { task_id, task_status } = await asked; vi.useRealTimers(); expect(task_status).toBe('TASK_STATE_DELIVERED')
  expect((await h.state()).tasks).toEqual([expect.objectContaining({ taskId: task_id, status: 'pending', receiptExpected: true })])
  await takeWhatWaits(h)
  await vi.waitFor(() => { expect(h.asks.heard()).toEqual([expect.stringContaining(`[A2A receipt] task ${String(task_id)} not taken up`)]) })
  expect(await h.state()).toMatchObject({ tasks: [], archived: [{ taskId: task_id, outcome: 'rejected', endedBy: 'receipt' }] })
}, 30_000)

it('says nothing of the kind when the session takes the work at the very moment it is to be taken back', async () => {
  const h = await host(), { task_id } = await route(h.node, h.asks.agent, { team: 'dsh/bbbbbbbb', message: 'count the boxes', async: true }), [work] = (await h.queue()).items
  h.controller.updateQueue.mockImplementationOnce(async () => { h.has.remove(work.key); throw Object.assign(new Error('gone'), { code: 'session/queue-item-not-found' }) })
  expect(await h.takeBack(work.key)).toMatchObject({ status: 409, code: 'taken' })
  await new Promise(resolve => setTimeout(resolve, 300))
  expect(h.asks.heard()).toEqual([]); expect(await h.state()).toMatchObject({ tasks: [{ taskId: task_id, status: 'pending' }], archived: [] })
})

it('says so to a program, whether it waits for the answer or not', async () => {
  const h = await host({ teamScope: false }), key = generateKeyPairSync('ed25519').privateKey, handle = 'asker/a1b2c3d4e5f60719', home = tmpHome()
  const card = signCard({ name: 'asker', session: 'cli-asker', team: handle, capabilities: { harness: 'script', route: true, async: true }, expiresAt: Date.now() + 172_800_000 }, key)
  expect(await (await postJson(h.node.baseUrl, '/__dsh_a2a/cli-deposit', { action: 'publish', card: JSON.stringify(card) })).json()).toMatchObject({ ok: true })
  writeFileSync(join(home, 'cli.json'), JSON.stringify({ name: 'asker', uuid: 'a1b2c3d4e5f60719', handle, home: h.node.baseUrl, privateKeyPem: key.export({ format: 'pem', type: 'pkcs8' }) }), { mode: 0o600 })
  const run = (...args: string[]): Promise<{ code: number | null; out: string; err: string }> => new Promise(resolve => {
    const child = spawn(process.execPath, ['cli/a2a.mjs', ...args], { env: cliEnv(home) }); let out = '', err = ''
    child.stdout.on('data', data => { out += String(data) }); child.stderr.on('data', data => { err += String(data) }); child.on('close', code => { resolve({ code, out, err }) })
  })
  const ask = ['route', 'dsh/bbbbbbbb', 'count the boxes', '--sync', '--task', 'job-1', '--context', 'ctx-1'], asked = run(...ask)
  await takeWhatWaits(h)
  expect(await asked).toEqual({ code: 0, out: expect.stringContaining('not taken up'), err: '' })
  // Whoever does not wait so long reads by the task's id later what became of it.
  expect(await run(...ask)).toMatchObject({ code: 1, err: expect.stringContaining('job-1 already ran and failed: not taken up') })
  await run('route', 'dsh/bbbbbbbb', 'and the lids', '--task', 'job-2', '--context', 'ctx-2'); await takeWhatWaits(h)
  await vi.waitFor(async () => { expect((await run('inbox')).out).toContain('[A2A receipt] task job-2 not taken up') }, { timeout: 8_000, interval: 300 })
  // One that wants no receipt gets none.
  const said = warned(h.node.ctx)
  expect((await postJson(h.node.baseUrl, '/a2a/direct', { team: 'dsh/bbbbbbbb', caller_session: 'dsh-host-12345678-x', message: 'for your files', task_id: 'job-3', wait: false })).status).toBe(200)
  await takeWhatWaits(h); expect(said).toEqual([])
}, 60_000)

it('tells the one that asked first about work that was handed on, when the one that has it now does not get it', async () => {
  const h = await host(), asker = await h.add('session-dddddddd77778888')
  const { task_id } = await route(h.node, asker.agent, { team: 'dsh/canvas/team', message: 'count the boxes', async: true })
  expect(await route(h.node, h.asks.agent, { team: 'dsh/bbbbbbbb', message: 'count them, please', async: true, handoff_task_id: task_id })).toMatchObject({ ok: true })
  // The words by which the first one had it say nothing about it any more.
  const said = warned(h.node.ctx)
  await takeWhatWaits(h, ASKS); await new Promise(resolve => setTimeout(resolve, 300)); expect(asker.heard()).toEqual([]); expect(said).toEqual([])
  await takeWhatWaits(h)
  await vi.waitFor(() => { expect(asker.heard()).toEqual([expect.stringContaining(`[A2A receipt] task ${String(task_id)} not taken up`)]) })
  expect(await h.state()).toMatchObject({ tasks: [], archived: [{ taskId: task_id, outcome: 'rejected', endedBy: 'receipt' }] })
})

it('knows what is kept for a session that sleeps, and takes it back without waking it', async () => {
  const notice = words('consent-notice-1', 'approved', 'a2a-relay'), h = await asleep({ kept: ['line one', 'line two', notice] }), { items } = await h.queue()
  expect(items).toEqual([{ key: expect.stringMatching(/^kept-/), when: 'next', text: 'line one' }, { key: expect.stringMatching(/^kept-/), when: 'next', text: 'line two' }, { key: 'consent-notice-1', when: 'next', text: 'approved', source: { kind: 'a2a-relay' } }])
  expect(await h.row()).toMatchObject({ live: false, queued: 3 })
  for (const { key } of [items[1], items[2]]) expect(await h.takeBack(key)).toMatchObject({ status: 200, withdrawn: true })
  expect(h.kept()).toEqual(['line one']); expect(h.controller.updateQueue).not.toHaveBeenCalled(); expect(h.controller.resolveAgent).not.toHaveBeenCalled()
  expect(await h.takeBack(items[1].key)).toMatchObject({ status: 409, code: 'taken' })
})

it('knows what the log of one that is not loaded still holds, and loads it to take that back', async () => {
  const stored = { 'next-turn': [words('w1', 'left over', 'user')], 'next-step': [words('n1', 'a note', 'schedule')] }, h = await asleep({ stored })
  await vi.waitFor(async () => { expect((await h.queue()).items).toEqual([{ key: 'n1', when: 'now', text: 'a note', source: { kind: 'schedule' } }, { key: 'w1', when: 'next', text: 'left over', source: { kind: 'user' } }]) })
  expect(await h.row()).toMatchObject({ live: false, queued: 2 })
  expect(await h.takeBack('w1')).toMatchObject({ status: 500, code: 'withdraw-failed', error: expect.stringContaining('could not be loaded') }); expect(h.controller.updateQueue).not.toHaveBeenCalled()
  h.has.put('next-step', stored['next-step'][0]!); h.has.put('next-turn', stored['next-turn'][0]!); h.controller.resolveAgent.mockReset().mockImplementation(async () => { h.load(); return { agent: h.has.agent } })
  expect(await h.takeBack('w1')).toMatchObject({ status: 200, withdrawn: true }); expect(h.has.heard()).toEqual(['a note'])
  expect(await h.row()).toMatchObject({ live: true, queued: 1 })
})

it('shows of one that is not loaded first what its log holds, then what was said to it since', async () => {
  const h = await asleep({ kept: ['said since'], stored: { 'next-turn': [words('w1', 'left over', 'user')], 'next-step': [words('n1', 'a note', 'schedule')] } })
  await vi.waitFor(async () => { expect((await h.queue()).items.map((item: { text: string }) => item.text)).toEqual(['a note', 'left over', 'said since']) })
})

it('shows nothing of what a session has had since, once the host has closed it', async () => {
  const stored = { 'next-turn': [words('w1', 'left over', 'user')], 'next-step': [words('n1', 'a note', 'schedule')] }, h = await asleep({ stored })
  await vi.waitFor(async () => { expect((await h.queue()).items).toHaveLength(2) })
  // It was loaded, had both, and is closed again.
  stored['next-turn'] = []; stored['next-step'] = []; h.load(); h.unload()
  expect((await h.queue()).items).toEqual([])
})
