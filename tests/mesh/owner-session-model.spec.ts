// @vitest-environment node
/** The owner chooses the model of a session: who may, on which sessions, and what of a host it takes. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { issueOwnerDelegate, OWNER_DELEGATE_HEADER } from '../../src/superagent/host/owner-delegate.ts'
import { bootNode, tmpHome } from './harness.ts'
import { HAS, host, known } from './owner-sessions.ts'

it('requires the control key and owner proof before it says that this host has no such thing, and writes that down', async () => {
  const home = tmpHome()
  const id = 'session-0123456789abcdef'
  const key = 'fixture-control-key'
  const dir = join(home, 'a2a')
  mkdirSync(dir, { recursive: true })
  const { token } = issueOwnerDelegate(join(dir, 'owner-delegates.json'), 'fixture', 1, {
    read: () => undefined, write: writeFileSync, now: () => new Date(),
    random: () => ({ id: 'fixture', token: 'fixture-owner-delegate' }),
  })
  const node = await bootNode({ name: 'seat-model-refusal', session: 'seat-model-refusal', team: 'test', home, apiKey: key, agentId: id, initialStatus: 'idle', sessionNodes: true, silent: true })
  try {
    async function post(path: string, body: object, headers: Record<string, string>) {
      return fetch(node.baseUrl + '/__dsh_a2a/' + path, {
        method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
      })
    }
    expect((await post('join', { id }, { 'x-api-key': key })).status).toBe(200)
    const request = { id, provider: 'provider', model: 'model' }
    expect((await post('user/session/model', request, { [OWNER_DELEGATE_HEADER]: token })).status).toBe(401)
    const withoutOwner = await post('user/session/model', request, { 'x-api-key': key })
    expect(withoutOwner.status).toBe(503)
    expect(await withoutOwner.json()).toMatchObject({ code: 'owner-auth-unavailable' })
    const response = await post('user/session/model', request, { 'x-api-key': key, [OWNER_DELEGATE_HEADER]: token })
    expect(response.status).toBe(501)
    expect(await response.json()).toMatchObject({ ok: false, code: 'no-model-api' })
    expect(node.steered).toEqual([])
    const lines = readFileSync(join(dir, 'owner-delegates-audit.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as object)
    expect(lines).toEqual([expect.objectContaining({ action: 'model', target: id, outcome: 'refused', code: 'no-model-api' })])
  } finally { await node.dispose() }
})

const LISTED = { groups: [{ id: 'near', models: [{ id: 'm-1', name: 'One' }, { id: 'm-2', name: 'Two', reasoning: { efforts: [{ id: 'low', name: 'Low' }] } }] }], failures: [] }

it('is for whoever may choose models: looking loads nothing, and a session that sleeps is loaded to be given one', async () => {
  const h = await host({ home: known(), stored: {}, values: { modelSelection: { lastUsed: null, next: { provider: 'near', model: 'm-1' } } } }), path = `user/session/model?id=${HAS}`
  const runsOn = (choice: object): void => { Object.assign(h.has.agent, { model: { current: () => choice } }) }, selectModel = vi.fn(async ({ sessionId: _, ...choice }: { sessionId: string }) => { runsOn(choice) })
  runsOn({ provider: 'near', model: 'm-1' })
  const row = async (): Promise<{ can: string[] }> => (await h.call('GET', 'user/sessions')).sessions.find((one: { id: string }) => one.id === HAS)
  expect((await row()).can).not.toContain('model'); Object.assign(h.controller, { modelCatalog: async () => LISTED, selectModel }); expect((await row()).can).toContain('model')
  const chooses = h.token('session.model'), other = h.token('session.list', 'session.read', 'session.prompt', 'session.stop', 'session.queue', 'session.reset'), two = { id: HAS, provider: 'near', model: 'm-2', effort: 'low' }
  for (const refused of [await h.call('GET', path, undefined, other), await h.call('POST', 'user/session/model', two, other)]) expect(refused).toMatchObject({ status: 403, code: 'owner-delegate-scope' })
  expect(await h.call('GET', 'user/sessions', undefined, chooses)).toMatchObject({ status: 403 })
  h.controller.resolveAgent.mockClear()
  expect(await h.call('GET', path, undefined, chooses)).toMatchObject({ status: 200, current: { provider: 'near', model: 'm-1' }, models: [{ id: 'm-1', efforts: [] }, { id: 'm-2', efforts: [{ id: 'low', name: 'Low' }] }] })
  expect(h.controller.resolveAgent).not.toHaveBeenCalled()
  expect(await h.call('POST', 'user/session/model', two, chooses)).toEqual({ status: 200, ok: true, id: HAS, was: { provider: 'near', model: 'm-1' }, current: { provider: 'near', model: 'm-2', effort: 'low' } })
  expect(h.controller.resolveAgent).toHaveBeenCalledTimes(1); expect(selectModel.mock.calls).toEqual([[{ sessionId: HAS, provider: 'near', model: 'm-2', reasoningEffort: 'low' }]]); expect(h.has.heard()).toEqual([])
  // A request whose body says nothing leaves a line too.
  expect((await fetch(`${h.node.baseUrl}/__dsh_a2a/user/session/model`, { method: 'POST', headers: { 'X-DSH-Owner-Delegate': chooses, 'Content-Type': 'application/json' }, body: '{' })).status).toBe(400)
  await vi.waitFor(() => { expect(h.audit().at(-1)).toMatchObject({ action: 'model', outcome: 'refused', code: 'bad-body' }) })
})

it('says of a session that was loaded and rests again what it runs on now, not what the list said before', async () => {
  const h = await host({ home: known(), stored: {} }), path = `user/session/model?id=${HAS}`, page = async (): Promise<object> => (await h.call('GET', `user/session?id=${HAS}&format=events`)).now
  let runs = 'm-1', open: (() => void) | undefined
  const list = (): Promise<never> => { const items = [{ sessionId: HAS, projections: { values: { modelSelection: { lastUsed: null, next: { provider: 'near', model: runs } } } } }]; return new Promise(resolve => { if (runs === 'm-1') resolve({ items } as never); else open = () => { resolve({ items } as never) } }) }
  Object.assign(h.controller, { list, modelCatalog: async () => LISTED, selectModel: vi.fn() })
  expect((await h.call('GET', path)).current).toEqual({ provider: 'near', model: 'm-1' }); expect(await page()).toEqual({ state: 'idle', model: 'm-1' })
  h.load(); runs = 'm-2'; h.unload()
  // The page does not wait for the list and says what it knows; who chooses waits for it.
  expect(await page()).toEqual({ state: 'idle' })
  const asked = h.call('GET', path); await vi.waitFor(() => { expect(open).toBeDefined() })
  const until = Date.now() + 5_000; let current: unknown; void asked.then(answer => { current = answer.current })
  while (current === undefined && Date.now() < until) { open?.(); await new Promise(resolve => setTimeout(resolve, 10)) }
  expect(current).toEqual({ provider: 'near', model: 'm-2' }); expect(await page()).toEqual({ state: 'idle', model: 'm-2' })
  // A list that cannot be read: the models all the same, and nothing of the one it has.
  h.load(); Object.assign(h.controller, { list: async () => { throw new Error('no list now') } }); h.unload()
  const lame = await h.call('GET', path); expect(lame).toMatchObject({ status: 200, models: [{ id: 'm-1' }, { id: 'm-2' }] }); expect(lame).not.toHaveProperty('current')
})

it('gives the team page the list of a newer host too', async () => {
  const h = await host({ superagent: true }), listed = async (): Promise<unknown> => await (await fetch(`${h.node.baseUrl}/__dsh_a2a/superagent/models`)).json()
  expect(await listed()).toMatchObject({ ok: false, code: 'no-service' })
  h.node.ctx.provide('modelController' as never, { catalog: async () => LISTED } as never); expect(await listed()).toEqual(LISTED)
})
