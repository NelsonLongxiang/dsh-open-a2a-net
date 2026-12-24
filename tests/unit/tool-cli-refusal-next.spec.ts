// @vitest-environment node
/**
 * #282 refusal-next coverage for the top 10 highest-frequency model-tool and CLI refusal sites.
 * Verifies every refusal preserves its existing code/error while returning/printing an actionable `next` step.
 */
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdirSync, readFileSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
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
  it('a2a_route hands on the next step of a refusal, and renders it', async () => {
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
      routeTrunk: async () => ({ ok: false, code: -32000, error: 'ambiguous canvas', next: 'use dsh/canvas/team@12345678' }),
    })
    act.registerRoute()
    const tool = map.get('a2a_route')!
    const refused = await tool.execute({ team: 'dsh/canvas/team', message: 'hi' }, { agent: { id: 'session-1' }, signal: new AbortController().signal })
    expect(refused).toMatchObject({ ok: false, code: -32000, next: 'use dsh/canvas/team@12345678' })
    expect(tool.output?.render?.({}, refused)?.[0]?.text).toContain('\nNext: use dsh/canvas/team@12345678')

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
      [{ ticket_id: 't1', state: 'waiting', summary: 'q', question: 'pick?', options: ['a', 'b'], recommended: 'a', level: 'P9' }, { agent: { id: 'member-1' } }, 'decision'],
      [{ ticket_id: 't1', state: 'progress', summary: 'hi', inputs: { a: '1' } }, { agent: { id: 'member-1' } }, 'inputs'],
      [{ ticket_id: 't1', state: 'progress', summary: 'hi', files: ['a.txt'] }, { agent: { id: 'member-1' } }, 'files'],
      [{ ticket_id: 't1', state: 'progress', summary: 'hi', file_to: 'm2' }, { agent: { id: 'member-1' } }, 'file-delivery-arguments'],
    ]
    for (const [args, exec, code] of reportCases) {
      const out = await report.execute(args, exec)
      expect(out, code).toMatchObject({ ok: false, code })
      expect(typeof out.next === 'string' && out.next.trim().length > 0, `${code} missing next`).toBe(true)
      if (code === 'decision') expect(String(out.next)).toContain('P0–P3')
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
    const sameLenWrongBytes = Buffer.from('X'.repeat(sampleBytes.byteLength))
    let blobMode: 'wrong-size' | 'wrong-sha' | 'match-wrong' = 'wrong-size'
    let depositMode: 'admission-400' | 'renew-400' = 'admission-400'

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
        if (depositMode === 'renew-400') {
          let raw = ''
          req.on('data', c => { raw += String(c) })
          req.on('end', () => {
            const body = JSON.parse(raw || '{}') as { action?: string }
            if (body.action === 'list') {
              res.writeHead(200, { 'content-type': 'application/json' })
              res.end(JSON.stringify({ ok: true, deposits: [] }))
              return
            }
            if (body.action === 'inbox') {
              res.writeHead(200, { 'content-type': 'application/json' })
              res.end(JSON.stringify({ ok: true, mail: [] }))
              return
            }
            res.writeHead(400, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: false, error: 'deposit expired' }))
          })
          return
        }
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'handle unknown', next: 'run a2a-net publish first' }))
        return
      }
      if (url.pathname === '/__dsh_a2a/cli-mail') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, handle: 'dsh/1111111111111111', expiresAt: Date.now() + 60_000, messages: [], seq: 0 }))
        return
      }
      if (url.pathname === '/__dsh_a2a/superagent/decisions') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, decisions: [] }))
        return
      }
      if (url.pathname === '/a2a/blob-stage') {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'staging store full' }))
        return
      }
      if (url.pathname === '/a2a/blob') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(blobMode === 'wrong-size' ? wrongBytes : blobMode === 'wrong-sha' ? sameLenWrongBytes : wrongBytes)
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

    // 4. user window --all with no saved delegates prints valid [user] next: commands.
    const noDel = await runCli(['user', 'window', '--all'], cliHome, extra)
    expect(noDel.code).toBe(1)
    expect(noDel.stderr).toContain('no owner delegate saved for any node')
    expect(noDel.stderr).toContain('[user] next: run `a2a-net user pair [--name N] --home <url>` (or `a2a-net user import --token-file F --home <url>`) first')
    expect(noDel.stderr).not.toContain('import-token')

    // 5. user decide <missing-id> with delegate present prints accurate [user] next: (points to user state, not --team decide).
    writeFileSync(join(cliHome, 'owner-delegates.json'), JSON.stringify({ homes: { [base]: { token: 'dshod_aaaaaaaaaaaaaaaaaaaaaaaa', name: 'local' } } }))
    const noDec = await runCli(['user', 'decide', 'dec-missing', '--approve'], cliHome, extra)
    expect(noDec.code).toBe(1)
    expect(noDec.stderr).toContain('no waiting decision dec-missing')
    expect(noDec.stderr).toContain('[user] next: run `a2a-net user decisions` to list active waiting decision ids (or run `a2a-net user state --team ID` to inspect settled cards)')

    // 6. file send local preflight failures (missing, non-file, oversized) + staging fallback print [file send] next:.
    const missingFile = await runCli(['file', 'send', join(cliHome, 'does-not-exist.txt'), 'dsh/11111111'], cliHome, extra)
    expect(missingFile.code).toBe(1)
    expect(missingFile.stderr).toContain('[file send] next: check that the file path exists')

    const dirPath = join(cliHome, 'adir')
    mkdirSync(dirPath)
    const notFile = await runCli(['file', 'send', dirPath, 'dsh/11111111'], cliHome, extra)
    expect(notFile.code).toBe(1)
    expect(notFile.stderr).toContain('[file send] next: pass a regular file path')

    const hugeFile = join(cliHome, 'huge.bin')
    writeFileSync(hugeFile, '')
    truncateSync(hugeFile, 64 * 1024 * 1024 + 1)
    const oversized = await runCli(['file', 'send', hugeFile, 'dsh/11111111'], cliHome, extra)
    expect(oversized.code).toBe(1)
    expect(oversized.stderr).toContain('[file send] next: split or compress the file')

    const smallFile = join(cliHome, 'small.txt')
    writeFileSync(smallFile, 'ok')
    const stageFail = await runCli(['file', 'send', smallFile, 'dsh/11111111'], cliHome, extra)
    expect(stageFail.code).toBe(1)
    expect(stageFail.stderr).toContain('[file send] next: run `a2a-net doctor`')

    // 7. file fetch size mismatch, sha256 mismatch, symlink --out, and existing-file conflict print [file fetch] next:.
    const refLine = `[A2A file] v1 sha256=${sampleSha} size=${String(sampleBytes.byteLength)} name=note.txt from=${base}`
    blobMode = 'wrong-size'
    const badSize = await runCli(['file', 'fetch', refLine, '--out', cliHome], cliHome, extra)
    expect(badSize.code).toBe(1)
    expect(badSize.stderr).toContain('[file fetch] next:')

    blobMode = 'wrong-sha'
    const badSha = await runCli(['file', 'fetch', refLine, '--out', cliHome], cliHome, extra)
    expect(badSha.code).toBe(1)
    expect(badSha.stderr).toContain('[file fetch] next: verify the reference line was copied intact')

    const linkOut = join(cliHome, 'out-link')
    symlinkSync(dirPath, linkOut)
    blobMode = 'match-wrong'
    const wrongSha = createHash('sha256').update(wrongBytes).digest('hex')
    const refMatchSize = `[A2A file] v1 sha256=${wrongSha} size=${String(wrongBytes.byteLength)} name=note.txt from=${base}`
    const badLink = await runCli(['file', 'fetch', refMatchSize, '--out', linkOut], cliHome, extra)
    expect(badLink.code).toBe(1)
    expect(badLink.stderr).toContain('[file fetch] next: pass --out <real-directory>')

    const conflictDir = join(cliHome, 'conflict-dir')
    mkdirSync(conflictDir)
    writeFileSync(join(conflictDir, `${wrongSha.slice(0, 12)}-note.txt`), 'different-existing-bytes')
    const conflictRes = await runCli(['file', 'fetch', refMatchSize, '--out', conflictDir], cliHome, extra)
    expect(conflictRes.code).toBe(1)
    expect(conflictRes.stderr).toContain('[file fetch] next: pass --out <empty-directory>')

    // 8. inbox --wait --renew refusal fallback prints [inbox] next: on stderr.
    depositMode = 'renew-400'
    const renewFail = await runCli(['inbox', '--wait', '--renew', '--interval', '1s', '--timeout', '1s'], cliHome, extra)
    expect(renewFail.stderr).toContain('[inbox] next: run `a2a-net publish`')
  }, 60_000)

  it('every a2a-net command cited in cli/a2a.mjs next: hints is a real CLI command', () => {
    const src = readFileSync(CLI, 'utf8')
    const topCommands = new Set(['init', 'whoami', 'publish', 'revoke', 'status', 'teams', 'tasks', 'route', 'receipt', 'tell-host', 'inbox', 'admission', 'file', 'user', 'doctor', 'node', 'superagent', 'skills', 'pi', 'serve', 'ticket'])
    const userSubs = new Set(['issue', 'import', 'pair', 'nodes', 'serve', 'list', 'delegates', 'revoke', 'node', 'builder', 'window', 'teams', 'watch', 'ticket', 'state', 'score', 'decisions', 'decide', 'answer', 'request', 'session', 'sessions', 'context', 'stop'])
    const fileSubs = new Set(['send', 'fetch', 'grants', 'revoke'])
    const nextMatches = [...src.matchAll(/next:[^`'\n]*`a2a-net\s+([a-z-]+)(?:\s+([a-z-]+))?/g)]
    expect(nextMatches.length).toBeGreaterThan(0)
    for (const m of nextMatches) {
      const cmd = m[1]!
      const sub = m[2]
      expect(topCommands.has(cmd), `unknown CLI command in next hint: a2a-net ${cmd}`).toBe(true)
      if (cmd === 'user' && sub !== undefined && !sub.startsWith('-')) {
        expect(userSubs.has(sub), `unknown user subcommand in next hint: a2a-net user ${sub}`).toBe(true)
      }
      if (cmd === 'file' && sub !== undefined && !sub.startsWith('-')) {
        expect(fileSubs.has(sub), `unknown file subcommand in next hint: a2a-net file ${sub}`).toBe(true)
      }
    }
  })
})
