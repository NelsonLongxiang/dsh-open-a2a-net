/** A host whose sessions are as DSH has them, for the cases in which its owner sees to them. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, vi } from 'vitest'
import { bootNode, postJson, tmpHome, type MeshNode } from './harness.ts'
import { issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import type { OwnerAction } from '../../src/superagent/host/owner-delegate-scope.ts'

beforeEach(() => { vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') }) })
const open: MeshNode[] = []
afterEach(async () => { vi.unstubAllGlobals(); for (const node of open.splice(0)) await node.dispose() })

export const ASKS = 'session-aaaaaaaa11112222', HAS = 'session-bbbbbbbb33334444'
export interface Words { id: string; role: 'user'; content: Array<{ type: string; text?: string }>; source: { kind: string } }
type Queue = 'next-turn' | 'next-step'
export const words = (id: string, text: string, kind: string): Words => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind } })

/** A session as DSH has one while a turn is under way: what is said to it waits in its inbox, and its log says when it came. */
export function busy(id: string) {
  const inbox: Record<'nextTurn' | 'nextStep', Words[]> = { nextTurn: [], nextStep: [] }, events: unknown[] = []
  const queueOf = (target: Queue): Words[] => inbox[target === 'next-turn' ? 'nextTurn' : 'nextStep']
  const doSplice = (target: Queue, start: number, removedCount: number, inserted: Words[], outcome?: 'canceled'): void => {
    queueOf(target).splice(start, removedCount, ...inserted)
    events.push({ type: 'agent/inbox/spliced', time: 1000 + events.length, data: { target, start, ...(removedCount > 0 ? { removedCount } : {}), inserted, ...(outcome !== undefined ? { outcome } : {}) } })
  }
  const splice = (target: Queue, start: number, removedCount: number, ...inserted: Words[]): void => { doSplice(target, start, removedCount, inserted) }
  const put = (target: Queue, message: Words): void => { splice(target, queueOf(target).length, 0, message) }
  // What a node gives a session goes into the session's own scope.
  const adds = () => () => {}, ctx = { get: () => ({ section: adds, context: adds, variable: adds, register: adds }) }
  const agent = { id, status: 'running', ctx, inbox, session: { events, header: { cwd: '/work' } }, followup: (message: Words) => { put('next-turn', message) }, steer: (message: Words) => { put('next-step', message) }, inject: (message: Words) => { put('next-step', message) }, send: (message: Words, target: Queue) => { put(target, message) } }
  const remove = (itemId: string): boolean => (['next-turn', 'next-step'] as const).some(target => { const at = queueOf(target).findIndex(message => message.id === itemId); if (at >= 0) doSplice(target, at, 1, [], 'canceled'); return at >= 0 })
  return { agent, splice, put, remove, heard: () => [...inbox.nextStep, ...inbox.nextTurn].map(({ content }) => content[0]!.text) }
}

