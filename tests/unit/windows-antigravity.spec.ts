// @vitest-environment node
/**
 * Isolated simulated-win32 tests for read-only Antigravity (agy) session discovery,
 * metadata resolution, transcript reading, and adversarial filesystem hardening.
 * Synthetic fixtures follow the real Antigravity CLI 1.6.5 on-disk schema:
 *   - presence/<id>.lock (0-byte lock file held open by live agy process)
 *   - brain/<id>/.system_generated/logs/transcript_full.jsonl (step_index, type, status, created_at, content, tool_calls)
 *   - annotations/<id>.pbtxt (title: "...")
 *   - conversation_summaries.db (conversation_summaries table: conversation_id, title, workspace_uris)
 *   - history.jsonl ({ conversationId, workspace, display, timestamp })
 */
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { eventsPageOf } from '../../src/session-events-page.ts'
import { mkdtempSync } from '../temp-dirs.ts'

let mockPlatform: NodeJS.Platform = 'win32'
vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), platform: () => mockPlatform }))

const origPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform')!
const setWin32 = (win: boolean): void => {
  mockPlatform = win ? 'win32' : origPlatformDesc.value as NodeJS.Platform
  Object.defineProperty(process, 'platform', { value: win ? 'win32' : origPlatformDesc.value, configurable: true })
}

