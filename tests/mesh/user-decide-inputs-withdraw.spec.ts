// @vitest-environment node
/**
 * #929 remaining items (#951 S1b alignment):
 * 1. `user decisions` renders per-option `inputs`, and `user decide` / `user answer` support
 *    text + file inputs by staging local `--file` paths onto `/__dsh_a2a/blob` (or taking `--file-ref`).
 * 2. Owner card withdrawal (`POST /__dsh_a2a/superagent/decisions` `how: 'withdraw'`, `user decide --withdraw --reason`,
 *    `user withdraw --reason`) transitions waiting cards to durable `state: 'withdrawn'` without granting
 *    permissions or marking them decided, clears ticket attention with a note, and reports `stale` on retry.
 */
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
vi.mock('../../src/superagent/host/ygl-home.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/superagent/host/ygl-home.ts')>()
  return {
    ...actual,
    ensureTeamYglHome: async () => 'present',
    ensureTeamYglProject: async () => 'present',
    startWhenYglKnown: (start: () => void, d: Parameters<typeof actual.startWhenYglKnown>[1]) =>
      actual.startWhenYglKnown(start, { ...d, read: async () => '0.126.0' }),
  }
})
import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { apply, type Config } from '../../src/index.ts'
import { issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import { mkdtempSync } from '../temp-dirs.ts'
import { MockGuiConnection, mockGuiLogin, tmpHome } from './harness.ts'

const CLI_BIN = resolve(process.cwd(), 'cli/a2a.mjs')

class ManyAgents extends Service {
  map = new Map<string, Agent>()
  constructor(ctx: Context) { super(ctx, 'agents') }
  requireInitiator(): never { throw new Error('no initiator in this fiber') }
  roots(): Agent[] { return [...this.map.values()] }
  get(id: Agent['id']): Agent | undefined { return this.map.get(String(id)) }
}

interface TestAgent extends Agent { steered: string[]; host?: Context }
function makeAgent(id: string, name: string): TestAgent {
  const agent = {
    id: SessionId(id),
    session: { id: SessionId(id), events: [] as unknown[], title: name },
    steered: [] as string[],
    followup(message: unknown): void {
      queueMicrotask(() => {
        agent.host?.emit('agent/inbox/claimed', { agent, message, turn: 1 })
        agent.steer(message)
      })
    },
    steer(payload: unknown): void {
      const text = typeof payload === 'object' && payload !== null && 'content' in (payload as Record<string, unknown>)
        ? ((payload as { content: Array<{ text?: string }> }).content.map(b => b.text ?? '').join(''))
        : String(payload)
      agent.steered.push(text)
      const events = (agent as unknown as { session: { events: unknown[] } }).session.events
      events.push({ type: 'user/message', data: { content: [{ type: 'text', text }] } })
      events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `noted by ${name}` }] } } })
      agent.host?.emit('agent/status', { agent: agent as unknown as Agent, status: 'idle' })
    },
  } as unknown as TestAgent
  return agent
}

const R_ID = 'session-a1111111aaaa1111'
const M_ID = 'session-b1111111bbbb1111'
const execAs = (agent: Agent) => ({ signal: new AbortController().signal, agent }) as never

