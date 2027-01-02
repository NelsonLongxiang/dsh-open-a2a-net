/**
 * A made-up desk: one session of Claude Code or of Antigravity's CLI in a window, which the Mac's Terminal or tmux shows, or which is a console of Windows. The programs by
 * which such a window is found, looked at and typed into (`ps`, `lsof`, `osascript`, `tmux`; on Windows PowerShell) are scripts of ours, to be put first on PATH.
 * They read from `desk.json` how the window stands, write down what is typed, and let the session take it as the real ones do.
 */
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { chose, listed, type Picks } from './picker.ts'
import { mkdtempSync } from './temp-dirs.ts'

export interface Desk {
  by: 'Terminal' | 'tmux' | 'sshd' | 'console'
  harness: 'claude-code' | 'antigravity'
  tty: string
  pid: number
  screen: string
  /** What the window shows while somebody has scrolled up in it. */
  seen?: string
  /** Its program has the screen to itself: nothing of it stands in what the window keeps. */
  alone?: boolean
  /** The folder that process runs in, when it is another than /work. */
  cwd?: string
  /** What the window has in front: its session's process, or another. */
  front: number
  /** The terminal that has the process when it is looked at once more; the same one when nothing is said. */
  moved?: string
  /** Its process has no console on Windows. */
  none?: boolean
  /** The cursor of its console stands before what is in the box, as before a hint of the program's own, and not behind it. */
  ahead?: boolean
  /** So many lines below the first one of the box. */
  below?: number
  /** The process whose console there gives no answer, when it is one of others. */
  silent?: number
  /** The program that looks after its console writes a line of something else before its first answer. */
  noise?: boolean
  /** Whether macOS lets the program control the Terminal; `asked`: a question of macOS stands open on the screen, and the Terminal answers nobody until that has changed. On Windows: whether the console may be opened; `asked`: it gives no answer. */
  allowed: boolean | 'asked'
  /** What is pressed in the box; nothing is pressed when it is empty. */
  press: string
  /**
   * What becomes of what is typed: the session goes to work, writes it down while it works (with its words or without them), leaves it in its box (once or
   * for good; `box noted`: while something else is written down as waiting), lists it over its box until it takes it up later, or it is lost.
   */
  takes: 'works' | 'log' | 'noted' | 'box once' | 'box' | 'box noted' | 'later' | 'lost'
  /** What stands in its box and is taken with the next Enter, once something has been typed there. */
  stands?: string
  /** What Escape does to the turn at hand: ends it with the command that ran in it, or in the middle of its words, or before anything was answered (`turn`), when nothing of it stands in the log; `lost`: no key does anything to it. */
  stops: 'command' | 'words' | 'turn' | 'lost'
  /** What `/rename <name>` does in this fake window: writes the new name to disk (`ok`), or leaves disk unchanged (`lost`). */
  renames?: 'ok' | 'lost'
  /** Words that wait there: its program takes them up as the next turn once this one is stopped. */
  next?: string
  /** Its window does not name the key that hands over what waits. */
  unnamed?: boolean
  /** Its step at hand is done just when that key is pressed: what waits is read, and never stands there as on its way. */
  done?: boolean
  /** The program that types ends with an error, before it has typed or after it, and quotes what it was given; `next`: before the key that follows words which stand in the box. */
  breaks: false | 'before' | 'after' | 'next'
  /** What Antigravity's CLI asks there. */
  asks?: Asks | null
  /**
   * Claude Code's list of models, which `/model` opens; with `silent` it does not say what was chosen, and at work it has room for so many letters of that (`wide`). For so many ms after each
   * line of keys (`lags`) the window goes on showing what it showed before, or gives no answer at all (`blind`).
   */
  picks?: Picks & { silent?: boolean; wide?: number; lags?: readonly number[]; blind?: boolean }
  late?: { before: string | null; until: number }
  /** What its tmux does with control characters in what is pasted: one before 3.7 knows no `-S` and passes them on, a later one spells them out without it. */
  tmux?: 'before 3.7' | 'since 3.7'
}
/** Questions that stand open together, and how far somebody has come with them. */
export interface Asks {
  questions: ReadonlyArray<{ question: string; options: readonly string[]; is_multi_select?: boolean }>
  /** The one that is shown, the row pointed at and the ticked ones of each, what each has got, and the box for own words, when it is open. */
  at: number; on: number[]; ticks: number[][]; given: Array<string | null>; box: string | null
  /** The width of the window, and how many rows of a list it has room for. */
  columns: number; fits: number
  /** For so many ms the window goes on showing what it showed before a key. */
  lag: number; before?: string; until?: number
}
const RULE = '─'.repeat(100), BETWEEN = '─'.repeat(60)
/** The session in a console of Windows, and when its process began, as Claude Code writes that down there. */
export const CONSOLE = '019b67d2-1071-70a6-b254-0123456789ab', BEGAN = '134114000000000000'
/** What stands in Antigravity's log before the answers to its questions. */
const ANSWERED = 'Created At: 2026-01-01T00:00:00Z\nCompleted At: 2026-01-01T00:00:02Z\nDuration: 2s\n'
/** What Antigravity's CLI writes behind the last line of what waits. */
const SENDS = ' (alt+m to send immediately)'
/** And below it, once it is on its way. */
export const SENDING = '  ⎿  Sending to agent...'
/** The line under the box while a turn goes on. */
export const AT_WORK = { 'claude-code': '  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt', antigravity: 'esc to cancel                   Gemini Neon · high' }
export const SCREENS = {
  'claude-code': (box = '', { above = '◐ medium · /effort', foot = '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents' } = {}): string => `❯ earlier\n\n⏺ an answer\n\n${' '.repeat(20)}${above}\n${RULE}\n❯\u00a0${box}\n${RULE}\n${foot}\n\n\n`,
  antigravity: (box = '', { foot = '? for shortcuts                 Gemini Neon · high', beside = '', waits = [] as readonly string[] } = {}): string => `${BETWEEN}\n> earlier\n\n  an answer\n\n${waits.map((line, n) => `▸ ${line}${n === waits.length - 1 ? SENDS : ''}\n`).join('')}${RULE}\n> ${box}\n${RULE}\n${beside === '' ? '' : `${beside}\n${RULE}\n`}${foot}\n\n`,
}