let made = 0
/** One host with a session that asks and one that has work. What else is given is set as `bootNode` sets it. */
export async function host({ home = tmpHome(), stored, values, ...more }: { home?: string; stored?: object; values?: object } & Partial<Parameters<typeof bootNode>[0]> = {}) {
  const asks = busy(ASKS), has = busy(HAS), node = await bootNode({ name: 'H', session: 'queue-host', team: 'dsh', agentId: ASKS, silent: true, sessionNodes: true, home, asyncNudgeDelayMs: 86_400_000, ...more })
  open.push(node)
  const agents = node.agents as unknown as { roots(): unknown[]; get(id: string): unknown }, all = new Map([[ASKS, asks], [HAS, has]]), live = new Map<string, unknown>([[ASKS, asks.agent], ...(stored === undefined ? [[HAS, has.agent] as const] : [])])
  agents.roots = () => [...live.values()]; agents.get = id => live.get(String(id))
  // One that is loaded is not loaded anew; one that is not comes as another object.
  const load = (): void => { if (live.get(HAS) === has.agent) return; has.agent = new Proxy(has.agent, {}); live.set(HAS, has.agent); node.ctx.emit('agent/created', { agent: has.agent } as never) }
  const unload = (): void => { live.delete(HAS); node.ctx.emit('agent/disposed', { agent: has.agent } as never) }
  for (const agent of live.values()) node.ctx.emit('agent/created', { agent } as never)
  /** What the host itself offers: a session's queue, loading one, and the list of those it has stored. */
  const controller = {
    updateQueue: vi.fn(async ({ sessionId, itemId }: { sessionId: string; itemId: string }) => {
      if (!live.has(sessionId)) load()
      if (all.get(sessionId)?.remove(itemId) !== true) throw Object.assign(new Error('queued item is no longer pending'), { code: 'session/queue-item-not-found' })
      return { accepted: true }
    }),
    resolveAgent: vi.fn(async (): Promise<unknown> => { load(); return { agent: has.agent } }),
    list: async () => ({ items: [{ sessionId: HAS, projections: { values: { inbox: stored, ...values } } }] }),
  }
  node.ctx.provide('sessionController' as never, controller as never)
  const enter = async (id: string): Promise<void> => { await postJson(node.baseUrl, '/__dsh_a2a/join', { id }); await postJson(node.baseUrl, '/__dsh_a2a/canvas', { action: 'add-member', name: 'team', id }) }
  for (const id of [ASKS, HAS]) await enter(id)
  /** One more session that the host has loaded; and one that has joined, on the same canvas. */
  const begin = (id: string): ReturnType<typeof busy> => { const one = busy(id); all.set(id, one); live.set(id, one.agent); node.ctx.emit('agent/created', { agent: one.agent } as never); return one }
  const add = async (id: string): Promise<ReturnType<typeof busy>> => { const one = begin(id); await enter(id); return one }
  const token = (...scope: OwnerAction[]): string => {
    const id = `d${String(++made)}`, io = { read: (path: string) => { try { return readFileSync(path, 'utf8') } catch { return undefined } }, write: (path: string, text: string) => { writeFileSync(path, text) }, now: () => new Date(), random: () => ({ id, token: `dshod_queue-${id}` }) }
    return issueOwnerDelegate(join(home, 'a2a', 'owner-delegates.json'), id, 30, io, scope.length === 0 ? undefined : scope).token
  }
  const owner = token(), call = async (method: string, path: string, body?: unknown, delegate = owner): Promise<Record<string, any>> => {
    const res = await fetch(`${node.baseUrl}/__dsh_a2a/${path}`, { method, headers: { 'X-DSH-Owner-Delegate': delegate, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: res.status, ...await res.json() as object }
  }
  return {
    node, home, asks, has, controller, load, unload, begin, add, token, call,
    queue: (id = HAS, delegate?: string) => call('GET', `user/session/queue?id=${id}`, undefined, delegate),
    takeBack: (key: unknown, more: object = {}, delegate?: string) => call('POST', 'user/session/queue', { id: HAS, action: 'withdraw', key, ...more }, delegate),
    state: async () => await (await fetch(`${node.baseUrl}/__dsh_a2a/state`)).json() as { tasks: Array<Record<string, any>>; archived: Array<Record<string, any>>; sent: Array<Record<string, any>> },
    audit: () => readFileSync(join(home, 'a2a', 'owner-delegates-audit.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, any>),
  }
}

/** The folder of a host that knew both sessions before it stopped, with what was kept for one of them. */
export function known(kept?: unknown[]): string {
  const home = tmpHome(); mkdirSync(join(home, 'a2a')); mkdirSync(join(home, 'sessions', 'x', HAS), { recursive: true })
  writeFileSync(join(home, 'sessions', 'x', HAS, 'session.jsonl'), '{"type":"session/start","seq":0,"data":{}}\n')
  writeFileSync(join(home, 'a2a', 'joined.json'), JSON.stringify({ sessions: [ASKS, HAS] })); if (kept !== undefined) writeFileSync(join(home, 'a2a', 'kept-words.json'), JSON.stringify({ [HAS]: kept }))
  return home
}

/** A host that has not loaded one of its sessions since it started; `values` is what else its own list says of it. */
export async function asleep({ kept, stored = {}, values }: { kept?: unknown[]; stored?: Partial<Record<Queue, Words[]>>; values?: object }) {
  const home = known(kept), h = await host({ home, stored, values })
  h.controller.resolveAgent.mockRejectedValue(new Error('no room for it now'))
  return { ...h, row: async () => (await h.call('GET', 'user/sessions')).sessions.find((row: { id: string }) => row.id === HAS), kept: () => (JSON.parse(readFileSync(join(home, 'a2a', 'kept-words.json'), 'utf8')) as Record<string, unknown[]>)[HAS] }
}