async function mountHost() {
  const home = tmpHome()
  mkdirSync(join(home, 'a2a'), { recursive: true })
  const storePath = join(home, 'a2a', 'owner-delegates.json')
  let nextDelegate = 0
  const io = {
    read: (path: string) => { try { return readFileSync(path, 'utf8') } catch { return undefined } },
    write: (path: string, value: string) => writeFileSync(path, value),
    random: () => { const id = String(++nextDelegate); return { token: `dshod_929_${id}`, id } },
    now: () => new Date(),
  }
  const fullDelegate = issueOwnerDelegate(storePath, 'Orchestrator', 1, io)
  const sessionOnlyDelegate = issueOwnerDelegate(storePath, 'SessionScoped', 1, io, ['session.read'])

  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(TimerService)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(ManyAgents)
  await ctx.plugin(MockGuiConnection)

  const agents = ctx.get('agents') as unknown as ManyAgents
  const R = makeAgent(R_ID, 'router')
  const M = makeAgent(M_ID, 'member')
  for (const a of [R, M]) { agents.map.set(String(a.id), a); a.host = ctx }

  const port = (ctx as unknown as { webServer: { port: number } }).webServer.port
  const baseUrl = `http://127.0.0.1:${String(port)}`
  apply(ctx, {
    apiKey: 'secret-control-key',
    session: 'host-929',
    team: 'dsh',
    originClaimUrl: baseUrl,
    routeTimeoutMs: 5_000,
    flushTimeoutMs: 300_000,
    announce: true,
    cardTtlMs: 172_800_000,
    agentName: 'sa-929',
    peers: [],
    delegates: [],
    sessionNodes: true,
    wakeJoinedOnBoot: false,
    dshHome: home,
    superagent: true,
  } as unknown as Config)
  for (const a of [R, M]) ctx.emit('agent/created', { agent: a as unknown as Agent })

  const login = { ...mockGuiLogin(), 'x-a2a-api-key': 'secret-control-key' }
  const post = async (path: string, body: unknown, headers: Record<string, string> = login) => {
    const res = await fetch(baseUrl + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Connection: 'close', ...headers },
      body: JSON.stringify(body),
    })
    return { status: res.status, body: await res.json() as Record<string, any> }
  }
  const get = async (path: string, headers: Record<string, string> = login) => {
    const res = await fetch(baseUrl + path, { headers: { Connection: 'close', ...headers } })
    return { status: res.status, body: await res.json() as Record<string, any> }
  }
  const tool = async (name: string, from: Agent, args: Record<string, unknown>) =>
    await ctx.tools.get(name)!.execute(args, execAs(from)) as Record<string, any>

  for (const a of [R, M]) expect((await post('/__dsh_a2a/join', { id: String(a.id) })).body).toMatchObject({ id: String(a.id) })
  for (const id of [R_ID, M_ID]) expect((await post('/__dsh_a2a/canvas', { action: 'add-member', name: 'team', id })).body).toMatchObject({ ok: true })
  expect((await post('/__dsh_a2a/superagent', { action: 'settings', settings: { canvas: 'team', router: R_ID } })).body).toMatchObject({ ok: true })

  const cliHome = mkdtempSync(join(tmpdir(), 'a2a-cli-929-'))
  writeFileSync(join(cliHome, 'owner-delegates.json'), JSON.stringify({ homes: { [baseUrl]: { token: fullDelegate.token, key: 'secret-control-key' } } }))

  const runCli = (args: string[], homeOverride = cliHome): Promise<{ status: number; stdout: string; stderr: string }> =>
    new Promise((resolveRun, rejectRun) => {
      const child = spawn(process.execPath, [CLI_BIN, ...args, '--home', baseUrl], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, A2A_CLI_HOME: homeOverride, A2A_KEY: 'secret-control-key' },
      })
      let stdout = '', stderr = ''
      child.stdout.on('data', chunk => { stdout += String(chunk) })
      child.stderr.on('data', chunk => { stderr += String(chunk) })
      child.on('error', rejectRun)
      child.on('close', code => resolveRun({ status: code ?? 1, stdout, stderr }))
    })

  return {
    home,
    baseUrl,
    R,
    M,
    post,
    get,
    tool,
    runCli,
    fullDelegate,
    sessionOnlyDelegate,
    dispose: async () => { await ctx.fiber.dispose() },
  }
}

