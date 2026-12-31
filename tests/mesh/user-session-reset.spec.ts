// @vitest-environment node
/** The owner empties a session in place: what comes for it meanwhile waits, and what hung on it is put back before anybody gets a word in. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { Service, symbols, type Context } from '@deepseek-ai/cordis'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { postJson, runContext, tmpHome, warned } from './harness.ts'
import { NodeStore } from '../../src/node-store.ts'
import { ASKS, HAS, host, known, words, type Words } from './owner-sessions.ts'

// How long the host may take to let go of a session: a minute; here less.
vi.mock('../../src/superagent/host/member-idle-unload.ts', async importOriginal => ({ ...await importOriginal<typeof import('../../src/superagent/host/member-idle-unload.ts')>(), IDLE_UNLOAD_RELEASE_TIMEOUT_MS: 200 }))

const MODEL = { provider: 'p', model: 'large' }, OWN = { provider: 'p', model: 'the default' }
type Activity = Array<{ kind: string; items: Array<{ id: string; label: string }> }>

/** Waits until that holds: other runs may go on beside this one. */
const until = async <T>(look: () => T | Promise<T>): Promise<T> => await vi.waitFor(look, 5_000)

/** A host with the plugin that resets a session, as far as that is seen from here: what hung on the log and what waited is gone afterwards, and the session is not loaded. */
async function resettable(more: Parameters<typeof host>[0] = {}) {
  const h = await host(more), { has, node } = h, went: Activity = [{ kind: 'schedule', items: [{ id: 's1', label: 'every morning' }] }]
  let model = MODEL, permission = 'read-only', plans = true
  Object.assign(has.agent, { status: 'idle', model: { current: () => model, select: (choice: typeof MODEL) => { model = choice } } })
  const on = node.ctx.on.bind(node.ctx) as (name: string, listener: (of: { sessionId: string }, next: () => Promise<Activity>) => Promise<Activity>) => void
  on('workspace/session-activity', async ({ sessionId }, next) => [...sessionId === HAS ? went : [], ...await next()])
  const goesOn = async (): Promise<Activity> => await (node.ctx.waterfall.bind(node.ctx) as unknown as (name: string, of: object, last: () => Promise<Activity>) => Promise<Activity>)('workspace/session-activity', { sessionId: HAS }, async () => [])
  const plugin = {
    version: '0.13.8', sessionResetDryRun: async () => ({ canReset: true, totalTurns: 7, messages: 34, k: 12 }), sessionResetRecoveryStatus: async (): Promise<{ operations: Array<{ operationId: string }>; issues: unknown[] }> => ({ operations: [], issues: [] }), sessionResetResume: async () => {},
    sessionResetExecute: vi.fn(async (_: { sessionId: string; confirmShortId: string }) => {
      if ((await goesOn()).length > 0) throw new Error('something goes on in the session')
      has.agent.inbox.nextStep.splice(0); has.agent.inbox.nextTurn.splice(0); has.agent.session.events.splice(0); model = OWN; permission = 'the default'; plans = false; h.unload()
      return { forkId: 'session-backup' }
    }),
  }
  const llm = { resolveCallConfig: vi.fn(async () => {}) }
  const presets = { names: ['read-only', 'workspace-write'], set: vi.fn((session: object, name: string) => { expect(session).toBe(has.agent.session); permission = name }), current: () => permission }
  const commands = { execute: vi.fn(async (..._: unknown[]): Promise<{ result: { kind: string; text?: string } } | undefined> => { plans = true; return { result: { kind: 'success' } } }) }
  const observeSession = vi.fn(async () => ({ events: [...has.agent.session.events], projections: { values: { goal: null, modelSelection: { next: model }, permissions: { currentValue: permission }, plan: { active: plans, pending: false }, inbox: { 'next-turn': [...has.agent.inbox.nextTurn], 'next-step': [...has.agent.inbox.nextStep] } } }, [Symbol.dispose]: () => {} }))
  for (const [name, service] of Object.entries({
    sessionReset: plugin, goals: { get: () => undefined }, llm, permissionPresets: presets, commands, sessionQuery: { observeSession },
  })) node.ctx.provide(name as never, service as never)
  const look = async (id = HAS, delegate?: string) => await h.call('GET', `user/session/reset?id=${id}`, undefined, delegate)
  return {
    ...h, plugin, llm, presets, commands, observeSession, went, goesOn, model: () => model, rules: () => [permission, plans], look, reset: (body: object = {}, delegate?: string) => h.call('POST', 'user/session/reset', { id: HAS, ...body }, delegate),
    over: async () => await until(async () => { const { last } = await look(); expect(last?.endedAt).toBeDefined(); return last }),
    /** Work for it from the other session. */
    route: (message: string, more: object = { async: true }) => node.ctx.tools.get('a2a_route')!.execute({ team: 'dsh/bbbbbbbb', message, ...more }, runContext(h.asks.agent as never)) as Promise<Record<string, unknown>>,
    /** What waits for it, without the line that says whose it is. */
    said: () => has.heard().map(text => text!.split('\n\n')[1] ?? text!),
    keeps: () => (JSON.parse(readFileSync(join(h.home, 'a2a', 'kept-words.json'), 'utf8')) as Record<string, unknown>)[HAS],
  }
}
type Resettable = Awaited<ReturnType<typeof resettable>>
const pause = (ms = 50): Promise<void> => new Promise(done => { setTimeout(done, ms) })

const STAYS = 'the session is still loaded'
/** Holds the next reset right before the plugin empties the log, or right after it. `stays`: the plugin says that the host has not let go of the session as it was built for this; it has not, or has by now. */
function held({ plugin, load }: Resettable, when: 'before' | 'after', stays?: boolean) {
  const empty = plugin.sessionResetExecute.getMockImplementation()!
  let go = (): void => {}, reached = (): void => {}
  const there = new Promise<void>(done => { reached = done }), hold = (): Promise<void> => new Promise<void>(open => { go = open; reached() })
  plugin.sessionResetExecute.mockImplementationOnce(async asked => {
    if (when === 'before') await hold(); const done = await empty(asked); if (stays === true) load(); if (when === 'after') await hold()
    return { ...done, ...(stays === undefined ? {} : { releaseWarning: STAYS }) }
  })
  return { there, go: () => { go() } }
}

/** Holds the next reading of what hangs on the session until it is let go, and the next time it gets its model back. */
function reading({ observeSession }: Resettable) {
  const read = observeSession.getMockImplementation()!; let go = (): void => {}, reached = (): void => {}
  const there = new Promise<void>(done => { reached = done }); observeSession.mockImplementationOnce(async () => { const found = await read(); await new Promise<void>(open => { go = open; reached() }); return found })
  return { there, go: () => { go() } }
}
function waitsForItsModel({ llm }: Resettable) {
  let go = (): void => {}, reached = (): void => {}; const there = new Promise<void>(done => { reached = done })
  llm.resolveCallConfig.mockImplementationOnce(() => new Promise<void>(open => { go = open; reached() })); return { there, go: () => { go() } }
}

/** The way the host has for taking the session out of memory, and what comes of it. */
function takesDown({ node }: Resettable, takeDown: () => Promise<void> | void) {
  const down = vi.fn(async () => { await takeDown() }), effect = (name: string, run: () => unknown) => Object.assign(run, { [symbols.effect]: { label: `agentLoop.${name}(${HAS})` } })
  node.ctx.provide('agentLoop' as never, { ctx: { fiber: { getEffects: () => [], _disposables: [effect('lifecycle', down), effect('scope', () => {})] } } } as never); return down
}

/** What this plugin sees to every few minutes it does when the case says so. */
function looks(): () => Promise<void> {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] }); onTestFinished(() => { vi.useRealTimers() })
  return async () => { await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000); await pause() }
}

/** Work for it, or for whoever is here, from another host. */
let sent = 0
const far = async ({ node }: Resettable, team: string, message: string, wait = false): Promise<Record<string, unknown>> =>
  await (await fetch(`${node.baseUrl}/a2a/direct`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ team, caller_session: 'beta/cccccccc', task_id: `far-${String(++sent)}`, message, wait }) })).json() as Record<string, unknown>
