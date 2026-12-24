// @vitest-environment node
/**
 * Owner ruling 2026-11-14 (option B): a session on a host the operator linked asks a superagent team at its canvas
 * address, even when both instances use the same zone (the default `dsh`) and no one added the session to any canvas on
 * the team's host. The host lets the request reach the team (rule `superagent-intake`); the team owner decides whether
 * it is taken — an unlisted sender waits on a sender card (M12). A host that is not linked, and an ordinary (non-
 * superagent) canvas, are refused as before.
 */
import { execFile } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { signCard } from '../../src/card.ts'
import { bootNode, cliEnv, MockGuiConnection, mockGuiLogin, postJson, reservePort, runContext, tmpHome, type MeshNode } from './harness.ts'

beforeEach(() => { vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') }) })
afterEach(() => { vi.unstubAllGlobals() })

const R_ID = 'session-aaaaaaaa00001111', C_ID = 'session-cccccccc00003333', D_ID = 'session-dddddddd00004444'
const url = (p: number): string => `http://127.0.0.1:${String(p)}`
const login = mockGuiLogin()
const post = async (n: MeshNode, path: string, body: unknown): Promise<Record<string, any>> => await (await globalThis.fetch(`${n.baseUrl}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...login }, body: JSON.stringify(body) })).json() as Record<string, any>
const get = async (n: MeshNode, path: string): Promise<Record<string, any>> => await (await globalThis.fetch(`${n.baseUrl}${path}`)).json() as Record<string, any>
const tool = async (n: MeshNode, name: string, args: Record<string, unknown>): Promise<Record<string, any>> => await n.ctx.tools.get(name)!.execute(args, runContext(n.agents.agent)) as Record<string, any>

describe('superagent intake from the workbench of the team\'s own host', () => {
  it.each(['', ', also after it was taken back', ', also after it was given up'])('a person sends the team a request there: the team answers that page, and no session hears the answer%s', async when => {
    const A = await bootNode({ name: 'A', session: 'hostA', team: 'dsh', agentId: R_ID, port: await reservePort(), peers: [], home: tmpHome(), sessionNodes: true, superagent: true } as never)
    try {
      expect((await postJson(A.baseUrl, '/__dsh_a2a/join', { id: R_ID })).status).toBe(200)
      expect(await post(A, '/__dsh_a2a/canvas', { action: 'add-member', name: 'finance', id: R_ID })).toMatchObject({ ok: true })
      expect(await post(A, '/__dsh_a2a/superagent', { action: 'settings', settings: { canvas: 'finance', router: R_ID, sources: { a2a: true } } })).toMatchObject({ ok: true })
      await vi.waitFor(async () => { const s = await get(A, '/__dsh_a2a/superagent'); expect(s.a2a.address !== null && s.a2a.health['a2a-deposit']?.state === 'ready').toBe(true) }, { timeout: 20_000 })
      await A.ctx.plugin(MockGuiConnection)
      const sent = await post(A, '/__dsh_a2a/dispatch', { team: 'dsh/canvas/finance', message: '核对 10 月报销' })
      expect(sent, JSON.stringify(sent)).toMatchObject({ ok: true })
      // It goes out under a seat here, which is on no list of the team's: the owner is asked, and says no.
      const card = await vi.waitFor(async () => { const found = (await get(A, '/__dsh_a2a/superagent/decisions')).decisions.find((c: any) => c.source === 'sender'); expect(found).toBeDefined(); return found }, { timeout: 40_000 })
      const back = { '': undefined, ', also after it was taken back': 'cancel', ', also after it was given up': 'abandon' }[when]
      if (back !== undefined) expect(await post(A, `/__dsh_a2a/tasks/${back}`, { task_id: sent.task_id, reason: 'not needed' })).toMatchObject({ outcome: 'cleared' })
      expect(await post(A, '/__dsh_a2a/superagent/decisions', { id: card.id, how: 'choose', option: '不接' })).toMatchObject({ ok: true })
      await vi.waitFor(async () => { expect((await get(A, '/__dsh_a2a/state')).sent).toMatchObject([{ taskId: sent.task_id, address: 'dsh/canvas/finance', ended: true, last: { from: 'dsh/canvas/finance', outcome: 'rejected', settled: true } }]) }, { timeout: 40_000 })
      expect((await get(A, '/__dsh_a2a/state')).archived.find((row: any) => row.taskId === sent.task_id)).toMatchObject(back === undefined ? { endedBy: 'receipt', outcome: 'rejected' } : { endedBy: back === 'cancel' ? 'cancelled' : 'abandoned' })
      expect(A.steered.filter(said => JSON.stringify(said).includes(String(sent.task_id)) && !JSON.stringify(said).includes('[A2A cancel]'))).toEqual([])
    } finally { await A.dispose() }
  }, 120_000)

  it.each([
    ['a correction after it stands beside the answer', {}, [
      ['差两单', { ended: true, last: { disposition: 'result', summary: '差两单' } }],
      ['更正：差三单', { ended: true, last: { summary: '差两单' }, beside: [{ from: 'dsh/canvas/finance', disposition: 'note', summary: '更正：差三单', settled: true }] }],
    ]],
    ['a result while the ticket waits for its pull request ends nothing, and stands beside the answer that comes later', { pull_request: 'https://github.com/example/example/pull/1' }, [
      ['差两单，等合并', { ended: false, last: { from: 'dsh/canvas/finance', disposition: 'note', summary: '差两单，等合并', settled: true } }],
      ['这个月不用补了', { ended: true, last: { disposition: 'result', summary: '这个月不用补了' }, beside: [{ disposition: 'note', summary: '差两单，等合并' }] }, 'dropped'],
    ]],
  ] as const)('what the team says beside its one receipt is on the page too, and no seat hears it: %s', async (_case, report, words) => {
    const A = await bootNode({ name: 'A', session: 'hostA', team: 'dsh', agentId: R_ID, port: await reservePort(), peers: [], home: tmpHome(), sessionNodes: true, superagent: true } as never)
    try {
      const heard: unknown[] = [], hear = (message: unknown): void => { heard.push(message) }, member = { id: C_ID, session: { events: [] }, steer: hear, followup: hear } as unknown as Agent
      const agents = A.agents as any, router = agents.agent as Agent
      agents.roots = () => [router, member]; agents.get = (id: unknown) => [router, member].find(agent => agent.id === id)
      A.ctx.emit('agent/created', { agent: member })
      for (const id of [R_ID, C_ID]) {
        expect((await postJson(A.baseUrl, '/__dsh_a2a/join', { id })).status).toBe(200)
        expect(await post(A, '/__dsh_a2a/canvas', { action: 'add-member', name: 'finance', id })).toMatchObject({ ok: true })
      }
      expect(await post(A, '/__dsh_a2a/superagent', { action: 'settings', settings: { canvas: 'finance', router: R_ID, sources: { a2a: true } } })).toMatchObject({ ok: true })
      await vi.waitFor(async () => { const s = await get(A, '/__dsh_a2a/superagent'); expect(s.a2a.address !== null && s.a2a.health['a2a-deposit']?.state === 'ready').toBe(true) }, { timeout: 20_000 })
      await A.ctx.plugin(MockGuiConnection)
      const says = async (from: Agent, name: string, args: Record<string, unknown>): Promise<Record<string, any>> => await A.ctx.tools.get(name)!.execute(args, runContext(from)) as Record<string, any>
      const page = async (): Promise<any> => (await get(A, '/__dsh_a2a/state')).sent[0]
      const sent = await post(A, '/__dsh_a2a/dispatch', { team: 'dsh/canvas/finance', message: '核对 10 月报销' })
      const card = await vi.waitFor(async () => { const found = (await get(A, '/__dsh_a2a/superagent/decisions')).decisions.find((c: any) => c.source === 'sender'); expect(found).toBeDefined(); return found }, { timeout: 40_000 })
      expect(await post(A, '/__dsh_a2a/superagent/decisions', { id: card.id, how: 'choose', option: '接这一单' })).toMatchObject({ ok: true })
      const accept = async (trigger_id: string): Promise<Record<string, any>> => await says(router, 'superagent_route', { items: [{ trigger_id, kind: 'accept', title: '核对报销', scope: '10 月', reason: '财务的活', member: C_ID }] })
      const trigger = await vi.waitFor(async () => { const open = /Open triggers: ([0-9a-f]{32})/.exec(JSON.stringify(await accept('none'))); expect(open).not.toBeNull(); return open![1]! }, { timeout: 40_000 })
      const ticket_id = (await accept(trigger)).results[0].ticket_id as string
      await vi.waitFor(() => { expect(JSON.stringify(heard)).toContain(ticket_id) }, { timeout: 20_000 })
      expect(await says(member, 'a2a_ticket_report', { state: 'ready', ticket_id, summary: '核对完成', ...report })).toMatchObject({ ok: true })
      for (const [text, shown, state] of words as ReadonlyArray<readonly [string, object, string?]>) {
        if (state !== undefined) expect(await says(member, 'a2a_ticket_report', { state, ticket_id, summary: '不改了，关掉那个 PR' })).toMatchObject({ ok: true })
        expect(await says(router, 'superagent_reply', { purpose: 'result', ticket_id, text })).toMatchObject({ ok: true })
        await vi.waitFor(async () => { expect(await page()).toMatchObject({ taskId: sent.task_id, ...shown }) }, { timeout: 20_000 })
      }
      expect([...A.steered, ...heard].filter(said => /差两单|差三单/.test(JSON.stringify(said)))).toEqual([])
    } finally { await A.dispose() }
  }, 150_000)

  it("a command-line client on the team's canvas is sent work from the page: its answer is on the page, and the seat whose name it went out under hears nothing", async () => {
    const A = await bootNode({ name: 'A', session: 'hostA', team: 'dsh', agentId: R_ID, port: await reservePort(), peers: [], home: tmpHome(), sessionNodes: true, superagent: true } as never)
    try {
      expect((await postJson(A.baseUrl, '/__dsh_a2a/join', { id: R_ID })).status).toBe(200)
      const { privateKey } = generateKeyPairSync('ed25519'), handle = 'desk-cli/aabbccddeeff0011'
      const card = signCard({ name: 'desk-cli', session: 'cli-desk', team: handle, capabilities: { harness: 'script', route: true, async: true, owes: true }, expiresAt: Date.now() + 172_800_000 } as never, privateKey)
      expect(await post(A, '/__dsh_a2a/cli-deposit', { action: 'publish', card: JSON.stringify(card) })).toMatchObject({ ok: true })
      for (const id of [R_ID, handle]) expect(await post(A, '/__dsh_a2a/canvas', { action: 'add-member', name: 'finance', id })).toMatchObject({ ok: true })
      expect(await post(A, '/__dsh_a2a/superagent', { action: 'settings', settings: { canvas: 'finance', router: R_ID, sources: { a2a: true } } })).toMatchObject({ ok: true })
      const sent = await post(A, '/__dsh_a2a/dispatch', { team: handle, message: '核对 10 月报销' })
      expect(sent, JSON.stringify(sent)).toMatchObject({ ok: true })
      const home = tmpHome()
      writeFileSync(join(home, 'cli.json'), JSON.stringify({ name: 'desk-cli', uuid: 'aabbccddeeff0011', handle, home: A.baseUrl, privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }) }), { mode: 0o600 })
      const desk = async (...args: string[]): Promise<string> => await promisify(execFile)(process.execPath, [join(process.cwd(), 'cli/a2a.mjs'), ...args], { env: cliEnv(home) }).then(out => out.stdout, (e: { stdout: string; stderr: string }) => e.stdout + e.stderr)
      // That answer alone gets past the seat, which takes no other word: no message, and no answer to anything else.
      const seat = `dsh/${R_ID.slice(8, 16)}`
      for (const other of ['在吗', '[A2A receipt] task direct-0a1b2c3d 对完了']) expect(await desk('route', seat, other)).toContain('takes no A2A work')
      await desk('receipt', String(sent.task_id), '对完了，差两单')
      const state = await get(A, '/__dsh_a2a/state')
      expect(state.sent).toMatchObject([{ taskId: sent.task_id, address: handle, ended: true, last: { from: handle, summary: '对完了，差两单', settled: true } }])
      expect(state.archived.find((row: any) => row.taskId === sent.task_id)).toMatchObject({ endedBy: 'receipt', sender: { face: `dsh/${R_ID.slice(8, 16)}` } })
      expect(A.steered.filter(said => /在吗|对完了/.test(JSON.stringify(said)))).toEqual([])
    } finally { await A.dispose() }
  }, 120_000)
})

describe('superagent intake from a linked host (same zone)', () => {
  it('a linked host\'s session reaches the team and waits on a sender card; an unlinked host stays refused', async () => {
    const [pA, pC, pD] = await Promise.all([reservePort(), reservePort(), reservePort()])
    // A and C seed each other (linked); D seeds A, but A does not seed D (a stranger to A).
    const A = await bootNode({ name: 'A', session: 'hostA', team: 'dsh', agentId: R_ID, port: pA, peers: [url(pC)], home: tmpHome(), sessionNodes: true, superagent: true } as never)
    const C = await bootNode({ name: 'C', session: 'hostC', team: 'dsh', agentId: C_ID, port: pC, peers: [url(pA)], home: tmpHome(), silent: true, sessionNodes: true, superagent: true } as never)
    const D = await bootNode({ name: 'D', session: 'hostD', team: 'dsh', agentId: D_ID, port: pD, peers: [url(pA)], home: tmpHome(), silent: true, sessionNodes: true } as never)
    try {
      for (const [n, id] of [[A, R_ID], [C, C_ID], [D, D_ID]] as const) expect((await postJson(n.baseUrl, '/__dsh_a2a/join', { id })).status).toBe(200)
      expect(await post(A, '/__dsh_a2a/canvas', { action: 'add-member', name: 'finance', id: R_ID })).toMatchObject({ ok: true })
      expect(await post(A, '/__dsh_a2a/superagent', { action: 'settings', settings: { canvas: 'finance', router: R_ID, sources: { a2a: true }, acceptMode: 'auto', bots: { a2a: [] } } })).toMatchObject({ ok: true })
      await vi.waitFor(async () => { const s = await get(A, '/__dsh_a2a/superagent'); expect(s.a2a.address !== null && s.a2a.health['a2a-deposit']?.state === 'ready').toBe(true) }, { timeout: 20_000 })
      const qualified = (await get(A, '/__dsh_a2a/state')).canvas.teams.find((t: any) => t.name === 'finance').id as string

      // The requesting sessions declare a team on their own hosts (the sending side's own S3 gate), nothing on A.
      expect(await post(C, '/__dsh_a2a/canvas', { action: 'add-member', name: 'mine', id: C_ID })).toMatchObject({ ok: true })
      expect(await post(D, '/__dsh_a2a/canvas', { action: 'add-member', name: 'mine', id: D_ID })).toMatchObject({ ok: true })
      // Both cards are read (the link is the bilateral seed).
      await get(A, '/__dsh_a2a/state'); await get(C, '/__dsh_a2a/state')

      // C (linked): admitted under superagent-intake, and the unlisted sender waits on A's owner (M12).
      const asked = await vi.waitFor(async () => { const out = await tool(C, 'a2a_route', { team: qualified, message: '请财务组核对 10 月报销', async: true }); expect(out.ok, JSON.stringify(out)).toBe(true); return out }, { timeout: 30_000 })
      await vi.waitFor(async () => {
        const cards = (await get(A, '/__dsh_a2a/superagent/decisions')).decisions as any[]
        expect(cards.some(c => c.source === 'sender')).toBe(true)
      }, { timeout: 40_000 })
      expect(asked.task_id).toBeDefined()

      // D (not linked by A): refused, as before.
      const stranger = await tool(D, 'a2a_route', { team: qualified, message: '陌生主机的请求', async: true })
      expect(stranger.ok, JSON.stringify(stranger)).toBe(false)
    } finally { await A.dispose(); await C.dispose(); await D.dispose() }
  }, 150_000)
})
