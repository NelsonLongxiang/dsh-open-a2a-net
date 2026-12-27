// @vitest-environment node
/** Going on from the owner's page with a session of Claude Code or Antigravity that was closed on its machine: which are offered, that only one program writes one, and when it goes back to its window. */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { format } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { ACP_HARNESSES, type AcpHarness } from '../../src/acp-harnesses.ts'
import { AcpRefusal, AcpSessions } from '../../src/acp-sessions.ts'
import { createClosedSessionProbe, readClosedSessions, type ClosedSessionProbe } from '../../src/closed-sessions.ts'
import { registerUserSessionFaces } from '../../src/faces/user-sessions.ts'
import { readDid, readDoes, SessionsDoer } from '../../src/harness-sessions.ts'
import { MachineReports } from '../../src/machine-reports.ts'
import { OWNER_DELEGATE_HEADER, OwnerDelegates, issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import { configureOwnerDelegates } from '../../src/superagent/host/owner-proof.ts'
import { mkdtempSync } from '../temp-dirs.ts'

const AGENT = resolve(import.meta.dirname, '../fixtures/acp-agent.mjs')
const cleanups: Array<() => Promise<unknown> | unknown> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await Promise.resolve(fn()).catch(() => undefined)
})

function seedClaudeLog(home: string, rawId: string, cwd: string, opts: { title?: string; userText?: string; at?: number } = {}): string {
  const dir = join(home, '.claude', 'projects', 'proj-test')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${rawId}.jsonl`)
  const ts = new Date(opts.at ?? Date.now()).toISOString()
  const lines = [
    JSON.stringify({ type: 'user', cwd, ...(opts.title ? { customTitle: opts.title } : {}), timestamp: ts, message: { role: 'user', content: opts.userText ?? 'hello world' } }),
    JSON.stringify({ type: 'assistant', cwd, timestamp: ts, message: { role: 'assistant', content: [{ type: 'text', text: 'hi back' }] } }),
  ]
  writeFileSync(file, lines.join('\n') + '\n')
  return file
}

function seedAgyConv(home: string, rawId: string, folder: string, opts: { title?: string; at?: number; nonTopLevel?: number; parent?: string; ext?: 'db' | 'pb' } = {}): string {
  const agyDir = join(home, '.gemini', 'antigravity-cli')
  mkdirSync(join(agyDir, 'conversations'), { recursive: true })
  const convFile = join(agyDir, 'conversations', `${rawId}.${opts.ext ?? 'db'}`)
  writeFileSync(convFile, 'fake-conv')
  const dbPath = join(agyDir, 'conversation_summaries.db')
  const db = new DatabaseSync(dbPath)
  db.exec(`CREATE TABLE IF NOT EXISTS conversation_summaries (
    conversation_id TEXT PRIMARY KEY,
    title TEXT,
    last_modified_time INTEGER,
    last_user_input_time INTEGER,
    workspace_uris TEXT,
    non_top_level INTEGER DEFAULT 0,
    parent_conversation_id TEXT DEFAULT '',
    nesting_depth INTEGER DEFAULT 0
  )`)
  const at = opts.at ?? Date.now()
  db.prepare(`INSERT OR REPLACE INTO conversation_summaries (conversation_id, title, last_modified_time, last_user_input_time, workspace_uris, non_top_level, parent_conversation_id, nesting_depth) VALUES (?, ?, ?, ?, ?, ?, ?, 0)`)
    .run(rawId, opts.title ?? '', at, at, JSON.stringify([pathToFileURL(folder).href]), opts.nonTopLevel ?? 0, opts.parent ?? '')
  db.close()
  return convFile
}

function makeFakeHarness(id: string, logFile: string, extraArgs: readonly string[] = []): AcpHarness {
  return {
    id,
    file: () => process.execPath,
    args: (own, opts) => {
      if (id === 'antigravity' && opts?.adopt) {
        const geminiDir = join(opts.home, '.gemini')
        return [AGENT, '--log', logFile, '--profile', 'agy', '--gemini-dir', geminiDir, '--cli_dir_name', relative(join(geminiDir, 'antigravity-cli'), join(own, 'antigravity-cli')), ...extraArgs]
      }
      return [AGENT, '--log', logFile, '--profile', id === 'antigravity' ? 'agy' : 'claude-code', ...(id === 'antigravity' ? ['--gemini-dir', own] : []), ...extraArgs]
    },
    ...(id === 'antigravity' ? { settings: { path: 'antigravity-cli/settings.json', value: { toolPermission: 'request-review' } } } : {}),
    asksIn: 'default',
    log: (home, own, rawId, adopted) => id === 'antigravity'
      ? join(adopted ? join(home, '.gemini') : own, 'antigravity-cli', 'brain', rawId, '.system_generated', 'logs', 'transcript_full.jsonl')
      : join(home, '.claude', 'projects', 'proj-test', `${rawId}.jsonl`),
  }
}

function readAgentLog(path: string): Array<Record<string, any>> {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
}

async function waitFor<T>(fn: () => T | undefined | false, ms = 5_000): Promise<T> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const v = fn()
    if (v) return v
    await new Promise(r => setTimeout(r, 15))
  }
  throw new Error('Timed out waiting for condition')
}

function tmpDir(prefix: string): string { return realpathSync(mkdtempSync(join(tmpdir(), prefix))) }

describe('sessions that were closed on this machine', () => {
  it('lists newest 30 closed Claude Code + Antigravity sessions strictly inside allowed folders, excluding open windows, held rows, and subagents', () => {
    const root = tmpDir('closed-disc-')
    const home = join(root, 'home')
    const allowed = join(root, 'allowed')
    const outside = join(root, 'outside')
    mkdirSync(home, { recursive: true })
    mkdirSync(allowed, { recursive: true })
    mkdirSync(outside, { recursive: true })

    // 20 closed Claude sessions + 15 closed Agy sessions inside allowed -> merged should cap at 30 newest first
    const baseAt = 1_800_000_000_000
    for (let i = 0; i < 20; i++) seedClaudeLog(home, `cc-${i}`, allowed, { title: `Claude ${i}`, at: baseAt + i * 1000 })
    for (let i = 0; i < 15; i++) seedAgyConv(home, `ag-${i}`, allowed, { title: `Agy ${i}`, at: baseAt + 500 + i * 1000 })

    // Excluded cases: outside folder, open Claude window, open Agy lock, held session, sidechain agent, non-top-level agy
    seedClaudeLog(home, 'cc-out', outside, { title: 'Outside Claude', at: baseAt + 99_000 })
    seedAgyConv(home, 'ag-out', outside, { title: 'Outside Agy', at: baseAt + 99_000 })
    seedClaudeLog(home, 'agent-sub-1', allowed, { title: 'Sidechain', at: baseAt + 99_000 })
    seedAgyConv(home, 'ag-sub', allowed, { title: 'Subagent', at: baseAt + 99_000, nonTopLevel: 1 })
    seedAgyConv(home, 'ag-child', allowed, { title: 'Child', at: baseAt + 99_000, parent: 'ag-0' })

    // Open Claude window for cc-19 (PID 4242 alive) + stale dead PID for cc-18 (PID 9999 dead)
    const ccSessDir = join(home, '.claude', 'sessions')
    mkdirSync(ccSessDir, { recursive: true })
    writeFileSync(join(ccSessDir, '4242.json'), JSON.stringify({ pid: 4242, sessionId: 'cc-19', cwd: allowed }))
    writeFileSync(join(ccSessDir, '9999.json'), JSON.stringify({ pid: 9999, sessionId: 'cc-18', cwd: allowed }))

    // Open Agy lock for ag-14 + stale unheld lock for ag-13
    const presDir = join(home, '.gemini', 'antigravity-cli', 'presence')
    mkdirSync(presDir, { recursive: true })
    writeFileSync(join(presDir, 'ag-14.lock'), '')
    writeFileSync(join(presDir, 'ag-13.lock'), '')

    const probe = createClosedSessionProbe({
      processes: () => new Map([[4242, { group: 4242, start: '' }]]),
      lsof: () => ({ ok: true, lines: ['p7777', 'g7000', 'f5', `n${join(presDir, 'ag-14.lock')}`] }),
    })

    const validateFolder = (f: string) => {
      try { return realpathSync(f) === allowed ? allowed : undefined } catch { return undefined }
    }
    const list = probe.list(home, { harnesses: ['claude-code', 'antigravity'], validateFolder, heldIds: new Set(['claude-code:cc-17', 'antigravity:ag-12']) })
    expect(list).toHaveLength(30)
    expect(list.every(x => x.folder === allowed)).toBe(true)
    expect(list.some(x => x.id === 'claude-code:cc-19')).toBe(false) // open in window
    expect(list.some(x => x.id === 'claude-code:cc-18')).toBe(true)  // dead PID -> closed
    expect(list.some(x => x.id === 'claude-code:cc-17')).toBe(false) // held
    expect(list.some(x => x.id === 'antigravity:ag-14')).toBe(false) // open lock
    expect(list.some(x => x.id === 'antigravity:ag-13')).toBe(true)  // stale lock -> closed
    expect(list.some(x => x.id === 'antigravity:ag-12')).toBe(false) // held
    expect(list.some(x => /out|agent-sub|ag-sub|ag-child/.test(x.id))).toBe(false)
    for (let i = 1; i < list.length; i++) expect(list[i - 1]!.at).toBeGreaterThanOrEqual(list[i]!.at)

    // Own PIDs are ignored so our own process never causes a false-positive open check
    expect([...probe.openIds(home, 'claude-code', new Set())!]).toEqual(['cc-19'])
    expect([...probe.openIds(home, 'claude-code', new Set([4242]))!]).toEqual([])
    expect([...probe.openIds(home, 'antigravity', new Set())!]).toEqual(['ag-14'])
    for (const own of [7777, 7000]) expect([...probe.openIds(home, 'antigravity', new Set([own]))!]).toEqual([])

    // What a program of ours runs below itself is ours as well: it stands in the group of ours
    const start = 'Sun Dec 27 02:20:57 2026'
    writeFileSync(join(ccSessDir, '4242.json'), JSON.stringify({ pid: 4242, sessionId: 'cc-19', cwd: allowed, procStart: start }))
    const below = createClosedSessionProbe({ processes: () => new Map([[4242, { group: 4000, start }]]) })
    expect([...below.openIds(home, 'claude-code', new Set([4000]))!]).toEqual([])
    expect([...below.openIds(home, 'claude-code', new Set([4001]))!]).toEqual(['cc-19'])
    // Another program that got the same number since is not that window
    expect([...createClosedSessionProbe({ processes: () => new Map([[4242, { group: 4242, start: 'Sun Dec 27 02:20:58 2026' }]]) }).openIds(home, 'claude-code')!]).toEqual([])

    // Where it cannot be told which are open none is offered
    const failLsof = createClosedSessionProbe({ lsof: () => ({ ok: false, lines: [] }) })
    expect(failLsof.openIds(home, 'antigravity')).toBeUndefined()
    expect(failLsof.list(home, { harnesses: ['antigravity'], validateFolder })).toEqual([])
    const failPs = createClosedSessionProbe({ processes: () => undefined })
    expect(failPs.openIds(home, 'claude-code', new Set([4242]))).toBeUndefined()
    expect(failPs.list(home, { harnesses: ['claude-code'], validateFolder })).toEqual([])

    // readClosedSessions validates, deduplicates, sorts newest first, caps at 30
    const parsed = readClosedSessions([
      { id: 'claude-code:a', name: 'Old', folder: allowed, at: 100 },
      { id: 'claude-code:a', name: 'Dup', folder: allowed, at: 200 },
      { id: 'antigravity:b', name: 'New\nLine', folder: allowed, at: 300 },
      { id: 'bad-id', name: 'Bad', folder: allowed, at: 400 },
      { id: 'claude-code:c', name: 'Rel', folder: 'relative/path', at: 500 },
    ])
    expect(parsed).toEqual([
      { id: 'antigravity:b', name: 'New Line', folder: allowed, at: 300 },
      { id: 'claude-code:a', name: 'Old', folder: allowed, at: 100 },
    ])
  })

  it('ACP_HARNESSES antigravity adopt args point --gemini-dir at owner store and --cli_dir_name at our isolated settings dir', () => {
    const agy = ACP_HARNESSES.find(h => h.id === 'antigravity')!
    const home = '/tmp/fake-owner-home'
    const own = '/tmp/fake-client/acp/harnesses/antigravity'
    expect(agy.args(own)).toEqual(['acp', '--gemini-dir', own])
    const adoptArgs = agy.args(own, { home, adopt: true })
    expect(adoptArgs[0]).toBe('acp')
    expect(adoptArgs[1]).toBe('--gemini-dir')
    expect(adoptArgs[2]).toBe(join(home, '.gemini'))
    expect(adoptArgs[3]).toBe('--cli_dir_name')
    expect(resolve(join(home, '.gemini', 'antigravity-cli'), adoptArgs[4]!)).toBe(resolve(join(own, 'antigravity-cli')))
  })
})

describe('going on with one', () => {
  it('is called by the name it was given last, else by what its program called it, else by its first words', () => {
    const root = tmpDir('closed-names-'), home = join(root, 'home'), rows = (id: string, ...more: object[]) => {
      const file = seedClaudeLog(home, id, root, { userText: 'the first words' })
      writeFileSync(file, readFileSync(file, 'utf8') + more.map(row => JSON.stringify(row) + '\n').join(''))
      return createClosedSessionProbe().lookup(home, 'claude-code', id)?.name
    }
    const given = (customTitle: string) => ({ type: 'custom-title', customTitle }), made = (aiTitle: string) => ({ type: 'ai-title', aiTitle })
    expect(rows('n-1')).toBe('the first words')
    expect(rows('n-2', made('made up'))).toBe('made up')
    expect(rows('n-3', given('at first'), made('made up'), given('at last'), { type: 'assistant' })).toBe('at last')
  })

  it('adopts closed Claude Code & Antigravity in place without mutating owner settings, validates folder/name/busy, and enforces asksFirst', async () => {
    const root = tmpDir('closed-adopt-')
    const home = join(root, 'home'), dir = join(root, 'acp'), work = join(root, 'work'), work2 = join(root, 'work2'), outside = join(root, 'outside')
    mkdirSync(work, { recursive: true }); mkdirSync(work2, { recursive: true }); mkdirSync(outside, { recursive: true })
    mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true })
    const ownerSettingsPath = join(home, '.gemini', 'antigravity-cli', 'settings.json')
    const ownerSettingsRaw = JSON.stringify({ toolPermission: 'always-proceed', custom: true })
    writeFileSync(ownerSettingsPath, ownerSettingsRaw)

    seedClaudeLog(home, 'orig-cc-1', work, { title: 'My Claude Chat', at: 1_800_000_100_000 })
    seedClaudeLog(home, 'out-cc-2', outside, { title: 'Secret Chat', at: 1_800_000_200_000 })
    seedAgyConv(home, 'orig-ag-1', work, { title: 'My Agy Chat', at: 1_800_000_300_000 })

    const openSet = new Set<string>(), unknown = new Set<string>()
    const diskProbe = createClosedSessionProbe({ processes: () => new Map(), lsof: () => ({ ok: true, lines: [] }) })
    const probe: ClosedSessionProbe = {
      openIds: (_home, harness) => unknown.has(harness) ? undefined : new Set([...openSet].filter(id => id.startsWith(`${harness}:`)).map(id => id.slice(harness.length + 1))),
      lookup: (h, harness, rawId, vf) => diskProbe.lookup(h, harness, rawId, vf),
      list: (h, opts) => diskProbe.list(h, opts).filter(c => !openSet.has(c.id)),
    }

    const ccLog = join(root, 'cc-agent.log'), agLog = join(root, 'ag-agent.log')
    const acp = await AcpSessions.at({
      dir, home, log: { warn: () => {} },
      harnesses: [makeFakeHarness('claude-code', ccLog), makeFakeHarness('antigravity', agLog)],
      validateFolder: f => { try { const r = realpathSync(f); return r === work || r === work2 ? r : undefined } catch { return undefined } },
      closedProbe: probe,
    })
    cleanups.push(() => acp.end())

    // Discovery shows both closed sessions inside `work`, never `outside`
    expect(acp.closed().map(c => c.id)).toEqual(['antigravity:orig-ag-1', 'claude-code:orig-cc-1'])
    expect(acp.closed(folder => folder === work)).toEqual([]) // none of a folder that is left out

    // Refuses session outside --open folder, unknown session, mismatched (yet allowed!) folder, mismatched name, and open window (without spawning ACP!)
    await expect(acp.open({ harness: 'claude-code', session: 'claude-code:out-cc-2', asksFirst: true })).rejects.toMatchObject({ code: 'folder' })
    await expect(acp.open({ harness: 'claude-code', session: 'claude-code:missing-9', asksFirst: true })).rejects.toMatchObject({ code: 'unknown-session' })
    await expect(acp.open({ harness: 'claude-code', session: 'claude-code:orig-cc-1', folder: work2, asksFirst: true })).rejects.toMatchObject({ code: 'folder' })
    await expect(acp.open({ harness: 'claude-code', session: 'claude-code:orig-cc-1', name: 'Wrong Name', asksFirst: true })).rejects.toMatchObject({ code: 'name' })

    const ccBootsBeforeOpen = readAgentLog(ccLog).filter(e => e.event === 'boot').length
    openSet.add('claude-code:orig-cc-1')
    await expect(acp.open({ harness: 'claude-code', session: 'claude-code:orig-cc-1', asksFirst: true })).rejects.toMatchObject({ code: 'in-window' })
    expect(readAgentLog(ccLog).filter(e => e.event === 'boot')).toHaveLength(ccBootsBeforeOpen)
    openSet.delete('claude-code:orig-cc-1')

    // Adopt Claude Code without passing folder or name -> keeps exact id & name, uses session/resume + default mode
    const ccId = await acp.open({ harness: 'claude-code', session: 'claude-code:orig-cc-1', asksFirst: true, request: 'req-cc-1' })
    expect(ccId).toBe('claude-code:orig-cc-1')
    expect(acp.list().find(s => s.id === ccId)).toMatchObject({ id: ccId, name: 'My Claude Chat', folder: work, asksFirst: true })
    expect(acp.closed().map(c => c.id)).toEqual(['antigravity:orig-ag-1']) // moved out of closed

    // One that is at hand is given again, unless it was to be asked otherwise than it is; a number stands for one request
    expect(await acp.open({ harness: 'claude-code', session: ccId, asksFirst: true, request: 'req-cc-other' })).toBe(ccId)
    await expect(acp.open({ harness: 'claude-code', session: ccId, asksFirst: false, request: 'req-cc-third' })).rejects.toMatchObject({ code: 'busy' })
    expect(await acp.open({ harness: 'claude-code', session: ccId, asksFirst: true, request: 'req-cc-1' })).toBe(ccId)
    await expect(acp.open({ harness: 'claude-code', session: ccId, asksFirst: false, request: 'req-cc-1' })).rejects.toMatchObject({ code: 'request-id-conflict' })

    // Adopt Antigravity -> uses owner's --gemini-dir + isolated --cli_dir_name; owner settings.json stays byte-identical!
    const agId = await acp.open({ harness: 'antigravity', session: 'antigravity:orig-ag-1', asksFirst: true, request: 'req-ag-1' })
    expect(agId).toBe('antigravity:orig-ag-1')
    expect(readFileSync(ownerSettingsPath, 'utf8')).toBe(ownerSettingsRaw)
    const ownSettings = JSON.parse(readFileSync(join(dir, 'harnesses', 'antigravity', 'antigravity-cli', 'settings.json'), 'utf8'))
    expect(ownSettings.toolPermission).toBe('request-review')
    const agEvents = readAgentLog(agLog)
    const agBoot = agEvents.find(e => e.event === 'boot')!
    expect(agBoot.argv).toContain('--cli_dir_name')
    expect(agBoot.argv[agBoot.argv.indexOf('--gemini-dir') + 1]).toBe(join(home, '.gemini'))
    expect(agEvents.some(e => e.event === 'recv' && e.msg?.method === 'session/resume' && e.msg?.params?.sessionId === 'orig-ag-1')).toBe(true)
    expect(agEvents.some(e => e.event === 'recv' && e.msg?.method === 'session/set_mode' && e.msg?.params?.modeId === 'default')).toBe(true)

    // Permission ask & answer + stop on adopted session work identically to new sessions
    await acp.say(agId, '[[ask]]')
    const asking = await waitFor(() => acp.list().find(s => s.id === agId && s.asks.length > 0))
    expect(asking.state).toBe('stopped')
    expect(asking.why).toBe('dialog')
    expect(acp.answer(agId, asking.asks[0]!.key, asking.asks[0]!.options[0]!.key)).toBe(true)
    await waitFor(() => acp.list().find(s => s.id === agId && s.state === 'idle'))
    await acp.say(agId, '[[ask]]')
    await waitFor(() => acp.list().find(s => s.id === agId && s.asks.length > 0))
    expect(await acp.stop(agId)).toBe(true)
    await waitFor(() => acp.list().find(s => s.id === agId && s.state === 'idle'))
  })

  it('goes back to its window when somebody opens it there: what was taken in is said first, and nothing new is taken', async () => {
    const root = tmpDir('closed-yield-')
    const home = join(root, 'home'), dir = join(root, 'acp'), work = join(root, 'work')
    mkdirSync(work, { recursive: true })
    seedClaudeLog(home, 'yield-1', work, { title: 'Yield Test', at: 1_800_000_100_000 })
    seedClaudeLog(home, 'idle-2', work, { title: 'Idle Resume Test', at: 1_800_000_200_000 })

    const openSet = new Set<string>(), unknown = new Set<string>()
    const diskProbe = createClosedSessionProbe({ processes: () => new Map(), lsof: () => ({ ok: true, lines: [] }) })
    const probe: ClosedSessionProbe = {
      openIds: (_home, harness) => unknown.has(harness) ? undefined : new Set([...openSet].filter(id => id.startsWith(`${harness}:`)).map(id => id.slice(harness.length + 1))),
      lookup: (h, harness, rawId, vf) => diskProbe.lookup(h, harness, rawId, vf),
      list: (h, opts) => diskProbe.list(h, opts).filter(c => !openSet.has(c.id)),
    }

    const logFile = join(root, 'agent.log')
    let now = 1_800_001_000_000
    const acp = await AcpSessions.at({
      dir, home, log: { warn: () => {} }, now: () => now, idleMs: 200,
      harnesses: [makeFakeHarness('claude-code', logFile, ['--prompt-delay', '180'])],
      validateFolder: f => { try { return realpathSync(f) === work ? work : undefined } catch { return undefined } },
      closedProbe: probe,
    })
    cleanups.push(() => acp.end())

    // 1. Mid-turn handoff: adopt, start turn 1 + queue turn 2, then simulate owner `--resume` in terminal mid-turn!
    const id1 = await acp.open({ harness: 'claude-code', session: 'claude-code:yield-1', asksFirst: true })
    expect(await acp.say(id1, 'first turn')).toBe('said')
    expect(await acp.say(id1, 'second queued turn')).toBe('waits')
    openSet.add(id1)
    acp.reconcileNativeWindows()
    // Still finishing active turn 1 right now (not killed mid-turn!)
    expect(acp.list().some(s => s.id === id1 && s.state === 'working')).toBe(true)
    // Nothing new is taken for a session that goes back to its window
    await expect(acp.say(id1, 'third turn')).rejects.toMatchObject({ code: 'in-window' })
    // The second was told that it waits: it is said as well, and then the row is the window's
    await waitFor(() => !acp.list().some(s => s.id === id1))
    const prompts = readAgentLog(logFile).filter(e => e.event === 'recv' && e.msg?.method === 'session/prompt' && e.msg?.params?.sessionId === 'yield-1')
    expect(prompts.map(e => e.msg.params.prompt[0].text)).toEqual(['first turn', 'second queued turn'])
    expect(readAgentLog(logFile).filter(e => e.event === 'turn-done' && e.sid === 'yield-1')).toHaveLength(2)

    // 2. Its program had ended for want of work: words for one that is open in a window by now start none
    const id2 = await acp.open({ harness: 'claude-code', session: 'claude-code:idle-2', asksFirst: true })
    // Where it cannot be told whether a window has it, nothing is said to it and it is not given away either
    expect(await acp.say(id2, 'a round')).toBe('said')
    unknown.add('claude-code')
    await waitFor(() => acp.list().find(s => s.id === id2 && s.state === 'idle'))
    acp.reconcileNativeWindows()
    await expect(acp.say(id2, 'who has it?')).rejects.toMatchObject({ code: 'failed' })
    expect(acp.list().some(s => s.id === id2)).toBe(true)
    unknown.clear()
    now += 500
    await waitFor(() => acp.list().find(s => s.id === id2 && !s.running))
    const bootsBefore = readAgentLog(logFile).filter(e => e.event === 'boot').length
    openSet.add(id2)
    await expect(acp.say(id2, 'after terminal reopened')).rejects.toMatchObject({ code: 'in-window' })
    expect(acp.list().some(s => s.id === id2)).toBe(false)
    expect(readAgentLog(logFile).filter(e => e.event === 'boot').length).toBe(bootsBefore)

    // 3. Words that waited over a restart start none either
    seedClaudeLog(home, 'queued-reopen', work, { title: 'Queued Reopen', at: 1_800_000_300_000 })
    const dir3 = join(root, 'acp-reopen'), log3 = join(root, 'reopen.log')
    const makeOpts3 = () => ({
      dir: dir3, home, log: { warn: () => {} },
      harnesses: [makeFakeHarness('claude-code', log3)],
      validateFolder: (f: string) => { try { return realpathSync(f) === work ? work : undefined } catch { return undefined } },
      closedProbe: probe,
    })
    const a3Before = await AcpSessions.at(makeOpts3())
    const id3 = await a3Before.open({ harness: 'claude-code', session: 'claude-code:queued-reopen', asksFirst: true })
    await a3Before.end()
    // Inject a queued wait into persisted sessions.json (simulating a crash while words waited), then mark terminal open before restart
    const storePath3 = join(dir3, 'sessions.json')
    const persisted3 = JSON.parse(readFileSync(storePath3, 'utf8'))
    persisted3[id3].waits = [{ key: 'w-q1', text: 'queued before restart', at: Date.now() }]
    writeFileSync(storePath3, JSON.stringify(persisted3))
    const boots3Before = readAgentLog(log3).filter(e => e.event === 'boot').length
    openSet.add(id3)
    const a3After = await AcpSessions.at(makeOpts3())
    cleanups.push(() => a3After.end())
    await waitFor(() => !a3After.list().some(s => s.id === id3))
    expect(readAgentLog(log3).filter(e => e.event === 'boot')).toHaveLength(boots3Before)
  })

  describe('and back to its window,', () => {
    /** One of Claude Code that is gone on with here. `reopen`: somebody opens it in a window. */
    async function goneOn(name: string, args: readonly string[] = [], more: { idleMs?: number } = {}) {
      const root = tmpDir(`closed-${name}-`), home = join(root, 'home'), work = join(root, 'work'), logFile = join(root, 'agent.log'), logged: string[] = [], open = new Set<string>()
      mkdirSync(work); seedClaudeLog(home, name, work)
      const acp = await AcpSessions.at({
        dir: join(root, 'acp'), home, log: { warn: (text, ...rest) => { logged.push(format(text, ...rest)) } }, harnesses: [makeFakeHarness('claude-code', logFile, args)],
        closedProbe: { ...createClosedSessionProbe({ processes: () => new Map() }), openIds: () => new Set(open) }, ...more,
      })
      cleanups.push(() => acp.end())
      const wanted = { harness: 'claude-code', session: `claude-code:${name}`, asksFirst: true }, id = await acp.open(wanted), events = () => readAgentLog(logFile), folders = join(root, 'acp', 'cli-homes')
      return {
        acp, id, wanted, logged, events, reopen: () => { open.add(name) }, held: () => acp.list()[0], folders: () => readdirSync(folders),
        said: () => events().filter(e => e.msg?.method === 'session/prompt').map(e => e.msg.params.prompt[0].text as string),
      }
    }

    it('when it waits with a question: that is taken back, and what was said after it is not said any more', async () => {
      const { acp, id, reopen, held, events, said, logged } = await goneOn('asks')
      expect([await acp.say(id, '[[ask]]'), await acp.say(id, 'and then')]).toEqual(['said', 'waits']); await waitFor(() => held()?.asks.length === 1)
      reopen(); acp.reconcileNativeWindows(); await waitFor(() => held() === undefined)
      expect(events().find(e => e.event === 'perm-outcome')?.perm.result).toEqual({ outcome: { outcome: 'cancelled' } }); expect(said()).toEqual(['[[ask]]'])
      expect(logged).toEqual([`acp ${id} is open in a window again: 1 that waited were not said`])
    })
    it('when it asks something without being spoken to', async () => {
      const { acp, id, reopen, held, events } = await goneOn('asks-late')
      await acp.say(id, '[[ask-after]]'); await waitFor(() => held()?.why === 'dialog' && held()?.asks.length === 1)
      reopen(); acp.reconcileNativeWindows(); expect(held()).toBeUndefined(); await waitFor(() => events().some(e => e.event === 'idle-perm-outcome' && e.perm.result.outcome.outcome === 'cancelled'))
    })
    it('is not given out here as one that is at hand', async () => {
      const { acp, wanted, reopen } = await goneOn('at-hand'); reopen(); await expect(acp.open(wanted)).rejects.toMatchObject({ code: 'in-window' })
    })
    it('refuses the words that waited while it went', async () => {
      const { acp, id, reopen, held, said } = await goneOn('went', ['--prompt-delay', '5000', '--cancel-delay', '150'])
      await acp.say(id, 'first'); const stopped = acp.stop(id), late = acp.say(id, 'late'); reopen()
      await expect(late).rejects.toMatchObject({ code: 'in-window' }); expect(await stopped).toBe(true); expect(held()).toBeUndefined(); expect(said()).toEqual(['first'])
    })
    it('leaves a word in the log when the round broke off', async () => {
      const { acp, id, reopen, held, logged } = await goneOn('breaks')
      const said = acp.say(id, '[[fail:-32603]]'); reopen(); await said; await waitFor(() => held() === undefined); expect(logged).toEqual([`acp ${id} turn failed: Forced failure -32603`])
    })
    it('also one that was opened new here, when its harness keeps all of them in one place', async () => {
      expect(ACP_HARNESSES.filter(h => h.onePlace).map(h => h.id)).toEqual(['claude-code'])
      const root = tmpDir('closed-new-'), work = join(root, 'work'), open = new Set<string>(); mkdirSync(work)
      const acp = await AcpSessions.at({
        dir: join(root, 'acp'), home: join(root, 'home'), log: { warn: () => {} }, closedProbe: { ...createClosedSessionProbe(), openIds: () => open },
        harnesses: [{ ...makeFakeHarness('claude-code', join(root, 'one.log')), onePlace: true }, makeFakeHarness('antigravity', join(root, 'two.log'))],
      })
      cleanups.push(() => acp.end())
      const [one, two] = [await acp.open({ harness: 'claude-code', folder: work, asksFirst: true }), await acp.open({ harness: 'antigravity', folder: work, asksFirst: true })]
      for (const id of [one, two]) open.add(id.split(':')[1]!)
      await expect(acp.say(one, 'hi')).rejects.toMatchObject({ code: 'in-window' }); expect(await acp.say(two, 'hi')).toBe('said'); expect(acp.list().map(s => s.id)).toEqual([two])
    })
    it('lets its program end in order, also when this one ends meanwhile, and takes the folder that one works in away last', async () => {
      const slow = await goneOn('slow', ['--close-delay', '300']); slow.reopen(); slow.acp.reconcileNativeWindows(); expect(slow.held()).toBeUndefined()
      await slow.acp.end(); expect(slow.events().at(-1)?.event).toBe('exit'); expect(slow.folders()).toEqual([])
      // It was just being put to rest.
      const idle = await goneOn('idle', ['--close-delay', '300'], { idleMs: 60 }); await waitFor(() => idle.held()?.running === false)
      idle.reopen(); idle.acp.reconcileNativeWindows(); expect(idle.held()).toBeUndefined(); expect(idle.events().at(-1)?.event).not.toBe('exit'); expect(idle.folders()).toHaveLength(1)
      await waitFor(() => idle.folders().length === 0); expect(idle.events().at(-1)?.event).toBe('exit')
    })
  })

  it('is the same one under its request number after the program was started anew', async () => {
    const root = tmpDir('closed-restart-')
    const home = join(root, 'home'), dir = join(root, 'acp'), work = join(root, 'work')
    mkdirSync(work, { recursive: true })
    seedAgyConv(home, 'restart-ag', work, { title: 'Restart Agy', at: 1_800_000_100_000 })

    const logFile = join(root, 'ag.log')
    const probe = createClosedSessionProbe({ processes: () => new Map(), lsof: () => ({ ok: true, lines: [] }) })
    const makeOpts = () => ({
      dir, home, log: { warn: () => {} },
      harnesses: [makeFakeHarness('antigravity', logFile)],
      validateFolder: (f: string) => { try { return realpathSync(f) === work ? work : undefined } catch { return undefined } },
      closedProbe: probe,
    })

    const before = await AcpSessions.at(makeOpts())
    const d1 = new SessionsDoer(before, { warn: () => {} })
    const res1 = await d1.do({ do: 'open', harness: 'antigravity', session: 'antigravity:restart-ag', asksFirst: true }, 'req-restart-1')
    expect(res1).toEqual({ ok: true, id: 'antigravity:restart-ag', folder: work })
    await before.end()

    const after = await AcpSessions.at(makeOpts())
    cleanups.push(() => after.end())
    const d2 = new SessionsDoer(after, { warn: () => {} })
    // Replaying same request_id across restart returns the same session without re-adopting
    expect(await d2.do({ do: 'open', harness: 'antigravity', session: 'antigravity:restart-ag', asksFirst: true }, 'req-restart-1')).toEqual({ ok: true, id: 'antigravity:restart-ag', folder: work })
    // Speaking after restart resumes with --cli_dir_name pointing at owner store
    expect(await after.say('antigravity:restart-ag', 'hello after restart')).toBe('said')
    await waitFor(() => after.list().find(s => s.id === 'antigravity:restart-ag' && s.state === 'idle'))
    const boots = readAgentLog(logFile).filter(e => e.event === 'boot')
    expect(boots).toHaveLength(2)
    expect(boots[1]!.argv).toContain('--cli_dir_name')
  })
})

describe('/__dsh_a2a/user/session/open', () => {
  it('tells which sessions were closed on a machine, and hands the one that is named on to it', async () => {
    // Wire codec check
    expect(readDoes({ do: 'open', harness: 'claude-code', session: 'claude-code:abc', asksFirst: true })).toEqual({ do: 'open', harness: 'claude-code', session: 'claude-code:abc', asksFirst: true })
    expect(readDoes({ do: 'open', harness: 'claude-code', session: 'antigravity:abc', asksFirst: true })).toBeUndefined()
    expect(readDoes({ do: 'open', harness: 'claude-code', asksFirst: true })).toBeUndefined()
    expect(readDid({ do: 'open', harness: 'claude-code', session: 'claude-code:abc', asksFirst: true }, { ok: true, id: 'claude-code:abc', folder: '/tmp/work' })).toEqual({ ok: true, id: 'claude-code:abc', folder: '/tmp/work' })

    const root = tmpDir('closed-route-')
    const store = join(root, 'delegates.json'), auditFile = join(root, 'audit.jsonl')
    const tokVoice = issueOwnerDelegate(store, 'voice', 30, {
      read: p => { try { return readFileSync(p, 'utf8') } catch { return undefined } },
      write: (p, t) => writeFileSync(p, t),
      random: () => ({ token: `dshod_${'voc60'.padEnd(32, 'x')}`, id: 'voc60' }),
      now: () => new Date(),
    }, ['session.owner-voice', 'session.read', 'session.report']).token
    configureOwnerDelegates(new OwnerDelegates(store, auditFile))
    cleanups.push(() => { configureOwnerDelegates(undefined) })

    const reports = new MachineReports('')
    const machine = { id: 'aabbccddeeff', name: 'Desk Mac' }, home = '112233445566'
    const closed = [
      { id: 'claude-code:c-1', name: 'Old Claude', folder: '/tmp/work', at: 1_800_000_200_000 },
      { id: 'antigravity:a-1', name: 'Old Agy', folder: '/tmp/work/sub', at: 1_800_000_100_000 },
      { id: 'antigravity:a-2', name: 'Old Agy 2', folder: '/tmp/work/sub', at: 1_800_000_050_000 },
    ]

    const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => unknown>()
    registerUserSessionFaces(
      { register: (r: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => unknown }) => { routes.set(r.path, r.handler); return () => { routes.delete(r.path) } } } as never,
      {
        ctx: { effect: (fn: () => unknown) => { const d = fn(); if (typeof d === 'function') cleanups.push(d as () => unknown) }, on: () => () => {}, get: () => ({ browserPeer: { id: 'owner' }, admit: () => ({ rejection: 401 as const }) }) } as never,
        machineReports: reports,
        controlRoute: fn => fn,
        readJsonBody: (req, res, fn) => {
          const chunks: Buffer[] = []
          req.on('data', c => chunks.push(Buffer.from(c)))
          req.on('end', () => { try { fn(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) } catch { res.writeHead(400).end(JSON.stringify({ ok: false, code: 'malformed-body' })) } })
        },
        liveSessions: { has: () => false, get: () => undefined, keys: () => [][Symbol.iterator]() },
        joinedSessions: { has: () => false, list: () => [] },
        archived: () => false, sessionLogRoots: () => [], scanSessionLogList: () => [],
        nameOf: () => 'x', teamOf: () => null, roleOf: () => null, taint: () => {},
      },
    )

    const srv = createServer((req, res) => {
      const p = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      const h = routes.get(p)
      if (!h) { res.writeHead(404).end('{}'); return }
      void Promise.resolve(h(req, res))
    })
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', r))
    cleanups.push(() => new Promise<void>(r => { srv.closeAllConnections(); srv.close(() => r()) }))
    const port = (srv.address() as { port: number }).port
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { [OWNER_DELEGATE_HEADER]: tokVoice, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      return { status: r.status, json: await r.json() as Record<string, unknown> }
    }

    // Report machine with closed sessions + start `for=does` long-poll responder
    expect(await call('POST', '/__dsh_a2a/user/sessions', { machine, home, sessions: [], opens: ['claude-code', 'antigravity'], folders: ['/tmp/work'], closed })).toMatchObject({ status: 200, json: { ok: true } })

    let responder: (what: Record<string, unknown>) => Promise<Record<string, unknown>> = async () => ({ did: { ok: true, id: 'claude-code:c-1', folder: '/tmp/work' } })
    let polling = true
    const ac = new AbortController()
    const pollLoop = (async () => {
      while (polling) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/__dsh_a2a/user/sessions/asked?machine=${machine.id}&home=${home}&for=does`, { headers: { [OWNER_DELEGATE_HEADER]: tokVoice }, signal: ac.signal })
          const j = await r.json() as { ask?: { id: string; does?: Record<string, unknown> } }
          if (j.ask?.does) {
            const reply = await responder(j.ask.does)
            await call('POST', '/__dsh_a2a/user/sessions/asked', { ask: j.ask.id, ...reply })
          }
        } catch { break }
      }
    })()
    cleanups.push(async () => { polling = false; ac.abort(); await pollLoop })
    await new Promise(r => setTimeout(r, 40))

    // 1. GET /__dsh_a2a/user/session/open includes `closed` on machine row
    const getRes = await call('GET', '/__dsh_a2a/user/session/open')
    expect(getRes.status).toBe(200)
    expect((getRes.json.machines as Array<Record<string, unknown>>)[0]?.closed).toEqual(closed)

    const browser = { id: 'b'.repeat(40), name: 'Chrome' }
    const speaker = { kind: 'owner', id: 'u1', name: 'Owner' }

    // 2. Mismatched folder, name, harness, dsh+session are refused cleanly
    expect(await call('POST', '/__dsh_a2a/user/session/open', { machine: machine.id, home, session: 'claude-code:c-1', folder: '/tmp/other', speaker, browser, request_id: 'r-bad-f' }))
      .toMatchObject({ status: 400, json: { code: 'folder' } })
    expect(await call('POST', '/__dsh_a2a/user/session/open', { machine: machine.id, home, session: 'claude-code:c-1', name: 'Different', speaker, browser, request_id: 'r-bad-n' }))
      .toMatchObject({ status: 400, json: { code: 'name' } })
    expect(await call('POST', '/__dsh_a2a/user/session/open', { machine: machine.id, home, harness: 'antigravity', session: 'claude-code:c-1', speaker, browser, request_id: 'r-bad-h' }))
      .toMatchObject({ status: 400, json: { code: 'session' } })
    expect(await call('POST', '/__dsh_a2a/user/session/open', { harness: 'dsh', workspace: 'w1', session: 'claude-code:c-1', speaker, request_id: 'r-dsh' }))
      .toMatchObject({ status: 400, json: { code: 'session', next: expect.stringContaining('POST /__dsh_a2a/user/session/prompt') } })
    // Not on the list, so the machine would look for it: but not in a folder that is none
    expect(await call('POST', '/__dsh_a2a/user/session/open', { machine: machine.id, home, session: 'claude-code:c-9', folder: 'work', speaker, browser, request_id: 'r-rel' }))
      .toMatchObject({ status: 400, json: { code: 'folder', next: expect.stringContaining('leave folder out') } })

    // 3. What the machine refuses is said in this host's own words, with what to do about it here
    for (const [code, status, next] of [['in-window', 409, /that window/], ['busy', 409, /same request_id/], ['unknown-session', 404, /machines\[\]\.closed/]] as const) {
      responder = async () => ({ did: { ok: false, code } })
      const refused = await call('POST', '/__dsh_a2a/user/session/open', { machine: machine.id, home, session: 'claude-code:c-1', speaker, browser, request_id: `r-${code}` })
      expect(refused).toMatchObject({ status, json: { code } })
      expect(refused.json.next).toMatch(next)
    }

    // 4. Adopting without folder/name/harness works (even for a subfolder closed entry not directly in `folders[]`) + idempotency
    const seen: Array<Record<string, unknown>> = []
    responder = async (what) => { seen.push(what); return { did: { ok: true, id: String(what.session), folder: '/tmp/work/sub' } } }
    const ok1 = await call('POST', '/__dsh_a2a/user/session/open', { machine: machine.id, home, session: 'antigravity:a-1', speaker, browser, request_id: 'r-adopt-1' })
    expect(ok1).toMatchObject({ status: 200, json: { ok: true, id: 'antigravity:a-1', harness: 'antigravity', folder: '/tmp/work/sub', asksFirst: true, request_id: 'r-adopt-1' } })
    expect(seen).toEqual([{ do: 'open', harness: 'antigravity', session: 'antigravity:a-1', asksFirst: true }])

    // Replaying same request_id returns replayed: true without calling machine again
    const ok2 = await call('POST', '/__dsh_a2a/user/session/open', { machine: machine.id, home, session: 'antigravity:a-1', speaker, browser, request_id: 'r-adopt-1' })
    expect(ok2).toMatchObject({ status: 200, json: { ok: true, id: 'antigravity:a-1', replayed: true } })
    expect(seen).toHaveLength(1)

    // Reusing same request_id for a different closed session of the SAME harness conflicts 409
    expect(await call('POST', '/__dsh_a2a/user/session/open', { machine: machine.id, home, session: 'antigravity:a-2', speaker, browser, request_id: 'r-adopt-1' }))
      .toMatchObject({ status: 409, json: { code: 'request-id-conflict' } })

    // An older program knows of no closed sessions: given the folder as well it would open a new one there
    expect(await call('POST', '/__dsh_a2a/user/sessions', { machine, home, sessions: [], opens: ['claude-code'], folders: ['/tmp/work'] })).toMatchObject({ status: 200, json: { ok: true } })
    const older = await call('POST', '/__dsh_a2a/user/session/open', { machine: machine.id, home, session: 'claude-code:c-1', folder: '/tmp/work', speaker, browser, request_id: 'r-older' })
    expect(older).toMatchObject({ status: 404, json: { code: 'unknown-session' } })
    expect(older.json.next).toMatch(/upgrade/)
    expect(seen).toHaveLength(1)
    // One that has none says so
    expect(await call('POST', '/__dsh_a2a/user/sessions', { machine, home, sessions: [], opens: ['claude-code'], folders: ['/tmp/work'], closed: [] })).toMatchObject({ status: 200, json: { ok: true } })
    expect(((await call('GET', '/__dsh_a2a/user/session/open')).json.machines as Array<Record<string, unknown>>)[0]?.closed).toEqual([])
  })
})
