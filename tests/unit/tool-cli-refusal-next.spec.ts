// @vitest-environment node
/**
 * #282 refusal-next coverage for the top 10 highest-frequency model-tool and CLI refusal sites.
 * Verifies every refusal preserves its existing code/error while returning/printing an actionable `next` step.
 */
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cliEnv } from '../mesh/harness.ts'
import { mkdtempSync } from '../temp-dirs.ts'
import { createActTools } from '../../src/tools/act.ts'
import { registerTaskRead } from '../../src/tools/task-read.ts'
import { registerSuperagentTools } from '../../src/superagent/host/tools.ts'
import { TaskBodies } from '../../src/task-bodies.ts'

const execFileAsync = promisify(execFile)
const CLI = resolve(import.meta.dirname, '../../cli/a2a.mjs')

interface RegisteredTool {
  name: string
  execute: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<Record<string, unknown>>
  output?: { render?: (args: unknown, value: Record<string, unknown>) => Array<{ type: string; text: string }> }
}

function toolRegistry() {
  const map = new Map<string, RegisteredTool>()
  const ctx = { tools: { register: (t: RegisteredTool) => { map.set(t.name, t) } } } as never
  return { ctx, map }
}

const servers: Array<ReturnType<typeof createServer>> = []
afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!
    await new Promise<void>(r => s.close(() => r()))
  }
})

async function stubServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
  const s = createServer(handler)
  servers.push(s)
  await new Promise<void>(r => s.listen(0, '127.0.0.1', () => r()))
  const addr = s.address() as { port: number }
  return `http://127.0.0.1:${String(addr.port)}`
}

async function runCli(args: string[], cliHome: string, extra: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], {
      env: { ...cliEnv(cliHome), ...extra },
      timeout: 15_000,
    })
    return { code: 0, stdout, stderr }
  } catch (error) {
    const e = error as { code?: number; stdout?: string; stderr?: string }
    return { code: typeof e.code === 'number' ? e.code : 1, stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? '') }
  }
}

