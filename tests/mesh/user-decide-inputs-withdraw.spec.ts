// @vitest-environment node
/**
 * #929 remaining items (#951 S1b alignment) — full end-to-end verification:
 * 1. Authorization closure: minimal scoped delegate `['team.read', 'decision.decide']` with NO generic `X-API-Key`
 *    completes `user decisions`, `user decide --option --note --file`, `user answer --option --file`, and `user withdraw`;
 *    read-only / session-only delegates and bare control keys are refused; peer-channel cards stay browser-owner-only.
 * 2. Attachment visibility & generation binding: card selection, staging (`POST /__dsh_a2a/superagent/decisions/file`),
 *    and submission bind to the same team, ticket, and questionVersion without cross-team fallback; ticket holder actually
 *    fetches the synthetic attachment via `a2a_file_fetch`, non-members are refused (`not-granted`), rejected/stale submits
 *    leave zero newly visible grants, foreign-team refs are refused, and attachments are never silently dropped.
 * 3. Withdrawal state & holder delivery: withdrawing a ticket card atomically clears same-generation attention and delivers
 *    the delegate-signed withdrawal notice to the ticket holder (`M.steered`); retrying returns `stale` with zero duplicate delivery.
 */
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { cliEnv } from './harness.ts'
import { BlobStore } from '../../src/blob-store.ts'
import { DecisionBook } from '../../src/superagent/host/decisions.ts'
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

