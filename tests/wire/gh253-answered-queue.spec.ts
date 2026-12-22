// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { bootNode, runContext, tmpHome, type MeshNode } from '../mesh/harness.ts'
import { CliDepositStore } from '../../src/cli-deposit.ts'
import { signCard } from '../../src/card.ts'
const ID = 'session-0123456789abcdef', TEAM = 'dsh/01234567', CLI = 'answer-cli/aabbccddeeff0011'
const nodes: MeshNode[] = []
afterEach(async () => { vi.restoreAllMocks(); for (const n of nodes.splice(0)) await n.dispose(); vi.unstubAllGlobals() })
const post = async (n: MeshNode, path: string, body: unknown): Promise<any> => await fetch(n.baseUrl + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json())
const state = async (n: MeshNode): Promise<any> => await fetch(n.baseUrl + '/__dsh_a2a/state').then(r => r.json())
async function setup(extra: Record<string, unknown> = {}) {
  vi.stubGlobal('WebSocket', function () { throw Error('no socket') })
  const n = await bootNode({ name: 'target', session: 'answered-queue', team: 'dsh', sessionNodes: true, settlementAuth: 'enforce', teamScope: true, ...extra } as never)
  nodes.push(n)
  const agent = n.agents.agent! as any
  agent.steer = (payload: any) => { n.steered.push(payload); agent.session.events.push({ type: 'user/message', data: { content: typeof payload === 'string' ? [{ type: 'text', text: payload }] : payload.content } }) }
  await post(n, '/__dsh_a2a/join', { id: ID })
  await post(n, '/__dsh_a2a/canvas', { action: 'create', name: 'ops' })
  for (const id of [ID, CLI]) await post(n, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id })
  const original = CliDepositStore.prototype.deposit
  let store: CliDepositStore | undefined
  const capture = vi.spyOn(CliDepositStore.prototype, 'deposit').mockImplementation(function(this: CliDepositStore, card: string) { store = this; return original.call(this, card) })
  const { privateKey } = generateKeyPairSync('ed25519')
  const card = JSON.stringify(signCard({ name: 'answer-cli', session: 'cli-answer', team: CLI, capabilities: { route: true, async: true }, expiresAt: Date.now() + 172800000 }, privateKey))
  expect((await post(n, '/__dsh_a2a/cli-deposit', { action: 'publish', card })).ok).toBe(true)
  capture.mockRestore()
  const expire = () => { const row = store!.get(CLI)!; (row as { expiresAt: number }).expiresAt = Date.now() - 1; expect(store!.get(CLI)).toBeUndefined() }
  const dispatch = async (task: string) => await post(n, '/a2a/direct', { team: TEAM, caller_session: 'dsh', callback: CLI, task_id: task, message: 'work ' + task, wait: false })
  return { n, agent, expire, dispatch }
}
/** Another session of the host, on the network and on these canvases. */
async function another(n: MeshNode, agent: Agent, canvases: string[], id = 'session-8888888811112222') {
  const other = { id: SessionId(id), session: { events: [] }, steer() {}, followup: vi.fn() } as unknown as Agent
  const before = n.agents.roots().filter(root => root !== agent)
  n.agents.roots = () => [agent, ...before, other]
  n.ctx.emit('agent/created', { agent: other })
  await post(n, '/__dsh_a2a/join', { id: String(other.id) })
  for (const name of canvases) await post(n, '/__dsh_a2a/canvas', { action: 'add-member', name, id: String(other.id) })
  return other
}
const route = async (n: MeshNode, from: Agent, team: string) => await n.ctx.tools.get('a2a_route')!.execute({ team, message: 'one more request', async: true }, runContext(from)) as { ok: boolean; code?: number; error?: string; next?: string }
describe('#253 answered work is not queued, but remains owed', () => {
  // Scope routing off in the #282 cases: they target the queue gate on the model-tool path, not the scope gate.
  it('#282 S1: a model a2a_route into a full queue returns -32009 with one next step', async () => {
    const { n, agent, dispatch } = await setup({ teamScope: false })
    for (let i = 0; i < 3; i++) expect((await dispatch('next-' + i)).delivered).toBe(true)
    const other = await another(n, agent, ['ops'])
    const refused = async (team: string) => {
      const result = await route(n, other, team)
      expect(result).toMatchObject({ ok: false, code: -32009 })
      expect(result.next).toContain('wait for a receipt from the target')
      // That one reason is all it says: neither that nobody publishes the team, nor to try another member of it.
      expect(result.error).toMatch(/^target-queue-full /)
      expect(result.error).not.toMatch(/not published|no live or wakeable/)
    }
    await refused(TEAM)
    for (let i = 0; i < 3; i++) expect((await route(n, other, 'dsh/canvas/ops')).ok).toBe(true)
    await refused('dsh/canvas/ops')
  })
  it('#282 S1: nobody is told to wait for what the sender owes itself, or for one who is archived or left', async () => {
    const { n, agent } = await setup({ teamScope: false })
    const registry = { archivedSessionIds: [] as string[] }, PAIR = 'dsh/canvas/pair'
    n.ctx.provide('workspaceRegistry', registry as never)
    await post(n, '/__dsh_a2a/canvas', { action: 'create', name: 'pair' })
    await post(n, '/__dsh_a2a/canvas', { action: 'add-member', name: 'pair', id: ID })
    const other = await another(n, agent, ['pair'])
    for (let i = 0; i < 3; i++) expect((await route(n, other, PAIR)).ok).toBe(true)
    expect((await route(n, other, PAIR)).code).toBe(-32009)
    // The three are the first one's own: the other member of the canvas is free to take what it asks.
    expect(await route(n, agent, PAIR)).toMatchObject({ ok: true })

    registry.archivedSessionIds = [ID]
    const into = async (team: string) => { const result = await route(n, other, team); expect(result.ok).toBe(false); expect(result.error).not.toContain('target-queue-full'); return result }
    for (const team of [TEAM, PAIR]) expect((await into(team)).error).toContain('it is archived')

    registry.archivedSessionIds = []
    await post(n, '/__dsh_a2a/leave', { id: ID })
    expect(await into(PAIR)).toMatchObject({ code: -32004, error: expect.stringContaining('no live or wakeable member besides the initiating session') })
    expect(await into(TEAM)).toMatchObject({ code: -32004, error: expect.stringContaining('is not published by any configured peer') })
  })
  it('#282 S1: what an archived member still holds is no queue of the one who can take the message, asked here or from another host', async () => {
    const { n, agent, dispatch } = await setup({ teamScope: false, wakeExcludeSessions: [ID] })
    const registry = { archivedSessionIds: [] as string[] }
    n.ctx.provide('workspaceRegistry', registry as never)
    const OPS = 'dsh/canvas/ops'
    const inbound = async (task: string, team: string) => await post(n, '/a2a/direct', { team, caller_session: 'dsh', callback: CLI, task_id: task, message: 'work ' + task, wait: false })
    const free = await another(n, agent, [])
    for (let i = 0; i < 3; i++) expect((await inbound('held-' + i, OPS)).delivered).toBe(true)
    expect((await inbound('full', OPS)).code).toBe(-32009)

    // Nobody else is on the canvas: the answer is why this one takes nothing, not to wait for it.
    registry.archivedSessionIds = [ID]
    for (const team of [TEAM, OPS]) expect((await inbound('archived-' + team.slice(-3), team)).error).toContain('it is archived')

    await post(n, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: String(free.id) })
    expect((await inbound('taken', OPS)).delivered).toBe(true)
    const third = await another(n, agent, ['ops'], 'session-9999999911112222')
    expect(await route(n, third, OPS)).toMatchObject({ ok: true })
    expect(free.followup).toHaveBeenCalledTimes(2)
    registry.archivedSessionIds = []
    expect((await dispatch('restored')).code).toBe(-32009)

    // Nor is what one holds who is not loaded and never to be woken (`wakeExcludeSessions`).
    n.agents.roots = () => [free, third]
    n.ctx.emit('agent/disposed', { agent })
    expect((await dispatch('never-woken')).error).toContain('is excluded from automatic/route wake')
    expect((await inbound('taken-too', OPS)).delivered).toBe(true)
    // One who asks a canvas with nobody else on it reads the reason as well.
    await post(n, '/__dsh_a2a/canvas', { action: 'create', name: 'two' })
    for (const id of [ID, String(third.id)]) await post(n, '/__dsh_a2a/canvas', { action: 'add-member', name: 'two', id })
    expect((await route(n, third, 'dsh/canvas/two')).error).toContain('is excluded from automatic/route wake')
  })
  it('#224: the process team has the queue of the session that takes what it is sent, and none for what that one sends', async () => {
    const { n, agent } = await setup({ teamScope: false })
    const inbound = async (task: string) => await post(n, '/a2a/direct', { team: 'dsh', caller_session: 'dsh', callback: CLI, task_id: task, message: 'work ' + task, wait: false })
    for (let i = 0; i < 3; i++) expect((await inbound('held-' + i)).delivered).toBe(true)
    expect((await inbound('full')).code).toBe(-32009)

    // A file it sends there would come home to it: that is what it is told, not to wait for a receipt of its own.
    const file = join(tmpHome(), 'note.txt')
    writeFileSync(file, 'x')
    const initiator = vi.spyOn(n.agents, 'requireInitiator').mockReturnValue(agent)
    const sent = await n.ctx.tools.get('a2a_file_send')!.execute({ team: 'dsh', paths: [file] }, runContext(agent))
    expect(sent).toMatchObject({ ok: false, error: expect.stringContaining('Self-route refused') })
    initiator.mockRestore()

    const next = await another(n, agent, [])
    n.agents.roots = () => [next]
    expect((await inbound('for-the-next')).delivered).toBe(true)
  })
  it('gh#198: with a damaged ledger a receipt still reaches a mailbox here, and reads as sent', async () => {
    const home = tmpHome()
    mkdirSync(join(home, 'a2a'), { recursive: true })
    writeFileSync(join(home, 'a2a', 'tasks.json'), JSON.stringify({ tasks: [], archived: [], taskDeliveries: 'damaged' }))
    const { n, agent } = await setup({ teamScope: false, home })
    const sent = await n.ctx.tools.get('a2a_route')!.execute({ team: CLI, message: '[A2A receipt] task some-task done' }, runContext(agent))
    expect(sent).toMatchObject({ ok: true, receipt: 'mailbox' })
  })
  it('#282 S1: a full member that is not loaded is not loaded to be asked', async () => {
    const { n, agent, dispatch } = await setup({ teamScope: false })
    const resolveAgent = vi.fn(async () => ({ agent }))
    n.ctx.provide('sessionController', { resolveAgent } as never)
    const other = await another(n, agent, ['ops'])
    for (let i = 0; i < 3; i++) expect((await dispatch('held-' + i)).delivered).toBe(true)
    n.agents.roots = () => [other]
    n.ctx.emit('agent/disposed', { agent })
    expect(await route(n, other, TEAM)).toMatchObject({ code: -32009 })
    expect((await dispatch('full')).code).toBe(-32009)
    expect(resolveAgent).not.toHaveBeenCalled()
  })
  it('an expired CLI prevents receipt delivery while finals release capacity and preserve pending rows', async () => {
    const { n, agent, expire, dispatch } = await setup()
    for (let i = 0; i < 3; i++) expect((await dispatch('auto-' + i)).delivered).toBe(true)
    expect((await dispatch('auto-full')).code).toBe(-32009)
    expire()
    n.agents.roots = () => [] // no owner receiver; block its dispatch before correlation below
    // Simulate both receipt lanes unavailable without changing receipt settlement rules.
    const get = n.ctx.get
    vi.spyOn(n.ctx, 'get').mockImplementation(function(this: any, name: string) { return name === 'webServer' ? undefined : get.call(this, name as never) } as never)
    agent.session.events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'all consumed work answered' }] } } })
    n.ctx.emit('agent/status', { agent, status: 'idle' })
    await vi.waitFor(async () => {
      const s = await state(n), rows = s.tasks.filter((row: any) => row.taskId.startsWith('auto-'))
      expect(rows).toHaveLength(3)
      expect(rows.every((row: any) => row.status === 'pending' && typeof row.answeredAt === 'number')).toBe(true)
      expect(s.sessions.find((row: any) => row.id === ID).queued).toBe(0)
      expect(s.conservation.conserved).toBe(true)
    })
    expect((await dispatch('auto-new')).delivered).toBe(true)
    expect((await state(n)).sessions.find((row: any) => row.id === ID).queued).toBe(1)
  })
  it('an unrelated final and the host timeout placeholder do not answer unconsumed work', async () => {
    const { n, agent, dispatch } = await setup({ flushTimeoutMs: 30 })
    agent.steer = (payload: unknown) => { n.steered.push(payload) } // not consumed in the session log
    expect((await dispatch('unconsumed')).delivered).toBe(true)
    agent.session.events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'another turn final' }] } } })
    n.ctx.emit('agent/status', { agent, status: 'idle' })
    await new Promise(resolve => setTimeout(resolve, 80)) // past the deliberate host placeholder deadline
    const s = await state(n)
    expect(s.tasks.find((row: any) => row.taskId === 'unconsumed')).toMatchObject({ status: 'pending' })
    expect(s.tasks.find((row: any) => row.taskId === 'unconsumed').answeredAt).toBeUndefined()
    expect(s.sessions.find((row: any) => row.id === ID).queued).toBe(1)
  })

  it('only the receiving target can mark a failed manually attempted receipt as answered', async () => {
    const { n, agent, expire, dispatch } = await setup()
    expect((await dispatch('manual')).delivered).toBe(true)
    expire()
    const other = { id: SessionId('session-9999999911112222'), session: { events: [] }, steer() {} } as unknown as Agent
    n.agents.roots = () => [agent, other]
    n.ctx.emit('agent/created', { agent: other })
    await post(n, '/__dsh_a2a/join', { id: String(other.id) })
    await post(n, '/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: String(other.id) })
    const receipt = { team: CLI, message: '[A2A receipt] task manual answered', async: true }
    await n.ctx.tools.get('a2a_route')!.execute(receipt, runContext(other))
    expect((await state(n)).tasks.find((row: any) => row.taskId === 'manual').answeredAt).toBeUndefined()
    const result = await n.ctx.tools.get('a2a_route')!.execute(receipt, runContext(agent)) as { ok: boolean }
    expect(result.ok).toBe(false)
    const s = await state(n)
    expect(s.tasks.find((row: any) => row.taskId === 'manual')).toMatchObject({ status: 'pending', answeredAt: expect.any(Number) })
    expect(s.sessions.find((row: any) => row.id === ID).queued).toBe(0)
    expect(s.conservation.conserved).toBe(true)
    const runtime = n.ctx.get('tools') as any
    const resultView = await runtime.execute({ name: 'a2a_tasks', arguments: {}, agent, signal: new AbortController().signal, callId: 'answered-schema' })
    expect(resultView.isError, JSON.stringify(resultView.error)).not.toBe(true)
    expect(resultView.value.tasks.find((row: any) => row.taskId === 'manual').answeredAt).toEqual(expect.any(Number))
  })
})
