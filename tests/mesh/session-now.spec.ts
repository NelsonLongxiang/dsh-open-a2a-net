// @vitest-environment node
/** How a session stands, beside its newest page: what the host's own list knows of one that is not loaded, and what it knows of any that is. */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { expect, it, onTestFinished, vi } from 'vitest'
import { postJson } from './harness.ts'
import { asleep, HAS, host } from './owner-sessions.ts'

it('names the model of a session that is not loaded as the host has it on its list, unless its log says one', async () => {
  const h = await asleep({ values: { modelSelection: { lastUsed: { provider: 'p', model: 'before' }, next: { provider: 'p', model: 'chosen', reasoningEffort: 'high' } } } })
  const newest = async (): Promise<unknown> => (await h.call('GET', `user/session?id=${HAS}&format=events`)).now
  expect(await newest()).toEqual({ state: 'idle', model: 'chosen', effort: 'high' })
  appendFileSync(join(h.home, 'sessions', 'x', HAS, 'session.jsonl'), `${JSON.stringify({ type: 'model/selection', seq: 1, time: 2, data: { provider: 'p', model: 'said there' } })}\n`)
  expect(await newest()).toEqual({ state: 'idle', model: 'said there' })
})

it('does not name the model the list had before the session was loaded: another may have been chosen since', async () => {
  const values = (model: string): object => ({ modelSelection: { next: { provider: 'p', model } } }), h = await asleep({ values: values('before') })
  const newest = async (): Promise<unknown> => (await h.call('GET', `user/session?id=${HAS}&format=events`)).now
  expect(await newest()).toEqual({ state: 'idle', model: 'before' })
  Object.assign(h.controller, { list: async () => ({ items: [{ sessionId: HAS, projections: { values: values('since') } }] }) })
  h.load(); h.unload(); expect(await newest()).toEqual({ state: 'idle' })
  // A minute later the list is read again.
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61_000 }); onTestFinished(() => { vi.useRealTimers() })
  await vi.waitFor(async () => { expect(await newest()).toEqual({ state: 'idle', model: 'since' }) })
})

it('says that a session is at work whether it has joined the network or not', async () => {
  const h = await host(), stranger = 'session-dddddddd77778888', apart = 'session-cccccccc55556666', page = async (id: string): Promise<unknown> => (await h.call('GET', `user/session?id=${id}&format=events`)).now
  const wrote = (id: string): void => { mkdirSync(join(h.home, 'sessions', 'x', id), { recursive: true }); writeFileSync(join(h.home, 'sessions', 'x', id, 'session.jsonl'), `${JSON.stringify({ type: 'model/selection', seq: 0, time: 1, data: { provider: 'p', model: 'in its log' } })}\n`) }
  const joined = await h.add(stranger), never = h.begin(apart); for (const id of [HAS, stranger, apart]) wrote(id)
  for (const { agent } of [joined, never, h.has]) { agent.session.events.push({ type: 'turn/start', time: 5 }); Object.assign(agent, { model: { current: () => ({ provider: 'p', model: 'in use' }) } }) }
  const works = { state: 'working', since: 5, activeAt: 5, model: 'in use' }
  for (const id of [HAS, stranger, apart]) expect(await page(id)).toEqual(works)
  // It leaves the network: it is as loaded and as busy as before.
  await postJson(h.node.baseUrl, '/__dsh_a2a/leave', { id: stranger })
  expect((await h.call('GET', 'user/sessions')).sessions.map(({ id }: { id: string }) => id)).not.toContain(stranger); expect(await page(stranger)).toEqual(works)
})

it('a session whose turn waits for a person has stopped, and whoever may read it is told what for, until somebody has answered or it is taken back', async () => {
  let answer!: (value: unknown) => void
  // DSH's own page was there before this plugin and answers by itself: nobody that comes after it is asked.
  class Tools extends ToolRuntime {
    constructor(ctx: Context) { super(ctx); const on = ctx.on.bind(ctx) as unknown as (name: string, page: () => Promise<unknown>) => void; for (const name of ['user-questions/request', 'approval/request']) on(name, () => new Promise(go => { answer = go })) }
  }
  const h = await host({ Tools: Tools as typeof ToolRuntime }), list = h.token('session.list')
  const asks = (name: string, request: object): Promise<unknown> => (h.node.ctx as unknown as { waterfall(...args: unknown[]): Promise<unknown> }).waterfall(name, { agent: h.has.agent, ...request }, () => Promise.reject(new Error('nobody is there')))
  const row = async (delegate?: string): Promise<Record<string, unknown>> => (await h.call('GET', 'user/sessions', undefined, delegate)).sessions.find(({ id }: { id: string }) => id === HAS)
  h.has.agent.session.events.push({ type: 'turn/start', time: 5 }); const works = { state: 'working', since: 5, activeAt: 5 }; expect(await row()).toMatchObject(works)
  const question = asks('user-questions/request', { questions: [{ id: 'q1', question: 'the left\n  or the right?' }, { id: 'q2', question: 'how many?' }] })
  expect(await row()).toMatchObject({ state: 'stopped', why: 'dialog', status: 'running', waiting: [{ what: 'the left or the right? / how many?', since: expect.any(Number) }] })
  // Whoever may only see which sessions there are sees that it has stopped for somebody, not for what.
  const seen = await row(list); expect(seen).toMatchObject({ state: 'stopped', why: 'dialog' }); for (const field of ['waiting', 'since', 'activeAt']) expect(seen, field).not.toHaveProperty(field)
  answer({ answers: [] }); expect(await question).toEqual({ answers: [] })
  expect(await row()).toMatchObject(works); expect(await row()).not.toHaveProperty('waiting')
  // Leave for a tool. The person stops the turn: the page may keep what it shows, the session waits for nobody.
  const stopped = new AbortController(); void asks('approval/request', { toolName: 'bash', callId: 'c1', reason: 'to use the net', signal: stopped.signal })
  expect(await row()).toMatchObject({ why: 'dialog', waiting: [{ what: 'bash: to use the net', since: expect.any(Number), call: 'c1' }] })
  stopped.abort(); expect(await row()).toMatchObject(works)
  // Nothing of it is on what other hosts and the network's own page read.
  void asks('approval/request', { toolName: 'bash', reason: 'for the owner alone' }); expect(JSON.stringify(await h.state())).not.toContain('for the owner alone'); expect(JSON.stringify(await row())).toContain('for the owner alone')
})

it('knows of an answer that is still coming in when a piece of it last came', async () => {
  const h = await host(), row = async (): Promise<Record<string, unknown>> => (await h.call('GET', 'user/sessions')).sessions.find(({ id }: { id: string }) => id === HAS)
  h.has.agent.session.events.push({ type: 'turn/start', time: 5 }); expect(await row()).toMatchObject({ since: 5, activeAt: 5 })
  const from = Date.now(); h.node.ctx.emit('agent/assistant-stream', { agent: h.has.agent, frame: {} } as never)
  const { activeAt } = await row(); expect(activeAt).toBeGreaterThanOrEqual(from); expect(activeAt).toBeLessThanOrEqual(Date.now())
  // What was heard of it before it was unloaded says nothing of it when it is loaded again.
  h.unload(); h.load(); expect(await row()).toMatchObject({ since: 5, activeAt: 5 })
})