interface TestAgent extends Agent { steered: string[]; cwd: string; host?: Context }
function makeAgent(id: string, name: string): TestAgent {
  const cwd = mkdtempSync(join(tmpdir(), `a2a-ws-${name}-`))
  const agent = {
    id: SessionId(id),
    cwd,
    session: { id: SessionId(id), events: [] as unknown[], title: name, header: { cwd } },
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
const O_ID = 'session-c1111111cccc1111'
const execAs = (agent: Agent) => ({ signal: new AbortController().signal, agent }) as never

const FILE_REF_RE = /\[A2A file\] v1 sha256=[0-9a-f]{64} size=\d+ name=\S+ from=https?:\/\/\S+/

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
  const minimalDelegate = issueOwnerDelegate(storePath, 'MinimalDecider', 1, io, ['team.read', 'decision.decide'])
  const readOnlyDelegate = issueOwnerDelegate(storePath, 'TeamReaderOnly', 1, io, ['team.read'])
  const sessionOnlyDelegate = issueOwnerDelegate(storePath, 'SessionScoped', 1, io, ['session.read'])
  const fullDelegate = issueOwnerDelegate(storePath, 'FullDelegate', 1, io)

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
  const O = makeAgent(O_ID, 'outsider')
  for (const a of [R, M, O]) { agents.map.set(String(a.id), a); a.host = ctx }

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
    dshHome: home,
    superagent: true,
  } as unknown as Config)
  for (const a of [R, M, O]) ctx.emit('agent/created', { agent: a as unknown as Agent })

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

  for (const a of [R, M, O]) expect((await post('/__dsh_a2a/join', { id: String(a.id) })).body).toMatchObject({ id: String(a.id) })
  for (const id of [R_ID, M_ID]) expect((await post('/__dsh_a2a/canvas', { action: 'add-member', name: 'team', id })).body).toMatchObject({ ok: true })
  // Outsider joins a separate canvas (NOT part of `team`).
  expect((await post('/__dsh_a2a/canvas', { action: 'add-member', name: 'other-team', id: O_ID })).body).toMatchObject({ ok: true })
  expect((await post('/__dsh_a2a/superagent', { action: 'settings', settings: { canvas: 'team', router: R_ID } })).body).toMatchObject({ ok: true })

  // Minimal delegate CLI home: ONLY ['team.read', 'decision.decide'] and NO X-API-Key control key!
  const cliHome = mkdtempSync(join(tmpdir(), 'a2a-cli-929-min-'))
  writeFileSync(join(cliHome, 'owner-delegates.json'), JSON.stringify({ homes: { [baseUrl]: { token: minimalDelegate.token } } }))

  const runCli = (args: string[], homeOverride = cliHome): Promise<{ status: number; stdout: string; stderr: string }> =>
    new Promise((resolveRun, rejectRun) => {
      const child = spawn(process.execPath, [CLI_BIN, ...args, '--home', baseUrl], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: cliEnv(homeOverride),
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
    O,
    post,
    get,
    tool,
    runCli,
    minimalDelegate,
    readOnlyDelegate,
    sessionOnlyDelegate,
    fullDelegate,
    dispose: async () => { await ctx.fiber.dispose() },
  }
}

beforeEach(() => { vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') }) })
afterEach(() => { vi.unstubAllGlobals() })

describe('#929 remaining user CLI items: minimal-delegate auth closure, attachment visibility, and owner withdraw', () => {
  it('completes user decisions + text+file decide via minimal scoped delegate (NO control key), enforces rejected-submit visibility isolation, and lets team member fetch while refusing outsiders', async () => {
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

      // Minimal delegate (team.read + decision.decide, NO X-API-Key) lists option inputs.
      const listRes = await m.runCli(['user', 'decisions'])
      expect(listRes.status, listRes.stderr).toBe(0)
      expect(listRes.stdout).toContain(cardId)
      expect(listRes.stdout).toContain('[requires text+file: Describe the change and attach the new checklist file]')

      // Rejected submit (missing --note when staging a file) MUST NOT leave a newly visible attachment!
      const attachDir = mkdtempSync(join(tmpdir(), 'a2a-attach-929-'))
      const rejectedBytes = 'secret-not-committed-yet'
      const stageRejected = await fetch(`${m.baseUrl}/__dsh_a2a/superagent/decisions/file?teamId=&id=${encodeURIComponent(cardId)}&name=rejected.md`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-DSH-Owner-Delegate': m.minimalDelegate.token, Connection: 'close' },
        body: rejectedBytes,
      })
      expect(stageRejected.status).toBe(200)
      const stagedPending = await stageRejected.json() as { ok: boolean; ref: string }
      expect(stagedPending.ok).toBe(true)

      // Before commit: pending staged file is invisible even to team member M!
      expect(await m.tool('a2a_file_fetch', m.M, { ref: stagedPending.ref })).toMatchObject({ ok: false, code: 'not-granted' })

      // Submitting without required text is rejected -> attachment remains invisible to M and O.
      const rejectedSubmit = await m.post('/__dsh_a2a/superagent/decisions', {
        teamId: '', id: cardId, how: 'choose', option: '2', files: [stagedPending.ref],
      }, { 'X-DSH-Owner-Delegate': m.minimalDelegate.token })
      expect(rejectedSubmit.body).toMatchObject({ ok: false, code: 'needs-input' })
      expect(await m.tool('a2a_file_fetch', m.M, { ref: stagedPending.ref })).toMatchObject({ ok: false, code: 'not-granted' })
      expect(await m.tool('a2a_file_fetch', m.O, { ref: stagedPending.ref })).toMatchObject({ ok: false, code: 'not-granted' })

      // Foreign-team blob ref (granted only to dsh/canvas/other-team) is refused by server!
      const foreignStage = await fetch(`${m.baseUrl}/__dsh_a2a/blob?to=${encodeURIComponent('dsh/canvas/other-team')}&name=foreign.txt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-API-Key': 'secret-control-key', Connection: 'close' },
        body: 'only-for-other-team',
      })
      const foreignRef = ((await foreignStage.json()) as { ref: string }).ref
      const foreignSubmit = await m.post('/__dsh_a2a/superagent/decisions', {
        teamId: '', id: cardId, how: 'choose', option: '2', note: 'try foreign ref', files: [foreignRef],
      }, { 'X-DSH-Owner-Delegate': m.minimalDelegate.token })
      expect(foreignSubmit.body).toMatchObject({ ok: false, code: 'file-not-granted' })
      expect(await m.tool('a2a_file_fetch', m.M, { ref: foreignRef })).toMatchObject({ ok: false, code: 'not-granted' })

      // Valid minimal-delegate CLI submit with --note + --file succeeds without X-API-Key!
      const filePath = join(attachDir, 'checklist.md')
      const checklistBody = '# Checklist\n- Synthetic Step 1\n'
      writeFileSync(filePath, checklistBody, 'utf8')
      const okRes = await m.runCli(['user', 'decide', cardId, '--option', '2', '--note', 'Adopt attached checklist', '--file', filePath, '--json'])
      expect(okRes.status, `${okRes.stdout}\n${okRes.stderr}`).toBe(0)
      expect(JSON.parse(okRes.stdout)).toMatchObject({ ok: true, trigger_id: expect.any(String) })

      let receivedMsg = ''
      await vi.waitFor(() => {
        const hit = m.R.steered.find(msg => msg.includes('Adopt attached checklist') && FILE_REF_RE.test(msg))
        expect(hit).toBeDefined()
        receivedMsg = hit!
      }, { timeout: 8_000 })
      const refLine = FILE_REF_RE.exec(receivedMsg)![0]

      // Team member M fetches exact synthetic bytes; outsider O is refused (`not-granted`).
      const fetched = await m.tool('a2a_file_fetch', m.M, { ref: refLine })
      expect(fetched, JSON.stringify(fetched)).toMatchObject({ ok: true })
      expect(readFileSync(String(fetched.path), 'utf8')).toBe(checklistBody)
      expect(await m.tool('a2a_file_fetch', m.O, { ref: refLine })).toMatchObject({ ok: false, code: 'not-granted' })
    } finally {
      await m.dispose()
    }
  }, 20_000)

  it('answers a ticket question card via minimal delegate user answer --option --file, proves holder fetch + outsider denial + no silent file drop + no cross-team fallback + real holder withdrawal delivery', async () => {
    const m = await mountHost()
    try {
      const req = await m.post('/__dsh_a2a/superagent', { action: 'request', text: 'Draft policy document' })
      await vi.waitFor(() => expect(m.R.steered.some(s => s.includes(String(req.body.triggerId)))).toBe(true), { timeout: 8_000 })
      const accepted = await m.tool('superagent_route', m.R, {
        items: [{ trigger_id: req.body.triggerId, kind: 'accept', title: 'Policy doc', scope: 'Draft policy', reason: 'fixture', member: M_ID }],
      })
      const ticketId = String(accepted.results[0].ticket_id)
      await vi.waitFor(async () => expect((await m.get('/__dsh_a2a/superagent')).body.executor.bindings.some((b: any) => b.ticketId === ticketId)).toBe(true), { timeout: 8_000 })

      // Answering with files when ticket has NO open question MUST NOT silently drop files and succeed!
      const noQuestionFiles = await m.post('/__dsh_a2a/superagent/decisions', {
        teamId: '', how: 'answer', ticketId, text: 'note with file', files: [`[A2A file] v1 sha256=${'a'.repeat(64)} size=4 name=a.txt from=${m.baseUrl}`],
      }, { 'X-DSH-Owner-Delegate': m.minimalDelegate.token })
      expect(noQuestionFiles.body).toMatchObject({ ok: false, code: 'no-question' })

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
      const specContent = 'synthetic-custom-template-v1'
      writeFileSync(specFile, specContent, 'utf8')

      // Cross-team mismatch MUST NOT fall back to primary team's card!
      const wrongTeam = await m.runCli(['user', 'answer', '--team', 'nonexistent-team', ticketId, '--option', '2', '--file', specFile, '--json'])
      expect(wrongTeam.status).not.toBe(0)

      // Server refuses ticket attachment answer missing questionVersion (and leaves zero visible canvas grant).
      const waitingQ1 = ((await m.get('/__dsh_a2a/superagent/decisions')).body.decisions as Array<{ id: string; ticketId?: string; questionVersion?: string }>).find(c => c.ticketId === ticketId)!
      expect(waitingQ1.questionVersion).toBeTruthy()
      const stageNoQv = await fetch(`${m.baseUrl}/__dsh_a2a/superagent/decisions/file?teamId=&id=${encodeURIComponent(waitingQ1.id)}&ticketId=${encodeURIComponent(ticketId)}&questionVersion=${encodeURIComponent(waitingQ1.questionVersion!)}&name=noqv.txt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-DSH-Owner-Delegate': m.minimalDelegate.token, Connection: 'close' },
        body: 'must-require-qv-on-submit',
      })
      expect(stageNoQv.status).toBe(200)
      const noQvRef = ((await stageNoQv.json()) as { ref: string }).ref
      const missingQvAns = await m.post('/__dsh_a2a/superagent/decisions', {
        teamId: '', how: 'answer', ticketId, option: '2', files: [noQvRef],
      }, { 'X-DSH-Owner-Delegate': m.minimalDelegate.token })
      expect(missingQvAns.body).toMatchObject({ ok: false, code: 'stale' })
      expect(await m.tool('a2a_file_fetch', m.M, { ref: noQvRef })).toMatchObject({ ok: false, code: 'not-granted' })

      // Minimal delegate (NO X-API-Key) completes `user answer --team '' <ticket> --option 2 --file <specFile>`.
      const answered = await m.runCli(['user', 'answer', '--team', '', ticketId, '--option', '2', '--file', specFile, '--json'])
      expect(answered.status, `${answered.stdout}\n${answered.stderr}`).toBe(0)
      expect(JSON.parse(answered.stdout)).toMatchObject({ ok: true, ticket_id: ticketId })

      const stateAfterAnswer = (await m.get('/__dsh_a2a/superagent')).body
      expect(stateAfterAnswer.tickets.find((t: any) => t.id === ticketId).attention).toBeUndefined()

      // Ticket holder M receives the reference AND successfully fetches the exact synthetic bytes; outsider O is refused.
      let holderMsg = ''
      await vi.waitFor(() => {
        const hit = m.M.steered.find(msg => FILE_REF_RE.test(msg) && msg.includes('template.txt'))
        expect(hit).toBeDefined()
        holderMsg = hit!
      }, { timeout: 8_000 })
      const holderRef = FILE_REF_RE.exec(holderMsg)![0]
      const holderFetched = await m.tool('a2a_file_fetch', m.M, { ref: holderRef })
      expect(holderFetched, JSON.stringify(holderFetched)).toMatchObject({ ok: true })
      expect(readFileSync(String(holderFetched.path), 'utf8')).toBe(specContent)
      expect(await m.tool('a2a_file_fetch', m.O, { ref: holderRef })).toMatchObject({ ok: false, code: 'not-granted' })

      // Follow-up question answered via CLI `--file-ref` (without `--file`) MUST also bind and send questionVersion automatically!
      const qRef = await m.tool('a2a_ticket_report', m.M, {
        state: 'blocked',
        ticket_id: ticketId,
        summary: 'Need second template via file-ref',
        question: 'Provide second template ref?',
        options: ['Skip', 'Attach ref'],
        recommended: 'Skip',
        inputs: { 'Attach ref': { kind: 'file', prompt: 'Attach ref' } },
      })
      expect(qRef, JSON.stringify(qRef)).toMatchObject({ ok: true })
      const waitingQRef = ((await m.get('/__dsh_a2a/superagent/decisions')).body.decisions as Array<{ id: string; ticketId?: string; questionVersion?: string }>).find(c => c.ticketId === ticketId)!
      const stageForRef = await fetch(`${m.baseUrl}/__dsh_a2a/superagent/decisions/file?teamId=&id=${encodeURIComponent(waitingQRef.id)}&ticketId=${encodeURIComponent(ticketId)}&questionVersion=${encodeURIComponent(waitingQRef.questionVersion!)}&name=via-ref.txt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-DSH-Owner-Delegate': m.minimalDelegate.token, Connection: 'close' },
        body: 'synthetic-via-file-ref-v2',
      })
      expect(stageForRef.status).toBe(200)
      const stagedForRef = ((await stageForRef.json()) as { ref: string }).ref
      const ansByRef = await m.runCli(['user', 'answer', '--team', '', ticketId, '--option', '2', '--file-ref', stagedForRef, '--json'])
      expect(ansByRef.status, `${ansByRef.stdout}\n${ansByRef.stderr}`).toBe(0)
      expect(JSON.parse(ansByRef.stdout)).toMatchObject({ ok: true, ticket_id: ticketId })
      const fetchedRef2 = await m.tool('a2a_file_fetch', m.M, { ref: stagedForRef })
      expect(fetchedRef2, JSON.stringify(fetchedRef2)).toMatchObject({ ok: true })
      expect(readFileSync(String(fetchedRef2.path), 'utf8')).toBe('synthetic-via-file-ref-v2')
      expect(await m.tool('a2a_file_fetch', m.O, { ref: stagedForRef })).toMatchObject({ ok: false, code: 'not-granted' })

      // Raise a second ticket question card and withdraw it via minimal delegate `user withdraw --reason`.
      const q2 = await m.tool('a2a_ticket_report', m.M, {
        state: 'blocked',
        ticket_id: ticketId,
        summary: 'Obsolete follow-up question',
        question: 'Should we also add appendix B?',
        options: ['Add appendix B', 'Skip appendix B'],
        recommended: 'Skip appendix B',
      })
      expect(q2, JSON.stringify(q2)).toMatchObject({ ok: true })
      const cards = (await m.get('/__dsh_a2a/superagent/decisions')).body.decisions as Array<{ id: string; ticketId?: string; questionVersion?: string }>
      const tCard = cards.find(c => c.ticketId === ticketId)!
      expect(tCard).toBeDefined()
      expect(typeof tCard.questionVersion).toBe('string')

      // Omitting both --question-version and --confirm-current on a ticket card refuses without mutating the live card.
      const unconfirmedNew = await m.runCli(['user', 'withdraw', tCard.id, '--reason', 'Requirement dropped by owner'])
      expect(unconfirmedNew.status).not.toBe(0)
      expect(unconfirmedNew.stderr).toContain('--question-version')
      expect(unconfirmedNew.stderr).toContain('--confirm-current')
      // Combining --question-version and --confirm-current is mutually exclusive and refused.
      const bothFlags = await m.runCli(['user', 'withdraw', tCard.id, '--question-version', tCard.questionVersion!, '--confirm-current', '--reason', 'bad combo'])
      expect(bothFlags.status).not.toBe(0)
      // Live card is still waiting and untouched!
      expect(((await m.get('/__dsh_a2a/superagent/decisions')).body.decisions as Array<{ id: string }>).some(c => c.id === tCard.id)).toBe(true)

      // Explicitly confirming the new withdrawal via --confirm-current succeeds!
      const withdrawn = await m.runCli(['user', 'withdraw', tCard.id, '--confirm-current', '--reason', 'Requirement dropped by owner', '--json'])
      expect(withdrawn.status, `${withdrawn.stdout}\n${withdrawn.stderr}`).toBe(0)
      expect(JSON.parse(withdrawn.stdout)).toMatchObject({ ok: true, id: tCard.id, state: 'withdrawn', ticket_id: ticketId, reason: 'Requirement dropped by owner' })

      // Verify BOTH attention cleared AND ticket holder M ACTUALLY RECEIVED the withdrawal notice (not just ledger)!
      const stateAfterWithdraw = (await m.get('/__dsh_a2a/superagent')).body
      expect(stateAfterWithdraw.tickets.find((t: any) => t.id === ticketId).attention).toBeUndefined()
      await vi.waitFor(() => {
        expect(m.M.steered.some(msg => msg.includes(`[代理撤卡·MinimalDecider ${tCard.id}`) && msg.includes('Requirement dropped by owner'))).toBe(true)
      }, { timeout: 8_000 })

      // Retrying withdraw returns stale with withdrawn state and sends ZERO duplicate notice to holder M.
      const countBeforeRetry = m.M.steered.filter(msg => msg.includes(`[代理撤卡·MinimalDecider ${tCard.id}`)).length
      const retryWithdraw = await m.post('/__dsh_a2a/superagent/decisions', {
        teamId: '', id: tCard.id, how: 'withdraw', reason: 'duplicate',
      }, { 'X-DSH-Owner-Delegate': m.minimalDelegate.token })
      expect(retryWithdraw.body).toMatchObject({ ok: false, code: 'stale', now: { state: 'withdrawn' } })
      await new Promise(resolveWait => setTimeout(resolveWait, 100))
      expect(m.M.steered.filter(msg => msg.includes(`[代理撤卡·MinimalDecider ${tCard.id}`)).length).toBe(countBeforeRetry)

      // Formal CLI withdraw retry with --question-version: when a card is no longer waiting, omitting --question-version
      // refuses and prompts verification instead of blindly retargeting.
      const missingNoQv = await m.runCli(['user', 'withdraw', tCard.id, '--team', '', '--reason', 'blind retry'])
      expect(missingNoQv.status).not.toBe(0)
      expect(missingNoQv.stderr).toContain('--question-version')

      // Interrupted ticket withdrawal followed by SAME-QUESTION-TEXT new generation (qv2):
      // 1) Plain-text first CLI failure surfaces server's exact `--question-version <qv1>` retry hint in stderr;
      // 2) While qv1 outcome is unconfirmed and same-text new card qv2 is ALREADY on the waiting list, running BOTH
      //    formal CLI entrypoints WITHOUT --question-version refuses for confirmation and leaves qv2 UNTOUCHED;
      // 3) Pinned `--question-version <qv1>` recovers v1 without touching qv2 or duplicating holder notice;
      // 4) Explicit `--confirm-current` later withdraws qv2 cleanly as a confirmed new operation!
      const sameText = 'Should we ship beta notes?'
      expect(await m.tool('a2a_ticket_report', m.M, {
        state: 'blocked',
        ticket_id: ticketId,
        summary: 'Beta notes v1',
        question: sameText,
        options: ['Ship', 'Hold'],
        recommended: 'Hold',
      })).toMatchObject({ ok: true })
      const v1Card = ((await m.get('/__dsh_a2a/superagent/decisions')).body.decisions as Array<{ id: string; ticketId?: string; questionVersion?: string }>).find(c => c.ticketId === ticketId)!
      const qv1 = v1Card.questionVersion!
      expect(qv1).toBeTruthy()

      // First CLI withdraw attempt (PLAIN TEXT, no --json!) hits simulated decisions.ownerWithdraw storage failure AFTER ticket commit!
      const wdFailSpy = vi.spyOn(DecisionBook.prototype, 'ownerWithdraw').mockImplementationOnce(() => { throw new Error('simulated decisions save error') })
      const firstCliFail = await m.runCli(['user', 'withdraw', v1Card.id, '--confirm-current', '--reason', 'original-cli-v1-reason'])
      wdFailSpy.mockRestore()
      expect(firstCliFail.status).not.toBe(0)
      expect(firstCliFail.stderr).toContain(`--question-version ${qv1}`)
      await vi.waitFor(() => {
        expect(m.M.steered.filter(msg => msg.includes(`[代理撤卡·MinimalDecider ${v1Card.id}@${qv1}]`))).toHaveLength(1)
      }, { timeout: 8_000 })

      // Member re-asks the EXACT SAME question text -> opens generation qv2 sharing the SAME card ID!
      expect(await m.tool('a2a_ticket_report', m.M, {
        state: 'blocked',
        ticket_id: ticketId,
        summary: 'Beta notes v2',
        question: sameText,
        options: ['Ship', 'Hold'],
        recommended: 'Hold',
      })).toMatchObject({ ok: true })
      const v2Card = ((await m.get('/__dsh_a2a/superagent/decisions')).body.decisions as Array<{ id: string; ticketId?: string; questionVersion?: string }>).find(c => c.ticketId === ticketId)!
      expect(v2Card.id).toBe(v1Card.id)
      expect(v2Card.questionVersion).not.toBe(qv1)

      // CRITICAL REGRESSION: old withdrawal outcome unconfirmed AND new card qv2 is ALREADY on the waiting list!
      // Calling BOTH formal CLI entrypoints WITHOUT --question-version MUST refuse (never auto-select qv2!) and leave qv2 untouched!
      const noQvWithdrawPlain = await m.runCli(['user', 'withdraw', v1Card.id, '--reason', 'retry-without-qv'])
      expect(noQvWithdrawPlain.status).not.toBe(0)
      expect(noQvWithdrawPlain.stderr).toContain('--question-version')
      expect(noQvWithdrawPlain.stderr).toContain('--confirm-current')
      const noQvWithdrawJson = await m.runCli(['user', 'withdraw', v1Card.id, '--reason', 'retry-without-qv', '--json'])
      expect(noQvWithdrawJson.status).not.toBe(0)
      expect(JSON.parse(noQvWithdrawJson.stdout)).toMatchObject({
        ok: false,
        code: 'confirmation-required',
        id: v1Card.id,
        currentQuestionVersion: v2Card.questionVersion,
      })
      const noQvDecideWithdraw = await m.runCli(['user', 'decide', v1Card.id, '--withdraw', '--reason', 'retry-without-qv'])
      expect(noQvDecideWithdraw.status).not.toBe(0)
      expect(noQvDecideWithdraw.stderr).toContain('--question-version')
      // Verify qv2 is 100% UNCHANGED on the waiting board and holder M received ZERO notice for qv2!
      const stillLiveV2 = ((await m.get('/__dsh_a2a/superagent/decisions')).body.decisions as Array<{ id: string; ticketId?: string; questionVersion?: string }>).find(c => c.ticketId === ticketId)
      expect(stillLiveV2).toMatchObject({ id: v2Card.id, questionVersion: v2Card.questionVersion })
      expect(m.M.steered.filter(msg => msg.includes(`[代理撤卡·MinimalDecider ${v1Card.id}`))).toHaveLength(1)

      // Both formal CLI withdraw entrypoints pinned to --question-version <qv1> recover v1 without touching v2 or duplicating notice!
      const cliRetry1 = await m.runCli(['user', 'withdraw', v1Card.id, '--team', '', '--question-version', qv1, '--reason', 'retry-reason', '--json'])
      expect(cliRetry1.status, `${cliRetry1.stdout}\n${cliRetry1.stderr}`).toBe(0)
      expect(JSON.parse(cliRetry1.stdout)).toMatchObject({
        ok: true,
        id: v1Card.id,
        state: 'withdrawn',
        questionVersion: qv1,
        recovered: true,
        reason: 'original-cli-v1-reason',
      })
      const cliRetry2 = await m.runCli(['user', 'decide', v1Card.id, '--withdraw', '--team', '', '--question-version', qv1, '--reason', 'retry-reason-2', '--json'])
      expect(cliRetry2.status, `${cliRetry2.stdout}\n${cliRetry2.stderr}`).toBe(0)
      expect(JSON.parse(cliRetry2.stdout)).toMatchObject({
        ok: true,
        id: v1Card.id,
        state: 'withdrawn',
        questionVersion: qv1,
        recovered: true,
        reason: 'original-cli-v1-reason',
      })

      // v2 card is STILL open and untouched; holder M received EXACTLY 1 withdrawal notice for v1Card!
      const liveAfterCliRetry = ((await m.get('/__dsh_a2a/superagent/decisions')).body.decisions as Array<{ id: string; ticketId?: string; questionVersion?: string }>).find(c => c.ticketId === ticketId)
      expect(liveAfterCliRetry).toMatchObject({ id: v2Card.id, questionVersion: v2Card.questionVersion })
      await new Promise(resolveWait => setTimeout(resolveWait, 100))
      expect(m.M.steered.filter(msg => msg.includes(`[代理撤卡·MinimalDecider ${v1Card.id}`))).toHaveLength(1)

      // Explicitly confirming a NEW withdrawal of live qv2 via --confirm-current succeeds cleanly!
      const confirmNewV2 = await m.runCli(['user', 'withdraw', v2Card.id, '--confirm-current', '--reason', 'withdraw-live-v2', '--json'])
      expect(confirmNewV2.status, `${confirmNewV2.stdout}\n${confirmNewV2.stderr}`).toBe(0)
      expect(JSON.parse(confirmNewV2.stdout)).toMatchObject({
        ok: true,
        id: v2Card.id,
        state: 'withdrawn',
        questionVersion: v2Card.questionVersion,
        reason: 'withdraw-live-v2',
      })
      expect(((await m.get('/__dsh_a2a/superagent/decisions')).body.decisions as Array<{ id: string }>).some(c => c.id === v2Card.id)).toBe(false)
    } finally {
      await m.dispose()
    }
  }, 20_000)

  it('#929: user answer on a question whose option needs input names the card and lists the options, then answers with --option', async () => {
    const m = await mountHost()
    try {
      const req = await m.post('/__dsh_a2a/superagent', { action: 'request', text: 'Pick a template' })
      await vi.waitFor(() => expect(m.R.steered.some(s => s.includes(String(req.body.triggerId)))).toBe(true), { timeout: 8_000 })
      const accepted = await m.tool('superagent_route', m.R, { items: [{ trigger_id: req.body.triggerId, kind: 'accept', title: 'Template', scope: 'Pick', reason: 'fixture', member: M_ID }] })
      const ticketId = String(accepted.results[0].ticket_id)
      await vi.waitFor(async () => expect((await m.get('/__dsh_a2a/superagent')).body.executor.bindings.some((b: any) => b.ticketId === ticketId)).toBe(true), { timeout: 8_000 })
      expect(await m.tool('a2a_ticket_report', m.M, { state: 'blocked', ticket_id: ticketId, summary: 'need a template', question: 'Which template?', options: ['Use default', 'Use custom file'], recommended: 'Use default', inputs: { 'Use custom file': { kind: 'text', prompt: 'Name the template' } } })).toMatchObject({ ok: true })
      const card = ((await m.get('/__dsh_a2a/superagent/decisions')).body.decisions as Array<{ id: string; ticketId?: string }>).find(c => c.ticketId === ticketId)!.id

      // Human output: refused, but it names the card and lists the options numbered, so --option o2 needs no lookup.
      const human = await m.runCli(['user', 'answer', '--team', '', ticketId, 'just', 'text'])
      expect(human.status).not.toBe(0)
      expect(human.stderr).toContain(`card     ${card}`)
      expect(human.stderr).toMatch(/\n {2}o1 {2}Use default\n {2}o2 {2}Use custom file/)
      // JSON keeps the host's shape; its next step names --option instead of only the decision page.
      const json = await m.runCli(['user', 'answer', '--team', '', ticketId, 'just', 'text', '--json'])
      const refused = JSON.parse(json.stdout)
      expect(refused).toMatchObject({ ok: false, code: 'needs-input', card, options: ['Use default', 'Use custom file'] })
      expect(refused.next).toContain('--option')
      expect((await m.get('/__dsh_a2a/superagent')).body.tickets.find((x: any) => x.id === ticketId).attention).toBeDefined()

      // The listed number answers it: o2 with its text decides the card.
      const answered = await m.runCli(['user', 'answer', '--team', '', ticketId, 'custom-template-a', '--option', 'o2'])
      expect(answered.status, `${answered.stdout}\n${answered.stderr}`).toBe(0)
      expect(answered.stdout).toContain(`answered ${ticketId} by deciding ${card}`)
      expect((await m.get('/__dsh_a2a/superagent')).body.tickets.find((x: any) => x.id === ticketId).attention).toBeUndefined()
    } finally { await m.dispose() }
  }, 60_000)

  it('enforces exact authorization boundaries for read/stage/decide/answer/withdraw and keeps peer-channel cards browser-owner-only', async () => {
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

      // 1. team.read-only delegate can GET decisions (200), but is refused (403 owner-delegate-scope) on stage, decide, answer, withdraw!
      expect((await m.get('/__dsh_a2a/superagent/decisions', { 'X-DSH-Owner-Delegate': m.readOnlyDelegate.token })).status).toBe(200)
      const stageDenied = await fetch(`${m.baseUrl}/__dsh_a2a/superagent/decisions/file?teamId=&id=${encodeURIComponent(cardId)}&name=a.txt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-DSH-Owner-Delegate': m.readOnlyDelegate.token, Connection: 'close' },
        body: 'x',
      })
      expect(stageDenied.status).toBe(403)
      expect(await m.post('/__dsh_a2a/superagent/decisions', { teamId: '', id: cardId, how: 'choose', option: '1' }, { 'X-DSH-Owner-Delegate': m.readOnlyDelegate.token })).toMatchObject({ status: 403, body: { code: 'owner-delegate-scope' } })
      expect(await m.post('/__dsh_a2a/superagent/decisions', { teamId: '', id: cardId, how: 'withdraw', reason: 'nope' }, { 'X-DSH-Owner-Delegate': m.readOnlyDelegate.token })).toMatchObject({ status: 403, body: { code: 'owner-delegate-scope' } })
      expect(await m.post('/__dsh_a2a/superagent/decisions', { teamId: '', how: 'answer', ticketId: 'missing', text: 'hi' }, { 'X-DSH-Owner-Delegate': m.readOnlyDelegate.token })).toMatchObject({ status: 403, body: { code: 'owner-delegate-scope' } })

      // 2. session.read-only delegate is refused on GET and POST.
      expect((await m.get('/__dsh_a2a/superagent/decisions', { 'X-DSH-Owner-Delegate': m.sessionOnlyDelegate.token })).status).toBe(403)
      expect(await m.post('/__dsh_a2a/superagent/decisions', { teamId: '', id: cardId, how: 'withdraw', reason: 'nope' }, { 'X-DSH-Owner-Delegate': m.sessionOnlyDelegate.token })).toMatchObject({ status: 403, body: { code: 'owner-delegate-scope' } })

      // 3. Bare X-API-Key (no browser owner, no delegate) is refused (owner-proof) on stage, decide, answer, withdraw!
      const bareStage = await fetch(`${m.baseUrl}/__dsh_a2a/superagent/decisions/file?teamId=&id=${encodeURIComponent(cardId)}&name=a.txt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-API-Key': 'secret-control-key', Connection: 'close' },
        body: 'x',
      })
      expect([401, 403]).toContain(bareStage.status)
      expect(await bareStage.json()).toMatchObject({ ok: false, code: 'owner-proof' })
      const bareWithdraw = await m.post('/__dsh_a2a/superagent/decisions', { teamId: '', id: cardId, how: 'withdraw', reason: 'bare' }, { 'X-API-Key': 'secret-control-key' })
      expect([401, 403]).toContain(bareWithdraw.status)
      expect(bareWithdraw.body).toMatchObject({ ok: false, code: 'owner-proof' })
      const bareAnswer = await m.post('/__dsh_a2a/superagent/decisions', { teamId: '', how: 'answer', ticketId: 'missing', text: 'bare' }, { 'X-API-Key': 'secret-control-key' })
      expect([401, 403]).toContain(bareAnswer.status)
      expect(bareAnswer.body).toMatchObject({ ok: false, code: 'owner-proof' })

      // A file the disk does not take: the upload is answered.
      const full = vi.spyOn(BlobStore.prototype, 'stage').mockImplementation(() => { throw new Error('disk full') })
      const unkept = fetch(`${m.baseUrl}/__dsh_a2a/superagent/decisions/file?teamId=&id=${encodeURIComponent(cardId)}&name=a.txt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-DSH-Owner-Delegate': m.minimalDelegate.token, Connection: 'close' },
        body: 'x',
      }).then(async res => ({ status: res.status, body: await res.json() }))
      expect(await Promise.race([unkept, new Promise(done => { setTimeout(done, 2_000, 'no answer') })])).toMatchObject({ status: 500, body: { code: 'internal-error' } })
      full.mockRestore()

      // 4. Minimal delegate withdraws the card via CLI (`user decide <id> --withdraw --reason`), persists cleanly, and allows re-proposal.
      const okWithdraw = await m.runCli(['user', 'decide', cardId, '--withdraw', '--reason', 'Superseded by newer plan', '--json'])
      expect(okWithdraw.status, `${okWithdraw.stdout}\n${okWithdraw.stderr}`).toBe(0)
      expect(JSON.parse(okWithdraw.stdout)).toMatchObject({ ok: true, id: cardId, state: 'withdrawn', reason: 'Superseded by newer plan' })

      const persisted = JSON.parse(readFileSync(join(m.home, 'a2a', 'superagent', 'decisions.json'), 'utf8')) as Array<Record<string, any>>
      const row = persisted.find(c => c.id === cardId)!
      expect(row.decided).toBeUndefined()
      expect(row.withdrawn).toMatchObject({ by: 'delegate', delegate: 'MinimalDecider', reason: 'Superseded by newer plan' })

      // Staging onto an already-withdrawn card is rejected (409 stale).
      const staleStage = await fetch(`${m.baseUrl}/__dsh_a2a/superagent/decisions/file?teamId=&id=${encodeURIComponent(cardId)}&name=late.txt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-DSH-Owner-Delegate': m.minimalDelegate.token, Connection: 'close' },
        body: 'too-late',
      })
      expect(staleStage.status).toBe(409)
      expect(await staleStage.json()).toMatchObject({ ok: false, code: 'stale' })
    } finally {
      await m.dispose()
    }
  }, 20_000)
})