describe('#282 model tool refusal next steps', () => {
  it('a2a_route renders result.next when present and attaches next on bare process-face refusal', async () => {
    const { ctx, map } = toolRegistry()
    const act = createActTools({
      ctx,
      config: { team: 'dsh', routeTimeoutMs: 5_000 } as never,
      logger: { info: () => {}, warn: () => {} } as never,
      sessionNodes: new Map(),
      joinedSessions: { has: () => true } as never,
      exposureStore: { setTier: () => {} } as never,
      reportRing: [],
      recordTeamAudit: () => {},
      a2aJoinGateRefusal: () => {},
      id8: s => s.slice(0, 8),
      routeTrunk: async () => ({ ok: false, error: 'ambiguous canvas', next: 'use dsh/canvas/team@12345678' }),
    })
    act.registerRoute()
    const tool = map.get('a2a_route')!
    const bare = await tool.execute({ team: 'dsh', message: 'hi' }, { agent: { id: 'session-1' }, signal: new AbortController().signal })
    expect(bare).toMatchObject({ ok: false, code: -32000 })
    expect(String(bare.next)).toContain('a2a_teams')
    expect(tool.output?.render?.({}, bare)?.[0]?.text).toContain('\nNext: ')

    // Without next: legacy text unchanged.
    expect(tool.output?.render?.({}, { ok: false, code: -32000, error: 'peer down' })?.[0]?.text).toBe('A2A route failed (code -32000): peer down')
    // With next: model-facing render surfaces Next:.
    expect(tool.output?.render?.({}, { ok: false, code: -32000, error: 'ambiguous', next: 'copy @12345678' })?.[0]?.text)
      .toBe('A2A route failed (code -32000): ambiguous\nNext: copy @12345678')
  })

  it('a2a_exposure and a2a_report attach actionable next steps and render them', async () => {
    let now = 1_000_000
    const { ctx, map } = toolRegistry()
    const act = createActTools({
      ctx,
      config: { team: 'dsh', routeTimeoutMs: 5_000 } as never,
      logger: { info: () => {}, warn: () => {} } as never,
      sessionNodes: new Map(),
      joinedSessions: { has: () => false } as never,
      exposureStore: { setTier: () => {} } as never,
      reportRing: [],
      recordTeamAudit: () => {},
      a2aJoinGateRefusal: () => {},
      id8: s => s.slice(0, 8),
      routeTrunk: async () => ({ ok: true }),
      now: () => now,
    })
    act.registerExposure()
    act.registerReport()

    const exposure = map.get('a2a_exposure')!
    const noAgent = await exposure.execute({ tier: 'fleet' }, {})
    expect(noAgent).toMatchObject({ ok: false, error: expect.stringContaining('no agent context') })
    expect(String(noAgent.next)).toContain('a2a_exposure')
    expect(exposure.output?.render?.({}, noAgent)?.[0]?.text).toContain('\nNext: ')

    const unjoined = await exposure.execute({ tier: 'fleet' }, { agent: { id: 'session-unjoined' } })
    expect(unjoined).toMatchObject({ ok: false, error: expect.stringContaining('not joined') })
    expect(String(unjoined.next)).toContain('/__dsh_a2a/join')
    expect(exposure.output?.render?.({}, unjoined)?.[0]?.text).toContain('\nNext: ')

    const report = map.get('a2a_report')!
    const empty = await report.execute({ message: '   ' }, { agent: { id: 'session-1' } })
    expect(empty).toMatchObject({ ok: false, error: 'message is required' })
    expect(String(empty.next)).toContain('non-empty')
    expect(report.output?.render?.({}, empty)?.[0]?.text).toContain('\nNext: ')

    const tooLong = await report.execute({ message: 'x'.repeat(4001) }, { agent: { id: 'session-1' } })
    expect(tooLong).toMatchObject({ ok: false, error: expect.stringContaining('4000-char') })
    expect(String(tooLong.next)).toContain('4000')

    expect((await report.execute({ message: 'same' }, { agent: { id: 'session-1' } })).ok).toBe(true)
    const rateLimited = await report.execute({ message: 'second' }, { agent: { id: 'session-1' } })
    expect(rateLimited).toMatchObject({ ok: false, error: expect.stringContaining('rate limited') })
    expect(String(rateLimited.next)).toContain('30 seconds')

    now += 31_000
    expect((await report.execute({ message: 'same' }, { agent: { id: 'session-1' } })).ok).toBe(true)
    now += 31_000
    expect((await report.execute({ message: 'same' }, { agent: { id: 'session-1' } })).ok).toBe(true)
    now += 31_000
    const looped = await report.execute({ message: 'same' }, { agent: { id: 'session-1' } })
    expect(looped).toMatchObject({ ok: false, error: expect.stringContaining('循环检测') })
    expect(String(looped.next)).toContain('10-minute')
  })

  it('a2a_task_read returns next on not-found while keeping foreign and missing tasks indistinguishable', async () => {
    const { ctx, map } = toolRegistry()
    const taskBodies = new TaskBodies('', () => 1_000_000)
    taskBodies.keep('direct-secret', 'session-owner', 'cli/1111', 'private')
    registerTaskRead({ ctx, taskBodies, markConsumed: vi.fn() })
    const read = map.get('a2a_task_read')!
    const foreign = await read.execute({ task_id: 'direct-secret' }, { agent: { id: 'session-other' } })
    const missing = await read.execute({ task_id: 'direct-none' }, { agent: { id: 'session-other' } })
    expect(foreign).toEqual(missing)
    expect(foreign).toMatchObject({ ok: false, code: 'not-found' })
    expect(String(foreign.next)).toContain('a2a_tasks')
    expect(read.output?.render?.({}, foreign)?.[0]?.text).toContain('\nNext: ')
  })

  it('a2a_ticket_report and a2a_ticket_read attach actionable next on role and argument refusals', async () => {
    const { ctx, map } = toolRegistry()
    const fakeHost = {
      roleOf: (id: string) => (id === 'member-1' || id === 'observer-1' ? 'member' : undefined),
      isObserver: (id: string) => id === 'observer-1',
      settings: { members: ['member-1', 'observer-1'], approvers: [] },
      activeTurnRunOf: () => undefined,
      yglReadyRefusal: () => undefined,
      readyNeedsConfirm: () => undefined,
      readCarriesExternal: () => false,
      store: { tickets: { where: () => [], get: () => undefined } },
      executor: { memberOfTicket: () => undefined, decisionCardsOfTicket: () => [] },
    }
    registerSuperagentTools(ctx, id => (id === 'member-1' || id === 'observer-1' ? fakeHost as never : undefined))

    const report = map.get('a2a_ticket_report')!
    const reportCases: Array<[Record<string, unknown>, Record<string, unknown>, string]> = [
      [{ ticket_id: 't1', state: 'progress', summary: 'x' }, { agent: { id: 'stranger' } }, 'not-member'],
      [{ ticket_id: 't1', state: 'bogus', summary: 'x' }, { agent: { id: 'member-1' } }, 'state'],
      [{ ticket_id: '   ', state: 'progress', summary: 'x' }, { agent: { id: 'member-1' } }, 'missing'],
      [{ ticket_id: 't1', state: 'progress', summary: '   ' }, { agent: { id: 'member-1' } }, 'missing'],
      [{ ticket_id: 't1', state: 'progress', summary: 'hi', peer_channel: { to: 'm2' }, files: ['a.txt'] }, { agent: { id: 'member-1' } }, 'peer-channel-arguments'],
      [{ ticket_id: 't1', state: 'progress', summary: 'hi', ygl: Array.from({ length: 41 }, (_, i) => `n${i}`) }, { agent: { id: 'member-1' } }, 'ygl'],
      [{ ticket_id: 't1', state: 'waiting', summary: 'q', question: 'pick?' }, { agent: { id: 'member-1' } }, 'decision'],
      [{ ticket_id: 't1', state: 'progress', summary: 'hi', inputs: { a: '1' } }, { agent: { id: 'member-1' } }, 'inputs'],
      [{ ticket_id: 't1', state: 'progress', summary: 'hi', files: ['a.txt'] }, { agent: { id: 'member-1' } }, 'files'],
      [{ ticket_id: 't1', state: 'progress', summary: 'hi', file_to: 'm2' }, { agent: { id: 'member-1' } }, 'file-delivery-arguments'],
    ]
    for (const [args, exec, code] of reportCases) {
      const out = await report.execute(args, exec)
      expect(out, code).toMatchObject({ ok: false, code })
      expect(typeof out.next === 'string' && out.next.trim().length > 0, `${code} missing next`).toBe(true)
    }

    const read = map.get('a2a_ticket_read')!
    const readCases: Array<[Record<string, unknown>, Record<string, unknown>, string]> = [
      [{ kind: 'mine' }, { agent: { id: 'stranger' } }, 'not-member'],
      [{ kind: 'ticket', ticket_id: 't-other' }, { agent: { id: 'member-1' } }, 'not-yours'],
      [{ kind: 'ticket', ticket_id: 't-missing' }, { agent: { id: 'observer-1' } }, 'unknownTicket'],
      [{ kind: 'outbound' }, { agent: { id: 'member-1' } }, 'not-approver'],
      [{ kind: 'team' }, { agent: { id: 'member-1' } }, 'not-observer'],
      [{ kind: 'bogus' }, { agent: { id: 'observer-1' } }, 'kind'],
    ]
    for (const [args, exec, code] of readCases) {
      const out = await read.execute(args, exec)
      expect(out, code).toMatchObject({ ok: false, code })
      expect(typeof out.next === 'string' && out.next.trim().length > 0, `${code} missing next`).toBe(true)
    }
  })
})