/** How Antigravity's CLI (1.6.6) shows what it asks, and what the keys do there: as text, for the programs below carry it too. */
const DIALOG = `
function drawn({ questions, at, on, ticks, given, box, columns, fits }) {
  const { question, options, is_multi_select: many } = questions[at], all = questions.length, end = all > 1 && at === all - 1 ? 'Submit All' : many ? 'Submit' : 'Select'
  const folds = text => text.split('\\n').flatMap(line => line.match(new RegExp('.{1,' + columns + '}', 'gu')) ?? ['']), total = options.length + 1, from = Math.max(0, Math.min(on[at] - fits + 1, total - fits)), to = Math.min(total, from + fits)
  const rows = [...options, 'Write-in...'].map((text, n) => (n === on[at] ? '> ' : '  ') + (n + 1) + '. ' + (many && n < options.length ? (ticks[at].includes(n) ? '[x] ' : '[ ] ') : given[at] === text ? '✓ ' : '') + text).slice(from, to).flatMap(folds)
  const foot = box !== null ? '  enter ' + (end === 'Select' ? 'Submit' : end) + ' · esc Back' : '  ↑/↓ Navigate · ' + (at > 0 ? '← Back · ' : '') + (at < all - 1 ? '→ Next · ' : '') + (many ? 'space Toggle · ' : '') + 'enter ' + (on[at] === options.length ? 'Write-in' : end) + ' · esc Skip'
  return ['> earlier', '', ...questions.map(one => '? ' + one.question), '', 'Question', '─'.repeat(columns), '', ...folds('Question ' + (at + 1) + '/' + all + ': ' + question), '', ...(from > 0 ? ['  ↑ ' + from + ' more'] : []), ...rows, ...(to < total ? ['  ↓ ' + (total - to) + ' more'] : []),
    '', ...(box !== null ? ['  Your answer:', ...folds('  ' + box), ''] : []), foot.slice(0, columns), 'esc to cancel        Gemini Neon · high · ⚑ 1 needs you · alt+[ agents', '', ''].join('\\n')
}
/** @returns whether all of them have their answer now. */
function pressed(asks, keys) {
  for (const [key, paste] of keys.matchAll(/\\x1b\\[200~([^]*?)\\x1b\\[201~|\\x1b\\[[AB]|\\x1b\\[27u|[^]/gu)) {
    const { at, on, ticks } = asks, { options, is_multi_select: many } = asks.questions[at], row = on[at]
    if (key === '\\r' && (asks.box !== null || row < options.length)) {
      asks.given[at] = [...(many ? options.filter((_, n) => ticks[at].includes(n)) : asks.box === null ? [options[row]] : []), ...(asks.box ? [asks.box] : [])].join(', ')
      asks.box = null; if (++asks.at === asks.questions.length) return true
    } else if (key === '\\r') asks.box = ''
    else if (key === '\\x1b[27u') { if (asks.box === null) throw new Error('all of them were given up'); asks.box = null }
    else if (asks.box !== null) asks.box += paste ?? (key.startsWith('\\x1b') ? '' : key)
    else if (key === '\\x1b[A') on[at] = Math.max(0, row - 1)
    else if (key === '\\x1b[B') on[at] = Math.min(options.length, row + 1)
    else if (key === ' ' && many && row < options.length) ticks[at] = ticks[at].includes(row) ? ticks[at].filter(n => n !== row) : [...ticks[at], row]
  }
  return false
}`
const { drawn, pressed } = new Function(`${DIALOG}\nreturn { drawn, pressed }`)() as { drawn(asks: Asks): string; pressed(asks: Asks, keys: string): boolean }