const comes = async (h: Resettable, message: string): Promise<void> => { expect(await far(h, 'dsh/bbbbbbbb', message)).toMatchObject({ delivered: true }) }
/** The host has loaded these, in this order; of the session that is reset, whichever it is just then. */
const loaded = ({ node: { agents } }: Resettable, ...ids: string[]): void => { const { get } = agents as unknown as { get(id: string): unknown }; Object.assign(agents, { roots: () => ids.map(id => get(id)).filter(Boolean) }) }

/** The owner says something to it from outside; and a reminder of the host's own is due, which asks for its session first. */
const says = (h: Resettable, text: string) => h.call('POST', 'user/session/prompt', { id: HAS, text, mode: 'queue' })
const due = async ({ node }: Resettable, id = HAS, told: string[] = []): Promise<string[]> => { await (node.ctx.waterfall.bind(node.ctx) as unknown as (name: string, id: string, last: () => Promise<void>) => Promise<void>)('schedule/resolve-agent', id, async () => { told.push(id) }); return told }

/** As the host has it: what wakes an idle session begins a turn, which reads what waits for the next step and the first of the others. Gives what it read, and under which rules. */
function takesTurns({ has: { agent }, rules }: Resettable) {
  const read: Array<readonly [string, unknown]> = []
  const wakes = (say: (message: Words) => void) => (message: Words): void => {
    say(message); if (agent.status !== 'idle') return
    agent.status = 'running'; for (const one of [...agent.inbox.nextStep.splice(0), ...agent.inbox.nextTurn.splice(0, 1)]) { agent.session.events.push({ type: 'user/message', time: 1, data: one }); read.push([one.content[0]!.text!.split('\n\n')[1] ?? one.content[0]!.text!, rules()[0]]) }
  }
  Object.assign(agent, { followup: wakes(agent.followup), steer: wakes(agent.steer) })
  return read
}

const SLEPT = 'said while it slept', REMINDED = expect.stringContaining('o/r#172')
/** What whoever speaks to it hears as long as a reset leaves it so. */
const SHUT = { code: 'not-live', why: 'reset', error: 'nothing is said to the session as its last reset left it; a2a/plugin.log on the host says why', next: 'have the owner look in the host whether its last reset is over: one that is not is ended in the dialog of the reset plugin there; else retry. GET /__dsh_a2a/user/session/reset?id=<id> says it too, to a delegate that may reset (session.reset)' }
const SINCE = '2026-12-01T00:00:00.000Z', LATER = '2096-12-01T00:00:00.000Z', OWED = { state: 'closed', remind_pending: true }, UNFINISHED = async () => ({ operations: [{ operationId: 'o1' }], issues: [] })
const file = (home: string, name: string, content: object): void => { writeFileSync(join(home, 'a2a', name), JSON.stringify(content)) }
/** The session carries a node, which waits for this on GitHub, or has something to tell about it. */
const onGitHub = (home: string, task: object): void => { file(home, 'node-tasks.json', { tasks: { chief: [{ ref: 'o/r#172', check: 'ok', since: SINCE, ...task }] } }) }
function carries(home: string, task: object): void {
  expect(new NodeStore(join(home, 'a2a')).create({ name: 'chief' }, 'owner')).toMatchObject({ ok: true })
  file(home, 'node-bindings.json', { bindings: [{ session: HAS, node: 'chief', by: 'owner', at: SINCE }] }); onGitHub(home, task)
}
/** An earlier reset of the session stands halfway. */
const halfway = (home: string): void => { file(home, 'session-resets.json', { [HAS]: { operation: 'o1', at: 1, step: 'failed', shut: true } }) }

/** A host whose session waits for something on GitHub. When the case says that it is done there, this plugin has something to tell the session by itself, and keeps it for one it cannot reach. */
function waitsForGitHub(home: string): () => void {
  const real = globalThis.fetch; carries(home, { state: 'open' })
  let done = (): void => {}
  const answered = new Promise<void>(open => { done = open })
  vi.stubEnv('GITHUB_TOKEN', 'made-up'); vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => { if (!String(url).startsWith('https://api.github.com/')) return await real(url, init); await answered; return new Response('{"state":"closed"}') })
  onTestFinished(() => { done(); vi.unstubAllEnvs() })
  return done
}

/** One that sleeps, with words in its log and words that were kept for it since. */
async function sleeps(home = known([SLEPT])) {
  const left = words('w1', 'left over', 'user'), h = await resettable({ home, stored: { 'next-turn': [left] } }); h.has.put('next-turn', left)
  await until(async () => { expect(await h.look()).toMatchObject({ can: true, queued: 2 }) })
  return h
}

it('is done at the owner\'s word, and the number it answers with is asked how it came out', async () => {
  const h = await resettable()
  h.has.put('next-turn', words('w1', 'then this', 'user')); h.has.put('next-step', words('n1', 'a note', 'schedule'))
  expect(await h.look()).toEqual({ status: 200, ok: true, id: HAS, can: true, turns: 7, messages: 34, keeps: 12, queued: 2, schedules: ['every morning'], model: MODEL, permission: 'read-only', plan: true })
  expect(await h.reset()).toMatchObject({ status: 409, code: 'queued', next: expect.stringContaining('user/session/queue') }); expect(h.plugin.sessionResetExecute).not.toHaveBeenCalled()
  const once = { queue: 'keep', request_id: 'press-1' }, begun = await h.reset(once)
  expect(begun).toEqual({ status: 202, ok: true, id: HAS, operation: expect.any(String) })
  expect(await h.over()).toEqual({ operation: begun.operation, at: expect.any(Number), endedAt: expect.any(Number), step: 'done', backup: 'session-backup', missing: [] })
  expect(h.plugin.sessionResetExecute.mock.calls).toEqual([[{ sessionId: HAS, confirmShortId: 'bbbbbbbb' }]]); expect(h.model()).toEqual(MODEL); expect(h.has.heard()).toEqual(['a note', 'then this'])
  expect(h.rules()).toEqual(['read-only', true]); expect(h.commands.execute.mock.calls).toEqual([[h.has.agent, '/plan', [], expect.any(AbortSignal)]])
  expect(await h.reset(once)).toEqual({ ...begun, replayed: true }); expect(await h.reset({ ...once, queue: 'drop' })).toMatchObject({ status: 409, code: 'request-id-conflict' })
  expect(h.audit().filter(({ action }) => action === 'reset')).toEqual([{ outcome: 'refused', code: 'queued' }, { request_id: 'press-1', operation: begun.operation, queue: 'keep', phase: 'accepted' }, { request_id: 'press-1', outcome: 'refused', code: 'request-id-conflict' }].map(line => expect.objectContaining({ target: HAS, ...line })))
  expect(h.audit().filter(({ action, target }) => action === 'reset-look' && target === HAS).length).toBeGreaterThan(1)
  // Not wanted any more: whoever asked for one of them hears of it, as when it is taken back by itself.
  await h.reset({ queue: 'drop' }); expect(await h.over()).toMatchObject({ step: 'done' }); expect(h.has.heard()).toEqual([])
})

it('puts back a team\'s words about a ticket whatever becomes of the others: the team counts on the session to have them', async () => {
  const h = await resettable(), card = '[superagent assignment] ticket t-1 «Export»'
  h.has.put('next-turn', words('w1', card, 'a2a-relay')); h.has.put('next-turn', words('w2', 'say w2', 'user'))
  await h.reset({ queue: 'drop' }); expect(await h.over()).toMatchObject({ step: 'done', missing: [] }); expect(h.has.heard()).toEqual([card])
})