afterEach(() => {
  setWin32(false)
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

const T0 = Date.parse('2026-12-30T08:00:00Z')
type Step = Record<string, unknown>

function setupWinEnv(heldById: Record<string, number>) {
  const root = mkdtempSync(join(tmpdir(), 'a2a-win-agy-'))
  const home = join(root, 'Users', 'alice')
  const otherUserHome = join(root, 'Users', 'bob')
  const winSys = join(root, 'Windows')
  const psDir = join(winSys, 'System32', 'WindowsPowerShell', 'v1.0')
  const statePath = join(root, 'held.json')
  mkdirSync(join(home, '.gemini', 'antigravity-cli', 'presence'), { recursive: true })
  mkdirSync(join(home, '.gemini', 'antigravity-cli', 'annotations'), { recursive: true })
  mkdirSync(join(home, '.gemini', 'antigravity-cli', 'brain'), { recursive: true })
  mkdirSync(join(otherUserHome, '.gemini', 'antigravity-cli', 'presence'), { recursive: true })
  mkdirSync(psDir, { recursive: true })
  writeFileSync(statePath, JSON.stringify(heldById))
  const seenInvocations = join(root, 'ps-calls.jsonl')
  const psHelper = join(root, 'fake-ps.cjs')
  writeFileSync(psHelper, `const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const stdin = args.some(a => a.endsWith('windows-locks.ps1')) ? fs.readFileSync(0, 'utf8') : '';
fs.appendFileSync(${JSON.stringify(seenInvocations)}, JSON.stringify({ args, stdin }) + '\\n');
if (args.some(a => a.endsWith('windows-locks.ps1'))) {
  const req = JSON.parse(stdin || '{}');
  const held = JSON.parse(fs.readFileSync(${JSON.stringify(statePath)}, 'utf8'));
  const out = {};
  for (const p of (req.locks || [])) {
    const base = path.basename(p, '.lock');
    if (Object.prototype.hasOwnProperty.call(held, base)) out[base] = held[base];
  }
  console.log(JSON.stringify(out));
} else {
  console.log('4C4C4544');
}
`)
  writeFileSync(join(psDir, 'powershell.exe'), `#!/bin/sh\nNODE_OPTIONS= exec ${JSON.stringify(process.execPath)} ${JSON.stringify(psHelper)} "$@"\n`, { mode: 0o755 })
  chmodSync(join(psDir, 'powershell.exe'), 0o755)

  const agy = (...parts: string[]): string => join(home, '.gemini', 'antigravity-cli', ...parts)
  const setShm = (on: boolean): void => {
    const p = agy('conversation_summaries.db-shm')
    if (on) writeFileSync(p, '')
    else rmSync(p, { force: true })
  }
  setShm(true)
  const addConv = (id: string, steps: Step[], opts: { title?: string; lock?: boolean } = {}): string => {
    const logsDir = agy('brain', id, '.system_generated', 'logs')
    mkdirSync(logsDir, { recursive: true })
    const logPath = join(logsDir, 'transcript_full.jsonl')
    writeFileSync(logPath, steps.map((s, idx) => JSON.stringify({ step_index: idx, status: 'DONE', created_at: new Date(T0 + idx * 1000).toISOString(), ...s })).join('\n') + '\n')
    if (opts.title !== undefined) writeFileSync(agy('annotations', `${id}.pbtxt`), `title: ${JSON.stringify(opts.title)}\nlast_user_view_time { seconds: 1 }\n`)
    if (opts.lock !== false) writeFileSync(agy('presence', `${id}.lock`), '')
    return logPath
  }
  const writeSummaryDb = (rows: Array<{ id: string; title: string; workspaceUris: string }>): void => {
    const db = new DatabaseSync(agy('conversation_summaries.db'))
    db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT "", workspace_uris TEXT NOT NULL DEFAULT "[]")')
    const ins = db.prepare('INSERT INTO conversation_summaries (conversation_id, title, workspace_uris) VALUES (?, ?, ?)')
    for (const r of rows) ins.run(r.id, r.title, r.workspaceUris)
    db.close()
  }
  return { root, home, otherUserHome, winSys, agy, setShm, addConv, writeSummaryDb, statePath, seenInvocations }
}

describe('Windows Antigravity (agy) read-only discovery & adversarial guards', () => {
  it('discovers live held Windows agy sessions without lsof, resolves titles/workspaces/states, skips closed locks, and serves transcript pages', async () => {
    const env = setupWinEnv({
      '11111111-1111-4111-8111-111111111111': 4242,
      '22222222-2222-4222-8222-222222222222': 4243,
      '33333333-3333-4333-8333-333333333333': 4244,
    })
    const idIdle = '11111111-1111-4111-8111-111111111111'
    const idWork = '22222222-2222-4222-8222-222222222222'
    const idSkipped = '33333333-3333-4333-8333-333333333333'
    const idClosed = '44444444-4444-4444-8444-444444444444'

    const logIdle = env.addConv(idIdle, [
      { type: 'USER_INPUT', content: '<USER_REQUEST>\n帮我看下构建日志\n</USER_REQUEST>' },
      { type: 'PLANNER_RESPONSE', content: '构建已通过，全部 12 项检查正常。', model: 'Gemini Neon' },
    ], { title: '发布前构建排查' })
    env.addConv(idWork, [
      { type: 'USER_INPUT', content: '<USER_REQUEST>\n继续跑回归\n</USER_REQUEST>' },
      { type: 'PLANNER_RESPONSE', content: '正在执行回归测试', tool_calls: [{ name: 'run_command', args: { cmd: 'pnpm test' } }] },
    ])
    env.addConv(idSkipped, [{ type: 'PLANNER_RESPONSE', content: 'should be skipped' }])
    env.addConv(idClosed, [{ type: 'PLANNER_RESPONSE', content: 'closed session' }])

    env.writeSummaryDb([
      { id: idWork, title: '回归巡检（DB标题）', workspaceUris: JSON.stringify(['file:///C:/work/demo-app']) },
      { id: idSkipped, title: '私密目录会话', workspaceUris: JSON.stringify(['file:///C:/work/secret-skip/proj']) },
    ])
    writeFileSync(env.agy('history.jsonl'), [
      JSON.stringify({ conversationId: idIdle, workspace: 'C:\\work\\alpha-repo', display: 'init', timestamp: T0 }),
      '{bad json line',
    ].join('\n') + '\n')

    setWin32(true)
    vi.stubEnv('SystemRoot', env.winSys)
    vi.stubEnv('PATH', join(env.root, 'empty-path')) // prove zero reliance on POSIX lsof!
    vi.resetModules()
    const report = await import('../../cli/report.mjs')

    const rows = await report.antigravitySessions(env.home, ['secret-skip'])
    expect(rows.map((r: { id: string }) => r.id).sort()).toEqual([`antigravity:${idIdle}`, `antigravity:${idWork}`])

    const idleRow = rows.find((r: { id: string }) => r.id === `antigravity:${idIdle}`)!
    expect(idleRow).toMatchObject({
      id: `antigravity:${idIdle}`,
      harness: 'antigravity',
      name: '发布前构建排查',
      state: 'idle',
      said: { text: '构建已通过，全部 12 项检查正常。', at: T0 + 1000 },
    })
    expect(idleRow.works()).toBe('C:\\work\\alpha-repo')

    const workRow = rows.find((r: { id: string }) => r.id === `antigravity:${idWork}`)!
    expect(workRow).toMatchObject({
      id: `antigravity:${idWork}`,
      harness: 'antigravity',
      name: '回归巡检（DB标题）',
      state: 'working',
      since: T0,
      said: { text: '正在执行回归测试', at: T0 + 1000 },
    })
    expect(workRow.works()).toMatch(/demo-app$/)

    // Transcript page works identically through existing OS-agnostic antigravityPage
    expect(report.antigravityLog(env.home, idIdle)).toBe(logIdle)
    const page = eventsPageOf.antigravity!(logIdle, { limit: 10, chars: 500 })
    expect(page.events.map(e => e.type)).toEqual(['user/message', 'assistant/message'])
    expect((page.events[0]!.data.content as Array<{ text?: string }>)[0]?.text).toBe('帮我看下构建日志')
    expect((page.events[1]!.data.message as { content: Array<{ text?: string }> }).content[0]?.text).toBe('构建已通过，全部 12 项检查正常。')
  })

  it('adversarial: blocks path traversal, symlink/hardlink escapes, oversized files, corrupt records, and other system users', async () => {
    const idOk = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const idSymLog = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const idSymLock = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const idHuge = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    const idCorrupt = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const idBob = 'ffffffff-ffff-4fff-8fff-ffffffffffff'

    const env = setupWinEnv({
      [idOk]: 5001,
      [idSymLog]: 5002,
      [idSymLock]: 5003,
      [idHuge]: 5004,
      [idCorrupt]: 5005,
      [idBob]: 5006,
      '..escape': 5007,
    })

    // 1. Valid baseline session
    env.addConv(idOk, [{ type: 'PLANNER_RESPONSE', content: 'baseline ok' }], { title: '正常会话' })

    // 2. Other system user's session (C:\Users\bob) — must NEVER be discovered or read
    const bobLogs = join(env.otherUserHome, '.gemini', 'antigravity-cli', 'brain', idBob, '.system_generated', 'logs')
    mkdirSync(bobLogs, { recursive: true })
    writeFileSync(join(bobLogs, 'transcript_full.jsonl'), JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', content: 'BOB_SECRET', created_at: new Date(T0).toISOString() }) + '\n')
    writeFileSync(join(env.otherUserHome, '.gemini', 'antigravity-cli', 'presence', `${idBob}.lock`), '')

    // 3. Symlink lock escaping to bob's lock file — must be rejected
    symlinkSync(join(env.otherUserHome, '.gemini', 'antigravity-cli', 'presence', `${idBob}.lock`), env.agy('presence', `${idSymLock}.lock`))

    // 4. Symlink transcript_full.jsonl escaping to bob's secret file — must NOT read secret!
    const symLogDir = env.agy('brain', idSymLog, '.system_generated', 'logs')
    mkdirSync(symLogDir, { recursive: true })
    symlinkSync(join(bobLogs, 'transcript_full.jsonl'), join(symLogDir, 'transcript_full.jsonl'))
    writeFileSync(env.agy('presence', `${idSymLog}.lock`), '')

    // 5. Hardlink annotation pbtxt pointing outside — must NOT read!
    const outsideSecret = join(env.root, 'outside-secret.pbtxt')
    writeFileSync(outsideSecret, 'title: "OUTSIDE_HARDLINK_SECRET"\n')
    linkSync(outsideSecret, env.agy('annotations', `${idSymLog}.pbtxt`))

    // 6. Oversized files: 512 KiB pbtxt (ignored), 24 MiB sparse transcript_full.jsonl (tail-bounded read), 24 MiB history.jsonl (tail-bounded)
    env.addConv(idHuge, [], { lock: true })
    const hugeLog = env.agy('brain', idHuge, '.system_generated', 'logs', 'transcript_full.jsonl')
    truncateSync(hugeLog, 24 * 1024 * 1024)
    const hugeTail = '\n' + JSON.stringify({ step_index: 99, type: 'PLANNER_RESPONSE', content: 'tail from 24MiB log', created_at: new Date(T0 + 5000).toISOString() }) + '\n'
    writeFileSync(hugeLog, hugeTail, { flag: 'a' })
    writeFileSync(env.agy('annotations', `${idHuge}.pbtxt`), `title: "${'X'.repeat(300 * 1024)}"\n`)
    const histPath = env.agy('history.jsonl')
    writeFileSync(histPath, '')
    truncateSync(histPath, 20 * 1024 * 1024)
    writeFileSync(histPath, '\n' + JSON.stringify({ conversationId: idHuge, workspace: 'C:\\work\\huge-repo' }) + '\n', { flag: 'a' })

    // 7. Corrupt SQLite DB + corrupt JSONL lines
    writeFileSync(env.agy('conversation_summaries.db'), 'NOT A REAL SQLITE DATABASE BYTES')
    const corruptLogs = env.agy('brain', idCorrupt, '.system_generated', 'logs')
    mkdirSync(corruptLogs, { recursive: true })
    writeFileSync(join(corruptLogs, 'transcript_full.jsonl'), '{broken json\nnull\n42\n[]\n{"type":"PLANNER_RESPONSE","content":"recovered","created_at":"2026-12-30T08:00:05.000Z"}\n')
    writeFileSync(env.agy('presence', `${idCorrupt}.lock`), '')

    setWin32(true)
    vi.stubEnv('SystemRoot', env.winSys)
    vi.stubEnv('PATH', join(env.root, 'empty-path'))
    vi.resetModules()
    const report = await import('../../cli/report.mjs')

    // Path traversal IDs rejected outright by antigravityLog & antigravityTitle
    expect(report.antigravityLog(env.home, '../bob')).toBeUndefined()
    expect(report.antigravityLog(env.home, '..\\bob')).toBeUndefined()
    expect(report.antigravityTitle(env.home, '../outside-secret')).toBeUndefined()
    expect(report.antigravityLog(env.home, idSymLog)).toBeUndefined()
    expect(report.antigravityTitle(env.home, idSymLog)).toBeUndefined()

    const rows = await report.antigravitySessions(env.home)
    const ids = rows.map((r: { id: string }) => r.id)
    // Bob's session and symlinked lock MUST NOT appear
    expect(ids).not.toContain(`antigravity:${idBob}`)
    expect(ids).not.toContain(`antigravity:${idSymLock}`)
    expect(JSON.stringify(rows)).not.toContain('BOB_SECRET')
    expect(JSON.stringify(rows)).not.toContain('OUTSIDE_HARDLINK_SECRET')

    // Baseline, huge (tail-read + oversized pbtxt ignored -> workspace basename), and corrupt-recovered all survive cleanly
    expect(rows.find((r: { id: string }) => r.id === `antigravity:${idOk}`)).toMatchObject({ name: '正常会话', said: { text: 'baseline ok' } })
    const hugeRow = rows.find((r: { id: string }) => r.id === `antigravity:${idHuge}`)!
    expect(hugeRow).toMatchObject({ name: 'huge-repo', said: { text: 'tail from 24MiB log' } })
    expect(rows.find((r: { id: string }) => r.id === `antigravity:${idCorrupt}`)).toMatchObject({ said: { text: 'recovered' } })
  })

  it('reporter on Windows exposes antigravity sessions as read-only (can: [read]) without crashing even if --say is set', async () => {
    const id = '99999999-9999-4999-8999-999999999999'
    const env = setupWinEnv({ [id]: 7777 })
    env.addConv(id, [
      { type: 'USER_INPUT', content: '<USER_REQUEST>\nhello win agy\n</USER_REQUEST>' },
      { type: 'PLANNER_RESPONSE', content: 'ready on windows' },
    ], { title: 'Win Agy 只读会话' })

    const cliDir = join(env.root, 'cli')
    mkdirSync(cliDir, { recursive: true })
    const payloads: Array<{ sessions: Array<Record<string, unknown>> }> = []
    setWin32(true)
    vi.stubEnv('SystemRoot', env.winSys)
    vi.stubEnv('PATH', join(env.root, 'empty-path'))
    vi.resetModules()
    const { reporter } = await import('../../cli/reporter.mjs')
    const rep = reporter({
      call: async (_m: string, _p: string, body: unknown, _ms?: number, headers: Record<string, string> = {}) => {
        const raw = Buffer.isBuffer(body)
          ? (headers['Content-Encoding'] === 'gzip' ? gunzipSync(body).toString('utf8') : body.toString('utf8'))
          : typeof body === 'string' ? body : JSON.stringify(body)
        payloads.push(JSON.parse(raw) as { sessions: Array<Record<string, unknown>> })
        return { ok: true }
      },
      fails: (m: string) => { throw new Error(m) },
      homeName: 'test-home',
      machine: { id: '0123456789ab', name: 'win-box' },
      home: 'ba9876543210',
      files: env.home,
      folder: cliDir,
      says: true,
      sources: ['antigravity'],
      sendTo: [],
      detectOs: async () => ({ os: 'win32', arch: 'x64' }),
      makeSampler: () => ({ triggerIfDue: () => {}, latest: () => undefined, sampleIfDue: async () => undefined, dispose: () => {} }),
    })
    await rep.once()
    expect(payloads).toHaveLength(1)
    const row = payloads[0]!.sessions.find(s => s.id === `antigravity:${id}`)
    expect(row).toMatchObject({
      id: `antigravity:${id}`,
      harness: 'antigravity',
      name: 'Win Agy 只读会话',
      state: 'idle',
      mute: 'off',
      said: { text: 'ready on windows' },
    })
    expect(row).not.toHaveProperty('say')
    expect(row).not.toHaveProperty('rename')
    expect(row).not.toHaveProperty('goals')
  })

  it('async non-blocking: while lock helper takes 3s, Claude Code window say and page flip in the same reporter each finish under 1s', async () => {
    const agyId = '12121212-1212-4121-8121-121212121212'
    const ccId = '34343434-3434-4343-8343-343434343434'
    const env = setupWinEnv({ [agyId]: 6101 })
    env.addConv(agyId, [
      { type: 'USER_INPUT', content: '<USER_REQUEST>\nwin agy prompt\n</USER_REQUEST>' },
      { type: 'PLANNER_RESPONSE', content: 'win agy reply' },
    ], { title: 'Slow Helper Agy' })

    // Add a Claude Code Windows console session in the same fake Windows home
    const ccSessions = join(env.home, '.claude', 'sessions')
    const ccProjects = join(env.home, '.claude', 'projects', 'demo')
    const ccLog = join(ccProjects, `${ccId}.jsonl`)
    mkdirSync(ccSessions, { recursive: true }); mkdirSync(ccProjects, { recursive: true })
    writeFileSync(join(ccSessions, `${String(process.pid)}.json`), JSON.stringify({
      pid: process.pid, sessionId: ccId, name: 'Win CC', cwd: 'C:\\work\\cc', status: 'idle', statusUpdatedAt: T0, procStart: '134000000000000000', kind: 'interactive', entrypoint: 'cli',
    }))
    writeFileSync(ccLog, `${JSON.stringify({ type: 'assistant', timestamp: new Date(T0).toISOString(), message: { content: [{ type: 'text', text: 'cc ready' }] } })}\n`)

    // Configurable delay file for fake powershell.exe: 0ms for initial boot, then 3000ms for second tick;
    // also handles windows-console.ps1 so real Windows Claude Code console typing succeeds in <1s!
    const delayFile = join(env.root, 'delay-ms.txt')
    const typedFile = join(env.root, 'cc-typed.jsonl')
    writeFileSync(delayFile, '0')
    const psHelper = join(env.root, 'fake-ps.cjs')
    const ccScreen = `${'─'.repeat(80)}\n❯\u00a0\n${'─'.repeat(80)}\n  ? for shortcuts\n`
    writeFileSync(psHelper, `const fs = require('node:fs'), path = require('node:path'), readline = require('node:readline'), args = process.argv.slice(2);
if (args.some(a => a.endsWith('windows-console.ps1'))) {
  readline.createInterface({ input: process.stdin }).on('line', line => {
    const req = JSON.parse(line);
    if (req.text === undefined) { console.log(JSON.stringify({ got: ${JSON.stringify(ccScreen)} })); return; }
    fs.appendFileSync(${JSON.stringify(typedFile)}, JSON.stringify(req.text) + '\\n');
    const clean = req.text.replace(/\\u001b\\[20[01]~|\\r/g, '');
    fs.appendFileSync(${JSON.stringify(ccLog)}, JSON.stringify({ type: 'user', origin: { kind: 'human' }, promptSource: 'typed', timestamp: new Date().toISOString(), message: { role: 'user', content: clean } }) + '\\n');
    console.log(JSON.stringify({ got: 'typed' }));
  });
  return;
}
if (!args.some(a => a.endsWith('windows-locks.ps1'))) { console.log('4C4C4544'); process.exit(0); }
const stdin = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(env.seenInvocations)}, JSON.stringify({ at: Date.now() }) + '\\n');
const delay = Number(fs.readFileSync(${JSON.stringify(delayFile)}, 'utf8').trim()) || 0;
const finish = () => {
  const req = JSON.parse(stdin || '{}');
  const held = JSON.parse(fs.readFileSync(${JSON.stringify(env.statePath)}, 'utf8'));
  const out = {};
  for (const p of (req.locks || [])) { const b = path.basename(p, '.lock'); if (Object.prototype.hasOwnProperty.call(held, b)) out[b] = held[b]; }
  console.log(JSON.stringify(out));
};
if (delay > 0) setTimeout(finish, delay); else finish();
`)

    const cliDir = join(env.root, 'cli')
    mkdirSync(cliDir, { recursive: true })
    const browser = { name: 'Test Browser', mark: 'a'.repeat(64) }
    writeFileSync(join(cliDir, 'browsers.json'), JSON.stringify({ [browser.mark]: { name: browser.name, allowed: true, destinations: ['window', 'claude-code'], at: Date.now() } }))

    // Wire real reporter.on() with controlled ask queues so we can inject say + page asks mid-3s-helper!
    const waiters = new Map<string, Array<(v: unknown) => void>>()
    const pending = new Map<string, Array<Record<string, unknown>>>()
    const replies = new Map<string, (v: Record<string, unknown>) => void>()
    const sendAsk = (kind: string, ask: Record<string, unknown>): Promise<Record<string, unknown>> => new Promise(resolve => {
      replies.set(String(ask.id), resolve)
      const w = waiters.get(kind)?.shift()
      if (w) w({ ok: true, ask })
      else { const q = pending.get(kind) ?? []; q.push(ask); pending.set(kind, q) }
    })

    let reportCount = 0
    setWin32(true)
    vi.stubEnv('SystemRoot', env.winSys)
    vi.stubEnv('PATH', join(env.root, 'empty-path'))
    vi.resetModules()
    const { reporter } = await import('../../cli/reporter.mjs')
    const { MachineReports, readMachineReport } = await import('../../src/machine-reports.ts')
    const reports = new MachineReports('', () => Date.now())
    const stopCtl = new AbortController()
    const rep = reporter({
      call: async (method: string, path: string, body: unknown, _ms?: number, headers: Record<string, string> = {}, signal?: AbortSignal) => {
        if (method === 'POST' && path === '/__dsh_a2a/user/sessions') {
          const raw = Buffer.isBuffer(body) ? (headers['Content-Encoding'] === 'gzip' ? gunzipSync(body).toString('utf8') : body.toString('utf8')) : typeof body === 'string' ? body : JSON.stringify(body)
          const parsed = readMachineReport(JSON.parse(raw))
          if (typeof parsed !== 'string') reports.take(parsed.report, 'd-1')
          reportCount += 1
          return { ok: true }
        }
        if (method === 'GET' && path.startsWith('/__dsh_a2a/user/sessions/asked')) {
          const kind = path.includes('&for=say') ? 'say' : path.includes('&for=does') ? 'does' : 'page'
          const next = pending.get(kind)?.shift()
          if (next) return { ok: true, ask: next }
          return await new Promise(resolve => {
            const list = waiters.get(kind) ?? []; list.push(resolve); waiters.set(kind, list)
            const abort = () => { const i = list.indexOf(resolve); if (i >= 0) list.splice(i, 1); resolve({}) }
            signal?.addEventListener('abort', abort, { once: true })
            stopCtl.signal.addEventListener('abort', abort, { once: true })
          })
        }
        if (method === 'POST' && path === '/__dsh_a2a/user/sessions/asked') {
          const raw = Buffer.isBuffer(body) ? (headers['Content-Encoding'] === 'gzip' ? gunzipSync(body).toString('utf8') : body.toString('utf8')) : typeof body === 'string' ? body : JSON.stringify(body)
          const data = JSON.parse(raw) as Record<string, unknown>
          replies.get(String(data.ask))?.(data)
          return { ok: true, taken: true }
        }
        return { ok: true }
      },
      fails: (m: string) => { throw new Error(m) },
      homeName: 'test-home',
      machine: { id: '0123456789ab', name: 'win-box' },
      home: 'ba9876543210',
      files: env.home,
      folder: cliDir,
      says: false,
      sources: ['claude-code', 'antigravity'],
      sendTo: ['claude-code'],
      detectOs: async () => ({ os: 'win32', arch: 'x64' }),
      makeSampler: () => ({ triggerIfDue: () => {}, latest: () => undefined, sampleIfDue: async () => undefined, dispose: () => {} }),
    })

    // Start reporter daemon loop (fast initial report establishes loops)
    const loop = rep.on(60)
    await vi.waitFor(() => { expect(reportCount).toBeGreaterThanOrEqual(1); expect(waiters.get('page')?.length ?? 0).toBeGreaterThanOrEqual(1); expect(waiters.get('say')?.length ?? 0).toBeGreaterThanOrEqual(1) }, { timeout: 5_000 })

    // Now set helper delay to 3000ms and add a lock file to force a fresh probe on the next report!
    writeFileSync(delayFile, '3000')
    writeFileSync(env.agy('presence', '55555555-5555-4555-8555-555555555555.lock'), '')
    const slowReport = rep.once()
    // Give the async helper 100ms to spawn and be mid-flight
    await new Promise(r => setTimeout(r, 100))

    // While the 3s PowerShell helper is still running, Claude Code say, stop, AND page flip must ALL finish in < 1000ms!
    const t0 = performance.now()
    const [pageRes, sayRes, stopRes] = await Promise.all([
      sendAsk('page', { id: 'ask-p1', session: `antigravity:${agyId}`, limit: 10, chars: 200 }),
      sendAsk('say', { id: 'ask-s1', session: `claude-code:${ccId}`, text: 'hello while agy probes', request_id: 'req-fast-1', browser, speaker: { kind: 'owner', id: 'o-1', name: 'Owner' } }),
      sendAsk('does', { id: 'ask-stop-1', does: { do: 'stop', session: `claude-code:${ccId}` } }),
    ])
    const elapsedMs = performance.now() - t0
    expect(elapsedMs).toBeLessThan(1_000)
    expect((pageRes.page as { events?: unknown[] })?.events).toHaveLength(2)
    expect(sayRes.said).toMatchObject({ delivered: 'steered' })
    expect(stopRes.did).toEqual({ ok: true, stopped: false })
    expect(existsSync(typedFile)).toBe(true)

    // 20 consecutive page flips MUST NOT spawn another PowerShell helper!
    const callsBefore20 = readFileSync(env.seenInvocations, 'utf8').trim().split('\n').filter(Boolean).length
    for (let i = 0; i < 20; i++) {
      const p = await sendAsk('page', { id: `ask-20-${String(i)}`, session: `antigravity:${agyId}`, limit: 10, chars: 200 })
      expect((p.page as { events?: unknown[] })?.events).toHaveLength(2)
    }
    const callsAfter20 = readFileSync(env.seenInvocations, 'utf8').trim().split('\n').filter(Boolean).length
    expect(callsAfter20).toBe(callsBefore20)

    await slowReport
    stopCtl.abort()
    void loop
  }, 20_000)

  it('-shm + lock-name fingerprint & 60s/10m TTL: no -shm with open session or last failure re-probes at 60s; no -shm idle uses 10m TTL; -shm toggle & lock-name change re-probe immediately; 20 page flips = 0 extra spawns; single-flight deduplicates', async () => {
    const idOpen = '56565656-5656-4565-8565-565656565656'
    const idAdded = '67676767-6767-4676-8676-676767676767'
    const env = setupWinEnv({ [idOpen]: 7001 })
    env.addConv(idOpen, [{ type: 'PLANNER_RESPONSE', content: 'cached ok' }], { title: 'Cache Test' })
    const countCalls = (): number => existsSync(env.seenInvocations) ? readFileSync(env.seenInvocations, 'utf8').trim().split('\n').filter(Boolean).length : 0

    setWin32(true)
    vi.stubEnv('SystemRoot', env.winSys)
    vi.stubEnv('PATH', join(env.root, 'empty-path'))
    vi.resetModules()
    const report = await import('../../cli/report.mjs')

    let clock = 1_770_000_000_000
    const now = (): number => clock

    // 1. -shm absent from start, lock IS held: first report shows row (single-flight deduplicates 5 concurrent calls into 1 spawn!)
    env.setShm(false)
    const concurrent = await Promise.all(Array.from({ length: 5 }, () => report.antigravitySessions(env.home, [], undefined, { now })))
    expect(concurrent.every((r: unknown[]) => r.length === 1)).toBe(true)
    expect(countCalls()).toBe(1)

    // 2. -shm still absent with open session: within 59s -> 0 extra spawns; at 60s -> re-probes (count = 2) and clears row when unheld!
    clock += 59_000
    expect(await report.antigravitySessions(env.home, [], undefined, { now })).toHaveLength(1)
    expect(countCalls()).toBe(1)
    writeFileSync(env.statePath, JSON.stringify({}))
    clock += 1_000
    expect(await report.antigravitySessions(env.home, [], undefined, { now })).toEqual([])
    expect(countCalls()).toBe(2)

    // 3. -shm absent and NO held sessions (stale lock only): across 9m59s -> 0 extra spawns; at 10m -> re-probes (count = 3)!
    for (let m = 1; m <= 9; m++) {
      clock += 60_000
      expect(await report.antigravitySessions(env.home, [], undefined, { now })).toEqual([])
    }
    clock += 59_000
    expect(await report.antigravitySessions(env.home, [], undefined, { now })).toEqual([])
    expect(countCalls()).toBe(2)
    clock += 1_000
    expect(await report.antigravitySessions(env.home, [], undefined, { now })).toEqual([])
    expect(countCalls()).toBe(3)

    // 4. -shm absent and last probe FAILED -> retries at 60s (NOT 10m!) and recovers when helper works again!
    const badSys = join(env.root, 'temp-missing-sys')
    vi.stubEnv('SystemRoot', badSys)
    clock += 600_000
    expect(await report.antigravitySessions(env.home, [], undefined, { now })).toEqual([])
    expect(countCalls()).toBe(3) // failed before running powershell.exe
    vi.stubEnv('SystemRoot', env.winSys)
    writeFileSync(env.statePath, JSON.stringify({ [idOpen]: 7001 }))
    clock += 59_000
    expect(await report.antigravitySessions(env.home, [], undefined, { now })).toEqual([])
    expect(countCalls()).toBe(3)
    clock += 1_000
    expect(await report.antigravitySessions(env.home, [], undefined, { now })).toHaveLength(1)
    expect(countCalls()).toBe(4)

    // 5. Old lock file untouched, -shm appears -> next report immediately re-probes (count = 5)!
    clock += 1_000
    env.setShm(true)
    expect(await report.antigravitySessions(env.home, [], undefined, { now })).toHaveLength(1)
    expect(countCalls()).toBe(5)

    // 6. 20 cachedOnly / page-flip / pre-speak lookups -> 0 additional spawns!
    for (let i = 0; i < 20; i++) {
      const syncRow = report.antigravitySessions(env.home, [], idOpen, { now })
      expect(Array.isArray(syncRow)).toBe(true)
      expect(syncRow).toHaveLength(1)
    }
    expect(countCalls()).toBe(5)

    // 7. While -shm stays present: within 59s -> 0 additional spawns; at 60s -> re-probes (count = 6)!
    clock += 59_000
    expect(await report.antigravitySessions(env.home, [], undefined, { now })).toHaveLength(1)
    expect(countCalls()).toBe(5)
    clock += 1_000
    expect(await report.antigravitySessions(env.home, [], undefined, { now })).toHaveLength(1)
    expect(countCalls()).toBe(6)

    // 8. Lock filenames change -> immediately re-probes (count = 7 -> 8)!
    clock += 1_000
    writeFileSync(env.agy('presence', `${idAdded}.lock`), '')
    expect(await report.antigravitySessions(env.home, [], undefined, { now })).toHaveLength(1)
    expect(countCalls()).toBe(7)
    rmSync(env.agy('presence', `${idAdded}.lock`))
    expect(await report.antigravitySessions(env.home, [], undefined, { now })).toHaveLength(1)
    expect(countCalls()).toBe(8)

    // 9. -shm disappears while lock is STILL held -> immediately re-probes (count = 9), and row STAYS!
    clock += 1_000
    env.setShm(false)
    const stillHeld = await report.antigravitySessions(env.home, [], undefined, { now })
    expect(stillHeld).toHaveLength(1)
    expect(stillHeld[0]!.id).toBe(`antigravity:${idOpen}`)
    expect(countCalls()).toBe(9)
  })

  it('helper timeout/hang: kills child cleanly, keeps last answer <=2m then drops agy rows, logs only once, and other harnesses keep reporting normally', async () => {
    const agyId = '78787878-7878-4787-8787-787878787878'
    const ccId = '90909090-9090-4909-8909-909090909090'
    const env = setupWinEnv({ [agyId]: 8001 })
    env.addConv(agyId, [{ type: 'PLANNER_RESPONSE', content: 'was open' }], { title: 'Hang Test Agy' })

    // Add Claude Code session to prove sibling harness keeps reporting when agy helper hangs forever
    const ccSessions = join(env.home, '.claude', 'sessions')
    mkdirSync(ccSessions, { recursive: true })
    writeFileSync(join(ccSessions, `${String(process.pid)}.json`), JSON.stringify({
      pid: process.pid, sessionId: ccId, name: 'Healthy CC', cwd: 'C:\\work\\cc', status: 'idle', statusUpdatedAt: T0,
    }))

    const modeFile = join(env.root, 'mode.txt')
    const childPidFile = join(env.root, 'hung-pid.txt')
    writeFileSync(modeFile, 'ok')
    const psHelper = join(env.root, 'fake-ps.cjs')
    writeFileSync(psHelper, `const fs = require('node:fs'), path = require('node:path'), args = process.argv.slice(2);
if (!args.some(a => a.endsWith('windows-locks.ps1'))) { console.log('4C4C4544'); process.exit(0); }
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
if (mode === 'hang') {
  fs.writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));
  setInterval(() => {}, 60_000);
} else {
  const req = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  const held = JSON.parse(fs.readFileSync(${JSON.stringify(env.statePath)}, 'utf8'));
  const out = {};
  for (const p of (req.locks || [])) { const b = path.basename(p, '.lock'); if (Object.prototype.hasOwnProperty.call(held, b)) out[b] = held[b]; }
  console.log(JSON.stringify(out));
}
`)

    setWin32(true)
    vi.stubEnv('SystemRoot', env.winSys)
    vi.stubEnv('PATH', join(env.root, 'empty-path'))
    vi.resetModules()
    const report = await import('../../cli/report.mjs')

    let clock = 1_770_000_000_000
    const now = (): number => clock
    const logs: string[] = []
    const opts = { now, timeoutMs: 250, log: (m: string) => { logs.push(m) } }

    // 1. Initial good probe populates cache
    const known = (): unknown => report.HARNESSES.antigravity.windows(env.home)
    expect(await report.antigravitySessions(env.home, [], undefined, opts)).toHaveLength(1)
    expect(known()).toEqual(new Set([`antigravity:${agyId}`]))
    expect(logs).toHaveLength(0)

    // 2. Helper hangs at t=+60s -> killed after timeoutMs, last answer kept (<= 2m), exactly 1 log line!
    writeFileSync(modeFile, 'hang')
    clock += 60_000
    const within2m = await report.antigravitySessions(env.home, [], undefined, opts)
    expect(within2m).toHaveLength(1)
    expect(logs).toHaveLength(1)
    // Nobody could tell which are open: no window counts as closed for that, now or once the last answer is too old.
    expect(known()).toBeUndefined()
    // Verify hung child process was actually killed cleanly!
    const hungPid = Number(readFileSync(childPidFile, 'utf8').trim())
    expect(hungPid).toBeGreaterThan(0)
    await vi.waitFor(() => { expect(() => process.kill(hungPid, 0)).toThrow() }, { timeout: 2_000 })

    // 3. Helper still hangs at t=+121s (> 2m since last good answer) -> agy rows dropped, NO second log line!
    clock += 61_000
    const after2m = await report.antigravitySessions(env.home, [], undefined, opts)
    expect(after2m).toEqual([])
    expect(logs).toHaveLength(1)
    expect(known()).toBeUndefined()

    // 4. In reporter, Claude Code rows still report normally even when agy helper never responds!
    const cliDir = join(env.root, 'cli')
    mkdirSync(cliDir, { recursive: true })
    const payloads: Array<{ sessions: Array<Record<string, unknown>> }> = []
    const { reporter } = await import('../../cli/reporter.mjs')
    const rep = reporter({
      call: async (_m: string, _p: string, body: unknown, _ms?: number, headers: Record<string, string> = {}) => {
        const raw = Buffer.isBuffer(body) ? (headers['Content-Encoding'] === 'gzip' ? gunzipSync(body).toString('utf8') : body.toString('utf8')) : typeof body === 'string' ? body : JSON.stringify(body)
        payloads.push(JSON.parse(raw) as { sessions: Array<Record<string, unknown>> })
        return { ok: true }
      },
      fails: (m: string) => { throw new Error(m) },
      homeName: 'test-home',
      machine: { id: '0123456789ab', name: 'win-box' },
      home: 'ba9876543210',
      files: env.home,
      folder: cliDir,
      says: false,
      sources: ['claude-code', 'antigravity'],
      sendTo: [],
      detectOs: async () => ({ os: 'win32', arch: 'x64' }),
      makeSampler: () => ({ triggerIfDue: () => {}, latest: () => undefined, sampleIfDue: async () => undefined, dispose: () => {} }),
    })
    await rep.once()
    expect(payloads).toHaveLength(1)
    expect(payloads[0]!.sessions.map(s => s.id)).toEqual([`claude-code:${ccId}`])
  }, 15_000)

  it('standards 1-5: WAL immutability, dangling sidecar, hidden PowerShell flags, symlink root/file presence, zero path/PID leakage, and --send-to antigravity refused', async () => {
    const id1 = '10101010-1010-4101-8101-101010101010'
    const id2 = '20202020-2020-4202-8202-202020202020'
    const env = setupWinEnv({ [id1]: 9101, [id2]: 9102 })
    env.addConv(id1, [{ type: 'PLANNER_RESPONSE', content: 'wal ok' }])
    env.addConv(id2, [{ type: 'PLANNER_RESPONSE', content: 'second ok' }])

    // Standard 2: real WAL-mode SQLite DB
    const snapshotDir = (d: string) => readdirSync(d).sort().map(name => {
      const st = lstatSync(join(d, name))
      return { name, size: st.size, mtimeMs: Math.trunc(st.mtimeMs) }
    })
    const dbPath = env.agy('conversation_summaries.db')
    env.setShm(false)
    const wdb = new DatabaseSync(dbPath)
    wdb.exec('PRAGMA journal_mode=WAL; CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT "", workspace_uris TEXT NOT NULL DEFAULT "[]");')
    wdb.prepare('INSERT INTO conversation_summaries (conversation_id, title, workspace_uris) VALUES (?, ?, ?)').run(id1, 'WAL 标题', JSON.stringify(['file:///C:/work/wal-proj']))
    wdb.close()

    setWin32(true)
    vi.stubEnv('SystemRoot', env.winSys)
    vi.stubEnv('PATH', join(env.root, 'empty-path'))
    vi.resetModules()
    const report = await import('../../cli/report.mjs')

    // Standard 1: --send-to antigravity is refused on Windows
    expect(report.messageSources('antigravity', ['antigravity'], 'win32')).toBeUndefined()

    // Standard 2 (Case A: closed WAL DB with neither -wal nor -shm present):
    // opens via ?immutable=1 so zero -wal/-shm files are created, directory filenames/sizes/mtimes are 100% identical,
    // and multiple locks in one report spawn exactly 1 hidden PowerShell call!
    const beforeClosedWal = snapshotDir(env.agy())
    expect(beforeClosedWal.map(x => x.name).filter(n => n.startsWith('conversation_summaries.db-'))).toEqual([])
    const rows = await report.antigravitySessions(env.home)
    expect(rows).toHaveLength(2)
    expect(rows.find((r: { id: string }) => r.id === `antigravity:${id1}`)?.name).toBe('WAL 标题')
    expect(snapshotDir(env.agy())).toEqual(beforeClosedWal)
    const psCalls = readFileSync(env.seenInvocations, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { args: string[] })
    expect(psCalls).toHaveLength(1)
    expect(psCalls[0]!.args).toEqual(expect.arrayContaining(['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-File']))

    // Case B: live WAL writer with BOTH -wal and -shm present:
    // reads fresh WAL-only row AND leaves directory filenames, sizes, and mtimes 100% identical!
    const liveDb = new DatabaseSync(dbPath)
    try {
      liveDb.exec('PRAGMA wal_autocheckpoint=0;')
      liveDb.prepare('INSERT INTO conversation_summaries (conversation_id, title, workspace_uris) VALUES (?, ?, ?)').run(id2, '活写 WAL 标题', JSON.stringify(['file:///C:/work/live-wal']))
      expect(existsSync(`${dbPath}-wal`)).toBe(true)
      expect(existsSync(`${dbPath}-shm`)).toBe(true)
      const beforeLiveWal = snapshotDir(env.agy())
      const liveRows = report.antigravitySessions(env.home, [], id2)
      expect(liveRows).toHaveLength(1)
      expect(liveRows[0]!.name).toBe('活写 WAL 标题')
      expect(snapshotDir(env.agy())).toEqual(beforeLiveWal)
    } finally {
      liveDb.close()
    }

    // Case C: only -wal present WITHOUT -shm: opens via ?immutable=1 so -shm is NOT created and directory stays untouched
    writeFileSync(`${dbPath}-wal`, '')
    expect(existsSync(`${dbPath}-wal`)).toBe(true)
    expect(existsSync(`${dbPath}-shm`)).toBe(false)
    const beforeWalOnly = snapshotDir(env.agy())
    const walOnlyRows = report.antigravitySessions(env.home, [], id1)
    expect(walOnlyRows).toHaveLength(1)
    expect(walOnlyRows[0]!.name).toBe('WAL 标题')
    expect(existsSync(`${dbPath}-shm`)).toBe(false)
    expect(snapshotDir(env.agy())).toEqual(beforeWalOnly)
    rmSync(`${dbPath}-wal`)

    // Standard 2: dangling -wal symlink causes DB to be skipped cleanly (falls back to id instead of DB title)
    env.setShm(true)
    symlinkSync(join(env.root, 'does-not-exist-wal'), `${dbPath}-wal`)
    const afterDangling = await report.antigravitySessions(env.home)
    expect(afterDangling.find((r: { id: string }) => r.id === `antigravity:${id1}`)?.name).toBe(id1)
    rmSync(`${dbPath}-wal`)

    // Standard 2: static check that windows-locks.ps1 is strictly read-only and never invokes shutdown/write/delete APIs,
    // and cli/report.mjs uses windowsHide: true + immutable=1 + readOnly: true + PRAGMA query_only=ON
    const psSrc = readFileSync(join(process.cwd(), 'cli', 'windows-locks.ps1'), 'utf8')
    expect(psSrc).not.toMatch(/RmShutdown|Remove-Item|Delete\(|WriteAll|Stop-Process|\.Kill\(/i)
    const repSrc = readFileSync(join(process.cwd(), 'cli', 'report.mjs'), 'utf8')
    expect(repSrc).toMatch(/windowsHide:\s*true/)
    expect(repSrc).toMatch(/\?immutable=1/)
    expect(repSrc).toMatch(/readOnly:\s*true/)
    expect(repSrc).toMatch(/PRAGMA query_only=ON/)

    // Standard 3 & 4: missing dir, empty presence, symlink root, and non-directory presence -> 0 PowerShell calls, no throw
    const callsBeforeEdge = readFileSync(env.seenInvocations, 'utf8').trim().split('\n').length
    const emptyHome = mkdtempSync(join(tmpdir(), 'a2a-win-empty-'))
    expect(await report.antigravitySessions(emptyHome)).toEqual([])
    mkdirSync(join(emptyHome, '.gemini', 'antigravity-cli', 'presence'), { recursive: true })
    writeFileSync(join(emptyHome, '.gemini', 'antigravity-cli', 'conversation_summaries.db-shm'), '')
    expect(await report.antigravitySessions(emptyHome)).toEqual([])
    // Non-directory `presence` (regular file)
    const filePresHome = mkdtempSync(join(tmpdir(), 'a2a-win-filepres-'))
    mkdirSync(join(filePresHome, '.gemini', 'antigravity-cli'), { recursive: true })
    writeFileSync(join(filePresHome, '.gemini', 'antigravity-cli', 'conversation_summaries.db-shm'), '')
    writeFileSync(join(filePresHome, '.gemini', 'antigravity-cli', 'presence'), 'not a dir')
    expect(await report.antigravitySessions(filePresHome)).toEqual([])
    // Symlink `antigravity-cli` root: sessions AND direct antigravityLog/Title all reject cleanly
    const symRootHome = mkdtempSync(join(tmpdir(), 'a2a-win-symroot-'))
    mkdirSync(join(symRootHome, '.gemini'), { recursive: true })
    symlinkSync(env.agy(), join(symRootHome, '.gemini', 'antigravity-cli'))
    expect(await report.antigravitySessions(symRootHome)).toEqual([]); for (const [home, open] of [[emptyHome, new Set()], [filePresHome, undefined], [symRootHome, undefined]] as const) expect(report.HARNESSES.antigravity.windows(home)).toEqual(open)
    expect(report.antigravityLog(symRootHome, id1)).toBeUndefined()
    expect(report.antigravityTitle(symRootHome, id1)).toBeUndefined()
    expect(readFileSync(env.seenInvocations, 'utf8').trim().split('\n').length).toBe(callsBeforeEdge)

    // Standard 5: PowerShell unavailable (ENOENT) -> sanitized log with ZERO local paths/PIDs/command lines; payload has no PIDs/paths
    const failHome = mkdtempSync(join(tmpdir(), 'a2a-win-psfail-'))
    mkdirSync(join(failHome, '.gemini', 'antigravity-cli', 'presence'), { recursive: true })
    writeFileSync(join(failHome, '.gemini', 'antigravity-cli', 'conversation_summaries.db-shm'), '')
    writeFileSync(join(failHome, '.gemini', 'antigravity-cli', 'presence', `${id1}.lock`), '')
    const missingSys = join(env.root, 'missing-windows-root')
    vi.stubEnv('SystemRoot', missingSys)
    const failLogs: string[] = []
    expect(await report.antigravitySessions(failHome, [], undefined, { log: (m: string) => { failLogs.push(m) } })).toEqual([])
    expect(failLogs).toHaveLength(1)
    expect(failLogs[0]).not.toContain(missingSys)
    expect(failLogs[0]).not.toContain('powershell.exe')
    expect(failLogs[0]).not.toContain(failHome)
  })

  it('tells which windows are open by the locks it could ask about: one with a second name counts as open, and where the locks cannot be read nobody knows', async () => {
    const [held, free] = ['30303030-3030-4303-8303-303030303030', '40404040-4040-4404-8404-404040404040'] as const, env = setupWinEnv({ [held]: 9301 }); for (const id of [held, free]) env.addConv(id, [{ type: 'PLANNER_RESPONSE', content: 'done' }])
    setWin32(true); vi.stubEnv('SystemRoot', env.winSys); vi.resetModules(); const report = await import('../../cli/report.mjs'), windows = async (): Promise<unknown> => { await report.antigravitySessions(env.home); return report.HARNESSES.antigravity.windows(env.home) }, named = (...ids: string[]) => new Set(ids.map(id => `antigravity:${id}`))
    expect(await windows()).toEqual(named(held)); linkSync(env.agy('presence', `${free}.lock`), join(env.root, 'second')); expect(await windows()).toEqual(named(held, free))
    chmodSync(env.agy('presence'), 0); try { expect(await windows()).toBeUndefined() } finally { chmodSync(env.agy('presence'), 0o700) }
    rmSync(env.agy('presence', `${held}.lock`)); expect(await windows()).toEqual(named(free))
  })

  it('killClean lets taskkill /T run against the live child tree before falling back to SIGKILL', async () => {
    const agyId = '71717171-7171-4717-8717-717171717171'
    const env = setupWinEnv({ [agyId]: 9201 })
    env.addConv(agyId, [{ type: 'PLANNER_RESPONSE', content: 'kill order test' }])

    const tkLog = join(env.root, 'taskkill.jsonl')
    const tkHelper = join(env.root, 'fake-taskkill.cjs')
    // Fake taskkill.exe: waits 80ms (long enough for a synchronous SIGKILL race to kill the parent first!),
    // then checks whether target PID is STILL alive when taskkill executes, records it, and kills it.
    writeFileSync(tkHelper, `const fs = require('node:fs');
const args = process.argv.slice(2);
const pidIdx = args.indexOf('/PID');
const pid = pidIdx >= 0 ? Number(args[pidIdx + 1]) : 0;
setTimeout(() => {
  let alive = false;
  if (pid > 0) { try { process.kill(pid, 0); alive = true; } catch {} }
  fs.appendFileSync(${JSON.stringify(tkLog)}, JSON.stringify({ args, pid, alive }) + '\\n');
  if (alive) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  process.exit(0);
}, 80);
`)
    const sys32 = join(env.winSys, 'System32')
    writeFileSync(join(sys32, 'taskkill.exe'), `#!/bin/sh\nNODE_OPTIONS= exec ${JSON.stringify(process.execPath)} ${JSON.stringify(tkHelper)} "$@"\n`, { mode: 0o755 })
    chmodSync(join(sys32, 'taskkill.exe'), 0o755)

    // Make fake powershell.exe hang on windows-locks.ps1 so timeout triggers killClean()
    const psHelper = join(env.root, 'fake-ps.cjs')
    writeFileSync(psHelper, `setInterval(() => {}, 60_000);`)

    setWin32(true)
    vi.stubEnv('SystemRoot', env.winSys)
    vi.stubEnv('PATH', join(env.root, 'empty-path'))
    vi.resetModules()
    const report = await import('../../cli/report.mjs')

    expect(await report.antigravitySessions(env.home, [], undefined, { timeoutMs: 150, log: () => {} })).toEqual([])
    await vi.waitFor(() => { expect(existsSync(tkLog)).toBe(true) }, { timeout: 2_000 })
    const rec = JSON.parse(readFileSync(tkLog, 'utf8').trim()) as { args: string[]; pid: number; alive: boolean }
    expect(rec.args).toEqual(['/PID', String(rec.pid), '/T', '/F'])
    expect(rec.alive).toBe(true)
    await vi.waitFor(() => { expect(() => process.kill(rec.pid, 0)).toThrow() }, { timeout: 2_000 })
  }, 15_000)

  it('waits for an in-flight Windows lock query to finish before starting a new one after locks drop to 0 and return', async () => {
    const idA = '81818181-8181-4818-8818-818181818181'
    const idB = '82828282-8282-4828-8828-828282828282'
    const env = setupWinEnv({ [idA]: 9301, [idB]: 9302 })
    env.addConv(idA, [{ type: 'PLANNER_RESPONSE', content: 'conv A' }], { title: 'Conv A' })
    env.addConv(idB, [{ type: 'PLANNER_RESPONSE', content: 'conv B' }], { title: 'Conv B', lock: false })

    const eventsLog = join(env.root, 'concurrency.jsonl')
    const psHelper = join(env.root, 'fake-ps.cjs')
    writeFileSync(psHelper, `const fs = require('node:fs'), path = require('node:path'), args = process.argv.slice(2);
if (!args.some(a => a.endsWith('windows-locks.ps1'))) { console.log('4C4C4544'); process.exit(0); }
const stdin = fs.readFileSync(0, 'utf8');
const req = JSON.parse(stdin || '{}');
const locks = (req.locks || []).map(p => path.basename(p, '.lock')).sort();
fs.appendFileSync(${JSON.stringify(eventsLog)}, JSON.stringify({ ev: 'start', locks, at: Date.now() }) + '\\n');
const delay = locks.includes(${JSON.stringify(idA)}) ? 350 : 50;
setTimeout(() => {
  const held = JSON.parse(fs.readFileSync(${JSON.stringify(env.statePath)}, 'utf8'));
  const out = {};
  for (const b of locks) { if (Object.prototype.hasOwnProperty.call(held, b)) out[b] = held[b]; }
  fs.appendFileSync(${JSON.stringify(eventsLog)}, JSON.stringify({ ev: 'end', locks, at: Date.now() }) + '\\n');
  console.log(JSON.stringify(out));
}, delay);
`)

    setWin32(true)
    vi.stubEnv('SystemRoot', env.winSys)
    vi.stubEnv('PATH', join(env.root, 'empty-path'))
    vi.resetModules()
    const report = await import('../../cli/report.mjs')

    // 1. Start probe #1 for idA (takes 350ms)
    const p1 = report.antigravitySessions(env.home)
    await vi.waitFor(() => { expect(existsSync(eventsLog)).toBe(true) }, { timeout: 2_000 })

    // 2. While probe #1 is STILL in-flight: drop locks to 0 (bumps gen), then immediately create idB.lock and probe again!
    rmSync(env.agy('presence', `${idA}.lock`))
    expect(await report.antigravitySessions(env.home)).toEqual([]); expect(report.HARNESSES.antigravity.windows(env.home)).toEqual(new Set())
    writeFileSync(env.agy('presence', `${idB}.lock`), '')
    const p2 = report.antigravitySessions(env.home)

    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toEqual([]) // idA lock was removed
    expect(r2.map((r: { id: string }) => r.id)).toEqual([`antigravity:${idB}`])

    // Strict serialization: probe #2 MUST NOT start before probe #1 ends!
    const trace = readFileSync(eventsLog, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { ev: string; locks: string[] })
    expect(trace.map(t => `${t.ev}:${t.locks.join(',')}`)).toEqual([
      `start:${idA}`,
      `end:${idA}`,
      `start:${idB}`,
      `end:${idB}`,
    ])
  }, 15_000)

  it('killClean falls back cleanly when taskkill is missing, kills hung taskkill + child after 2s, and never double-spawns on stdout-limit', async () => {
    const agyId = '72727272-7272-4727-8727-727272727272'
    const env = setupWinEnv({ [agyId]: 9401 })
    env.addConv(agyId, [{ type: 'PLANNER_RESPONSE', content: 'killClean edges' }])
    const sys32 = join(env.winSys, 'System32')
    const psPidFile = join(env.root, 'ps.pid')
    const tkPidFile = join(env.root, 'tk.pid')
    const tkCallsFile = join(env.root, 'tk.calls')

    // Case A: taskkill.exe missing -> SIGKILL still terminates hung PowerShell child
    const psHelper = join(env.root, 'fake-ps.cjs')
    writeFileSync(psHelper, `require('node:fs').writeFileSync(${JSON.stringify(psPidFile)}, String(process.pid)); setInterval(() => {}, 60_000);`)
    rmSync(join(sys32, 'taskkill.exe'), { force: true })

    setWin32(true)
    vi.stubEnv('SystemRoot', env.winSys)
    vi.stubEnv('PATH', join(env.root, 'empty-path'))
    vi.resetModules()
    const report = await import('../../cli/report.mjs')

    expect(await report.antigravitySessions(env.home, [], undefined, { timeoutMs: 250, log: () => {} })).toEqual([])
    const pidMissing = Number(readFileSync(psPidFile, 'utf8').trim())
    expect(pidMissing).toBeGreaterThan(0)
    await vi.waitFor(() => { expect(() => process.kill(pidMissing, 0)).toThrow() }, { timeout: 2_000 })

    // Case B: taskkill.exe hangs > 2s -> BOTH hung taskkill AND PowerShell child are killed after 2s!
    const tkHangHelper = join(env.root, 'fake-tk-hang.cjs')
    writeFileSync(tkHangHelper, `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(tkPidFile)}, String(process.pid)); fs.appendFileSync(${JSON.stringify(tkCallsFile)}, 'call\\n'); setInterval(() => {}, 60_000);`)
    writeFileSync(join(sys32, 'taskkill.exe'), `#!/bin/sh\nNODE_OPTIONS= exec ${JSON.stringify(process.execPath)} ${JSON.stringify(tkHangHelper)} "$@"\n`, { mode: 0o755 })
    chmodSync(join(sys32, 'taskkill.exe'), 0o755)
    // Bump fingerprint via a second lock so TTL doesn't skip probe
    const agyId2 = '73737373-7373-4737-8737-737373737373'
    env.addConv(agyId2, [{ type: 'PLANNER_RESPONSE', content: 'killClean hang' }])

    expect(await report.antigravitySessions(env.home, [], undefined, { timeoutMs: 250, log: () => {} })).toEqual([])
    await vi.waitFor(() => { expect(existsSync(tkPidFile)).toBe(true) }, { timeout: 2_000 })
    const psPidHang = Number(readFileSync(psPidFile, 'utf8').trim())
    const tkPidHang = Number(readFileSync(tkPidFile, 'utf8').trim())
    await vi.waitFor(() => {
      expect(() => process.kill(psPidHang, 0)).toThrow()
      expect(() => process.kill(tkPidHang, 0)).toThrow()
    }, { timeout: 5_000 })

    // Case C: stdout-limit flood -> taskkill spawned at most ONCE (no duplicate spawn on subsequent chunks)
    rmSync(tkCallsFile, { force: true })
    writeFileSync(psHelper, `const chunk = 'A'.repeat(2 * 1024 * 1024); process.stdout.write(chunk); process.stdout.write(chunk); process.stdout.write(chunk); setTimeout(() => {}, 5000);`)
    const tkQuickHelper = join(env.root, 'fake-tk-quick.cjs')
    writeFileSync(tkQuickHelper, `const fs = require('node:fs'); fs.appendFileSync(${JSON.stringify(tkCallsFile)}, 'call\\n'); const args = process.argv.slice(2); const i = args.indexOf('/PID'); if (i >= 0) { try { process.kill(Number(args[i+1]), 'SIGKILL'); } catch {} } process.exit(0);`)
    writeFileSync(join(sys32, 'taskkill.exe'), `#!/bin/sh\nNODE_OPTIONS= exec ${JSON.stringify(process.execPath)} ${JSON.stringify(tkQuickHelper)} "$@"\n`, { mode: 0o755 })
    chmodSync(join(sys32, 'taskkill.exe'), 0o755)
    rmSync(env.agy('presence', `${agyId2}.lock`))

    expect(await report.antigravitySessions(env.home, [], undefined, { timeoutMs: 5_000, log: () => {} })).toEqual([])
    await vi.waitFor(() => { expect(existsSync(tkCallsFile)).toBe(true) }, { timeout: 2_000 })
    await new Promise(r => setTimeout(r, 100))
    expect(readFileSync(tkCallsFile, 'utf8').trim().split('\n')).toHaveLength(1)
  }, 20_000)

  it('re-checks entry.gen after waiting for a superseded in-flight lock probe so stale valid locks are never probed', async () => {
    const idA = '83838383-8383-4838-8838-838383838383'
    const idB = '84848484-8484-4848-8848-848484848484'
    const idC = '85858585-8585-4858-8858-858585858585'
    const env = setupWinEnv({ [idA]: 9501, [idB]: 9502, [idC]: 9503 })
    env.addConv(idA, [{ type: 'PLANNER_RESPONSE', content: 'A' }], { title: 'A' })
    env.addConv(idB, [{ type: 'PLANNER_RESPONSE', content: 'B' }], { title: 'B', lock: false })
    env.addConv(idC, [{ type: 'PLANNER_RESPONSE', content: 'C' }], { title: 'C', lock: false })

    const eventsLog = join(env.root, 'gen-recheck.jsonl')
    const psHelper = join(env.root, 'fake-ps.cjs')
    writeFileSync(psHelper, `const fs = require('node:fs'), path = require('node:path'), args = process.argv.slice(2);
if (!args.some(a => a.endsWith('windows-locks.ps1'))) { console.log('4C4C4544'); process.exit(0); }
const req = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
const locks = (req.locks || []).map(p => path.basename(p, '.lock')).sort();
fs.appendFileSync(${JSON.stringify(eventsLog)}, JSON.stringify({ ev: 'start', locks }) + '\\n');
const delay = locks.includes(${JSON.stringify(idA)}) ? 300 : 40;
setTimeout(() => {
  const held = JSON.parse(fs.readFileSync(${JSON.stringify(env.statePath)}, 'utf8'));
  const out = {};
  for (const b of locks) { if (Object.prototype.hasOwnProperty.call(held, b)) out[b] = held[b]; }
  console.log(JSON.stringify(out));
}, delay);
`)

    setWin32(true)
    vi.stubEnv('SystemRoot', env.winSys)
    vi.stubEnv('PATH', join(env.root, 'empty-path'))
    vi.resetModules()
    const report = await import('../../cli/report.mjs')

    // 1. Probe #1 starts for idA (300ms)
    const pA = report.antigravitySessions(env.home)
    await vi.waitFor(() => { expect(existsSync(eventsLog)).toBe(true) }, { timeout: 2_000 })

    // 2. Drop to 0 (gen 0->1), create idB -> pB starts waiting on pA with snapshot valid={idB}
    rmSync(env.agy('presence', `${idA}.lock`))
    expect(await report.antigravitySessions(env.home)).toEqual([])
    writeFileSync(env.agy('presence', `${idB}.lock`), '')
    const pB = report.antigravitySessions(env.home)

    // 3. Before pA finishes: drop idB to 0 (gen 1->2!), then create idC -> pC waits with snapshot valid={idC}
    rmSync(env.agy('presence', `${idB}.lock`))
    expect(await report.antigravitySessions(env.home)).toEqual([])
    writeFileSync(env.agy('presence', `${idC}.lock`), '')
    const pC = report.antigravitySessions(env.home)

    const [, rB, rC] = await Promise.all([pA, pB, pC])
    expect(rB).toEqual([])
    expect(rC.map((r: { id: string }) => r.id)).toEqual([`antigravity:${idC}`])

    // pB's stale snapshot `{idB}` MUST NEVER have been probed!
    const started = readFileSync(eventsLog, 'utf8').trim().split('\n').map(l => (JSON.parse(l) as { locks: string[] }).locks.join(','))
    expect(started).toEqual([idA, idC])
  }, 15_000)
})