const PROGRAMS: Record<string, string> = {
  ps: `
const [all, one] = [args.includes('-ax'), args.at(-1)]
if (args.join(' ').includes('lstart')) process.exit(0)
if (!all) { if (Number(one) === d.pid && d.front !== 0) console.log(' ' + d.pid + ' ' + d.front + ' ' + (d.moved || d.tty)); else process.exitCode = 1 }
else console.log([
  [1, 0, 1, -1, '??', '/sbin/launchd'],
  [900, 1, 900, -1, '??', d.by === 'Terminal' ? '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal' : d.by === 'tmux' ? join(bin, 'other-mux') : '/usr/sbin/sshd'],
  [901, 900, 901, d.front, d.tty, '-zsh'], [d.pid, 901, d.pid, d.front, d.tty, 'claude'], [902, 900, 902, 902, 'ttys902', '-zsh'],
].map(row => row.join(' ')).join('\\n'))`,
  lsof: `
if (args.includes('-w')) console.log(['p900', 'fcwd', 'tDIR', 'n/', 'ftxt', 'tREG', 'n' + join(bin, 'other-mux'), 'f5', 'tunix', 'n->0x1', 'f6', 'tunix', 'n' + join(bin, 'mux.sock')].join('\\n'))
else if (args.includes('cwd')) console.log('p' + d.pid + '\\nfcwd\\nn' + (d.cwd ?? '/work'))
else console.log('p' + d.pid + '\\n' + args.slice(args.indexOf('--') + 1).map(path => 'n' + path).join('\\n'))`,
  osascript: `
const at = args.indexOf('-e'), { execFileSync } = require('node:child_process'), tab = tty => ({
  tty: () => '/dev/' + tty, contents: () => tty === d.tty ? d.seen || shown() : '$ ', history: () => 'further up\\n' + (tty === d.tty && !d.alone ? d.screen : '$ '), numberOfRows: () => 24,
}), tabs = [tab('ttys902'), tab(d.tty)], me = {
  activate() {},
  doShellScript: line => execFileSync('sh', ['-c', line.replace('/bin/ps', join(bin, 'ps'))], { encoding: 'utf8' }).trimEnd().replace(/\\n/g, '\\r'),
  displayDialog(text, options) { put('boxes.jsonl', { text, buttons: options.buttons, defaultButton: options.defaultButton, seconds: options.givingUpAfter }); return { buttonReturned: d.press, gaveUp: d.press === '' } },
}, app = {
  windows: Object.defineProperty(() => [{ tabs() { throw new Error('a window without tabs') } }, ...tabs.map(one => ({ tabs: () => [one] }))], 'length', { value: 3 }),
  doScript(text, { in: to }) { if (d.breaks !== 'before') typed(text + '\\r', to.tty().slice(5)); if (d.breaks) { console.error('execution error: ' + args.join(' ') + '\\nsomething went wrong'); process.exit(1) } },
}
const stands = () => { try { return JSON.parse(readFileSync(join(folder, 'desk.json'), 'utf8')).allowed } catch { return 'asked' } }
const Application = Object.assign(() => { for (let n = 0; d.allowed === 'asked' && n < 1_200; n++) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); d.allowed = stands() } if (!d.allowed) { console.error('execution error: Error: Not authorized to send Apple events to Terminal. (-1743)'); process.exit(1) } return app }, { currentApplication: () => me })
// The one question that changes nothing comes as AppleScript, everything else as a program of ours.
if (args[0] === '-e') { put('questions.jsonl', args.filter(one => one !== '-e')); console.log(Application().windows.length) }
else console.log(String(new Function('Application', args[at + 1] + '\\nreturn run')(Application)(args.slice(at + 2))))`,
  'other-mux': `
if (args[0] !== '-S' || args[1] !== join(bin, 'mux.sock')) { console.error('no server there'); process.exit(1) }
const fs = require('node:fs'), what = args[2]
if (what === 'list-panes') console.log('/dev/ttys902 %1\\n/dev/' + d.tty + ' %2')
else if (what === 'capture-pane') process.stdout.write(args.at(-1) === '%2' ? shown() : '$ ')
else if (what === 'load-buffer' && d.breaks === 'before') { console.error('something went wrong'); process.exit(1) }
else if (what === 'load-buffer') fs.writeFileSync(join(bin, 'buffer'), fs.readFileSync(0))
else if (what === 'paste-buffer') {
  const text = fs.readFileSync(join(bin, 'buffer'), 'utf8'), plain = args.slice(3).includes('-S')
  if (plain && d.tmux === 'before 3.7') { console.error('command paste-buffer: unknown flag -S'); process.exit(1) }
  typed(d.tmux === 'since 3.7' && !plain ? text.replace(/[\\u0000-\\u0009\\u000b-\\u001f]/g, key => '^' + String.fromCharCode(key.charCodeAt(0) + 64)) : text, args.at(-1) === '%2' ? d.tty : 'ttys902')
}`,
}
/** Windows's own PowerShell: it tells the number of the machine's board, or looks after consoles for as long as it is asked, as `cli/windows-console.ps1` does. */
const POWERSHELL = `
if (args.some(one => one.endsWith('windows-session.ps1'))) {
  const data = JSON.parse(readFileSync(0, 'utf8') || '{}')
  put('boxes.jsonl', { text: data.text ?? '', letters: data.letters })
  console.log(d.press === '允许' ? 'allow' : d.press === '不允许' ? 'deny' : '')
} else if (!args.some(one => one.endsWith('windows-console.ps1'))) console.log('4C4C4544')
else {
  put('helpers.jsonl', { pid: process.pid }); if (d.noise) console.log('Welcome')
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { pid, start, text } = JSON.parse(line), tell = told => { console.log(JSON.stringify(told)) }
    Object.assign(d, JSON.parse(readFileSync(join(folder, 'desk.json'), 'utf8')))
    if (d.allowed === 'asked' || d.silent === pid) return
    if (pid !== d.pid || start !== ${JSON.stringify(BEGAN)}) tell({ no: 'closed' })
    else if (d.none || !d.allowed) tell({ no: d.none ? 'window' : 'access' })
    else if (text === undefined) {
      const rows = shown().split('\\n').map(row => row.trimEnd()), box = rows.findLastIndex(row => /^[❯>]/.test(row))
      tell({ got: rows.join('\\n').trimEnd(), at: [box + (d.below ?? 0), d.ahead ? 2 : Math.max(2, rows[box]?.length ?? 0)] })
    }
    else { const breaks = d.breaks === 'next' ? d.stands ? 'before' : false : d.breaks; if (breaks !== 'before') typed(text, d.tty); if (breaks) process.exit(1); tell({ got: 'typed' }) }
  })
}`
/** Put in its place at once, here as in the programs: whoever reads meanwhile reads the old or the new, never half of it. */
const write = (path: string, what: object): void => { writeFileSync(`${path}.${process.pid}`, JSON.stringify(what)); renameSync(`${path}.${process.pid}`, path) }
/** What every one of them begins with. */
const SHARED = (folder: string): string => `#!${process.execPath}
const { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } = require('node:fs'), { dirname, join } = require('node:path')
const folder = ${JSON.stringify(folder)}, bin = join(folder, 'bin'), args = process.argv.slice(2), d = JSON.parse(readFileSync(join(folder, 'desk.json'), 'utf8'))
const put = (file, row) => { appendFileSync(join(folder, file), JSON.stringify(row) + '\\n') }
const write = (path, what) => { writeFileSync(path + '.' + process.pid, JSON.stringify(what)); renameSync(path + '.' + process.pid, path) }
if (d.asks && Date.now() < d.asks.until) d.screen = d.asks.before
const shown = () => d.late && Date.now() < d.late.until ? d.late.before : d.screen
${DIALOG}
${String(listed)}
${String(chose)}
function typed(text, tty) {
  put('typed.jsonl', { text, tty })
  if (tty !== d.tty) return
  const { picks } = d, opens = picks?.at === undefined && text.endsWith('\\r') && (text.replace(/\\u001b\\[20[01]~|[\\u0013\\r]/g, '') || d.stands) === '/model'
  if (picks && (opens || picks.at !== undefined)) {
    if (opens && d.takes === 'box once' && !d.stands) { Object.assign(d, { stands: '/model', idle: d.screen, screen: d.screen.replace(/\\n❯[^\\n]*\\n(─+\\n[^─]*)$/, '\\n❯ /model\\n$1') }); write(join(folder, 'desk.json'), d); return }
    const own = JSON.parse(readFileSync(d.file, 'utf8')), before = picks.blind ? null : shown(), said = opens ? undefined : chose(picks, text), [lag = 0, ...lags] = picks.lags ?? []
    Object.assign(picks, { lags }); d.late = { before, until: Date.now() + lag }
    if (opens) { Object.assign(d, { idle: d.stands ? d.idle : d.screen, status: own.status, stands: '' }); Object.assign(picks, { at: picks.has, seeks: picks.search }) }
    d.screen = said === undefined ? listed(picks) : d.idle
    // At rest its log has it, at work only a line over its box.
    if (said !== undefined && !picks.silent) {
      const line = said.replace(/\\x60/g, '')
      if (d.status === 'busy') d.screen = d.idle.replace(/\\n[^\\n]*\\n(─+\\n❯)/, '\\n' + ' '.repeat(20) + (line.length > picks.wide ? line.slice(0, picks.wide - 1) + '…' : line) + '\\n$1')
      else appendFileSync(d.log, JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: '<local-command-stdout>' + said + '</local-command-stdout>' } }) + '\\n')
    }
    write(join(folder, 'desk.json'), d)
    write(d.file, { ...own, ...(said === undefined ? { status: 'waiting', waitingFor: 'dialog open' } : { status: d.status, waitingFor: undefined }), statusUpdatedAt: Date.now() }); return
  }
  if (d.asks) {
    const before = d.screen, { asks } = d
    if (pressed(asks, text)) { appendFileSync(d.log, JSON.stringify({ type: 'GENERIC', status: 'DONE', step_index: 90, created_at: new Date().toISOString(), content: ${JSON.stringify(ANSWERED)} + asks.given.map((one, n) => 'A' + (n + 1) + ': ' + one).join('\\n') }) + '\\n'); Object.assign(d, { asks: null, screen: d.idle }) }
    else Object.assign(d, { asks: { ...asks, before, until: Date.now() + asks.lag }, screen: drawn(asks) })
    write(join(folder, 'desk.json'), d); return
  }
  const enter = text.endsWith('\\r'), words = text.replace(/\\u001b\\[20[01]~|[\\u0013\\r]/g, ''), claude = d.harness === 'claude-code'
  const log = row => { appendFileSync(d.log, JSON.stringify({ timestamp: new Date().toISOString(), created_at: new Date().toISOString(), ...row }) + '\\n') }
  const shows = screen => { d.screen = screen; write(join(folder, 'desk.json'), d) }, stand = status => { if (claude) write(d.file, { ...JSON.parse(readFileSync(d.file, 'utf8')), status, statusUpdatedAt: Date.now() }) }
  const waited = d.next, taken = () => d.screen.replace(/(▸ .*|  ⎿  Sending.*)\\n/g, '')
  if (words === '\\u001b[27u') {
    if (d.stops === 'lost') return
    d.next = ''
    if (d.stops === 'turn') { /* nothing of it */ } else if (claude) log({ type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user' + (d.stops === 'command' ? ' for tool use]' : ']') }] } }); else if (d.stops === 'command') log({ type: 'GENERIC', step_index: 8, status: 'CANCELED', content: 'Step was canceled' })
    if (claude) log({ type: 'system', subtype: 'turn_duration' })
    if (waited) { log(claude ? { type: 'user', message: { content: waited }, promptSource: 'queued' } : { type: 'USER_INPUT', step_index: 9, content: waited }); stand('busy'); shows(taken()) }
    else { stand('idle'); shows(d.screen.replace('esc to cancel', '? for shortcuts').replace('esc to interrupt', '← for agents')) }
    return
  }
  if (words === '\\u001bm') {
    if (!waited || d.stops === 'lost') return
    if (d.done) { d.next = ''; log({ type: 'USER_INPUT', step_index: 9, content: waited }); shows(taken()) } else shows(d.screen.replace(${JSON.stringify(SENDS)}, '\\n' + ${JSON.stringify(SENDING)}))
    return
  }
  if (words.startsWith('/rename ')) {
    if (d.renames === 'lost') return
    const nextName = words.slice('/rename '.length).trim()
    if (claude) write(d.file, { ...JSON.parse(readFileSync(d.file, 'utf8')), name: nextName, nameSource: 'user', statusUpdatedAt: Date.now() })
    else { mkdirSync(dirname(d.pbtxt), { recursive: true }); writeFileSync(d.pbtxt, 'title: ' + JSON.stringify(nextName) + '\\n') }
    return
  }
  // Claude Code writes them down without some signs that do not show, and a letter and its mark as one.
  const said = words || d.stands, heard = claude ? said.replace(/[\\u200b\\ufe0f]/g, '').normalize('NFC') : said
  const works = () => { if (claude) write(d.file, { ...JSON.parse(readFileSync(d.file, 'utf8')), status: 'busy', statusUpdatedAt: Date.now() }); log(claude ? { type: 'user', message: { content: heard }, origin: { kind: 'human' }, promptSource: 'typed' } : { type: 'USER_INPUT', step_index: 0, content: heard }) }
  const waits = () => { log({ type: 'queue-operation', operation: 'enqueue', content: heard }) }, once = d.takes === 'box once' && words === '' && enter
  if (d.takes === 'works' || (once && !claude)) works()
  if (once && claude) (JSON.parse(readFileSync(d.file, 'utf8')).status === 'busy' ? waits : works)()
  if (d.takes === 'log') waits()
  if (d.takes.endsWith('noted')) log({ type: 'queue-operation', operation: 'enqueue' })
  if (d.takes === 'later') {
    d.next = [d.next, words].filter(Boolean).join('\\n'); const [first, ...more] = words.split('\\n'), line = '▸ ' + first.slice(0, 20) + (more.length > 0 || first.length > 20 ? '...' : '') + (d.unnamed ? '' : ${JSON.stringify(SENDS)})
    d.screen = d.screen.replace(${JSON.stringify(SENDS)}, '').replace(/\\n(─+\\n> ?\\n─)/, '\\n' + line + '\\n$1'); write(join(folder, 'desk.json'), d)
  }
  if (d.takes.startsWith('box') && words !== '') { d.stands = words; d.screen = d.screen.replace(/\\n([❯>])\\s*\\n(─+\\n[^─]*)$/, '\\n$1 ' + words + '\\n$2'); write(join(folder, 'desk.json'), d) }
}
`