it('has what comes for the session meanwhile wait, and has nobody wait who asks for it to remind it', async () => {
  const h = await resettable(), told: string[] = [], empty = h.plugin.sessionResetExecute.getMockImplementation()!
  let go = (): void => {}
  h.plugin.sessionResetExecute.mockImplementationOnce(async asked => { const done = await empty(asked); await new Promise<void>(open => { go = open }); return done })
  h.has.put('next-turn', words('w1', 'then this', 'user')); await h.reset({ queue: 'keep' })
  await until(async () => { expect(await h.look()).toEqual({ status: 200, ok: true, id: HAS, can: false, code: 'resetting', error: expect.any(String), next: expect.stringContaining('how far'), last: expect.objectContaining({ step: 'log' }) }) })
  expect(await h.reset({ queue: 'keep' })).toMatchObject({ status: 409, code: 'resetting' })
  const work = h.node.ctx.tools.get('a2a_route')!.execute({ team: 'dsh/bbbbbbbb', message: 'count the boxes', async: true }, runContext(h.asks.agent as never)) as Promise<Record<string, unknown>>
  await expect(due(h, HAS, told)).rejects.toThrow('being reset'); await due(h, ASKS, told); await until(() => { expect(h.plugin.sessionResetExecute).toHaveBeenCalledTimes(1) })
  expect(told).toEqual([ASKS]); expect(h.controller.resolveAgent).not.toHaveBeenCalled(); expect(h.has.heard()).toEqual([])
  // It is loaded, and has not got back what it had: nobody gets a word in.
  h.llm.resolveCallConfig.mockImplementationOnce(() => { const open = go; return new Promise<void>(done => { go = () => { open(); done() } }) })
  go(); await until(() => { expect(h.llm.resolveCallConfig).toHaveBeenCalled() }); const late = h.node.ctx.tools.get('a2a_route')!.execute({ team: 'dsh/bbbbbbbb', message: 'and the lids', async: true }, runContext(h.asks.agent as never))
  await new Promise(done => { setTimeout(done, 50) }); expect(h.has.heard()).toEqual([]); await expect(due(h, HAS, told)).rejects.toThrow('being reset')
  go(); expect(await h.over()).toMatchObject({ step: 'done', missing: [] })
  expect(await due(h, HAS, told)).toEqual([ASKS, HAS]); expect(await work).toMatchObject({ ok: true, task_status: 'TASK_STATE_DELIVERED' }); await late
  expect(h.has.heard()).toEqual(['then this', expect.stringContaining('count the boxes'), expect.stringContaining('and the lids')])
})

it('is given the model that is chosen for it meanwhile', async () => {
  const h = await resettable(), empty = h.plugin.sessionResetExecute.getMockImplementation()!, chosen = { provider: 'p', model: 'small' }
  Object.assign(h.controller, { selectModel: vi.fn(async ({ sessionId: _, ...choice }: { sessionId: string }) => { (h.has.agent as unknown as { model: { select(choice: object): void } }).model.select(choice) }) })
  let go = (): void => {}
  h.plugin.sessionResetExecute.mockImplementationOnce(async asked => { await new Promise<void>(open => { go = open }); return await empty(asked) })
  await h.reset(); await vi.waitFor(() => { expect(h.plugin.sessionResetExecute).toHaveBeenCalled() })
  const answer = h.call('POST', 'user/session/model', { id: HAS, ...chosen }); await new Promise(done => { setTimeout(done, 50) }); expect(h.model()).toEqual(MODEL)
  go(); expect(await answer).toMatchObject({ status: 200, was: MODEL, current: chosen }); expect(await h.over()).toMatchObject({ step: 'done', missing: [] }); expect(h.model()).toEqual(chosen)
})

it('is not said to have the model that was being chosen when the reset began; chosen again, it has it', async () => {
  const h = await resettable(), chosen = { provider: 'p', model: 'small' }, plugin = held(h, 'before'), choose = () => h.call('POST', 'user/session/model', { id: HAS, ...chosen, request_id: 'm-1' })
  let go = (): void => {}
  const takes = ({ sessionId: _, ...choice }: { sessionId: string }): void => { (h.has.agent as unknown as { model: { select(choice: object): void } }).model.select(choice) }
  const selectModel = vi.fn(async (asked: { sessionId: string }) => { takes(asked) }).mockImplementationOnce(async asked => { await new Promise<void>(open => { go = open }); takes(asked) }); Object.assign(h.controller, { selectModel })
  const first = choose(); await until(() => { expect(selectModel).toHaveBeenCalled() }); await h.reset(); await plugin.there
  go(); expect(await first).toMatchObject({ status: 500, code: 'model-failed', next: expect.stringMatching(/^choose again, the same request_id will do/) })
  const again = choose(); await pause(); plugin.go(); expect(await h.over()).toMatchObject({ step: 'done', missing: [] }); expect(await again).toMatchObject({ status: 200, was: MODEL, current: chosen }); expect(h.model()).toEqual(chosen)
})

it('hears of work that waited over the reset when the session has done it', async () => {
  const h = await resettable(), said = (type: string, data: object): void => { h.has.agent.session.events.push({ type, time: 1, data }) }
  for (let n = 0; n < 40; n++) said('assistant/message', { message: { content: [{ type: 'text', text: 'long ago' }] } })
  await h.node.ctx.tools.get('a2a_route')!.execute({ team: 'dsh/bbbbbbbb', message: 'count the boxes', async: true }, runContext(h.asks.agent as never))
  await h.reset({ queue: 'keep' }); expect(await h.over()).toMatchObject({ step: 'done', missing: [] })
  // Its next turn takes the work up and ends with an answer.
  const [work] = h.has.agent.inbox.nextTurn.splice(0)
  said('turn/start', {}); said('user/message', { content: work!.content }); said('assistant/message', { message: { content: [{ type: 'text', text: '42 boxes' }] } }); said('turn/end', { reason: { kind: 'completed' } })
  h.node.ctx.emit('agent/status' as never, { agent: h.has.agent, status: 'idle' } as never)
  await until(() => { expect(h.asks.heard()).toEqual([expect.stringMatching(/\[A2A receipt\] task direct-[0-9a-f]+ 42 boxes \(auto\)/)]) })
})

it('has one that somebody stopped rest until something new is said to it: what it owes does not set it going', async () => {
  const h = await resettable(), { events } = h.has.agent.session, turn = (time: number, reason: object): void => { events.push({ type: 'turn/start', time, data: {} }, { type: 'turn/end', time, data: { reason } }) }
  const reminders = async (): Promise<number> => { h.node.ctx.emit('agent/status' as never, { agent: h.has.agent, status: 'idle' } as never); await new Promise(done => { setTimeout(done, 50) }); return h.has.heard().filter(text => text.includes('[A2A reconciliation reminder]')).length }
  await h.node.ctx.tools.get('a2a_route')!.execute({ team: 'dsh/bbbbbbbb', message: 'count the boxes', async: true }, runContext(h.asks.agent as never))
  h.has.agent.inbox.nextTurn.splice(0); turn(1_000, { kind: 'aborted', reason: { kind: 'user' } }); expect(await reminders()).toBe(0); expect(await h.look()).toMatchObject({ can: true, stopped: true })
  // The new log has a turn of its own, for the account.
  const empty = h.plugin.sessionResetExecute.getMockImplementation()!; h.plugin.sessionResetExecute.mockImplementationOnce(async asked => { const done = await empty(asked); turn(Date.now(), { kind: 'completed' }); return done })
  await h.reset(); expect(await h.over()).toMatchObject({ step: 'done', restsSince: expect.any(Number) }); expect(await h.look()).toMatchObject({ stopped: true }); expect(await reminders()).toBe(0)
  turn(Date.now() + 1, { kind: 'completed' }); expect(await reminders()).toBe(1); expect(await h.look()).not.toHaveProperty('stopped')
})

it('is told what the host would not give back of the rules it worked under', async () => {
  const h = await resettable(), missing = async (): Promise<unknown> => { await h.reset(); return (await h.over()).missing }
  h.presets.set.mockImplementationOnce(() => {}); h.commands.execute.mockResolvedValueOnce({ result: { kind: 'error', text: 'not in this session' } })
  expect(await missing()).toEqual([{ what: 'permission', was: 'read-only', why: 'the host kept another one' }, { what: 'plan', was: 'on', why: 'not in this session' }]); expect(h.rules()).toEqual(['the default', false])
  h.presets.set(h.has.agent.session, 'read-only'); await h.commands.execute(); h.commands.execute.mockResolvedValueOnce(undefined)
  expect(await missing()).toEqual([{ what: 'plan', was: 'on', why: 'the session has no plan mode now' }])
})