beforeEach(() => { vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') }) })
afterEach(() => { vi.unstubAllGlobals() })

describe('#929 remaining user CLI items: decide with text/file inputs and owner withdraw', () => {
  it('lists option inputs in user decisions and decides a text+file card via user decide --option --note --file', async () => {
    const m = await mountHost()
    try {
      const raised = await m.tool('superagent_decision_propose', m.R, {
        question: 'Approve updated deployment checklist?',
        reason: 'fixture checklist update',
        level: 'P1',
        options: ['Keep current checklist', 'Replace with uploaded checklist'],
        recommended: 'Keep current checklist',
        inputs: {
          'Replace with uploaded checklist': { kind: 'text+file', prompt: 'Describe the change and attach the new checklist file' },
        },
      })
      expect(raised, JSON.stringify(raised)).toMatchObject({ ok: true, id: expect.any(String) })
      const cardId = String(raised.id)

      const listRes = await m.runCli(['user', 'decisions'])
      expect(listRes.status, listRes.stderr).toBe(0)
      expect(listRes.stdout).toContain(cardId)
      expect(listRes.stdout).toContain('[requires text+file: Describe the change and attach the new checklist file]')

      // Missing --file fails cleanly with needs-input
      const missingFile = await m.runCli(['user', 'decide', cardId, '--option', '2', '--note', 'Updated rules', '--json'])
      expect(missingFile.status).toBe(1)
      expect(JSON.parse(missingFile.stdout)).toMatchObject({ ok: false, code: 'needs-input' })

      // Providing both --note and local --file stages onto /__dsh_a2a/blob and decides the card
      const attachDir = mkdtempSync(join(tmpdir(), 'a2a-attach-929-'))
      const filePath = join(attachDir, 'checklist.md')
      writeFileSync(filePath, '# Checklist\n- Step 1\n', 'utf8')

      const okRes = await m.runCli(['user', 'decide', cardId, '--option', '2', '--note', 'Adopt attached checklist', '--file', filePath, '--json'])
      expect(okRes.status, `${okRes.stdout}\n${okRes.stderr}`).toBe(0)
      const okJson = JSON.parse(okRes.stdout)
      expect(okJson).toMatchObject({ ok: true, trigger_id: expect.any(String) })

      // Router receives both the note and the staged [A2A file] v1 reference line
      await vi.waitFor(() => {
        expect(m.R.steered.some(msg => msg.includes('Adopt attached checklist') && msg.includes('[A2A file] v1') && msg.includes('checklist.md'))).toBe(true)
      }, { timeout: 8_000 })

      const remaining = await m.get('/__dsh_a2a/superagent/decisions')
      expect((remaining.body.decisions as Array<{ id: string }>).some(c => c.id === cardId)).toBe(false)
    } finally {
      await m.dispose()
    }
  }, 20_000)

  it('answers a ticket question card requiring a file via user answer --option --file and supports withdrawing a ticket card', async () => {
    const m = await mountHost()
    try {
      const req = await m.post('/__dsh_a2a/superagent', { action: 'request', text: 'Draft policy document' })
      await vi.waitFor(() => expect(m.R.steered.some(s => s.includes(String(req.body.triggerId)))).toBe(true), { timeout: 8_000 })
      const accepted = await m.tool('superagent_route', m.R, {
        items: [{ trigger_id: req.body.triggerId, kind: 'accept', title: 'Policy doc', scope: 'Draft policy', reason: 'fixture', member: M_ID }],
      })
      const ticketId = String(accepted.results[0].ticket_id)
      await vi.waitFor(async () => expect((await m.get('/__dsh_a2a/superagent')).body.executor.bindings.some((b: any) => b.ticketId === ticketId)).toBe(true), { timeout: 8_000 })

      const q1 = await m.tool('a2a_ticket_report', m.M, {
        state: 'blocked',
        ticket_id: ticketId,
        summary: 'Need reference spec file',
        question: 'Which template should be used?',
        options: ['Use default', 'Use custom file'],
        recommended: 'Use default',
        inputs: { 'Use custom file': { kind: 'file', prompt: 'Attach the custom template file' } },
      })
      expect(q1, JSON.stringify(q1)).toMatchObject({ ok: true })

      const attachDir = mkdtempSync(join(tmpdir(), 'a2a-ticket-file-'))
      const specFile = join(attachDir, 'template.txt')
      writeFileSync(specFile, 'custom template content', 'utf8')

      const answered = await m.runCli(['user', 'answer', '--team', '', ticketId, '--option', '2', '--file', specFile, '--json'])
      expect(answered.status, `${answered.stdout}\n${answered.stderr}`).toBe(0)
      expect(JSON.parse(answered.stdout)).toMatchObject({ ok: true, ticket_id: ticketId })

      const stateAfterAnswer = (await m.get('/__dsh_a2a/superagent')).body
      const ticketAfterAnswer = stateAfterAnswer.tickets.find((t: any) => t.id === ticketId)
      expect(ticketAfterAnswer.attention).toBeUndefined()
      await vi.waitFor(() => {
        expect(m.M.steered.some(msg => msg.includes('[A2A file] v1') && msg.includes('template.txt'))).toBe(true)
      }, { timeout: 8_000 })

      // Raise a second ticket question card and withdraw it via `user withdraw --reason`
      const q2 = await m.tool('a2a_ticket_report', m.M, {
        state: 'blocked',
        ticket_id: ticketId,
        summary: 'Obsolete follow-up question',
        question: 'Should we also add appendix B?',
        options: ['Add appendix B', 'Skip appendix B'],
        recommended: 'Skip appendix B',
      })
      expect(q2, JSON.stringify(q2)).toMatchObject({ ok: true })
      const cards = (await m.get('/__dsh_a2a/superagent/decisions')).body.decisions as Array<{ id: string; ticketId?: string }>
      const tCard = cards.find(c => c.ticketId === ticketId)
      expect(tCard).toBeDefined()

      const withdrawn = await m.runCli(['user', 'withdraw', tCard!.id, '--reason', 'Requirement dropped by owner', '--json'])
      expect(withdrawn.status, `${withdrawn.stdout}\n${withdrawn.stderr}`).toBe(0)
      expect(JSON.parse(withdrawn.stdout)).toMatchObject({ ok: true, id: tCard!.id, state: 'withdrawn', ticket_id: ticketId, reason: 'Requirement dropped by owner' })

      const stateAfterWithdraw = (await m.get('/__dsh_a2a/superagent')).body
      const ticketAfterWithdraw = stateAfterWithdraw.tickets.find((t: any) => t.id === ticketId)
      expect(ticketAfterWithdraw.attention).toBeUndefined()
      expect(ticketAfterWithdraw.inputs.some((x: any) => x.kind === 'note' && String(x.text).includes('[属主撤卡]') && String(x.text).includes('Requirement dropped by owner'))).toBe(true)
    } finally {
      await m.dispose()
    }
  }, 20_000)

  it('withdraws a router decision card with required reason, persists withdrawn state, rejects under-scoped callers, and allows re-proposing the same question', async () => {
    const m = await mountHost()
    try {
      const raised = await m.tool('superagent_decision_propose', m.R, {
        question: 'Proceed with optional migration?',
        reason: 'fixture migration question',
        level: 'P1',
        options: ['Run migration now', 'Defer migration'],
        recommended: 'Defer migration',
      })
      expect(raised).toMatchObject({ ok: true, id: expect.any(String) })
      const cardId = String(raised.id)

      // Under-scoped session-only delegate is refused before mutating card
      const denied = await m.post('/__dsh_a2a/superagent/decisions', { teamId: '', id: cardId, how: 'withdraw', reason: 'not allowed' }, {
        'X-API-Key': 'secret-control-key',
        'X-DSH-Owner-Delegate': m.sessionOnlyDelegate.token,
      })
      expect(denied.status).toBe(403)

      // Missing --reason is rejected by CLI (rc=2) and by HTTP API (code: 'reason')
      const noReasonCli = await m.runCli(['user', 'decide', cardId, '--withdraw'])
      expect(noReasonCli.status).toBe(2)
      const noReasonApi = await m.post('/__dsh_a2a/superagent/decisions', { teamId: '', id: cardId, how: 'withdraw', reason: '   ' })
      expect(noReasonApi.body).toMatchObject({ ok: false, code: 'reason' })

      // Withdraw via `user decide <id> --withdraw --reason`
      const okWithdraw = await m.runCli(['user', 'decide', cardId, '--withdraw', '--reason', 'Superseded by newer plan', '--json'])
      expect(okWithdraw.status, `${okWithdraw.stdout}\n${okWithdraw.stderr}`).toBe(0)
      expect(JSON.parse(okWithdraw.stdout)).toMatchObject({ ok: true, id: cardId, state: 'withdrawn', reason: 'Superseded by newer plan' })

      // No longer waiting
      const remaining = await m.get('/__dsh_a2a/superagent/decisions')
      expect((remaining.body.decisions as Array<{ id: string }>).some(c => c.id === cardId)).toBe(false)

      // Persisted cleanly in decisions.json with withdrawn metadata (not decided)
      const persisted = JSON.parse(readFileSync(join(m.home, 'a2a', 'superagent', 'decisions.json'), 'utf8')) as Array<Record<string, any>>
      const row = persisted.find(c => c.id === cardId)
      expect(row).toBeDefined()
      expect(row!.decided).toBeUndefined()
      expect(row!.withdrawn).toMatchObject({ by: 'owner', reason: 'Superseded by newer plan' })

      // Retrying decide or withdraw returns stale naming withdrawn state & reason
      const retry = await m.post('/__dsh_a2a/superagent/decisions', { teamId: '', id: cardId, how: 'choose', option: '1' })
      expect(retry.body).toMatchObject({
        ok: false,
        code: 'stale',
        now: { state: 'withdrawn', withdrawn: { by: 'owner', reason: 'Superseded by newer plan' } },
      })

      // Because withdrawn !== decided, the router may raise the same question again later
      const reRaised = await m.tool('superagent_decision_propose', m.R, {
        question: 'Proceed with optional migration?',
        reason: 're-proposed after withdrawal',
        level: 'P1',
        options: ['Run migration now', 'Defer migration'],
        recommended: 'Defer migration',
      })
      expect(reRaised).toMatchObject({ ok: true, id: expect.any(String) })
      expect(reRaised.id).not.toBe(cardId)
    } finally {
      await m.dispose()
    }
  }, 20_000)
})