describe('#282 CLI refusal next steps', () => {
  it('prints next on 403 route delivery, state 503, admission refusal, user empty delegate & missing decision, file send, and file fetch', async () => {
    const cliHome = mkdtempSync(join(tmpdir(), 'a2a-cli-282-next-'))
    const sampleBytes = Buffer.from('hello-bytes')
    const sampleSha = createHash('sha256').update(sampleBytes).digest('hex')
    const wrongBytes = Buffer.from('corrupt-bytes-wrong')

    const base = await stubServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/a2a/direct') {
        res.writeHead(403, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, delivered: false, error: 'caller not in canvas', next: 'ask host owner to add this handle to the canvas' }))
        return
      }
      if (url.pathname === '/__dsh_a2a/state') {
        res.writeHead(503, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'starting up' }))
        return
      }
      if (url.pathname === '/__dsh_a2a/cli-deposit') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'handle unknown', next: 'run a2a-net publish first' }))
        return
      }
      if (url.pathname === '/__dsh_a2a/superagent/decisions') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, decisions: [] }))
        return
      }
      if (url.pathname === '/a2a/blob') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(wrongBytes)
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'not found' }))
    })

    const extra = { A2A_HOME: base, A2A_KEY: 'test-key' }
    const init = await runCli(['init', 'tester-next', '--home', base], cliHome, extra)
    expect(init.code).toBe(0)

    // 1. printDelivery 403 preserves host's structured next alongside keyHint.
    const route403 = await runCli(['route', 'dsh/11111111', 'hello'], cliHome, extra)
    expect(route403.code).toBe(1)
    expect(route403.stderr).toContain('[route] next: ask host owner to add this handle to the canvas')

    // 2. state() non-200/401/403 prints [state] next:.
    const status503 = await runCli(['status'], cliHome, extra)
    expect(status503.code).toBe(1)
    expect(status503.stderr).toContain('state face 503')
    expect(status503.stderr).toContain('[state] next:')

    // 3. admission refusal prints [admission] next:.
    const adm = await runCli(['admission', 'dsh/11111111'], cliHome, extra)
    expect(adm.code).toBe(1)
    expect(adm.stderr).toContain('[admission] next: run a2a-net publish first')

    // 4. user window --all with no saved delegates prints [user] next:.
    const noDel = await runCli(['user', 'window', '--all'], cliHome, extra)
    expect(noDel.code).toBe(1)
    expect(noDel.stderr).toContain('no owner delegate saved for any node')
    expect(noDel.stderr).toContain('[user] next: run `a2a-net user pair')

    // 5. user decide <missing-id> with delegate present prints [user] next:.
    writeFileSync(join(cliHome, 'owner-delegates.json'), JSON.stringify({ homes: { [base]: { token: 'dshod_aaaaaaaaaaaaaaaaaaaaaaaa', name: 'local' } } }))
    const noDec = await runCli(['user', 'decide', 'dec-missing', '--approve'], cliHome, extra)
    expect(noDec.code).toBe(1)
    expect(noDec.stderr).toContain('no waiting decision dec-missing')
    expect(noDec.stderr).toContain('[user] next: run `a2a-net user decisions`')

    // 6. file send local preflight failures print [file send] next:.
    const missingFile = await runCli(['file', 'send', 'dsh/11111111', join(cliHome, 'does-not-exist.txt')], cliHome, extra)
    expect(missingFile.code).toBe(1)
    expect(missingFile.stderr).toContain('[file send] next:')

    const dirPath = join(cliHome, 'adir')
    mkdirSync(dirPath)
    const notFile = await runCli(['file', 'send', 'dsh/11111111', dirPath], cliHome, extra)
    expect(notFile.code).toBe(1)
    expect(notFile.stderr).toContain('[file send] next:')

    // 7. file fetch size mismatch & symlink --out print [file fetch] next:.
    const refLine = `[A2A file] v1 sha256=${sampleSha} size=${String(sampleBytes.byteLength)} name=note.txt from=${base}`
    const badSize = await runCli(['file', 'fetch', refLine, '--out', cliHome], cliHome, extra)
    expect(badSize.code).toBe(1)
    expect(badSize.stderr).toContain('[file fetch] next:')

    const linkOut = join(cliHome, 'out-link')
    symlinkSync(dirPath, linkOut)
    const refMatchSize = `[A2A file] v1 sha256=${createHash('sha256').update(wrongBytes).digest('hex')} size=${String(wrongBytes.byteLength)} name=note.txt from=${base}`
    const badLink = await runCli(['file', 'fetch', refMatchSize, '--out', linkOut], cliHome, extra)
    expect(badLink.code).toBe(1)
    expect(badLink.stderr).toContain('[file fetch] next: pass --out <real-directory>')
  }, 60_000)
})