it('leaves the schedules as they are: they hold up no reset, and nobody but the plugin passes over them', async () => {
  const h = await resettable()
  await h.reset(); expect(await h.over()).toMatchObject({ step: 'done' }); expect(await h.goesOn()).toEqual(h.went)
  h.went.push({ kind: 'job', items: [{ id: 'j1', label: 'a build' }] })
  expect(await h.look()).toEqual({ status: 200, ok: true, id: HAS, can: false, code: 'busy', error: expect.any(String), next: expect.any(String), last: expect.objectContaining({ step: 'done' }) })
  // One that was begun all the same is refused by the plugin, and nothing was touched.
  h.has.put('next-turn', words('w1', 'then this', 'user')); await h.reset({ queue: 'keep' })
  expect(await h.over()).toMatchObject({ step: 'failed', error: 'something goes on in the session', missing: [] }); expect(h.has.heard()).toEqual(['then this'])
})

/**
 * The same with a plugin that sees to the schedules itself, as it does from 0.13.10 on: it holds what goes on in the session against the
 * host's list of them, stops each and starts it anew, and refuses a reminder while it is at work; it has its backup archived, which the host
 * does one after the other. So it does with its schedules: it changes one and then looks which are due; one that is refused stays due until
 * it looks again.
 */
async function seesToSchedules(meanwhile: () => Promise<void>) {
  const h = await resettable(), { ctx } = h.node, edits: unknown[][] = [], told: string[] = [], [inTurn, archives] = [oneByOne(), oneByOne()]; let works = false
  type Change = { id: string; action: 'update'; patch: { active?: boolean; title?: string }; expectedUpdatedAt?: string | null }
  class Schedules extends Service {
    readonly tasks = [['s1', { kind: 'session', sessionId: HAS }], ['s2', { kind: 'session', sessionId: ASKS }], ['s3', { kind: 'new' }]].map(([id, target]) => ({ id: id as string, title: 'every morning', status: 'active', scheduledAt: LATER, updatedAt: SINCE, target: target as { kind: string; sessionId?: string } }))
    constructor(owner: Context) { super(owner, 'schedule') }
    async catalog() { return this.tasks.map(task => ({ ...task })) }
    async edit(...asked: [Change, string?]) { await inTurn(async () => { edits.push(asked); const [{ id, patch: { active } }] = asked, task = this.tasks.find(one => one.id === id)!; if (active !== undefined) task.status = active ? 'active' : 'paused' }); void this.look() }
    async look() { await inTurn(async () => { for (const task of this.tasks) if (task.status === 'active' && Date.parse(task.scheduledAt) <= Date.now()) await due(h, task.target.sessionId, told).then(() => { task.scheduledAt = LATER }, () => { /* it stays due */ }) }) }
  }
  await ctx.plugin(Schedules)
  const schedule = (): Schedules => ctx.get('schedule' as never) as Schedules, empty = h.plugin.sessionResetExecute.getMockImplementation()!
  const on = ctx.on.bind(ctx) as (name: string, listener: (id: string, next: () => Promise<unknown>) => Promise<unknown>, options: { prepend: true }) => void
  on('schedule/resolve-agent', async (id, next) => { if (works && id === HAS) throw new Error('it is being reset'); return await next() }, { prepend: true })
  h.plugin.version = '0.13.11'
  h.plugin.sessionResetExecute.mockImplementation(async asked => {
    works = true; const stopped: string[] = []
    try {
      const told = (await h.goesOn()).flatMap(({ items }) => items.map(({ id }) => id)), listed = (await schedule().catalog()).filter(({ target }) => target.sessionId === asked.sessionId).map(({ id }) => id)
      if (told.join() !== listed.join()) throw new Error('the schedules have changed')
      for (const id of listed) { await schedule().edit({ id, action: 'update', patch: { active: false } }); stopped.push(id) }
      await meanwhile(); await archives(async () => {}); return { ...await empty(asked), backupDeleted: true }
    } finally { works = false; for (const id of stopped) await schedule().edit({ id, action: 'update', patch: { active: true } }) }
  })
  /** The first one, the session's own, is due; the host looks, and says when it has. */
  const comes = async (): Promise<void> => { schedule().tasks[0]!.scheduledAt = SINCE; await schedule().look() }
  return { ...h, edits, told, schedule, comes, archives }
}
/** Does what it is given one after the other. */
function oneByOne() {
  let queue: Promise<unknown> = Promise.resolve()
  return async <T>(work: () => Promise<T>): Promise<T> => { const done = queue.then(work); queue = done.catch(() => {}); return await done }
}

it('leaves the schedules as they are with a plugin that would see to them itself, one time like the other; a reminder that comes due meanwhile is given afterwards', async () => {
  let go = (): void => {}, reached = (): void => {}, there = new Promise<void>(done => { reached = done })
  const h = await seesToSchedules(() => new Promise<void>(open => { go = open; reached() })), all = await h.schedule().catalog(); expect(all).toHaveLength(3)
  const begins = async (): Promise<void> => { expect(await h.reset()).toMatchObject({ status: 202 }); await Promise.race([there, h.over()]); expect((await h.look()).last).toMatchObject({ step: 'log' }) }
  const ends = async (): Promise<void> => { go(); there = new Promise<void>(done => { reached = done }); expect(await h.over()).toMatchObject({ step: 'done', missing: [], backup: 'session-backup', backupDeleted: true }) }
  expect(await h.look()).toMatchObject({ can: true, schedules: ['every morning'] })
  // Whoever else asks for them is told of all.
  await begins(); expect(await h.schedule().catalog()).toEqual(all); await ends(); await pause(); expect(h.edits).toEqual([])
  await begins(); await h.comes(); expect(h.told).toEqual([]); await ends()
  await until(() => { expect(h.told).toEqual([HAS]) }); expect(h.edits).toEqual([[{ id: 's1', action: 'update', expectedUpdatedAt: SINCE, patch: { title: 'every morning' } }, HAS]]); expect(await h.schedule().catalog()).toEqual(all)
  expect(Object.hasOwn((h.schedule() as unknown as Record<symbol, object>)[symbols.original]!, 'catalog')).toBe(false)
})

it('has nobody wait for a reset who sees to the schedules of another session: the plugin may wait for them in turn', async () => {
  // A reminder is due; then somebody archives the other session, for which its schedules are stopped; then the plugin has its backup archived.
  const h = await seesToSchedules(async () => { void h.comes(); void h.archives(() => h.schedule().edit({ id: 's2', action: 'update', patch: { active: false } }, ASKS)) })
  await h.reset(); expect(await h.over()).toMatchObject({ step: 'done', missing: [] }); await until(() => { expect(h.told).toEqual([HAS]) })
  expect(h.schedule().tasks.map(({ status }) => status)).toEqual(['active', 'paused', 'active'])
})

