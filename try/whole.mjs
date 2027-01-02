// Real Windows verification for 141 (rename + standing goals) using real Claude Code console windows and the local fake model.
//   node try/whole.mjs <conpty|conhost> [scene…]
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { release, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { antigravitySessions, claudeCodeTitle, HARNESSES } from '../cli/report.mjs'
import { boxOf, sayer } from '../cli/say.mjs'
import { pickerOf } from '../cli/model.mjs'
import { consoleOf, windowsProcesses } from '../cli/windows-console.mjs'
import { model } from './model.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const [KIND, ...only] = process.argv.slice(2), wants = n => only.length === 0 || only.includes(n), J = JSON.stringify
const wait = ms => new Promise(go => { setTimeout(go, ms) }), t0 = Date.now(), at = () => `${((Date.now() - t0) / 1000).toFixed(2)}s`
let bad = 0
const say = (...a) => { console.log(at(), ...a) }
const holds = (what, is, more = '') => { if (!is) bad += 1; say(is ? 'ok ' : 'BAD', what, more) }
const until = async (what, f, ms = 30_000) => { for (const end = Date.now() + ms; Date.now() < end; await wait(100)) { const v = await f(); if (v) return v } holds(what, false, 'timed out'); return undefined }

// The home folder has a blank and signs of another script in its name, as a person's may.
const D = join(tmpdir(), `a2a-whole-${KIND}-${process.pid}`), home = join(D, 'my home 家'), cli = join(D, 'cli'), R = join(D, 'room')
rmSync(D, { recursive: true, force: true })
for (const p of [R, cli, join(home, '.claude'), join(home, '.codex', 'sessions', '2026', '12', '29')]) mkdirSync(p, { recursive: true })
const m = await model(join(D, 'asked.log'))
const trust = { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true }
writeFileSync(join(home, '.claude.json'), J({ hasCompletedOnboarding: true, lastOnboardingVersion: '2.1.358', bypassPermissionsModeAccepted: true, projects: Object.fromEntries([R, home, D].flatMap(p => [[p, trust], [p.replaceAll('\\', '/'), trust]])) }))
const ASKING = join(home, '.a2a', 'asking')
writeFileSync(join(home, '.claude', 'settings.json'), J({ theme: 'dark', skipDangerousModePermissionPrompt: true, disableDeepLinkRegistration: 'disable',
  hooks: { PermissionRequest: [{ matcher: 'AskUserQuestion', hooks: [{ type: 'command', command: 'node', args: [join(ASKING, 'hook.mjs')], timeout: 86400 }] }] } }))

// Build tiny Windows codex.exe shim forwarding to try/fake-codex.mjs (uses built-in .NET csc.exe on Windows runners).
const codexLog = join(D, 'codex-deliveries.jsonl')
const codexExe = join(D, 'codex.exe')
const fakeCodexScript = join(HERE, 'fake-codex.mjs')
const csFile = join(D, 'codex-shim.cs')
writeFileSync(csFile, `using System; using System.Diagnostics; using System.Text;
class P {
  static string Q(string s) {
    var sb = new StringBuilder("\\""); int bs = 0;
    foreach (char c in s) {
      if (c == '\\\\') { bs++; continue; }
      if (c == '"') { sb.Append('\\\\', bs * 2 + 1).Append('"'); bs = 0; continue; }
      if (bs > 0) { sb.Append('\\\\', bs); bs = 0; }
      sb.Append(c);
    }
    if (bs > 0) sb.Append('\\\\', bs * 2);
    return sb.Append('"').ToString();
  }
  static int Main(string[] args) {
    var psi = new ProcessStartInfo(Environment.GetEnvironmentVariable("NODE_EXE_FOR_SHIM"));
    psi.UseShellExecute = false;
    var all = Q(Environment.GetEnvironmentVariable("FAKE_CODEX_SCRIPT"));
    foreach (var a in args) all += " " + Q(a);
    psi.Arguments = all;
    var p = Process.Start(psi);
    p.WaitForExit();
    return p.ExitCode;
  }
}
`)
const csc = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'
execFileSync(csc, ['/nologo', `/out:${codexExe}`, csFile], { encoding: 'utf8', timeout: 30_000 })

const env = {
  ...process.env, HOME: home, USERPROFILE: home, DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ...(only.includes('suggest') ? { CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: '1' } : {}), ANTHROPIC_BASE_URL: m.url, ANTHROPIC_AUTH_TOKEN: 'made-up',
  A2A_CODEX_BIN: codexExe, NODE_EXE_FOR_SHIM: process.execPath, FAKE_CODEX_SCRIPT: fakeCodexScript, FAKE_CODEX_LOG: codexLog,
  ...(KIND === 'conpty' ? { WT_SESSION: '1' } : {}),
}
for (const name of Object.keys(env)) if (/^(GITHUB|RUNNER|ACTIONS|CI$|CLAUDE)/.test(name) && !/^CLAUDE_CODE_(DISABLE|ENABLE_PROMPT)/.test(name)) delete env[name]
const claude = process.env.CLAUDE_EXE, dir = join(home, '.claude', 'sessions'), always = ['--permission-mode', 'bypassPermissions'], ptys = []

// Seed three Codex threads for the standing-goal scenarios (3-step complete, mid-stop 60s quiet, restart dedupe).
const C1 = '11111111-1111-4111-8111-111111111111'
const C2 = '22222222-2222-4222-8222-222222222222'
const C3 = '33333333-3333-4333-8333-333333333333'
const seedCodex = (id, title) => {
  const path = join(home, '.codex', 'sessions', '2026', '12', '29', `rollout-2026-12-29T00-00-00-${id}.jsonl`)
  writeFileSync(path, `${J({ timestamp: new Date().toISOString(), type: 'session_meta', payload: { id, cwd: R } })}\n`)
  return J({ id, thread_name: title })
}
writeFileSync(join(home, '.codex', 'session_index.jsonl'), `${[seedCodex(C1, 'goal-3step'), seedCodex(C2, 'goal-stop'), seedCodex(C3, 'goal-restart')].join('\n')}\n`)
const codexDeliveries = id => existsSync(codexLog) ? readFileSync(codexLog, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(r => r.threadId === id) : []

// ── Mock host ──
let told, first, closes = []
const lines = new Map(), waits = new Map()
const server = createServer((req, res) => {
  const pieces = []; req.on('data', d => pieces.push(d)); req.on('end', () => {
    const url = new URL(req.url, 'http://x'), raw = Buffer.concat(pieces)
    const body = raw.length === 0 ? undefined : JSON.parse(String(req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw))
    const answer = out => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(J(out)) }
    if (url.pathname === '/__dsh_a2a/user/sessions' && req.method === 'POST') { told = body; first ??= Date.now(); answer({ ok: true, count: body.sessions.length, ...(closes.length > 0 ? { close: closes.splice(0) } : {}) }); return }
    if (url.pathname !== '/__dsh_a2a/user/sessions/asked') { res.writeHead(404); res.end('{}'); return }
    if (req.method === 'POST') { const go = waits.get(body.ask); waits.delete(body.ask); go?.(body); answer({ ok: true, taken: go !== undefined }); return }
    const kind = url.searchParams.get('for') ?? 'page', line = lines.get(kind) ?? { asks: [] }; lines.set(kind, line)
    const give = () => { const ask = line.asks.shift(); if (ask === undefined) return false; answer({ ok: true, ask }); line.give = undefined; return true }
    if (!give()) { line.give = give; res.on('close', () => { if (line.give === give) line.give = undefined }); setTimeout(() => { if (line.give === give) { line.give = undefined; answer({ ok: true }) } }, 20_000) }
  })
})
await new Promise(go => { server.listen(0, '127.0.0.1', go) })
const base = `http://127.0.0.1:${server.address().port}`
let count = 0
const ask = (kind, what) => new Promise(go => {
  const id = `ask-${++count}`, line = lines.get(kind) ?? { asks: [] }, began = Date.now()
  lines.set(kind, line); waits.set(id, out => { go({ ...out, ms: Date.now() - began }) })
  line.asks.push({ id, ...what }); line.give?.()
  setTimeout(() => { if (waits.delete(id)) go({ silent: true }) }, 40_000)
})
const MARK = 'a'.repeat(64), OWNER = { kind: 'owner', id: 'u-1', name: 'Morgan' }
writeFileSync(join(cli, 'browsers.json'), J({ [MARK]: { name: 'Chrome', allowed: true, destinations: ['claude-code', 'codex', 'window'], at: Date.now() } }))
writeFileSync(join(cli, 'owner-delegates.json'), J({ homes: { [base]: { token: 'made-up', id: 'd-1', name: 'trial' } } }))
const speak = (session, text, more = {}) => ask('say', { session, text, mode: 'steer', request_id: `r-${count + 1}`, browser: { mark: MARK, name: 'Chrome' }, speaker: OWNER, by: 'd-1', ...more })
const stop = session => ask('does', { does: { do: 'stop', session }, request: `s-${count + 1}` })
const rename = (session, name, reqId = `rn-${count + 1}`) => ask('does', { does: { do: 'rename', session, name, speaker: OWNER }, browser: { mark: MARK, name: 'Chrome' }, request: reqId })
const recall = (session, said, reqId = `rc-${count + 1}`, by = 'd-1') => ask('does', { does: { do: 'recall', session, said, speaker: OWNER, by }, browser: { mark: MARK, name: 'Chrome' }, request: reqId })
const answer = (session, key, answers, mark = MARK) => ask('does', { does: { do: 'answer', session, key, answers }, browser: { mark, name: 'Chrome' }, request: `an-${count + 1}` })
const HELPER = { kind: 'agent', id: 'mcp:helper', name: '小帮手' }, LEAD = '（智能体「小帮手」发来的，不是属主本人说的；要属主点头的事，等属主本人。）', ENDS = '（智能体的话到这里为止。）', agent = { id: HELPER.id, name: HELPER.name }
const lets = (session, on, more = {}, mark = MARK) => ask('does', { does: { do: 'lets', session, agent, on, ...(on ? { by: 'd-1', speaker: OWNER } : {}), ...more }, ...(on ? { browser: { mark, name: 'Chrome' } } : {}), request: `lt-${count + 1}` })
const helps = (session, text, more = {}) => ask('say', { session, text, mode: 'steer', request_id: `h-${count + 1}`, speaker: HELPER, by: 'd-1', ...more })
const pageOf = session => ask('page', { session, limit: 20, chars: 4000, said: true })

// ── Windows Claude Code helper ──
const files = () => existsSync(dir) ? readdirSync(dir).filter(n => /^\d+\.json$/.test(n)).flatMap(n => { try { return [JSON.parse(readFileSync(join(dir, n), 'utf8'))] } catch { return [] } }) : []
const count_ = name => { try { return execFileSync('tasklist', ['/fi', `imagename eq ${name}`, '/nh'], { encoding: 'utf8' }).split('\n').filter(l => l.toLowerCase().includes(name)).length } catch { return -1 } }
const opens = async (flags = always) => {
  const before = new Set(files().map(f => f.sessionId))
  if (KIND === 'conpty') { const { default: api } = await import('node-pty'); const pty = api.spawn(claude, flags, { cols: 120, rows: 40, cwd: R, env, name: 'xterm-256color', useConpty: true }); pty.onData(() => {}); ptys.push(pty) }
  else spawn('cmd.exe', ['/d', '/c', 'start', '"trial"', '/D', R, claude, ...flags], { env, windowsHide: false, windowsVerbatimArguments: true, stdio: 'ignore' })
  const file = await until('its session file', () => files().find(f => !before.has(f.sessionId)), 60_000)
  const place = { pid: file.pid, start: file.procStart }; let live = consoleOf(place), last
  const win = { look: () => live.look(), type: text => live.type(text), close: () => live.close() }
  const screen = async () => { const { got, no } = await live.look(); if (got === undefined) { if (no !== last) say('no screen', no); last = no; live.close(); live = consoleOf(place); await wait(500) } else last = undefined; return got ?? '' }
  await until('its box', async () => boxOf('claude-code', await screen()) !== undefined, 30_000); await wait(800)
  return { id: file.sessionId, row: `claude-code:${file.sessionId}`, file, win, screen, box: async () => boxOf('claude-code', await screen()) }
}
const tellsOf = row => told?.sessions.find(s => s.id === row)

let program, printed = ''
const startReporter = () => {
  const p = spawn(process.execPath, ['cli/a2a.mjs', 'user', 'report', '--sources', 'claude-code,codex,antigravity', '--send-to', 'claude-code,codex', '--interval', '10', '--home', base], { env: { ...env, A2A_CLI_HOME: cli }, stdio: ['ignore', 'pipe', 'pipe'] })
  for (const s of [p.stdout, p.stderr]) s.on('data', d => { printed += d; for (const l of String(d).split('\n').filter(Boolean)) console.log(`   > ${l.trim().slice(0, 220)}`) })
  return p
}

try {
  say('Windows', release(), 'node', process.version)
  const w = await opens(), shells = count_('powershell.exe')
  program = startReporter()
  await until('first report with claude-code and codex', () => tellsOf(w.row)?.rename === true && tellsOf(`codex:${C1}`)?.goals === true, 60_000)
  holds('windows claude-code advertises rename and omits goals (no via into Windows console)', tellsOf(w.row)?.rename === true && tellsOf(w.row)?.goals === undefined, J(tellsOf(w.row)))

  if (wants('rename')) {
    console.log('\n== 1. rename typed into Windows Claude Code window (window + disk + list)')
    const wantName = 'win-renamed-141'
    const out = await rename(w.row, wantName)
    holds('rename returns ok + shows now', out.did?.ok === true && out.did.name === wantName && out.did.shows === 'now', J(out))
    const diskName = claudeCodeTitle(home, w.file.pid, w.id)
    holds('disk title matches new name', diskName === wantName, J(diskName))
    const listed = await until('reported list shows new name', () => tellsOf(w.row)?.name === wantName, 20_000)
    holds('list shows new name', listed === true, J(tellsOf(w.row)?.name))
    const scr = await w.screen()
    holds('window shows new name', scr.includes(wantName), scr.slice(-260))
  }

  if (wants('guard')) {
    console.log('\n== 2. renamed beside half a line, which comes back; half a command and an open dialog refuse it (409, zero keys typed)')
    await w.win.type('half draft 半句'); await wait(500)
    const beside = await rename(w.row, 'win-renamed-beside'); holds('renamed beside half a line', beside.did?.ok === true && beside.did.shows === 'now' && claudeCodeTitle(home, w.file.pid, w.id) === 'win-renamed-beside', J(beside)); await wait(1_500)
    holds('and that is back', (await w.box())?.text === 'half draft 半句', J(await w.box() ?? null)); await w.win.type('\u0015'); await wait(400)
    await w.win.type('/compact and 半句'); await wait(500)
    const noDraft = await rename(w.row, 'must-not-type-draft')
    holds('draft refuses with window/draft', noDraft.did?.ok === false && noDraft.did.code === 'window' && noDraft.did.why === 'draft', J(noDraft))
    holds('half a command remains intact in the input box', (await w.box())?.text === '/compact and 半句', J(await w.box() ?? null))
    await w.win.type('\u0015'); await wait(400)

    await w.win.type('/config\r'); await wait(1500)
    const noDialog = await rename(w.row, 'must-not-type-dialog')
    holds('open dialog refuses with window', noDialog.did?.ok === false && noDialog.did.code === 'window', J(noDialog))
    holds('disk title unchanged while dialog open', claudeCodeTitle(home, w.file.pid, w.id) === 'win-renamed-beside')
    await w.win.type('\u001b'); await wait(600); await w.win.type('\u001b'); await wait(600)
  }

  if (wants('goals')) {
    console.log('\n== 3a. 3-step standing goal finishes and stops on its own')
    const goalOn = async session => { const got = await pageOf(session); return J(got.page?.now?.goal ?? got) }, id1 = `r-${count + 1}`
    const r1 = await speak(`codex:${C1}`, '/goal step3', { commands: true })
    holds('the page says what the goal is at once', await goalOn(`codex:${C1}`) === J({ id: id1, objective: 'step3' }), await goalOn(`codex:${C1}`))
    holds('goal accepted as command', r1.said?.delivered === 'command' && r1.said.result?.kind === 'success', J(r1))
    const done = await until('3-step goal reaches complete at round 3', () => {
      const g = tellsOf(`codex:${C1}`)?.goal
      return g?.state === 'stopped' && g.why === 'complete' && g.rounds === 3
    }, 45_000)
    holds('3-step goal completed at 3 rounds', done === true, J(tellsOf(`codex:${C1}`)?.goal))
    await wait(7_000)
    holds('stays stopped after complete (exactly 3 deliveries)', codexDeliveries(C1).length === 3, J(codexDeliveries(C1)))
    holds('done: the page has the same goal', await goalOn(`codex:${C1}`) === J({ id: id1, objective: 'step3' }), await goalOn(`codex:${C1}`))

    console.log('\n== 3b. mid-goal stop pauses and does not restart within 60s')
    const r2 = await speak(`codex:${C2}`, '/goal stoptest', { commands: true })
    holds('second goal accepted', r2.said?.delivered === 'command', J(r2))
    await until('second goal active', () => tellsOf(`codex:${C2}`)?.goal?.state === 'active', 15_000)
    const st = await stop(`codex:${C2}`)
    holds('stop acknowledged', st.did?.ok === true, J(st))
    await until('second goal paused', () => tellsOf(`codex:${C2}`)?.goal?.state === 'stopped' && tellsOf(`codex:${C2}`)?.goal?.why === 'paused', 15_000)
    const countAtStop = codexDeliveries(C2).length
    say('waiting 60s to prove paused goal never restarts...')
    await wait(60_000)
    holds('zero new rounds in 60s after stop', codexDeliveries(C2).length === countAtStop && tellsOf(`codex:${C2}`)?.goal?.state === 'stopped', J({ countAtStop, now: codexDeliveries(C2).length, goal: tellsOf(`codex:${C2}`)?.goal }))

    console.log('\n== 3c. reporter restart never delivers the same round twice')
    const LONG = `restarttest：\n\n- 第一层\n- 第二层 🔑\n\n${'every shelf once. '.repeat(60)}end`, id3 = `r-${count + 1}`
    const r3 = await speak(`codex:${C3}`, `/goal ${LONG}`, { commands: true })
    holds('third goal accepted', r3.said?.delivered === 'command', J(r3))
    await until('round 1 delivered and goals.json persisted', () => codexDeliveries(C3).length >= 1 && existsSync(join(cli, 'goals.json')) && existsSync(join(cli, 'said.jsonl')) && readFileSync(join(cli, 'said.jsonl'), 'utf8').includes(C3), 15_000)
    await wait(400)
    program.kill(); await wait(1_000)
    told = undefined
    program = startReporter()
    const done3 = await until('restarted reporter finishes 3-step goal cleanly', () => {
      const g = tellsOf(`codex:${C3}`)?.goal
      return g?.state === 'stopped' && g.why === 'complete' && g.rounds === 3
    }, 45_000)
    const del3 = codexDeliveries(C3)
    const roundsSeen = del3.map(d => d.round)
    holds('started anew: the page has the goal whole, out of the log', await goalOn(`codex:${C3}`) === J({ id: id3, objective: LONG }) && !readFileSync(join(cli, 'goals.json'), 'utf8').includes('restarttest'), (await goalOn(`codex:${C3}`)).slice(0, 200))
    holds('the page of the session before it, too', await goalOn(`codex:${C1}`) === J({ id: id1, objective: 'step3' }), await goalOn(`codex:${C1}`))
    holds('restart completed with zero duplicate rounds', done3 === true && del3.length === 3 && J(roundsSeen) === '[1,2,3]', J({ roundsSeen, goal: tellsOf(`codex:${C3}`)?.goal }))
  }

  if (wants('held')) {
    console.log('\n== 4. reporter-held queue & recall on Windows Claude Code console (TASK-172 Step 2)')
    holds('windows claude-code advertises ways.queue and ways.recall', tellsOf(w.row)?.ways?.queue === true && tellsOf(w.row)?.ways?.recall === true, J(tellsOf(w.row)?.ways))
    const logContains = needle => {
      const p = HARNESSES['claude-code'].log(home, w.id)
      return p !== undefined && existsSync(p) && readFileSync(p, 'utf8').includes(needle)
    }
    const busy = await speak(w.row, 'run sleep 8', { mode: 'steer', request_id: 'win-busy-1' })
    holds('windows busy turn started', busy.said?.delivered !== undefined, J(busy))
    await until('windows claude-code working', () => tellsOf(w.row)?.state === 'working', 25_000)

    const dropSecret = 'WIN_HELD_RECALLED_NEVER_SENT'
    const keepSecret = 'say the word winmango'
    const h1 = await speak(w.row, dropSecret, { mode: 'queue', request_id: 'win-held-1' })
    const h2 = await speak(w.row, keepSecret, { mode: 'queue', request_id: 'win-held-2' })
    holds('h1/h2 held as queued/turn', h1.said?.delivered === 'queued' && h1.said?.until === 'turn' && h2.said?.delivered === 'queued' && h2.said?.until === 'turn', J({ h1, h2 }))

    const pg1 = await pageOf(w.row)
    holds('queued lists [win-held-1, win-held-2] with text and said', J((pg1.page?.queued ?? []).map(x => x.said)) === J(['win-held-1', 'win-held-2']) && pg1.page?.queued?.[0]?.text === dropSecret && pg1.page?.queued?.[0]?.request_id === 'win-held-1', J(pg1.page?.queued))

    const wrongDel = await recall(w.row, 'win-held-1', 'win-rc-bad', 'd-other')
    holds('wrong delegate cannot recall held message', wrongDel.did?.ok === true && wrongDel.did?.recalled === false && wrongDel.did?.why === 'gone', J(wrongDel))

    const rec1 = await recall(w.row, 'win-held-1', 'win-rc-1')
    holds('win-held-1 recalled cleanly', rec1.did?.ok === true && rec1.did?.recalled === true, J(rec1))
    holds('recalled plaintext deleted from held-queue.json', existsSync(join(cli, 'held-queue.json')) && !readFileSync(join(cli, 'held-queue.json'), 'utf8').includes(dropSecret))

    const flushed = await until('win-held-2 flushed after turn finished', () => logContains(keepSecret), 45_000)
    holds('win-held-2 delivered to real Windows console', flushed === true)
    holds('win-held-1 NEVER entered Windows console log', !logContains(dropSecret))

    const lateRec = await recall(w.row, 'win-held-2', 'win-rc-late')
    holds('recalling already-flushed win-held-2 returns why:read', lateRec.did?.ok === true && lateRec.did?.recalled === false && lateRec.did?.why === 'read', J(lateRec))

    // Half-typed draft guard on Windows console
    await w.win.type('win-draft-keep')
    await wait(500)
    const hBeside = await speak(w.row, 'say the word windraftbeside', { mode: 'queue', request_id: 'win-held-beside' })
    holds('said behind the turn it is held', hBeside.said?.delivered === 'queued', J(hBeside))
    await until('it goes in beside the half-typed line', () => logContains('windraftbeside'), 45_000); await wait(4_000)
    holds('and that is back', (await w.box())?.text === 'win-draft-keep', J(await w.box() ?? null)); await w.win.type('\u0015'); await wait(400)
    await w.win.type('/compact and'); await wait(500)
    const hDraft = await speak(w.row, 'say the word windraftblocked', { mode: 'queue', request_id: 'win-held-draft' })
    const told1 = await until('the page says why it waits', async () => { const { queued } = (await pageOf(w.row)).page ?? {}; return queued?.[0]?.why !== undefined && queued }, 40_000)
    holds('half a command keeps it out', hDraft.said?.delivered === 'queued' && told1?.[0]?.why === 'draft' && told1[0].said === 'win-held-draft', J(told1))
    holds('nothing was typed', (await w.box())?.text === '/compact and' && !logContains('windraftblocked'), J(await w.box() ?? null)); holds('its row does not call it stuck yet', tellsOf(w.row)?.stuck === undefined, J(tellsOf(w.row)?.stuck))
    const rcDraft = await recall(w.row, 'win-held-draft', 'win-rc-draft')
    holds('and it can be taken back', rcDraft.did?.recalled === true, J(rcDraft))
    await w.win.type('\u0015')
    await wait(400)
  }

  if (wants('stats')) {
    console.log('\n== 5. Windows machineStats + Claude Code memory + isolated concurrent sampling while speaking and stopping')
    const hasStats = await until('Windows stats and Claude Code window memory reported', () => {
      const mem = told?.stats?.memory
      const rowMem = tellsOf(w.row)?.memory
      return told?.stats?.system === 'windows' && mem?.totalMiB > 0 && mem?.usedMiB > 0 && rowMem?.how === 'measured' && rowMem?.mib > 0
    }, 30_000)
    holds('machineStats whole-machine memory and Claude Code window memory are sensible numbers without pid', hasStats === true && told.stats.memory.usedMiB <= told.stats.memory.totalMiB && !('pid' in (tellsOf(w.row) ?? {})), J({ stats: told?.stats, rowMem: tellsOf(w.row)?.memory }))

    // Run isolated short-lived PowerShell sampling concurrently while speaking and stopping the Claude Code window
    const sampling = windowsProcesses(15_000)
    const concSay = await speak(w.row, 'run sleep 10', { mode: 'steer', request_id: 'win-conc-say' })
    holds('speak succeeds while Windows process sampling is running', concSay.said?.delivered !== undefined, J(concSay))
    await until('working during concurrent sampling', () => tellsOf(w.row)?.state === 'working', 25_000)
    const concStop = await stop(w.row)
    holds('stop succeeds while Windows process sampling is running', concStop.did?.ok === true, J(concStop))
    const procs = await sampling
    holds('isolated Windows process sampling returned real process list', Array.isArray(procs) && procs.length > 0 && procs.some(p => p.pid === w.file.pid && p.mib > 0), J({ count: procs?.length ?? 0 }))
  }

  const logOfWindow = () => { const p = HARNESSES['claude-code'].log(home, w.id); return p !== undefined && existsSync(p) ? readFileSync(p, 'utf8') : '' }
  const times = needle => logOfWindow().split(needle).length - 1
  const left = () => existsSync(ASKING) ? readdirSync(ASKING).filter(n => /^\d+\./.test(n)) : ['no folder']
  if (wants('asks')) {
    console.log('\n== 6. a question of Claude Code answered on the page, in the window, and with the program gone')
    const asked = async what => { const out = await speak(w.row, 'ask me which'); holds(`${what}: asked`, out.said?.delivered !== undefined, J(out)); return until(`${what}: the question stands on the page`, () => tellsOf(w.row)?.waiting?.find(x => x.key !== undefined), 30_000) }
    const one = await asked('page')
    holds('with its options', J(one?.questions?.[0]?.options?.map(o => o.label)) === J(['Alpha', 'Beta']), J(one))
    const none = await answer(w.row, 'no-such-key', [{ id: '0', selected: ['Beta'] }])
    holds('another key is refused', none.did?.ok === false && none.did.code === 'gone', J(none))
    const did = await answer(w.row, one?.key, [{ id: '0', selected: ['Beta'] }])
    holds('the answer from the page is taken', did.did?.ok === true, J(did))
    await until('the session got Beta', () => times('heard Beta') >= 1, 20_000)
    holds('nothing of the question is left', left().length === 0, J(left()))
    await until('the row asks no more', () => tellsOf(w.row)?.waiting?.some(x => x.key !== undefined) !== true, 20_000)
    const two = await asked('window')
    await wait(1_000); await w.win.type('\r')
    await until('the session got Alpha', () => times('heard Alpha') >= 1, 20_000)
    await until('the page asks no more', () => tellsOf(w.row)?.waiting?.some(x => x.key !== undefined) !== true, 20_000)
    const late = await answer(w.row, two?.key, [{ id: '0', selected: ['Beta'] }])
    holds('the page is too late then', late.did?.ok === false && late.did.code === 'gone', J(late))
    await until('nothing is left of the second one', () => left().length === 0, 15_000)
    await asked('gone'); program.kill(); await wait(1_500)
    await w.win.type('\r'); await until('the window goes on without the program', () => times('heard Alpha') >= 2, 20_000)
    const hooks = () => { try { return execFileSync('powershell.exe', ['-NoProfile', '-Command', "@(Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*hook.mjs*' }).Count"], { encoding: 'utf8', timeout: 30_000 }).trim() } catch { return 'unknown' } }
    await until('no hook goes on waiting', () => hooks() === '0', 100_000)
    holds('and none of its files', left().length === 0, J(left()))
    holds('said.jsonl has nothing of a question', !/Which comes first|Alpha|Beta/.test(readFileSync(join(cli, 'said.jsonl'), 'utf8')))
    told = undefined; program = startReporter(); await until('the program is back', () => tellsOf(w.row) !== undefined, 60_000)
  }

  if (wants('agy') && existsSync(join(HERE, '..', 'cli', 'windows-locks.ps1'))) {
    console.log('\n== 7. an Antigravity session is seen by the lock its program holds, and speaking does not wait for it')
    const A1 = '44444444-4444-4444-8444-444444444444', A2 = '55555555-5555-4555-8555-555555555555', G = join(home, '.gemini', 'antigravity-cli')
    for (const id of [A1, A2]) { mkdirSync(join(G, 'brain', id, '.system_generated', 'logs'), { recursive: true }); writeFileSync(join(G, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl'), '') }
    mkdirSync(join(G, 'presence'), { recursive: true })
    for (const id of [A1, A2]) writeFileSync(join(G, 'presence', `${id}.lock`), '')
    const { DatabaseSync } = await import('node:sqlite'), DB = join(G, 'conversation_summaries.db'), db = new DatabaseSync(DB)
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT)')
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)').run(A1, 'the open one', J(['file:///C:/work/one'])); db.close()
    const stands = () => readdirSync(G).filter(n => n.startsWith('conversation_summaries')).map(n => [n, statSync(join(G, n)).size, statSync(join(G, n)).mtimeMs]), was = J(stands())
    const holder = spawn(process.execPath, ['-e', `const f = require('fs').openSync(process.argv[1], 'r+'); console.log('held'); setInterval(() => f, 1000)`, join(G, 'presence', `${A1}.lock`)], { stdio: ['ignore', 'pipe', 'inherit'] })
    await new Promise(go => { holder.stdout.once('data', go) })
    const began = Date.now(); let seen; try { seen = await antigravitySessions(home) } catch (error) { seen = error.message }
    say('asking who holds the locks took', Date.now() - began, 'ms', J(seen))
    let slow = 0, asks = 0, on = true
    const pages = (async () => { while (on) { const p = await pageOf(w.row); asks += 1; slow = Math.max(slow, p.ms ?? 99_999); await wait(250) } })()
    await until('the open one is on the list', () => tellsOf(`antigravity:${A1}`) !== undefined, 60_000)
    holds('the one that nobody holds is not', tellsOf(`antigravity:${A2}`) === undefined)
    const row = tellsOf(`antigravity:${A1}`)
    holds('it has its name, and can only be read', row?.name === 'the open one' && row.say === undefined && row.ways === undefined && row.mute === 'off', J(row))
    holds('no process number and no path in it', !/pid|\\\\|C:/.test(J(row)), J(row))
    const spoken = await speak(w.row, 'say the word whileasking')
    holds('words go into the window meanwhile', spoken.said?.delivered !== undefined && spoken.ms < 4_000, J(spoken))
    await wait(35_000); on = false; await pages
    holds('a page never waited for it', asks > 20 && slow < 1_500, J({ asks, slowest_ms: slow }))
    holds('its data base is as it was', J(stands()) === was, J({ was, now: stands() }))
    holder.kill(); await until('gone from the list once its program has ended', () => tellsOf(`antigravity:${A1}`) === undefined, 100_000)
    const L2 = join(G, 'presence', `${A2}.lock`), untouched = statSync(L2).mtimeMs
    const KEEPS = `const fs = require('fs'), { DatabaseSync } = require('node:sqlite'); const f = fs.openSync(process.argv[1], 'r+'), db = new DatabaseSync(process.argv[2]); db.exec('PRAGMA journal_mode=WAL; UPDATE conversation_summaries SET title = title'); console.log('held'); process.stdin.on('end', () => { db.close(); fs.closeSync(f); process.exit() }).resume()`
    const again = spawn(process.execPath, ['-e', KEEPS, L2, DB], { stdio: ['pipe', 'pipe', 'inherit'] })
    await new Promise(go => { again.stdout.once('data', go) })
    const reopened = Date.now()
    await until('an old conversation opened again is on the list soon', () => tellsOf(`antigravity:${A2}`) !== undefined, 40_000)
    say('it stood there after', Date.now() - reopened, 'ms')
    holds('though its lock file was not touched', statSync(L2).mtimeMs === untouched)
    again.stdin.end(); await until('and gone again when it has been closed', () => tellsOf(`antigravity:${A2}`) === undefined, 90_000)
    say('beside the data base now', J(readdirSync(G).filter(n => n.startsWith('conversation_summaries'))))
  }

  if (wants('boxes')) {
    console.log('\n== 8. said while a window asks for leave: nothing is pressed there, and the words go in once it has been answered')
    const b = await opens(['--permission-mode', 'default']), made = name => existsSync(join(R, `${name}.txt`)), its = () => files().find(f => f.sessionId === b.id) ?? {}
    const log = () => { const p = HARNESSES['claude-code'].log(home, b.id); return p !== undefined && existsSync(p) ? readFileSync(p, 'utf8').split('\n').flatMap(l => { try { return [JSON.parse(l)] } catch { return [] } }) : [] }
    // What its log has of its user's words: taken at once, or read between two steps.
    const words = () => log().flatMap(r => r.type === 'user' && typeof r.message?.content === 'string' ? [r.message.content] : r.type === 'attachment' && r.attachment?.type === 'queued_command' ? [typeof r.attachment.prompt === 'string' ? r.attachment.prompt : (r.attachment.prompt ?? []).map(p => p.text).join('')] : [])
    const heard = word => words().filter(t => t?.includes(`say the word ${word}`)).length, waitsNow = out => out.said?.delivered === 'queued' && out.said?.until === 'step'
    const box = async (what, since = 0) => { await until(what, () => its().status === 'waiting' && its().statusUpdatedAt > since, 40_000); await wait(800); return its() }
    await until('its row', () => tellsOf(b.row)?.say === true, 60_000)
    holds('asked for something that needs leave', (await speak(b.row, 'make a slow note made-one')).said?.delivered !== undefined)
    const f = await box('the box'); say('the window waits for', f.waitingFor)
    holds('it lies over the input box', boxOf('claude-code', await b.screen()) === undefined)
    const one = await speak(b.row, 'say the word boxone'), two = await speak(b.row, 'say the word boxtwo')
    holds('both sayings wait for the next step', waitsNow(one) && waitsNow(two), J([one, two]))
    const no = await stop(b.row)
    holds('its turn is not ended from here meanwhile', no.did?.ok === false && no.did.why === 'dialog', J(no))
    await until('the list has it at work, to be spoken to and not to be stopped', () => { const r = tellsOf(b.row); return r?.state === 'working' && r.say === true && r.ways?.stop === 'dialog' && r.rename === undefined }, 30_000)
    await wait(4_000)
    holds('the box stands as it stood', its().status === 'waiting' && its().statusUpdatedAt === f.statusUpdatedAt && !made('made-one') && heard('boxone') === 0, J(its()))
    const pressed = Date.now(); await b.win.type('\r')
    await until('both were heard', () => heard('boxone') > 0 && heard('boxtwo') > 0, 40_000); say('heard', Date.now() - pressed, 'ms after the box had been answered')
    holds('what was asked for is done', made('made-one'))
    await until('at rest', () => its().status === 'idle', 40_000); await wait(1_500)
    const all = words(); holds('once each, one after the other', heard('boxone') === 1 && heard('boxtwo') === 1 && all.findIndex(t => t.includes('boxone')) < all.findIndex(t => t.includes('boxtwo')), J(all))
    console.log('   -- and with a line half typed there')
    await b.win.type('half a line 半句'); await wait(800)
    holds('asked for a second thing', (await speak(b.row, 'make a note made-two')).said?.delivered !== undefined)
    await box('the second box', f.statusUpdatedAt)
    holds('the third saying waits', waitsNow(await speak(b.row, 'say the word boxthree')))
    // As its owner answers there: a half-typed line has the keys as long as it stands, and is put aside first.
    await b.win.type('\u0013'); await wait(800); await b.win.type('\r')
    await until('the third one was heard', () => heard('boxthree') > 0, 40_000)
    await until('at rest again', () => its().status === 'idle', 40_000); await wait(1_500)
    holds('once', heard('boxthree') === 1); holds('the half line is back in its box', (await b.box())?.text === 'half a line 半句', J(await b.box() ?? null))
    holds('nothing waits any more', !existsSync(join(cli, 'held-queue.json')) || !readFileSync(join(cli, 'held-queue.json'), 'utf8').includes('say the word box'))
    for (const [n, long] of [['four', 0], ['five', 110]]) {
      console.log(`   -- ${long === 0 ? 'a short' : 'a long'} saying typed beside such a line while the session's file does not tell of the box yet`)
      const since = its().statusUpdatedAt
      holds('asked for one more thing', (await speak(b.row, `make a note made-${n}`)).said?.delivered !== undefined)
      await box('its box', since); say('beside it stands', J((await b.box())?.text ?? null))
      const late = join(D, `late-${n}`), own = join(D, `late-cli-${n}`); for (const p of [join(late, '.claude', 'sessions'), own]) mkdirSync(p, { recursive: true })
      symlinkSync(join(home, '.claude', 'projects'), join(late, '.claude', 'projects'), 'junction')
      writeFileSync(join(late, '.claude', 'sessions', `${String(b.file.pid)}.json`), J({ ...its(), status: 'busy', waitingFor: undefined }))
      writeFileSync(join(own, 'browsers.json'), readFileSync(join(cli, 'browsers.json')))
      const lagging = sayer(late, own, text => { say('   log:', text) }, { says: false, consoles: () => ({ pid: b.file.pid, start: b.file.procStart }) })
      const out = await lagging({ session: b.row, text: `say the word box${n}${' 1 2 3 and more words of it'.repeat(long)}`, mode: 'steer', request_id: `late-${n}`, browser: { mark: MARK, name: 'Chrome' }, speaker: OWNER, by: 'd-1' })
      say('said while the file is behind', J(out)); await wait(3_000)
      holds('it did not answer the box', its().status === 'waiting' && !made(`made-${n}`), J({ status: its().status, made: made(`made-${n}`) }))
      if (its().status === 'waiting') { if ((await b.box())?.text) { await b.win.type('\u0013'); await wait(800) } await b.win.type('\r') }
      await until('at rest once more', () => its().status === 'idle', 40_000); await wait(1_500)
      say('heard', heard(`box${n}`), 'times; in its box', J((await b.box())?.text ?? null))
    }
    b.win.close()
  }

  if (wants('closed')) {
    console.log('\n== 9. a window that is closed stays on the list, and is one of the others again once it has been opened')
    const c = await opens(), its = () => files().find(f => f.sessionId === c.id), reads = async word => J((await pageOf(c.row)).page ?? null).includes(word), once = id => told.sessions.filter(s => s.id === id).length === 1
    await until('its row', () => tellsOf(c.row)?.say === true, 60_000)
    holds('spoken to', (await speak(c.row, 'say the word lantern')).said?.delivered !== undefined); await until('it has answered', () => reads('lantern'), 30_000); await until('at rest', () => its()?.status === 'idle', 30_000); await wait(1_500)
    const from = Date.now(); await c.win.type('/exit\r'); await until('its file is gone', () => its() === undefined, 30_000); c.win.close()
    const shut = await until('the list has it as closed', () => { const r = tellsOf(c.row); return r?.mute === 'exited' && r }, 40_000)
    holds('stopped, with the moment, and nobody to speak to', shut?.state === 'stopped' && shut.why === 'exited' && shut.closedAt >= from && shut.closedAt <= Date.now() && shut.say === undefined && once(c.row), J(shut))
    holds('it can still be read', await reads('lantern')); const no = await speak(c.row, 'say the word never'); holds('what is said to it goes nowhere, and that is told at once', no.said?.delivered === undefined && no.silent !== true && no.ms < 5_000, J(no))
    const again = await opens([...always, '--resume', c.id]); holds('opened again it is the same session', again.id === c.id, again.id)
    const up = await until('it is one of the others', () => { const r = tellsOf(c.row); return r?.say === true && r }, 40_000); holds('without a moment, and once', up?.mute === undefined && up?.closedAt === undefined && once(c.row), J(up))
    again.win.close(); const forced = Date.now(); process.kill(again.file.pid)
    const ended = await until('ended by force it is closed as well', () => { const r = tellsOf(c.row); return r?.why === 'exited' && r }, 40_000); holds('with the moment, and once', ended?.closedAt >= forced && once(c.row), J(ended))
    if (existsSync(join(HERE, '..', 'cli', 'windows-locks.ps1'))) {
      console.log('   -- and one of Antigravity')
      const A3 = '66666666-6666-4666-8666-666666666666', G = join(home, '.gemini', 'antigravity-cli'), lock = join(G, 'presence', `${A3}.lock`), { DatabaseSync } = await import('node:sqlite')
      for (const p of [join(G, 'brain', A3, '.system_generated', 'logs'), join(G, 'presence'), join(G, 'conversations')]) mkdirSync(p, { recursive: true })
      writeFileSync(join(G, 'brain', A3, '.system_generated', 'logs', 'transcript_full.jsonl'), `${J({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: new Date().toISOString(), content: 'how many boxes?' })}\n${J({ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: new Date().toISOString(), content: 'three of them' })}\n`); writeFileSync(lock, ''); writeFileSync(join(G, 'conversations', `${A3}.db`), '')
      const db = new DatabaseSync(join(G, 'conversation_summaries.db')); db.exec('CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT)'); db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)').run(A3, 'the third one', J(['file:///C:/work/three'])); db.close()
      const holder = spawn(process.execPath, ['-e', `const f = require('fs').openSync(process.argv[1], 'r+'); console.log('held'); setInterval(() => f, 1000)`, lock], { stdio: ['ignore', 'pipe', 'inherit'] }); await new Promise(go => { holder.stdout.once('data', go) })
      const row = `antigravity:${A3}`; await until('it is on the list', () => tellsOf(row)?.mute === 'off', 100_000); const before = J(readdirSync(G)), at0 = Date.now(); holder.kill()
      const gone = await until('closed it stays there', () => { const r = tellsOf(row); return r?.mute === 'exited' && r }, 100_000); say('told', Date.now() - at0, 'ms after it was closed')
      holds('with its name, its words and the moment', gone?.name === 'the third one' && gone.state === 'stopped' && gone.closedAt >= at0 && gone.said?.text === 'three of them' && once(row), J(gone)); holds('its folder is as it was', J(readdirSync(G)) === before, J(readdirSync(G)))
    }
  }

  if (wants('models')) {
    console.log('\n== 11. its model and its thinking level, chosen in its own list, for this session alone')
    const contains = needle => { const p = HARNESSES['claude-code'].log(home, w.id); return p !== undefined && existsSync(p) && readFileSync(p, 'utf8').includes(needle) }
    const choose = (model, effort, reqId = `md-${count + 1}`) => ask('does', { does: { do: 'model', session: w.row, model, ...(effort ? { effort } : {}), speaker: OWNER }, browser: { mark: MARK, name: 'Chrome' }, request: reqId })
    const models = () => ask('does', { does: { do: 'models', session: w.row }, request: `ml-${count + 1}` }), now = async () => { const its = (await pageOf(w.row)).page?.now; return `${its?.model} ${its?.effort}` }
    const foot = async () => { const lines = (await w.screen()).split('\n').filter(l => l.trim() !== ''); for (const l of lines.slice(-9)) console.log(`   : ${l.slice(0, 118)}`) }
    const turn = async word => { await w.win.type(`say the word ${word}`); await wait(400); await w.win.type('\r'); await until(`it has said ${word}`, () => contains(`"text":"${word}"`), 30_000); await until('at rest', () => files().find(f => f.sessionId === w.id)?.status === 'idle', 30_000); await wait(1_200) }
    const SET = join(home, '.claude', 'settings.json'), was = readFileSync(SET, 'utf8'), kept = () => readFileSync(SET, 'utf8') === was, ran = () => { const last = m.asked.findLast(one => one.tools > 0); return `${last?.model} ${last?.effort}` }
    await until('it can be chosen', () => tellsOf(w.row)?.ways?.model === true, 40_000); await turn('first'); const began = ran(); say('it runs on', began, '|', await now())
    const a = await models(); holds('before the list was opened: the names that it always has', a.did?.ok === true && ['opus', 'fable', 'sonnet', 'haiku'].every(id => a.did.models.some(one => one.id === id)), J(a.did?.models?.map(one => one.id))); say('now', J(a.did?.current))
    const b = await choose('fable', 'high'); holds('another model with a level, and its question answered', b.did?.ok === true && b.did.current?.model === 'fable' && b.did.current.effort === 'high' && b.did.from === undefined, J(b)); if (b.did?.ok !== true) await foot()
    holds('the page says so at once', /^claude-fable-\S+ high$/.test(await now()), await now()); holds('nothing is saved as the default', kept()); await turn('second'); holds('the next answer is made with it', /^claude-fable-\S+ high$/.test(ran()), ran()); await foot()
    const c = await models(); holds('now its own rows', c.did?.models?.[0]?.id === 'default' && c.did.models.length >= 5 && c.did.models[1].note !== undefined, J(c.did?.models?.map(one => [one.id, one.note?.slice(0, 40), one.efforts?.length, one.defaultEffort])))
    await w.win.type('half a line 半句'); await wait(500); const d = await choose('sonnet', 'low'); holds('beside half a line', d.did?.ok === true && d.did.current?.model === 'sonnet' && d.did.current.effort === 'low', J(d)); await wait(1_500)
    holds('and the half line is back, unsent', (await w.box())?.text === 'half a line 半句' && !contains('half a line'), J(await w.box() ?? null)); await w.win.type('\u0015'); await wait(500)
    const e = await choose('sonnet', 'max'); holds('the level alone', e.did?.ok === true && e.did.current?.effort === 'max' && e.did.was?.effort === 'low', J(e)); const f = await choose('sonnet', 'max'); holds('the one that it has already', f.did?.ok === true && J(f.did.was) === J(f.did.current), J(f)); await turn('third'); holds('the next answer is made with it', /^claude-sonnet-\S+ max$/.test(ran()), ran())
    const notes = () => readFileSync(join(cli, 'said.jsonl'), 'utf8').split('\n').filter(l => l.includes('"do":"model"')), many = notes().length, g = await choose('fable', 'high', 'md-same'), once = notes().length, h = await choose('fable', 'high', 'md-same'); holds('the same number once more types nothing', g.did?.ok === true && J(h.did) === J(g.did) && notes().length - once <= 1 && once - many === 2, J([many, once, notes().length, h.did]))
    const away = await choose('none-such'); holds('one that is not there is not chosen, and the rows are told', away.did?.code === 'model-unavailable' && away.did.models?.length >= 5, J(away.did?.code)); await wait(700); holds('the list is closed again', (await w.box())?.text === '', J(await w.box() ?? null))
    await speak(w.row, 'run sleep 14'); await until('at work', () => files().find(f => f.sessionId === w.id)?.status === 'busy', 20_000); await wait(1_500); const i = await choose('haiku', 'low'); holds('at work: from the next step, and the level from the next words on', i.did?.ok === true && J(i.did.from) === J({ model: 'next', effort: 'turn' }), J(i)); holds('the page says so', /^claude-haiku-\S+ low$/.test(await now()), await now())
    await until('its turn is over', () => files().find(f => f.sessionId === w.id)?.status === 'idle', 60_000); await wait(1_200); say('that turn ended with', ran(), '| the page', await now()); await turn('fourth'); holds('the next answer is made with it', /^claude-haiku-\S+/.test(ran()), ran())
    await w.win.type('/model'); await wait(400); await w.win.type('\r'); await wait(1_500); await foot(); const n = await choose('opus'); holds('its user has the list open: not a key', n.did?.code === 'window' && n.did.why !== undefined, J(n)); holds('it still stands there', /Select model/.test(await w.screen())); await w.win.type('\u001b'); await wait(1_000)
    writeFileSync(join(cli, 'no-typing'), ''); const o = await choose('opus'); holds('typing switched off: not a key', o.did?.code === 'window' && o.did.why === 'off', J(o)); rmSync(join(cli, 'no-typing')); await wait(1_500); await until('it may be typed into again', () => tellsOf(w.row)?.ways?.model === true, 30_000)
    const p = await choose('default'); holds('back to its default', p.did?.ok === true, J(p)); await turn('fifth'); holds('the next answer is made with that', ran().split(' ')[0] === began.split(' ')[0], `${ran()} | ${began}`)
    holds('to the end nothing is saved as the default', kept(), readFileSync(SET, 'utf8').slice(0, 300)); const shown = (await ask('page', { session: w.row, limit: 40, chars: 4000 })).page?.events ?? []; const lines = shown.filter(e => e.type === 'user/message').map(e => [e.data.source?.kind, (e.data.content ?? []).map(p => p.text ?? '').join('')]); holds('the command stands there as it was typed, and what was said to it as the program\'s own', !/command-(?:name|message|args)|local-command/.test(J(shown)) && lines.some(([kind, text]) => kind === 'user' && text === '/model') && lines.some(([kind, text]) => kind === 'host' && /^Set model to \S/.test(text)), J(lines).slice(0, 500))
    // Again and again: a key that comes too soon, too late or twice would show here, and so would a list that is looked at while it is being drawn.
    const times = []; let wrong = 0
    for (const [model, effort] of [['opus', 'low'], ['haiku', 'max'], ['fable', 'medium'], ['sonnet', 'xhigh'], ['opus', 'max'], ['sonnet', 'low'], ['haiku', 'high'], ['fable', 'low'], ['opus', 'medium'], ['sonnet', 'max'], ['fable', 'xhigh'], ['haiku', 'low']]) {
      await w.win.type('half again'); await wait(500); const out = await choose(model, effort); times.push(out.ms); await wait(1_200); const its = await w.box()
      if (out.did?.ok !== true || out.did.current?.model !== model || out.did.current.effort !== effort || its?.text !== 'half again') { wrong += 1; holds(`${model} ${effort}`, false, `${J(out)} ${J(its ?? null)}`); await foot() } await w.win.type('\u0015'); await wait(500)
    }
    holds('twelve more, one after the other, each beside half a line', wrong === 0 && !contains('half again'), J(times)); holds('and still nothing is saved as the default', kept())
    // How the list comes up: each state that a quick eye sees, with the time since the Enter and how long it stood.
    for (let n = 0; n < 6; n++) {
      await w.win.type('/model'); await wait(400); await w.win.type('\r'); const from = Date.now(), states = []; let looks = 0
      while (Date.now() - from < 900) { const p = pickerOf(await w.screen()); looks += 1; const is = p === undefined ? '-' : `${p.rows.length} rows, on ${p.rows.find(r => r.on)?.n}, has ${p.rows.find(r => r.has)?.n}, ${p.level ?? 'no level'}${p.byDefault ? ' (default)' : ''}${p.once ? '' : ', no s'} #${[...J(p)].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 99991, 7)}`; if (states.at(-1)?.[1] !== is) states.push([Date.now() - from, is]) }
      console.log(`   drawn ${n + 1}: ${looks} looks; ${states.map(([ms, is]) => `${ms} ms ${is}`).join(' | ')}`); await w.win.type('\u001b'); await wait(900)
    }
    const audit = notes(); holds('each choice is noted, without a word of the session', audit.length > 0 && !audit.some(l => /half a line|say the word/.test(l)), audit.slice(-2).join(' ')); await wait(12_000)
  }

  if (only.includes('suggest')) {
    console.log('\n== 10. a grey suggestion stands in the empty box, and words wait to go in')
    const contains = needle => { const p = HARNESSES['claude-code'].log(home, w.id); return p !== undefined && existsSync(p) && readFileSync(p, 'utf8').includes(needle) }
    /** What a person said there, word for word, where these signs stand in it. */
    const wordsWith = needle => readFileSync(HARNESSES['claude-code'].log(home, w.id), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(r => r.type === 'user' && !r.isMeta).map(r => typeof r.message?.content === 'string' ? r.message.content : (r.message?.content ?? []).map(p => p.text ?? '').join('')).filter(t => t.includes(needle))
    const MARKED = '\n（本人从网页发来）', clear = async () => { await w.win.type('\u0005'); await wait(300); await w.win.type('\u0015'); await wait(500) }
    const held = () => { try { return JSON.parse(readFileSync(join(cli, 'held-queue.json'), 'utf8')) } catch { return [] } }
    const turn = async word => { await w.win.type(`say the word ${word}`); await wait(400); await w.win.type('\r'); await until(`it has said ${word}`, () => contains(`"text":"${word}"`), 30_000); await wait(3_500) }
    const foot = async () => { const lines = (await w.screen()).split('\n').filter(l => l.trim() !== ''); for (const l of lines.slice(-7)) console.log(`   : ${l.slice(0, 118)}`) }
    await turn('one'); await turn('two')
    await until('the suggestion shows', async () => (await w.box())?.text === 'run the tests again', 20_000); await foot(); holds('it is known as one', (await w.box())?.ahead === true, J(await w.box()))
    const h1 = await speak(w.row, 'say the word heldone', { mode: 'queue', request_id: 'sug-held-1' }), at1 = Date.now(); say('said behind the turn', J(h1))
    await until('they go in beside a suggestion', () => contains('heldone'), 90_000); say('after', Date.now() - at1, 'ms'); await wait(4_000)
    holds('once', wordsWith('heldone').length === 1 && held().length === 0, J(held()))
    await until('a suggestion shows again', async () => (await w.box())?.text === 'run the tests again', 20_000); const named = await rename(w.row, 'win-renamed-beside'); holds('renamed beside a suggestion', named.did?.ok === true && claudeCodeTitle(home, w.file.pid, w.id) === 'win-renamed-beside', J(named)); await wait(1_500)
    process.env.SUGGESTS = '/compact'; await turn('three'); await until('a command is suggested', async () => (await w.box())?.text !== '', 20_000); await foot()
    const h2 = await speak(w.row, 'say the word heldtwo', { mode: 'queue', request_id: 'sug-held-2' }), at2 = Date.now(); say(J(h2)); await until('they go in beside a suggested command', () => contains('heldtwo'), 90_000); say('after', Date.now() - at2, 'ms')
    holds('nothing was put aside', !/stashed/.test(await w.screen())); process.env.SUGGESTS = 'run the tests again'; await wait(4_000)
    await w.win.type('half a line 半句'); await wait(500); const h3 = await speak(w.row, 'say the word heldthree', { mode: 'queue', request_id: 'sug-held-3' }), at3 = Date.now(); say(J(h3))
    await until('they go in beside a half line that stands still', () => contains('heldthree'), 90_000); say('after', Date.now() - at3, 'ms'); await wait(4_000)
    holds('and the half line is back', (await w.box())?.text === 'half a line 半句', J(await w.box())); await clear()
    // With the cursor at its beginning it looks like a suggestion: it is put aside all the same, and nothing is joined.
    await w.win.type('half a line 半句'); await wait(500); await w.win.type('\u0001'); await wait(500); await foot(); const h4 = await speak(w.row, 'say the word heldfour', { mode: 'queue', request_id: 'sug-held-4' }), at4 = Date.now(); say(J(h4))
    await until('they go in beside a half line whose cursor is at its beginning', () => contains('heldfour'), 90_000); say('after', Date.now() - at4, 'ms'); await wait(4_000)
    holds('as words of their own', J(wordsWith('heldfour')) === J([`say the word heldfour${MARKED}`]), J(wordsWith('heldfour'))); holds('and that half line is back', (await w.box())?.text === 'half a line 半句', J(await w.box())); await clear()
    let letters = 0; const writes = setInterval(() => { letters += 1; void w.win.type('a') }, 400), h5 = await speak(w.row, 'say the word heldfive', { mode: 'queue', request_id: 'sug-held-5' }); say(J(h5)); await wait(14_000); clearInterval(writes); await wait(500)
    holds('while somebody writes nothing goes in', !contains('heldfive') && (await w.box())?.text === 'a'.repeat(letters), J([letters, await w.box()])); const at5 = Date.now()
    await until('and it does once nobody writes any more', () => contains('heldfive'), 90_000); say('after', Date.now() - at5, 'ms'); await wait(4_000)
    holds('what was written is back whole', (await w.box())?.text === 'a'.repeat(letters), J([letters, await w.box()])); holds('all of them as said', ['heldone', 'heldtwo', 'heldthree', 'heldfive'].every(one => J(wordsWith(one)) === J([`say the word ${one}${MARKED}`]))); await clear()
    const why = readFileSync(join(cli, 'said.jsonl'), 'utf8').split('\n').filter(l => l.includes('"held-why"')); say('noted', why.length, 'reasons'); holds('the reasons are noted without a word', why.length > 0 && !why.some(l => /heldone|half a line|say the word/.test(l)), why.slice(-3).join(' '))
  }

  if (wants('agent')) {
    console.log('\n== 12. an agent speaks in the window once its owner has opened the session to it, and not any more once it is closed')
    const log = () => { const p = HARNESSES['claude-code'].log(home, w.id); return p !== undefined && existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean).flatMap(l => { try { return [JSON.parse(l)] } catch { return [] } }) : [] }
    const wordsWith = needle => log().filter(r => r.type === 'user' && typeof r.message?.content === 'string' && r.message.content.includes(needle)).map(r => r.message.content), typed = needle => wordsWith(needle).length, clear = async () => { await w.win.type('\u0015'); await wait(400) }
    const at = name => file => file.split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(r => r.do === name), rows = () => existsSync(join(cli, 'lets.json')) ? JSON.parse(readFileSync(join(cli, 'lets.json'), 'utf8')) : []
    await until('its window is at rest', () => tellsOf(w.row)?.state === 'idle', 40_000)
    holds('the report says that nothing is open', J(told.lets) === '[]', J(told.lets))
    const no = await helps(w.row, 'say the word agentone'); holds('not opened: refused', no.said?.code === 'speaker-not-open', J(no))
    const self = await lets(w.row, true, { speaker: HELPER }); holds('it does not open it itself', self.did?.ok === false, J(self))
    const strange = await lets(w.row, true, {}, 'b'.repeat(64)); holds('nor does a browser that nobody let in', strange.did?.ok === false && /^browser-/.test(strange.did.code), J(strange)); holds('and it is open to nobody', rows().length === 0, J(rows()))
    const open = await lets(w.row, true); holds('opened', open.did?.ok === true && open.did.opened?.[0]?.id === agent.id && open.did.opened[0].by === 'd-1', J(open)); holds('the report says so at once', told.lets?.length === 1 && told.lets[0].session === w.row && told.lets[0].name === agent.name, J(told.lets))
    const one = await helps(w.row, 'say the word agentone'); holds('now it goes in', one.said?.delivered === 'steered', J(one)); await until('it stands in the log', () => typed('agentone') > 0, 20_000)
    holds('between the line that says whose it is and the one that says where it ends, and with no other', J(wordsWith('agentone')) === J([`${LEAD}\n\nsay the word agentone\n${ENDS}`]), J(wordsWith('agentone')))
    const shown = (await pageOf(w.row)).page?.events?.filter(e => e.type === 'user/message').at(-1); holds('the page says that the agent said it', J(shown?.data?.source?.speaker) === J(HELPER), J(shown?.data?.source)); holds('and shows its words without the line behind them', J(shown?.data?.content?.map(x => x.text)) === J([`${LEAD}\n\nsay the word agentone`]), J(shown?.data?.content))
    const other = await helps(w.row, 'say the word agentother', { speaker: { ...HELPER, id: 'mcp:other' } }), by = await helps(w.row, 'say the word agentother', { by: 'd-2' }), cmd = await helps(w.row, '/clear'); holds('another agent, another delegate, a command: refused', J([other, by, cmd].map(x => x.said?.code)) === J(['speaker-not-open', 'speaker-not-open', 'command']), J([other, by, cmd]))
    // Half a line that stands still is put aside for it, and comes back.
    await until('at rest again', () => tellsOf(w.row)?.state === 'idle', 40_000); await w.win.type('half a line 半句'); await wait(500); const beside = await helps(w.row, 'say the word agentbeside'); holds('it goes in beside half a line', beside.said?.delivered !== undefined, J(beside)); await until('it stands in the log', () => typed('agentbeside') > 0, 60_000); await wait(4_000)
    holds('as words of their own, and the half line is back', J(wordsWith('agentbeside')) === J([`${LEAD}\n\nsay the word agentbeside\n${ENDS}`]) && (await w.box())?.text === 'half a line 半句', J([wordsWith('agentbeside'), await w.box()])); await clear()
    // Closed while the window is at work: what the agent said waits no more, what the owner said goes in.
    await speak(w.row, 'run sleep 12', { request_id: 'ag-busy' }); await until('at work', () => tellsOf(w.row)?.state === 'working', 25_000)
    const h1 = await helps(w.row, 'say the word agentheld', { mode: 'queue', request_id: 'ag-held-1' }), h2 = await speak(w.row, 'say the word ownerheld', { mode: 'queue', request_id: 'ag-held-2' }); holds('both wait', h1.said?.delivered === 'queued' && h2.said?.delivered === 'queued', J([h1, h2]))
    const waits = (await pageOf(w.row)).page?.queued ?? []; holds('the page says whose is whose, the owner\'s first though it came later', J(waits.map(x => [x.from ?? null, x.said ?? null])) === J([[null, 'ag-held-2'], [{ kind: 'agent', name: agent.name }, null]]), J(waits))
    const shut = await lets(w.row, false); holds('closed, and what it said came back', shut.did?.ok === true && J(shut.did.opened) === '[]' && J(shut.did.back) === J(['ag-held-1']) && J(shut.did.going) === '[]', J(shut)); holds('it stands in no file any more', rows().length === 0 && !readFileSync(join(cli, 'held-queue.json'), 'utf8').includes('agentheld'))
    const late = await helps(w.row, 'say the word agentlate'); holds('closed: refused', late.said?.code === 'speaker-not-open', J(late))
    await until('what the owner said goes in', () => typed('ownerheld') > 0, 60_000); await wait(2_000); holds('and nothing of the agent does', typed('agentheld') + typed('agentlate') + typed('agentother') === 0)
    // Closed by the home, which its owner told while this machine was away: that is heard with the next report, before anything that waits goes in.
    await until('at rest once more', () => tellsOf(w.row)?.state === 'idle', 40_000); const again = await lets(w.row, true); holds('opened once more', again.did?.ok === true, J(again)); await w.win.type('/compact and'); await wait(500)
    const h0 = await helps(w.row, 'say the word agentbefore', { mode: 'queue', request_id: 'ag-held-0' }), off = await lets(w.row, false), on = await lets(w.row, true); holds('closed and opened anew: what it said before came back', h0.said?.delivered === 'queued' && J(off.did?.back) === J(['ag-held-0']) && on.did?.ok === true && on.did.opened[0].at > again.did.opened[0].at, J([h0, off, on, again]))
    const h3 = await helps(w.row, 'say the word agentstays', { mode: 'queue', request_id: 'ag-held-3' }); holds('it waits behind half a command', h3.said?.delivered === 'queued', J(h3)); closes = [{ session: w.row, agent: agent.id, at: rows()[0].at }]
    await until('the next report closes it', () => rows().length === 0, 30_000); await wait(1_000); await clear(); await wait(14_000); holds('and nothing goes in', typed('agentstays') + typed('agentbefore') === 0 && !/agentstays|agentbefore/.test(readFileSync(join(cli, 'held-queue.json'), 'utf8')), J([wordsWith('agentstays'), wordsWith('agentbefore')]))
    const notes = at('lets')(readFileSync(join(cli, 'said.jsonl'), 'utf8')); holds('each opening and closing is noted, with the agent', notes.length >= 3 && notes.every(r => r.agent === agent.id), J(notes)); holds('and none of its words are', !/say the word|half a line/.test(readFileSync(join(cli, 'said.jsonl'), 'utf8')))
  }

  w.win.close(); await wait(1500)
  {
    // Every PowerShell of this machine, with whose it is. One of ours is left behind when it is still there 20 s later: none of them lives that long.
    const shellsNow = () => { try { const its = JSON.parse(execFileSync('pwsh', ['-NoProfile', '-Command', "ConvertTo-Json -Compress @(Get-CimInstance Win32_Process -Filter \"name='powershell.exe'\" | ForEach-Object { @{ pid = $_.ProcessId; parent = $_.ParentProcessId; since = $_.CreationDate.ToUniversalTime().ToString('o'); line = $_.CommandLine } })"], { encoding: 'utf8' })); return Array.isArray(its) ? its : [] } catch (error) { return [{ pid: -1, line: `cannot look: windows-console.ps1 ${error.message}` }] } }
    const show = (when, its) => { console.log(`   shells ${when} (at first ${shells}, counted ${count_('powershell.exe')}, this program ${process.pid}, the reporter ${program?.pid}, now ${new Date().toISOString()})`); for (const one of its) console.log(`   = ${J(one).slice(0, 420)}`) }
    const ours = its => its.filter(one => /windows-(?:console|procs)\.ps1/.test(String(one.line)))
    const then = shellsNow(); show('once the window was let go', then); await wait(20_000); const later = shellsNow(); show('20 s later', later)
    const left = ours(later).filter(one => ours(then).some(was => was.pid === one.pid))
    holds('no PowerShell helper left behind', left.length === 0, J(left))
  }
  if (existsSync(join(cli, 'said.jsonl'))) {
    const auditText = readFileSync(join(cli, 'said.jsonl'), 'utf8')
    holds('said.jsonl never logs session name text', !/win-renamed-(?:141|beside)/.test(auditText) && !auditText.includes('must-not-type'))
  }
} catch (error) { bad += 1; console.log('BAD', error.stack) }
finally {
  program?.kill()
  for (const f of files()) try { process.kill(f.pid) } catch { /* gone */ }
  console.log(`bad ${bad}`)
  await wait(500)
  if (ptys.length === 0) process.exit()
  execFileSync('taskkill', ['/f', '/pid', String(process.pid)])
}