/** Set up a desk with a session at rest. `set` changes how it stands; `typed` is what went into which window, `boxes` what came up on the screen, `record` the session's log. */
export function deskWith(first: Partial<Desk> = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'a2a-desk-')), home = join(folder, 'home'), bin = join(folder, 'bin'), harness = first.harness ?? 'claude-code'
  const windows = join(folder, 'windows'), system = join(windows, 'System32', 'WindowsPowerShell', 'v1.0'), own = first.by === 'console' ? CONSOLE : 'one'
  const file = join(home, '.claude', 'sessions', first.by === 'console' ? `${String(process.pid)}.json` : '1.json'), agy = (...parts: string[]): string => join(home, '.gemini', 'antigravity-cli', ...parts)
  const log = harness === 'claude-code' ? join(home, '.claude', 'projects', '-work', `${own}.jsonl`) : agy('brain', 'one', '.system_generated', 'logs', 'transcript_full.jsonl')
  for (const path of [bin, dirname(file), dirname(log), agy('presence')]) mkdirSync(path, { recursive: true })
  writeFileSync(join(bin, 'package.json'), '{"type":"commonjs"}')
  const program = (at: string, name: string, body: string): void => { writeFileSync(join(at, name), SHARED(folder) + body); chmodSync(join(at, name), 0o755) }
  for (const [name, body] of Object.entries(PROGRAMS)) program(bin, name, body)
  if (first.by === 'console') {
    mkdirSync(system, { recursive: true }); program(folder, 'powershell.cjs', POWERSHELL)
    // It is started by what may itself run as if on Windows, and does not do so.
    for (const at of [bin, system]) { writeFileSync(join(at, 'powershell.exe'), `#!/bin/sh\nNODE_OPTIONS= exec '${process.execPath}' '${join(folder, 'powershell.cjs')}' "$@"\n`); chmodSync(join(at, 'powershell.exe'), 0o755) }
  }
  const rows = (name: string): Array<Record<string, any>> => existsSync(join(folder, name)) ? readFileSync(join(folder, name), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, any>) : []
  const session = (more: object = {}): void => {
    if (harness === 'claude-code') write(file, { pid: process.pid, sessionId: own, name: 'one', cwd: '/work', status: 'idle', statusUpdatedAt: 1, ...(first.by === 'console' ? { kind: 'interactive', entrypoint: 'cli', procStart: BEGAN } : {}), ...more })
    else writeFileSync(agy('presence', 'one.lock'), '')
  }
  let steps = 10
  let desk: Desk & { log: string; file: string; pbtxt: string; idle?: string } = { by: 'Terminal', harness, tty: 'ttys901', pid: process.pid, front: process.pid, screen: SCREENS[harness](), allowed: true, press: '', takes: 'works', stops: 'command', breaks: false, ...first, log, file, pbtxt: agy('annotations', `${own}.pbtxt`) }
  const set = (more: Partial<Desk>): void => { desk = { ...desk, ...more }; write(join(folder, 'desk.json'), desk) }
  writeFileSync(log, ''); session(); set({})
  return {
    home, bin, windows, id: `${harness}:${own}`, record: log, set, session, log: (row: object) => { appendFileSync(log, `${JSON.stringify(row)}\n`) },
    typed: () => rows('typed.jsonl').map(row => { if (row.tty !== 'ttys901') throw new Error(`typed into another window: ${String(row.tty)}`); return row.text as string }), boxes: () => rows('boxes.jsonl'),
    /** What the Terminal was asked that changes nothing, once for each time. */
    questions: () => rows('questions.jsonl'),
    /** The programs that looked after its console, one row for each that was started. */
    helpers: () => rows('helpers.jsonl').map(row => row.pid as number),
    /** Antigravity's CLI asks this now; `beside`, what else it calls in the same step. @returns the key of what stands in its log. */
    asks: (questions: Asks['questions'], { beside = [], ...more }: Partial<Asks> & { beside?: readonly string[] } = {}): string => {
      const asks: Asks = { questions, at: 0, on: questions.map(() => 0), ticks: questions.map(() => []), given: questions.map(() => null), box: null, columns: 100, fits: 99, lag: 0, ...more }, step = steps++, at = new Date(Math.trunc(Date.now() / 1000) * 1000)
      appendFileSync(log, `${JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', step_index: step, created_at: at.toISOString().replace('.000', ''), tool_calls: [...beside.map(name => ({ name, args: {} })), { name: 'ask_question', args: { questions } }] })}\n`)
      set({ asks, screen: drawn(asks), idle: SCREENS.antigravity() } as Partial<Desk>)
      return `${String(step)}-${String(at.getTime())}`
    },
    /** Somebody presses these keys at the window. */
    hand: (keys: string): void => {
      const now = JSON.parse(readFileSync(join(folder, 'desk.json'), 'utf8')) as Desk, asks = now.asks!
      if (pressed(asks, keys)) { appendFileSync(log, `${JSON.stringify({ type: 'GENERIC', status: 'DONE', step_index: 90, content: ANSWERED + asks.given.map((one, n) => `A${String(n + 1)}: ${one!}`).join('\n') })}\n`); set({ asks: null, screen: SCREENS.antigravity() }) } else set({ asks, screen: drawn(asks) })
    },
    /** How it stands now. */
    now: () => JSON.parse(readFileSync(join(folder, 'desk.json'), 'utf8')) as Desk,
    path: `${bin}:${process.env.PATH ?? ''}`,
  }
}