it('is for whoever may reset, and for a session of this host that has joined', async () => {
  const h = await resettable(), resets = h.token('session.reset'), other = h.token('session.list', 'session.read', 'session.prompt', 'session.stop', 'session.queue')
  for (const refused of [await h.look(HAS, other), await h.reset({}, other)]) expect(refused).toMatchObject({ status: 403, code: 'owner-delegate-scope' })
  expect(await h.look(HAS, resets)).toMatchObject({ status: 200, can: true }); expect(await h.call('GET', `user/session/queue?id=${HAS}`, undefined, resets)).toMatchObject({ status: 403 })
  expect(await h.reset({ queue: 'later' })).toMatchObject({ status: 400, code: 'queue' }); expect(await h.reset({ request_id: 'no blanks' })).toMatchObject({ status: 400, code: 'request-id' }); expect(await h.reset({ id: 'x' })).toMatchObject({ status: 400, code: 'id' })
  for (const refused of [await h.look('session-ffffffffffffffff'), await h.reset({ id: 'session-ffffffffffffffff' })]) expect(refused).toMatchObject({ status: 404, code: 'unknown-session' })
  await postJson(h.node.baseUrl, '/__dsh_a2a/leave', { id: HAS }); expect(await h.reset({}, resets)).toMatchObject({ status: 404 })
  expect(h.plugin.sessionResetExecute).not.toHaveBeenCalled()
  // Each leaves a line all the same, with the session when it is one.
  const refused = (code: string, target?: string) => expect.objectContaining({ outcome: 'refused', code, ...(target === undefined ? {} : { target }) })
  expect(h.audit().filter(({ action }) => action === 'reset')).toEqual([refused('queue', HAS), refused('request-id', HAS), refused('id'), refused('unknown-session', 'session-ffffffffffffffff'), refused('unknown-session', HAS)])
  expect(h.audit().filter(({ action }) => action === 'reset-look').at(-1)).toEqual(refused('unknown-session', 'session-ffffffffffffffff'))
  // And one whose body says nothing.
  expect((await fetch(`${h.node.baseUrl}/__dsh_a2a/user/session/reset`, { method: 'POST', headers: { 'X-DSH-Owner-Delegate': resets, 'Content-Type': 'application/json' }, body: '{' })).status).toBe(400)
  await until(() => { expect(h.audit().at(-1)).toMatchObject({ action: 'reset', outcome: 'refused', code: 'bad-body' }) })
})

it('empties one that sleeps, which has afterwards what waited in its log, then what was kept for it, then what came meanwhile', async () => {
  const h = await sleeps(), plugin = held(h, 'after'); expect(h.controller.resolveAgent).not.toHaveBeenCalled()
  await h.reset({ queue: 'keep' }); await plugin.there; const work = h.route('count the boxes'); await pause(); plugin.go()
  expect(await h.over()).toMatchObject({ step: 'done', missing: [] }); expect(h.model()).toEqual(MODEL); expect(await work).toMatchObject({ ok: true })
  await until(() => { expect(h.said()).toEqual(['left over', SLEPT, 'count the boxes']) }); expect(h.keeps()).toBeUndefined()
})

it.each(['before', 'after'] as const)('is told what this plugin kept for it meanwhile, once, when it has back what it had (kept %s the log is emptied)', async when => {
  const home = known(), done = waitsForGitHub(home), h = await resettable({ home }), plugin = held(h, when); h.has.put('next-turn', words('w1', 'then this', 'user'))
  await h.reset({ queue: 'keep' }); await plugin.there; done(); await until(() => { expect(h.keeps()).toHaveLength(1) }); plugin.go()
  expect(await h.over()).toMatchObject({ step: 'done', missing: [] }); await pause(); expect([h.said(), h.keeps()]).toEqual([['then this', REMINDED], undefined])
})

it('takes back what is not wanted before one that sleeps is set going by it', async () => {
  const h = await sleeps(), read = takesTurns(h)
  await h.reset({ queue: 'drop' }); expect(await h.over()).toMatchObject({ step: 'done', missing: [] }); await pause()
  expect([read, h.said(), h.keeps()]).toEqual([[], [], undefined])
})

it('drops what waited when its owner said so; what comes while its log is read is said to it', async () => {
  const home = known([SLEPT]), done = waitsForGitHub(home), h = await sleeps(home), read = h.observeSession.getMockImplementation()!; let go = (): void => {}
  h.observeSession.mockImplementationOnce(async () => { const found = await read(); await new Promise<void>(open => { go = open }); return found }); h.observeSession.mockClear()
  await h.reset({ queue: 'drop' }); await until(() => { expect(h.observeSession).toHaveBeenCalled() }); done(); await until(() => { expect(h.keeps()).toHaveLength(2) })
  // Nor does a reminder that is due then find the session as it was.
  await expect(due(h)).rejects.toThrow('being reset'); go()
  expect(await h.over()).toMatchObject({ step: 'done', missing: [] }); expect(await due(h)).toEqual([HAS]); await until(() => { expect([h.said(), h.keeps()]).toEqual([[REMINDED], undefined]) })
})

it('gives one that did not get its permission back nothing of what waited, and names all of it', async () => {
  const h = await sleeps(), read = takesTurns(h); h.presets.set.mockImplementation(() => { throw new Error('the host does not give it now') })
  await h.reset({ queue: 'keep' }); const { step, missing } = await h.over(); expect([step, missing.map(({ what, was }: { what: string; was: string }) => [what, was])]).toEqual(['done', [['permission', 'read-only'], ['words', 'left over'], ['words', SLEPT]]])
  await pause(); expect([read, h.said(), h.keeps()]).toEqual([[], [], undefined])
  // What is new to it is done under the rules it has now.
  await h.route('count the boxes'); expect(read).toEqual([['count the boxes', 'the default']])
})

it.each(['when the reset of it stands halfway', 'when the host did not let go of it'] as const)('stops one that nothing is said to when it is at work all the same, on the page of the host: %s', async when => {
  const home = known(), cancel = vi.fn(({ sessionId }: { sessionId: string }) => ({ accepted: sessionId === HAS })), stop = (h: Resettable) => h.call('POST', 'user/session/stop', { id: HAS }); if (when.includes('halfway')) halfway(home)
  const h = await resettable(when.includes('halfway') ? { home, stored: {} } : {}); Object.assign(h.controller, { cancel })
  if (when.includes('halfway')) { h.plugin.sessionResetRecoveryStatus = UNFINISHED; expect(await stop(h)).toMatchObject({ status: 409, code: 'not-live', next: expect.stringContaining('nothing to stop') }); h.load() } else { const plugin = held(h, 'after', true); await h.reset(); await plugin.there; plugin.go(); expect(await h.over()).toMatchObject({ shut: true }) }
  expect(await stop(h)).toMatchObject({ ok: true, stopped: false }); expect(cancel).not.toHaveBeenCalled()
  h.has.agent.status = 'running'; expect(await stop(h)).toMatchObject({ ok: true, stopped: true }); expect(cancel).toHaveBeenCalledTimes(1); expect(await says(h, 'go on')).toMatchObject({ status: 409, code: 'not-live' })
})

it('keeps what the plugin says of itself in the log of the host', async () => {
  const home = known(); halfway(home); const h = await resettable({ home, stored: {} }), log = warned(h.node.ctx); h.plugin.sessionResetRecoveryStatus = async () => { throw new Error('cannot read /made/up/place') }
  expect(await says(h, 'go on')).toEqual({ status: 409, ok: false, ...SHUT }); expect(log).toEqual([expect.stringContaining('/made/up/place')])
})

it('empties none whose permission the host has no name for', async () => {
  const h = await resettable(); h.presets.names.splice(0, 1)
  expect(await h.look()).toMatchObject({ can: false, code: 'not-resettable', error: expect.stringContaining('(read-only)') })
  h.has.put('next-turn', words('w1', 'then this', 'user')); await h.reset({ queue: 'drop' }); expect(await h.over()).toMatchObject({ step: 'failed', error: expect.stringContaining('(read-only)') })
  expect(h.plugin.sessionResetExecute).not.toHaveBeenCalled(); expect(h.said()).toEqual(['then this'])
})

it('says nothing to one that the host did not let go of, and names what waited; what came meanwhile is kept until it has', async () => {
  const home = known([SLEPT]), done = waitsForGitHub(home), again = looks(), h = await sleeps(home), read = takesTurns(h), plugin = held(h, 'after', true)
  await h.reset({ queue: 'keep' }); await plugin.there; const work = h.route('count the boxes'), word = says(h, 'hello'); done(); await until(() => { expect(h.keeps()).toEqual([SLEPT, expect.anything()]) }); plugin.go()
  const { step, error, shut, missing } = await h.over(); expect([step, error, shut, missing.map(({ was }: { was: string }) => was)]).toEqual(['failed', expect.stringContaining(STAYS), true, ['p large', 'read-only', 'on', 'left over', SLEPT]])
  expect(await work).toMatchObject({ ok: false, error: expect.stringContaining(STAYS) }); expect(await word).toMatchObject({ status: 409, ...SHUT })
  await again(); expect([read, h.said(), h.keeps()]).toEqual([[], [], [expect.objectContaining({ content: [{ type: 'text', text: REMINDED }] })]])
  // Whoever has something to say to it asks for that once more.
  const down = takesDown(h, () => { h.unload() }); expect(await says(h, 'go on')).toMatchObject({ ok: true }); expect(down).toHaveBeenCalledTimes(1)
  expect([...read.map(([text]) => text), ...h.said(), h.keeps()]).toEqual([REMINDED, expect.stringContaining('go on'), undefined]); expect((await h.look()).last).not.toHaveProperty('shut')
})

it('has nobody speak to one that the host did not let go of, whoever it is', async () => {
  const h = await resettable({ asyncNudgeDelayMs: 60, teamScope: false }), { task_id } = await h.route('count the lids'), plugin = held(h, 'after', true); await comes(h, 'count the lids too')
  await h.reset({ queue: 'keep' }); await plugin.there; plugin.go(); expect(await h.over()).toMatchObject({ step: 'failed', shut: true })
  // What it owes, and whether it has noticed: this plugin asks that by itself.
  h.node.ctx.emit('agent/status' as never, { agent: h.has.agent, status: 'idle' } as never); await pause(150); expect(h.said()).toEqual([])
  expect(await h.route('count the boxes')).toMatchObject({ ok: false, error: expect.stringContaining(STAYS) }); expect(await says(h, 'go on')).toMatchObject({ status: 409, code: 'not-live' }); await expect(due(h)).rejects.toThrow(STAYS)
  expect(await h.call('POST', 'followups/resume', { session: HAS })).toMatchObject({ status: 409, code: 'followups-resume-not-loaded' }); expect(await h.call('POST', 'tasks/cancel', { task_id, reason: 'not needed' })).toMatchObject({ removed: false, steered: false })
  expect((await h.call('GET', 'user/sessions')).sessions.find(({ id }: { id: string }) => id === HAS)).toMatchObject({ live: false, state: 'idle' }); expect(h.said()).toEqual([])
})

it.each(['while its log is read', 'before that is emptied', 'after that', 'before it has back what it had', 'when it was left', 'halfway'] as const)('has work that any session here may take go past it, or refused, %s', async when => {
  const home = known(), OTHER = 'session-cccccccc55556666'; if (when === 'halfway') halfway(home)
  const h = await resettable({ home, teamScope: false, flushTimeoutMs: 100 }), other = await h.add(OTHER); if (when === 'halfway') h.plugin.sessionResetRecoveryStatus = UNFINISHED
  const stays = when === 'after that' || when === 'when it was left', plugin = when === 'while its log is read' ? reading(h) : when === 'before it has back what it had' ? waitsForItsModel(h) : held(h, stays ? 'after' : 'before', stays ? true : undefined); if (when !== 'halfway') { await h.reset(); await plugin.there }
  if (when === 'when it was left') { plugin.go(); expect(await h.over()).toMatchObject({ step: 'failed', shut: true }) }
  // The host names it first. Whoever is here is asked for by another host, which waits or does not, and by the owner on the page.
  const ask = async (): Promise<unknown[]> => [await far(h, 'dsh', 'count the boxes'), await far(h, 'dsh', 'and the lids', true)], took = (): string[] => other.heard().map(text => text!.split('\n\n')[1]!)
  loaded(h, HAS, OTHER, ASKS); expect(await ask()).toEqual([expect.objectContaining({ delivered: true }), expect.objectContaining({ routed: true })]); expect(await h.call('POST', 'dispatch', { team: 'dsh', message: 'and the bags' })).toMatchObject({ ok: true })
  expect([...took()].sort()).toEqual(['and the bags', 'and the lids', 'count the boxes']); expect(h.said()).toEqual([])
  loaded(h, HAS); for (const answer of await ask()) expect(answer).toMatchObject({ error: expect.stringMatching(/^No live DSH/) }); expect(h.said()).toEqual([])
  // When it is as it was, it takes such work again.
  if (stays || when === 'halfway') takesDown(h, () => { h.unload() }); if (when === 'halfway') h.plugin.sessionResetRecoveryStatus = async () => ({ operations: [], issues: [] })
  if (when === 'halfway' || when === 'when it was left') expect(await due(h)).toEqual([HAS]); else { plugin.go(); expect(await h.over()).toMatchObject({ step: 'done' }) }
  expect(await far(h, 'dsh', 'count the boxes')).toMatchObject({ delivered: true }); expect(h.said()).toEqual(['count the boxes'])
})

it.each(['the host loads it anew', 'the host lets go of the one the plugin built', 'that one stays'] as const)('is told what a node of it still owed it when it has back what it had: %s', async when => {
  const home = known(), left = words('w1', 'left over', 'user'); carries(home, OWED); const h = await resettable({ home, stored: { 'next-turn': [left] } }), built = when !== 'the host loads it anew'; h.has.put('next-turn', left); const plugin = held(h, 'after', built || undefined)
  await until(async () => { expect(await h.look()).toMatchObject({ queued: 1 }) }); await h.reset({ queue: 'keep' }); await plugin.there; if (built) expect([h.said(), h.keeps()]).toEqual([[], [expect.anything()]])
  const stays = when === 'that one stays'; if (!stays) takesDown(h, () => { h.unload() }); plugin.go(); expect(await h.over()).toMatchObject(stays ? { step: 'failed', shut: true } : { step: 'done', missing: [] }); await pause()
  if (stays) { expect([h.said(), h.keeps()]).toEqual([[], [expect.anything()]]); takesDown(h, () => { h.unload() }); expect(await due(h)).toEqual([HAS]) }
  await until(() => { expect([h.said(), h.keeps()]).toEqual([stays ? [REMINDED] : ['left over', REMINDED], undefined]) })
})

it('has what a node of it owes it kept while its reset stands halfway, also when the host has it loaded for a page', async () => {
  const home = known(); carries(home, OWED); halfway(home); const h = await resettable({ home, stored: {} }); h.plugin.sessionResetRecoveryStatus = UNFINISHED
  h.load(); await pause(); expect([h.said(), h.keeps()]).toEqual([[], [expect.anything()]])
  h.plugin.sessionResetRecoveryStatus = async () => ({ operations: [], issues: [] }); expect(await due(h)).toEqual([HAS]); expect([h.said(), h.keeps()]).toEqual([[REMINDED], undefined])
})

it('refuses work for one whose reset stands halfway also when this plugin just puts it to sleep, which a page had loaded', async () => {
  const again = looks(), home = known(); halfway(home); const h = await resettable({ home, stored: {} }); h.plugin.sessionResetRecoveryStatus = UNFINISHED; h.has.agent.session.events.push({ type: 'turn/end', time: 1, data: { reason: { kind: 'completed' } } }); h.load()
  let end = (): void => {}; const down = takesDown(h, () => new Promise<void>(open => { end = () => { h.unload(); open() } })), clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60_000)
  const looked = again(); await until(() => { expect(down).toHaveBeenCalled() }); clock.mockRestore(); const work = h.route('count the boxes'); await pause(); end(); await looked
  expect(await work).toMatchObject({ ok: false, error: expect.stringContaining('not over') }); expect(h.controller.resolveAgent).not.toHaveBeenCalled(); expect(h.said()).toEqual([])
})

it('goes on with one that the host lets go of and loads anew at once, for a page', async () => {
  const h = await resettable(), plugin = held(h, 'after', true); takesDown(h, () => { h.unload(); h.load() }); h.has.put('next-turn', words('w1', 'then this', 'user'))
  await h.reset({ queue: 'keep' }); await plugin.there; plugin.go(); expect(await h.over()).toMatchObject({ step: 'done', missing: [] }); expect(h.said()).toEqual(['then this'])
})

it('has one that the host lets go of by then loaded for what this plugin has to tell it', async () => {
  const home = known(), done = waitsForGitHub(home), h = await resettable({ home }), plugin = held(h, 'after', true); await h.reset(); await plugin.there; plugin.go(); expect(await h.over()).toMatchObject({ step: 'failed', shut: true })
  takesDown(h, () => { h.unload() }); done(); await until(() => { expect([h.said(), h.keeps()]).toEqual([[REMINDED], undefined]) })
})

it('asks the host once to let go of one, however long it is at it', async () => {
  const h = await resettable({ home: known() }); let end = (): void => {}
  const down = takesDown(h, () => new Promise<void>(open => { end = () => { h.unload(); open() } })), plugin = held(h, 'after', true)
  await h.reset(); await plugin.there; const work = h.route('count the boxes'); plugin.go(); expect(await h.over()).toMatchObject({ step: 'failed', error: expect.stringContaining(STAYS), shut: true })
  // Whoever waited for that does not wait once more, nor does anybody who comes later.
  expect(await work).toMatchObject({ ok: false }); expect(await h.route('and the lids')).toMatchObject({ ok: false }); expect(down).toHaveBeenCalledTimes(1)
  end(); expect(await h.route('and the bags')).toMatchObject({ ok: true }); expect(h.said()).toEqual(['and the bags']); expect(down).toHaveBeenCalledTimes(1)
})

it.each([['when it is asked to', true, false], ['with an error of its own', true, true], ['before it is asked to', false, false]])('goes on with one that the host lets go of after all, %s', async (_, stays, fails) => {
  const h = await sleeps(), down = takesDown(h, () => { h.unload(); if (fails) throw new Error('something of its own did not end') }), plugin = held(h, 'after', stays)
  await h.reset({ queue: 'keep' }); await plugin.there; plugin.go(); const last = await h.over(); expect(last).toMatchObject({ step: 'done', missing: [] }); expect(last).not.toHaveProperty('shut'); expect(down).toHaveBeenCalledTimes(stays ? 1 : 0)
  await h.route('count the boxes'); expect(h.said()).toEqual(['left over', SLEPT, 'count the boxes'])
})

it('says nothing to one that a reset left, after this plugin was started anew either', async () => {
  const home = known(), done = waitsForGitHub(home), h = await resettable({ home, asPlugin: true }), plugin = held(h, 'after', true)
  await h.reset(); await plugin.there; done(); await until(() => { expect(h.keeps()).toHaveLength(1) }); plugin.go(); expect(await h.over()).toMatchObject({ step: 'failed', shut: true })
  // Its node owes it one more by then.
  onGitHub(home, { ref: 'o/r#173', ...OWED }); await h.node.configure({ agentName: 'another name' }); await until(async () => { expect((await h.look()).last).toMatchObject({ shut: true }) }); await pause(); expect(h.said()).toEqual([]); expect(h.keeps()).toHaveLength(2)
  takesDown(h, () => { h.unload() }); expect(await says(h, 'go on')).toMatchObject({ ok: true }); expect(h.said()).toEqual([REMINDED, expect.stringContaining('o/r#173'), expect.stringContaining('go on')])
})

it.each([['loaded anew', false], ['as the host has it loaded', true]])('leaves one alone whose reset stands halfway, until its owner has ended that: then it is told what was kept, %s', async (_, stays) => {
  const again = looks(), h = await sleeps(), operations: Array<{ operationId: string }> = []
  Object.assign(h.plugin, { sessionResetRecoveryStatus: async () => ({ operations, issues: [] }), sessionResetResume: async () => { throw new Error('cannot go back') } })
  h.plugin.sessionResetExecute.mockImplementationOnce(async () => { operations.push({ operationId: 'o1' }); throw new Error('halfway') })
  await h.reset({ queue: 'keep' }); const { missing, ...last } = await h.over(); expect(last).toMatchObject({ step: 'failed', error: 'cannot go back', shut: true }); expect(missing.map(({ was }: { was: string }) => was)).toEqual(['p large', 'read-only', 'on', 'left over'])
  // Its log may be elsewhere: nobody has it loaded. What was kept for it still is, and not named.
  expect(await h.route('count the boxes')).toMatchObject({ ok: false, error: expect.stringContaining('not over') }); expect(await says(h, 'go on')).toMatchObject({ status: 409, ...SHUT }); await expect(due(h)).rejects.toThrow('not over'); await again()
  expect(h.controller.resolveAgent).not.toHaveBeenCalled(); expect(h.keeps()).toEqual([SLEPT])
  // The host has it loaded all the same, for a page that opens it.
  h.load(); await again(); expect(await h.route('count the boxes')).toMatchObject({ ok: false }); expect(h.said()).toEqual(['left over']); if (!stays) h.unload()
  operations.splice(0); expect(await due(h)).toEqual([HAS]); expect(h.said()).toEqual(['left over', SLEPT]); expect((await h.look()).last).toMatchObject({ step: 'failed', missing: [] })
})

it('does not hand one whose reset stands halfway to what waits in line for it, when the host has it loaded meanwhile', async () => {
  const OTHER = 'session-cccccccc55556666', home = known(); mkdirSync(join(home, 'sessions', 'x', OTHER)); writeFileSync(join(home, 'sessions', 'x', OTHER, 'session.jsonl'), '{"type":"session/start","seq":0,"data":{}}\n')
  file(home, 'joined.json', { sessions: [ASKS, HAS, OTHER] }); halfway(home)
  const h = await resettable({ home, stored: {}, wakeMaxConcurrent: 1 }), read = takesTurns(h); let no = (): void => {}; h.plugin.sessionResetRecoveryStatus = UNFINISHED
  h.controller.resolveAgent.mockImplementationOnce(async () => { await new Promise<void>(open => { no = open }); throw new Error('no room for it now') })
  const other = h.call('POST', 'user/session/prompt', { id: OTHER, text: 'hello', mode: 'queue' }); await until(() => { expect(h.controller.resolveAgent).toHaveBeenCalledTimes(1) })
  const work = h.route('count the boxes'); await pause(); h.load(); await pause(); no()
  expect(await work).toMatchObject({ ok: false, error: expect.stringContaining('not over') }); expect(await other).toMatchObject({ status: 409, code: 'not-live', why: 'failed', error: 'the host could not load the session; a2a/plugin.log on it says why' }); expect([read, h.said()]).toEqual([[], []])
})

it('is done, although whoever waited for it could not have it loaded', async () => {
  const h = await resettable(), plugin = held(h, 'after'); await h.reset(); await plugin.there; const work = h.route('count the boxes'); await pause()
  // The reset loads it once for what hung on it; for the others it is loaded after that.
  h.controller.resolveAgent.mockImplementationOnce(async () => { h.load(); return { agent: h.has.agent } }).mockImplementationOnce(async () => { throw new Error('no room for it now') }); plugin.go()
  expect(await h.over()).toMatchObject({ step: 'done', missing: [] }); expect(await work).toMatchObject({ ok: false, error: expect.stringContaining('no room') })
})

it.each(['before', 'after'] as const)('has work that is called off meanwhile not come back, when that is %s the log is emptied', async when => {
  const h = await resettable(), { task_id } = await h.route('count the boxes'), plugin = held(h, when)
  await h.reset({ queue: 'keep' }); await plugin.there; const off = h.call('POST', 'tasks/cancel', { task_id, reason: 'not needed' }); await pause(); plugin.go()
  expect(await h.over()).toMatchObject({ step: 'done', missing: [] }); expect(await off).toMatchObject({ removed: true, steered: false }); expect(h.said()).toEqual([])
})

it('shows its owner what waits for it when it is over, and takes it back then', async () => {
  const h = await resettable(); h.has.put('next-turn', words('w1', 'then this', 'user')); h.has.put('next-turn', words('w2', 'and that', 'user'))
  const plugin = held(h, 'after'); await h.reset({ queue: 'keep' }); await plugin.there
  const seen = h.queue(), back = h.takeBack('w1'); await pause(); plugin.go()
  expect((await seen).items.map(({ key }: { key: string }) => key)).toEqual(['w1', 'w2']); expect(await back).toMatchObject({ status: 200, withdrawn: true }); expect(h.said()).toEqual(['and that'])
})

it.each(['idle', 'running'])('is not nudged before it has back what it had (%s when that is due)', async status => {
  const h = await resettable({ asyncNudgeDelayMs: 60, teamScope: false }), prompt = vi.fn(async () => ({ accepted: true })); Object.assign(h.controller, { prompt })
  let go = (): void => {}; h.llm.resolveCallConfig.mockImplementationOnce(() => new Promise<void>(open => { go = open }))
  await comes(h, 'count the boxes')
  await h.reset({ queue: 'keep' }); await until(() => { expect(h.llm.resolveCallConfig).toHaveBeenCalled() }); h.has.agent.status = status; await pause(300)
  expect([h.said(), prompt.mock.calls]).toEqual([[], []]); h.has.agent.status = 'idle'; go(); expect(await h.over()).toMatchObject({ step: 'done' }); expect(h.said()).toEqual(['count the boxes'])
})

it('answers a call that waited over the reset with what the session said to it', async () => {
  const h = await resettable(), old = h.has.agent.session.events, log = (type: string, data: object, events = h.has.agent.session.events): void => { events.push({ type, time: 1, data }) }
  for (let n = 0; n < 40; n++) log('assistant/message', { message: { content: [{ type: 'text', text: 'long ago' }] } })
  const call = h.route('count the boxes', {}); await until(() => { expect(h.said()).toEqual(['count the boxes']) })
  // The host has it as another one afterwards, with the new log.
  const empty = h.plugin.sessionResetExecute.getMockImplementation()!; h.plugin.sessionResetExecute.mockImplementationOnce(async asked => { const done = await empty(asked); Object.assign(h.has, { agent: { ...h.has.agent, session: { events: [], header: { cwd: '/work' } } } }); for (let n = 0; n < 40; n++) log('assistant/message', { message: { content: [{ type: 'text', text: 'long ago' }] } }, old); return done })
  await h.reset({ queue: 'keep' }); expect(await h.over()).toMatchObject({ step: 'done', missing: [] })
  const [work] = h.has.agent.inbox.nextTurn.splice(0)
  log('turn/start', {}); log('user/message', { content: work!.content }); log('assistant/message', { message: { content: [{ type: 'text', text: '42 boxes' }] } }); log('turn/end', { reason: { kind: 'completed' } })
  h.node.ctx.emit('agent/status' as never, { agent: h.has.agent, status: 'idle' } as never)
  expect(await call).toMatchObject({ ok: true, reply: '42 boxes', task_status: 'TASK_STATE_COMPLETED' })
})

it('passes over the schedules of a host whose own look at them was there first', async () => {
  class Tools extends ToolRuntime {
    constructor(ctx: Context) {
      super(ctx)
      const on = ctx.on.bind(ctx) as unknown as (name: string, listener: (_: object, next: () => Promise<Activity>) => Promise<Activity>) => void
      on('workspace/session-activity', async (_, next) => [{ kind: 'schedule', items: [{ id: 's2', label: 'every evening' }] }, ...await next()])
    }
  }
  const h = await resettable({ Tools: Tools as typeof ToolRuntime }); expect((await h.look()).schedules).toEqual(['every evening', 'every morning'])
  await h.reset(); expect(await h.over()).toMatchObject({ step: 'done' })
})

it('leaves one that sleeps alone when the host is set never to load it, and so does whoever speaks to it', async () => {
  const h = await resettable({ home: known(), stored: {}, wakeExcludeSessions: [HAS] }), no = { code: 'not-live', why: 'excluded', next: expect.stringMatching(/wakeExcludeSessions.*runs out of memory/) }
  expect(await h.look()).toMatchObject({ can: false, ...no }); expect(await says(h, 'go on')).toMatchObject({ status: 409, ...no }); expect(h.controller.resolveAgent).not.toHaveBeenCalled()
})

it('leaves one that sleeps alone when there is no room to load it: that takes what loading it does', async () => {
  const h = await resettable({ home: known(), stored: {}, wakeMemoryBudgetMiB: 3_000 }), MiB = 2 ** 20
  h.node.ctx.provide('a2aWakeMemoryReader' as never, (() => ({ rss: 900 * MiB, heapUsed: 4_200 * MiB, heapSizeLimit: 4_288 * MiB })) as never); h.controller.resolveAgent.mockClear()
  const no = { code: 'not-live', why: 'memory', error: expect.stringContaining('4200.0 MiB'), next: expect.stringMatching(/have gone to sleep.*runs out of memory/) }
  expect(await h.look()).toEqual({ status: 200, ok: true, id: HAS, can: false, ...no }); expect(await h.reset()).toEqual({ status: 409, ok: false, ...no })
  for (const never of [h.observeSession, h.controller.resolveAgent, h.plugin.sessionResetExecute]) expect(never).not.toHaveBeenCalled()
  // The one that is loaded needs no more of it.
  h.load(); expect(await h.look()).toMatchObject({ can: true })
})

it('says so when the host has no plugin for it', async () => {
  const h = await resettable()
  h.plugin.version = '0.13.7'
  expect(await h.look()).toMatchObject({ can: false, code: 'no-reset-plugin', error: expect.stringContaining('0.13.8'), next: expect.stringContaining('dsh-session-inplace-reset') }); expect(await h.reset()).toMatchObject({ status: 501, code: 'no-reset-plugin' })
})

it('knows after a restart of the host that one was not over', async () => {
  const home = tmpHome(), kept = join(home, 'a2a', 'session-resets.json'); mkdirSync(join(home, 'a2a'))
  writeFileSync(kept, JSON.stringify({ [HAS]: { operation: 'o1', at: 1, step: 'log', missing: [{ what: 'model', was: 'p small' }] } }))
  const h = await resettable({ home })
  expect((await h.look()).last).toEqual({ operation: 'o1', at: 1, step: 'failed', endedAt: expect.any(Number), error: expect.stringContaining('the host stopped'), missing: [{ what: 'model', was: 'p small' }] })
  await h.reset(); await h.over(); expect((JSON.parse(readFileSync(kept, 'utf8')) as Record<string, unknown>)[HAS]).toMatchObject({ step: 'done' })
})

it('does not say after a restart that something is gone which is there', async () => {
  const before = await resettable(), left = words('w1', 'then this', 'user'); before.has.put('next-turn', left)
  const plugin = held(before, 'before'); await before.reset({ queue: 'keep' }); await plugin.there
  const home = tmpHome(); mkdirSync(join(home, 'a2a')); writeFileSync(join(home, 'a2a', 'session-resets.json'), readFileSync(join(before.home, 'a2a', 'session-resets.json'), 'utf8')); plugin.go(); await before.over()
  const h = await resettable({ home }); h.has.put('next-turn', left); h.has.agent.status = 'running'
  expect(await h.look()).toMatchObject({ can: false, code: 'busy', last: { step: 'failed', error: expect.stringContaining('the host stopped'), missing: [] } }); h.has.agent.status = 'idle'
  expect(await h.look()).toMatchObject({ permission: 'read-only', plan: true, queued: 1, last: { missing: [] } })
})

it('what is kept about its goal for a restart goes with the log', async () => {
  const h = await resettable({ goalPickupOnRestart: true } as never), kept = (): string[] => { try { return Object.keys(JSON.parse(readFileSync(join(h.home, 'a2a', 'goal-pickup.json'), 'utf8')) as object) } catch { return [] } }
  Object.assign(h.node.ctx.get('goals' as never) as object, { get: () => ({ id: 'g1', revision: 1, phase: 'active', activation: 'armed' }) }); Object.assign(h.has.agent.session, { id: HAS })
  h.node.ctx.emit('session/event', h.has.agent.session as never, { type: 'turn/start', seq: 1, time: Date.now(), data: { turn: 1 } } as never)
  expect(kept()).toEqual([HAS])
  Object.assign(h.node.ctx.get('goals' as never) as object, { get: () => undefined })
  await h.reset(); expect(await h.over()).toMatchObject({ step: 'done' })
  expect(kept()).toEqual([])
})
