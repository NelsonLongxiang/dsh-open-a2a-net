/**
 * The owner's words for a session in a window of this machine (`a2a-net user report --interval … --say`): they are typed there, as the
 * owner would at its keyboard, so to the session they are its user's own. What guards them stands here, at the machine:
 *
 * - Each browser they come from is let in once, by a press in a box on this machine's screen.
 * - Of others only an agent's words go in, and only to a session the owner has opened to it from such a browser (`lets.mjs`). A line before them says whose they are, and nothing
 *   but words and taking them back is open to it.
 * - Right before the typing it is looked at again that the session's own process is in front of its window, and that its input box is
 *   there. Anywhere else words could run as commands.
 * - They go in as text, with one Enter at the end. What begins as a command does is not typed, and what stands half typed in the window
 *   is neither lost nor sent along.
 * - What Antigravity's CLI asks is answered with the few keys that choose there, and only while its window shows just that question. So are a model and a thinking level
 *   chosen in Claude Code's own list of them (`model.mjs`).
 * - Each saying is noted in `said.jsonl`, before the first key and once it is known what came of it: when, who spoke, from which browser, into which
 *   window, how many characters.
 * - A turn is ended with Escape, once, and only where the session's own records and its window both show that it is in one. At rest the key would do
 *   something else there.
 *
 * The windows of the Mac's Terminal, of tmux and of Windows are known. Every look at one is a program run beside this one, with a limit of time.
 */
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { platform } from 'node:os'
import { appendFileSync, closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { asLogged, LATE_MS, placesOf, plain, SaidWords } from '../lib/said-words.js'
import { chatReader } from '../lib/session-chat-log.js'
import { detectImageType } from '../lib/session-images.js'
import { AGENT_ENDS, formatWindowWithPictures, FROM_PAGE, savePicture, splitImageExtensions } from '../lib/session-pictures.js'
import { agentLead, readSpeaker } from '../lib/superagent/host/owner-delegate-scope.js'
import { waitsOf } from '../lib/session-events-page.js'
import { heldWindowQueue, LATE_LOOKS_MS, turnMayBeOver } from './held-queue.mjs'
import { pickerOf, pickIn } from './model.mjs'
import { antigravityTitle, claudeCodeState, claudeCodeTitle, HARNESSES, turnIsOver } from './report.mjs'
import { consoleOf } from './windows-console.mjs'

const pause = ms => new Promise(go => { setTimeout(go, ms) })
/** What can be read of a line: no signs, no gaps, and nothing that does not show. */
const readable = line => line.normalize('NFKC').replace(/[^\p{L}\p{N}]|\p{DI}/gu, '')
/** Looks again and again whether something is so, for so long, and at least so many times: one look may take longer than all of them should. */
export async function until(is, ms, every = 100, least = 1) {
  for (let end = Date.now() + ms, n = 1; ; n++, await pause(every)) { if (await is()) return true; if (n >= least && Date.now() >= end) return false }
}
/** A session that has words from us stands so long in the box on this screen, and so long is a browser refused after a press on 不允许. */
const BOX_S = 300, REFUSED_MS = 10 * 60_000
/** Sayings that are remembered: the same request again is told what came of the first. */
const REMEMBERED = 500
/** So long may choosing a model take, from its first key on: the home waits half a minute for it. */
const PICK_MS = 18_000
/** So long is waited for what an agent said to a session that is closed to it, and is on its way there: the home waits half a minute for all of it. */
const SHUT_MS = 20_000

// ── What goes in ──

export { plain }
const pasted = text => `\u001b[200~${text}\u001b[201~`
/**
 * Claude Code takes a long paste for something from elsewhere, not for its user's words. Line by line, in pieces, they stand there like typed ones. Both programs lift a paste
 * that is the path of a picture out of the words and attach the picture: no piece holds such a name whole.
 */
export const inPieces = text => text.split('\n').map(line =>
  line === '' ? '' : splitImageExtensions(line).flatMap(part => {
    const chars = [...part]
    return Array.from({ length: Math.ceil(chars.length / 200) }, (_, n) => pasted(chars.slice(n * 200, n * 200 + 200).join('')))
  }).join('')
).join('\n')
export const agyPasted = text => splitImageExtensions(text).map(pasted).join('')
/** Ctrl+S in Claude Code puts aside what is half typed, and it comes back by itself. Somebody may have given the key another meaning. */
const ASIDE = home => { try { return /"ctrl\+s"/i.test(readFileSync(join(home, '.claude', 'keybindings.json'), 'utf8')) ? '' : '\u0013' } catch { return '\u0013' } }
/** What a row of a log says in words. */
const wordsIn = row => { const { content } = row.message ?? row; return typeof content === 'string' ? content : (Array.isArray(content) ? content : []).map(part => part?.text ?? '').join('') }
/**
 * Of each program: how words go in, and what puts aside what is half typed; `stopped`, whether a row of its log says that its user ended the turn: `command` when what
 * it ran ended with it; `begins`, whether one has its user's next words; and `unnamed`, an agent's words so that they name no file: one that is named with `@` goes before the
 * model without a question, wherever it lies. Claude Code takes an `@` for that at the beginning, behind a gap, also one that does not show, and behind some signs of Chinese, and
 * never behind a sign of ASCII. When Antigravity's CLI does is not known.
 */
const PROGRAMS = {
  'claude-code': {
    typed: inPieces, aside: ASIDE, begins: row => row.type === 'user', unnamed: text => text.replace(/(?<![!-~])@/g, '\\@'),
    stopped: row => { const [all, tool] = row.type === 'user' ? /^\[Request interrupted by user( for tool use)?\]/.exec(wordsIn(row)) ?? [] : []; return tool === undefined ? all && 'turn' : 'command' },
  },
  antigravity: { typed: agyPasted, aside: () => '', begins: row => row.type === 'USER_INPUT', unnamed: text => text.replaceAll('@', '＠'), stopped: row => row.status === 'CANCELED' ? 'command' : undefined },
}
/**
 * Escape as a terminal of today writes it. The Mac's Terminal can only be given a line with Enter at its end, and Escape as one byte would make another key of the
 * two. The Enter does nothing in an empty box.
 */
const ESCAPE = '\u001b[27u'
/** Alt+M in Antigravity's CLI puts what waits into the turn at hand: read before its next step. Its window names the key behind the last line of that, and says below it when it is on its way. */
const SENDS = '\u001bm', SENDS_NAMED = /\(alt\+m to send immediately\)$/, ON_ITS_WAY = /^  ⎿  Sending to agent/

// ── What a window shows ──
// The next three, and `pressIn` below, run within `osascript` too, by their text, as `pickIn` of `model.mjs` does: nothing from outside of them is there.

/**
 * The input box at the end of what a window shows: what stands in it, whether Claude Code has put something aside, and what Antigravity's CLI lists over it as
 * waiting. Undefined when none is there, or when what is typed would go elsewhere; the lines under the box tell that. `ahead`: a console of Windows shows its text
 * without colours, and the cursor still stands before it. So it does before what Claude Code itself suggests, and where somebody has gone back to the beginning of theirs.
 */
export function boxOf(harness, screen) {
  const strip = s => s.replace(/\x1b\[[0-9;:?]*[ -/]*[@-~]/g, '')
  /** Walk every CSI sequence in `s`, tracking SGR dim (`2`) and reverse (`7`) without confusing extended color params (`38;2;r;g;b`, `38;5;2`, `48;…`, `58;…`, colon subparams) with SGR `2`. Self-contained for `osascript`. */
  const dropDim = s => {
    let dim = false, rev = false
    const tokens = []
    const re = /\x1b\[([0-9;:?]*)([ -/]*[@-~])/g
    let last = 0, m
    while ((m = re.exec(s)) !== null) {
      for (const ch of s.slice(last, m.index)) tokens.push({ ch, dim, rev })
      last = re.lastIndex
      if (m[2] !== 'm') continue
      const params = m[1] === '' ? ['0'] : m[1].split(';')
      for (let i = 0; i < params.length; i++) {
        const raw = params[i]
        if (raw === '' || raw === '0') { dim = false; rev = false; continue }
        const n = Number(raw.split(':')[0])
        if (n === 38 || n === 48 || n === 58) {
          if (!raw.includes(':')) {
            const kind = Number(params[i + 1])
            if (kind === 5) i += 2
            else if (kind === 2) i += 4
          }
          continue
        }
        if (n === 2) dim = true
        else if (n === 22) dim = false
        else if (n === 7) rev = true
        else if (n === 27) rev = false
      }
    }
    for (const ch of s.slice(last)) tokens.push({ ch, dim, rev })
    // Cursor sitting on the first letter of a grey suggestion: one reverse-video cell followed only by dim text.
    let start = 0
    while (start < tokens.length && /\s/.test(tokens[start].ch)) start++
    if (start < tokens.length && tokens[start].rev && !tokens[start].dim) {
      let hasDim = false, hasBright = false
      for (let i = start + 1; i < tokens.length; i++) {
        if (/\s/.test(tokens[i].ch)) continue
        if (tokens[i].dim) hasDim = true
        else hasBright = true
      }
      if (hasDim && !hasBright) return ''
    }
    let out = ''
    for (const t of tokens) if (!t.dim) out += t.ch
    return out
  }
  const rawLines = screen.replace(/\s+$/, '').split('\n').map(line => line.replace(/\s+$/, ''))
  const lines = rawLines.map(strip), rules = lines.flatMap((line, at) => /^──.*─$/.test(line) ? [at] : [])
  const under = lines.slice(rules[rules.length - 1] + 1).filter(line => line !== ''), agy = harness === 'antigravity'
  // What runs beside the talk Antigravity's CLI lists between its box and one more rule.
  if (agy && rules.length > 2 && lines.slice(rules[rules.length - 2] + 1, rules[rules.length - 1]).every(line => /^ +\S/.test(line))) rules.pop()
  const [above, below] = rules.slice(-2)
  // In a classic window of Windows Claude Code's own sign is the plain one, too.
  if (below === undefined || !(agy ? '>' : '❯>').includes(lines[above + 1][0])) return undefined
  if (agy) {
    // One line is all that stands at its end, unless a question, a list or a page has the keys. A line of what runs may have them, too.
    if (under.length !== 1 || /^> ●/.test(lines[above + 1])) return undefined
    // Claude Code: Enter does something else in its list of sessions; a line of its helpers is pointed at; or the window shows one of them, not the session itself.
  } else if (under.length > 10 || under.some(line => /\benter to\b|^[❯>] |^ *(◯|\( \)) main\b/i.test(line))) return undefined
  const rawBox = rawLines.slice(above + 1, below).map((line, n) => n === 0 ? line.replace(/^((?:\x1b\[[0-9;:?]*[ -/]*[@-~])*)[❯>]/, '$1') : line).join('\n')
  const text = dropDim(rawBox).trim()
  let first = above; while (agy && /^(▸ |  ⎿  Sending to agent)/.test(lines[first - 1])) first--
  // Grey hints are none of its owner's words. A narrow window cuts them short.
  return { text: /^(Try ".*"|Press up to edit queued messages|(Auto|Plan|Accept-edits) mode: .*(\(shift\+tab to cycle\)|\.\.\.))$/.test(text) ? '' : text, aside: /draft stashed/.test(lines[above - 1]), waits: lines.slice(first, above), ...(/^\s\x1b\[\?25h\S/.test(rawBox) ? { ahead: true } : {}) }
}
/** Types into a window that shows an input box of its session's own process. Otherwise it says why not. */
export function typeIn(boxOf, window, harness, words, aside) {
  const box = boxOf(harness, window.screen())
  if (box === undefined) return 'view'
  // Only one thing can be put aside at a time, and a command does not come back by itself. Before one that is only suggested the cursor stands: the key does nothing to that.
  if (box.text !== '' && (aside === '' || box.aside || (box.text[0] === '/' && !box.ahead))) return 'draft'
  if (!window.isIts()) return 'closed'
  window.type((box.text === '' ? '' : aside) + words)
  return 'typed'
}
/** One more Enter, where what was typed still stands in the box: anything else that is shown there would take it for an answer. @returns whether it was pressed. */
export function enterIn(boxOf, window, harness, end) {
  const box = boxOf(harness, window.screen()), stands = box !== undefined && box.text.normalize('NFC').replace(/[\s\p{Default_Ignorable_Code_Point}]+/gu, '').includes(end)
  if (stands) window.type('')
  return stands
}

/**
 * Answers one question of Antigravity's CLI in its window, by one line of keys with Enter at its end. The window has to show this question and no other, in the words of its log and
 * with nothing given there yet; else nothing is pressed. The last row of the list opens a box for own words: that is a line, and what goes into the box is the next.
 * @param asked - `questions`, all that are asked together; `at`, which of them this is; `box`, whether the box for own words is to stand open; `first`, whether nothing was pressed yet;
 *   `places`, the options that are chosen; `own`, whether own words follow, or none at all; `keys`, what goes into the box.
 * @returns `typed`; `wait`, when the window does not show it yet; or why nothing is pressed: `view` it shows something else, `draft` somebody has begun to answer there, `closed`.
 */
export function pressIn(window, { questions, at, box, first, places = [], own = false, keys = '' }) {
  // How a window breaks its lines says nothing, nor do marks without a width of their own.
  const bare = text => text.replace(/[\s\u200b-\u200d\ufe0f]+/g, ''), not = first ? 'view' : 'wait'
  const lines = window.screen().replace(/\x1b\[[0-9;:?]*[ -/]*[@-~]/g, '').split('\n').filter(line => line.trim() !== ''), head = lines.map(line => /^Question \d+\/\d+:/.test(line)).lastIndexOf(true)
  // The keys it takes stand in its last line, which a narrow window cuts short; one more line is all that stands below.
  const last = (lines[lines.length - 2] ?? '').trim(), opened = /^enter Submit/.test(last)
  let rest = head < 0 || !(opened || /^\u2191\/\u2193 Navigate \u00b7/.test(last)) ? '' : bare(lines.slice(head, -2).join(''))
  const take = text => { const is = rest.startsWith(text); if (is) rest = rest.slice(text.length); return is }
  const some = pattern => { const [all, count] = pattern.exec(rest) ?? ['', 0]; rest = rest.slice(all.length); return Number(count) }
  const shown = some(/^Question(\d+)\//) - 1, asked = questions[shown]
  if (asked === undefined || !take(`${String(questions.length)}:${bare(asked.question)}`)) return not
  const { options, many } = asked, above = some(/^\u2191(\d+)more/), on = [], ticks = []
  let row = above, begun = shown > 0 || opened
  for (; row <= options.length; row++) {
    const its = `${String(row + 1)}.`, points = take(`>${its}`)
    if (!points && !take(its)) break
    if (many && row < options.length) { const ticked = take('[x]'); if (!ticked && !take('[]')) return not; ticks[row] = ticked }
    const text = row < options.length ? bare(options[row]) : 'Write-in...'
    // With the mark somebody has chosen this one and gone back.
    if (!take(text)) { if (!take(`\u2713${text}`)) return not; begun = true }
    if (points) on.push(row)
  }
  if (some(/^\u2193(\d+)more/) !== options.length + 1 - row) return not
  if (opened ? !take('Youranswer:') : rest !== '' || on.length !== 1) return not
  if (first && begun) return 'draft'
  if (shown !== at || opened !== box) return 'wait'
  // Somebody has written into the box that was opened for the answer.
  if (rest !== '') return 'draft'
  let line = keys, [from] = on
  if (!opened) {
    const go = to => { line += (to > from ? '\x1b[B' : '\x1b[A').repeat(Math.abs(to - from)); from = to }
    // What is ticked in a row out of sight nobody can tell.
    if (many && (above > 0 || row <= options.length)) return 'view'
    ticks.forEach((ticked, place) => { if (ticked !== places.includes(place)) { go(place); line += ' ' } })
    if (own) go(options.length); else if (!many) go(places[0]); else if (from === options.length) go(from - 1)
  }
  if (!window.isIts()) return 'closed'
  window.type(line)
  return 'typed'
}

/**
 * What a window shows of the turn its session is in: `works`; `helpers`, when only what it began beside the talk still runs and there is no turn to end; `rest`;
 * undefined where nothing of it is seen. The line under the box says it, and where a narrow window has cut that short the last line above it that turns.
 */
export function turnOf(harness, screen) {
  const lines = screen.replace(/\x1b\[[0-9;:?]*[ -/]*[@-~]/g, '').replace(/\s+$/, '').split('\n'), rules = lines.flatMap((line, at) => /^──.*─\s*$/.test(line) ? [at] : []), foot = lines.slice(rules.at(-1) + 1).join('\n')
  if (harness === 'antigravity') return /^\s*(esc to cancel|Press up to edit queued messages)\b/m.test(foot) ? 'works' : /^\s*\? for shortcuts\b/m.test(foot) ? 'rest' : undefined
  if (/\besc to interrupt\b/.test(foot)) return 'works'
  const turns = lines.slice(0, rules.at(-2)).findLast(line => /^[·✢✳✶✻✽∗*] \S/.test(line)) ?? ''
  return /^. Waiting for \d+ .*\bto finish\b/.test(turns) ? 'helpers' : /^. \S+ for \d/.test(turns) ? 'rest' : turns.includes('…') ? 'works' : undefined
}

// ── Windows ──

const ENV = { ...process.env, LC_ALL: 'en_US.UTF-8' }
/** A program that is waited for only so long. */
const ran = (file, args, ms, signal) => new Promise((done, failed) => {
  // What it was given stands in the error's own words, and those are the owner's.
  execFile(file, args, { encoding: 'utf8', timeout: ms, maxBuffer: 64 * 1024 * 1024, env: ENV, signal }, (error, out, says) => { if (error) failed(new Error(error.killed ? 'no answer in time' : says.trim().split('\n').pop().slice(0, 200))); else done(out) }).stdin.end()
})
const PS = ['-o', 'pid=,ppid=,pgid=,tpgid=,tty=,comm=']
const processIn = line => { const [, pid, parent, group, front, tty, name] = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(.*)$/.exec(line) ?? []; return pid === undefined ? undefined : { pid: Number(pid), parent: Number(parent), group, front, tty, name: basename(name) } }
/** The processes of this machine by their number. */
export const processes = () => new Map(execFileSync('ps', ['-ax', ...PS], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env: ENV }).split('\n').flatMap(line => { const one = processIn(line); return one === undefined ? [] : [[one.pid, one]] }))
/** What shows the terminal a process runs in: the program and its process. tmux also comes under other names that end so. */
export function shownBy(pid, all) {
  for (let at = all.get(pid), n = 0; at !== undefined && n < 64; at = all.get(at.parent), n++) if (at.name === 'Terminal' || /^tmux|mux$/.test(at.name)) return at
  return undefined
}

/** The Mac's Terminal, by its own scripting. */
const TERMINAL = `
function run([what, tty, pid, asked, words, aside]) {
  const app = Application('Terminal'), me = Application.currentApplication(); me.includeStandardAdditions = true
  for (const w of app.windows()) {
    let tabs; try { tabs = w.tabs() } catch (error) { continue }
    for (const tab of tabs) if (tab.tty() === '/dev/' + tty) {
      // What is seen may be further up: the end of the whole is what the window shows now, unless a program has the screen to itself.
      const screen = () => { const seen = tab.contents().trimEnd(), all = tab.history().trimEnd(); return all.includes(seen) ? all.split('\\n').slice(-tab.numberOfRows()).join('\\n') : seen }
      if (what === 'screen') return screen()
      const isIts = () => (${String(inFront)})(me.doShellScript('/bin/ps -o pgid=,tpgid=,tty= -p ' + pid + ' || :'), tty)
      const window = { screen, isIts, type: text => app.doScript(text, { in: tab }) }
      return what === 'press' ? (${String(pressIn)})(window, JSON.parse(asked)) : what === 'pick' ? (${String(pickIn)})(${String(pickerOf)}, window, JSON.parse(asked)) : what === 'enter' ? (${String(enterIn)})(${String(boxOf)}, window, asked, words) : (${String(typeIn)})(${String(boxOf)}, window, asked, words, aside)
    }
  }
  return 'closed'
}`
/** Whether \`ps\` says of a process that its terminal is this one and that it is in front there. */
function inFront(line, tty) { const [group, front, its] = line.trim().split(/\s+/); return its === tty && group === front }
const terminal = (...args) => ran('osascript', ['-l', 'JavaScript', '-e', TERMINAL, ...args.map(String)], 6_000)
/** How long one question to the Terminal stays open, after how long it counts as not answered, and how soon the next one may follow. */
const ASK_S = 3_600, ANSWERS_MS = 6_000, AGAIN_MS = 50_000
/**
 * Whether the Terminal does what this program asks of it. macOS asks on the screen whether one program may control another, and until somebody
 * presses a button there the Terminal answers nobody, whichever program that question is about. So one harmless question stays open until it is
 * answered: each that is given up goes on taking up a thread of the Terminal's.
 */
export function terminalAsker(log, signal) {
  /** The question that stands open, when the last one was put, and why nothing can be typed there: nothing while the Terminal answers. */
  let open, askedAt = 0, not
  const found = why => { if (why !== not && signal?.aborted !== true) log(why ?? 'the Terminal answers again'); not = why; return why === undefined }
  const silent = () => found('the Terminal gives no answer: macOS probably has a question open on this screen, about this program or another one, until somebody presses a button there')
  /** @returns whether it answers now. */
  const ask = async () => {
    if (open === undefined) {
      askedAt = Date.now()
      open = ran('osascript', ['-e', `with timeout of ${String(ASK_S)} seconds`, '-e', 'if application "Terminal" is running then tell application "Terminal" to count windows', '-e', 'end timeout'], (ASK_S + 60) * 1_000, signal)
        .then(() => found(), error => /-1743/.test(error.message) ? found('macOS has not let this program control the Terminal: allow it in System Settings, Privacy & Security, Automation') : silent())
        .finally(() => { open = undefined })
    } else if (not !== undefined) return false
    const mine = open
    return await Promise.race([mine, pause(ANSWERS_MS).then(() => open === mine ? silent() : not === undefined)])
  }
  return {
    ask,
    /** Whether it did when it was asked last. After a while it is asked again, and nobody waits for that. */
    answers: () => { if (open === undefined && Date.now() - askedAt >= AGAIN_MS) void ask(); return not === undefined },
  }
}

function terminalWindow({ tty, pid }) {
  return {
    name: `Terminal ${tty}`, screen: () => terminal('screen', tty, pid), enter: (harness, end) => terminal('enter', tty, pid, harness, end).then(out => out.trim() === 'true'),
    type: (harness, words, aside) => terminal('type', tty, pid, harness, words, aside).then(out => out.trim()), press: asked => terminal('press', tty, pid, JSON.stringify(asked)).then(out => out.trim()),
    // A line and its Enter reach the program there in one piece.
    lined: true, pick: asked => terminal('pick', tty, pid, JSON.stringify(asked)).then(out => out.trim()),
  }
}
/** A pane of tmux. Which program and which socket it is stands in what the server has open. */
function tmuxWindow({ tty, pid }, server) {
  const open = execFileSync('lsof', ['-w', '-p', String(server.pid), '-F', 'ftn'], { encoding: 'utf8', timeout: 5_000 }).split('\nf')
  const nameOf = (what, is) => open.map(entry => entry.split('\n')).find(entry => is(entry) && entry.some(line => line.startsWith('n/')))?.find(line => line.startsWith('n/')).slice(1)
  const tmux = nameOf('txt', entry => entry[0] === 'txt'), socket = nameOf('unix', entry => entry.includes('tunix'))
  if (tmux === undefined || socket === undefined) return undefined
  const mux = (args, input, more) => execFileSync(tmux, ['-S', socket, ...args], { encoding: 'utf8', timeout: 5_000, input, env: ENV, ...more })
  const pane = mux(['list-panes', '-a', '-F', '#{pane_tty} #{pane_id}']).split('\n').map(line => line.split(' ')).find(([at]) => at === `/dev/${tty}`)?.[1]
  if (pane === undefined) return undefined
  const paste = (as, more) => mux(['paste-buffer', ...as, '-r', '-d', '-b', 'a2a-net', '-t', pane], undefined, more)
  const write = text => {
    mux(['load-buffer', '-b', 'a2a-net', '-'], text)
    // From 3.7 on it writes control characters out as text unless it is told not to (`-S`). Before that it knows no such switch: it says so, and nothing has been typed.
    try { paste(['-S'], { stdio: 'pipe' }) } catch (error) { if (error.status !== 1) throw error; paste([]) }
  }
  const screen = () => mux(['capture-pane', '-p', '-e', '-t', pane]), isIts = () => inFront(spawnSync('ps', ['-o', 'pgid=,tpgid=,tty=', '-p', String(pid)], { encoding: 'utf8', env: ENV }).stdout, tty)
  const window = { screen, isIts, type: text => { write(`${text}\r`) } }
  return {
    name: `tmux ${tty}`, screen: async () => screen(), enter: async (harness, end) => enterIn(boxOf, window, harness, end),
    type: async (harness, words, aside) => typeIn(boxOf, window, harness, words, aside), press: async asked => pressIn(window, asked),
    pick: async asked => pickIn(pickerOf, { screen, isIts, type: write }, asked),
  }
}

/** The console that a session's own process runs in on Windows, opened already (`at`). Which process that is, is looked at with each thing that is done there; `not` says right before the keys why nothing may be typed for that session any more. */
function consoleWindow({ pid }, at, not) {
  const type = async keys => not() ?? await at.type(keys)
  /** Types what `act` has for the window as it shows now, with `end` behind it; or says why nothing goes in. */
  const into = async (act, end = '') => {
    const { got: seen, no } = await at.look()
    if (no !== undefined) return no
    let keys
    const told = act({ screen: () => seen, isIts: () => true, type: text => { keys = text + end } })
    return told === 'typed' ? await type(keys) : told
  }
  return {
    name: `console ${String(pid)}`, screen: async () => (await at.look()).got ?? '',
    enter: async (harness, end) => { const { got = '' } = await at.look(); return enterIn(boxOf, { screen: () => got, type: () => {} }, harness, end) && await type('\r') === 'typed' },
    type: (harness, words, aside) => into(window => typeIn(boxOf, window, harness, words, aside), '\r'), pick: asked => into(window => pickIn(pickerOf, window, asked)),
  }
}

// ── Whether the session took them ──

const bare = text => asLogged(String(text)).replace(/\s+/g, '')
/** What stands for the words of one saying in the notes, and for which pictures came with them. */
const numberOf = (session, text) => createHash('sha256').update(`${session}\n${text}`).digest('hex')
/** Who speaks when the home is of a release that does not say it: nobody else's words come here. */
const OWNER = { kind: 'owner', id: 'owner', name: 'owner' }
const lengthOf = path => path === undefined ? 0 : statSync(path).size
/** A session that has been still for so long has taken up all that waited. */
const atRest = row => row !== undefined && row.state !== 'working' && row.why !== 'dialog' && !(row.queued > 0) && Date.now() - row.mtimeMs > LATE_MS
/** What was written into a log after it was so long. */
export function since(path, size) {
  if (path === undefined || !existsSync(path)) return []
  const file = openSync(path, 'r')
  try {
    const bytes = Buffer.alloc(Math.max(0, Math.min(fstatSync(file).size - size, 8 * 1024 * 1024)))
    readSync(file, bytes, 0, bytes.length, size)
    return bytes.toString('utf8').split('\n').flatMap(line => { try { return [JSON.parse(line)] } catch { return [] } })
  } finally { closeSync(file) }
}

/** Append one structured audit line to `said.jsonl` (0600, never prompt/command/folder text). */
export function noteSaid(folder, row) {
  appendFileSync(join(folder, 'said.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`, { mode: 0o600 })
}

/**
 * Shared browser allowlist (`browsers.json`) and local confirmation dialog for window typing (`--say`), native delivery
 * (`--send-to`), and ACP session actions (`--open`). A browser that was let in for less is asked again: when it now may open
 * sessions too (`opens`), or speak to a source that was not named then (`destinations`). One dialog is shown at a time;
 * decisions are appended to `said.jsonl`.
 */
export function browserGate(folder, log, opens = false, destinations = [], says = false, shows = false) {
  const BROWSERS = join(folder, 'browsers.json')
  const browsers = () => { try { return JSON.parse(readFileSync(BROWSERS, 'utf8')) } catch { return {} } }
  let asked
  // When --say is combined with --send-to on macOS, require explicit 'window' alongside native destinations
  // so neither a prior --say-only grant nor a prior native-only grant silently escalates to the other.
  const baseDests = says && destinations.length > 0 ? [...new Set([...destinations, 'window'])] : [...destinations]
  const neededFor = (need = false) => {
    if (need === true) return [...new Set([...baseDests, 'window'])]
    if (need && typeof need === 'object' && typeof need.dest === 'string') return [...new Set([...baseDests, need.dest])]
    return baseDests
  }
  const hasWindowGrant = entry => entry.destinations === undefined || (Array.isArray(entry.destinations) && entry.destinations.includes('window'))
  const hasExplicitWindow = entry => Array.isArray(entry.destinations) && entry.destinations.includes('window')
  const hasDestGrant = (entry, dest) => dest === 'window'
    ? hasWindowGrant(entry)
    : destinations.includes(dest)
      ? Array.isArray(entry.destinations) && entry.destinations.includes(dest)
      : entry.destinations === undefined || (Array.isArray(entry.destinations) && entry.destinations.includes(dest))
  const allowed = (entry, need = false) => {
    if (entry.allowed !== true) return false
    // Windows console typing (`need === true`) requires an explicit 'window' grant, never a legacy/native-only grant.
    if (need === true) return hasExplicitWindow(entry)
    if (need && typeof need === 'object') {
      if (need.open === true && entry.opens !== true) return false
      if (typeof need.dest === 'string' && !hasDestGrant(entry, need.dest)) return false
      return true
    }
    const needed = neededFor(false)
    // A native-only grant must not turn into permission to type when a later reporter starts with --say.
    const covers = needed.length > 0
      ? needed.every(dest => Array.isArray(entry.destinations) && entry.destinations.includes(dest))
      : hasWindowGrant(entry)
    return (!opens || entry.opens === true) && covers
  }
  // One that was let in before words were typed into consoles is asked about anew: they are its user's own there.
  const gate = (browser, need = false) => {
    const mark = browser?.mark, name = browser?.name, needed = neededFor(need)
    const wantOpens = opens || (need !== null && typeof need === 'object' && need.open === true)
    // Leave room for the warning in the dialog and reject line breaks and direction overrides.
    if (typeof mark !== 'string' || !/^[0-9a-f]{64}$/.test(mark) || typeof name !== 'string' || !name.trim() || [...name].length > 80 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)) return { code: 'browser' }
    const entry = browsers()[mark] ?? {}
    if (allowed(entry, need)) return undefined
    if (entry.allowed === false && Date.now() - entry.at < REFUSED_MS) return { code: 'browser-refused' }
    if (entry.allowed === true && typeof entry.refusedAt === 'number' && Date.now() - entry.refusedAt < REFUSED_MS) return { code: 'browser-refused' }
    const letters = [...createHash('sha256').update(mark).digest().subarray(0, 4)].map(byte => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[byte % 24]).join('')
    asked ??= (platform() === 'win32'
      ? import('./windows-session.mjs').then(({ confirmBrowser }) => confirmBrowser(name, letters, wantOpens, BOX_S, needed))
      : box(name, letters, wantOpens, needed, shows)).then(pressed => {
      if (pressed === undefined) return
      const cur = browsers(), prev = cur[mark] ?? {}
      let rec
      if (pressed) {
        const hadGrant = prev.allowed === true
        const mergedOpens = (hadGrant && prev.opens === true) || wantOpens
        const prevDests = hadGrant
          ? (Array.isArray(prev.destinations)
            ? (need === true && baseDests.length === 0 ? [] : prev.destinations)
            : (need === true || platform() === 'win32' ? [] : ['window']))
          : []
        const addDests = needed.length > 0 ? needed : (says || need === true || (need && typeof need === 'object' && need.dest === 'window') ? ['window'] : [])
        const mergedDests = [...new Set([...addDests, ...prevDests])]
        const keepDests = needed.length > 0 || prevDests.length > 0
        rec = { name, allowed: true, ...(mergedOpens ? { opens: true } : {}), ...(keepDests && mergedDests.length > 0 ? { destinations: mergedDests } : {}), at: Date.now() }
      } else if (prev.allowed === true) {
        // Refusing an escalation prompt preserves existing approved grants and only cools down the newly requested scope.
        rec = { ...prev, name, refusedAt: Date.now() }
      } else {
        rec = { name, allowed: false, at: Date.now() }
      }
      writeFileSync(`${BROWSERS}.tmp`, `${JSON.stringify({ ...cur, [mark]: rec }, null, 2)}\n`, { mode: 0o600 }); renameSync(`${BROWSERS}.tmp`, BROWSERS)
      noteSaid(folder, { browser: { name, mark: mark.slice(0, 8) }, outcome: pressed ? 'let in' : 'refused', ...(wantOpens ? { opens: true } : {}) })
    }).catch(error => { log(`the box for a new browser did not come up: ${error.message}`) }).finally(() => { asked = undefined })
    return { code: 'browser-asks', confirm: letters }
  }
  /** Whether it is let in as things stand, without a question on the screen. */
  return Object.assign(gate, { knows: (browser, need = false) => allowed(browsers()[browser?.mark] ?? {}, need) })
}

/**
 * Who sends the owner's words here: into a held ACP session via `acp.say()`, directly to a native client (`--send-to`),
 * or typed into a terminal/tmux window (`--say`).
 * @param home - the home folder of the harnesses.
 * @param folder - where this client keeps what is its own: `browsers.json`, `said.jsonl`, and `pictures/`.
 * @param log - says a line to whoever looks after this program.
 * @param opts - optional `{ letIn, lets, says, acp, fetchImage, retryMs, native, consoles, logOf, terminals }` wiring shared with `reporter.mjs`; `lets` keeps which agents may speak to which session; `consoles` gives the process `{ pid, start }` of a session whose console on Windows is typed into.
 */
export function sayer(home, folder, log, { letIn = browserGate(folder, log), lets, says = true, typing: canType = () => !existsSync(join(folder, 'no-typing')), acp, fetchImage = async () => undefined, retryMs = 300, stillMs = 3_000, native, consoles, logOf: customLogOf, terminals = terminalAsker(log), onChanged, goesOn, now, holdMs, lostKeepMs, typeHeldOverride, inWindowOverride } = {}) {
  const SAID = join(folder, 'said.jsonl')
  const write = row => noteSaid(folder, row)
  /** What came of the sayings so far, or will have come of one that is under way: its note, and the answer to whoever asks again. One that has no outcome was cut off while it was delivered. */
  const outcomes = new Map(), saidAt = new Map(), recalledOutside = new Set()
  const recallKey = (session, said, by, agent = '') => `${session}\0${said}\0${typeof by === 'string' ? by : ''}\0${agent}`
  /** The agent whose words a note or an entry is about; undefined for the owner's. */
  const agentOf = one => one?.speaker?.kind === 'agent' ? one.speaker.id : undefined
  /** Whether an agent said this under an opening that stands no more. */
  const isOver = one => agentOf(one) !== undefined && lets?.one(one.session, agentOf(one), one.by, one.opened) === undefined
  const remember = (row, answer = row.delivered !== undefined ? { delivered: row.delivered, ...(row.until !== undefined ? { until: row.until } : {}) } : row.code !== undefined ? { code: row.code, why: row.why } : {}, atMs) => {
    outcomes.delete(row.request_id); outcomes.set(row.request_id, { ...row, answer })
    if (Number.isSafeInteger(atMs) && atMs > 0) saidAt.set(row.request_id, atMs)
    else if (!saidAt.has(row.request_id)) saidAt.set(row.request_id, Date.now())
    if (outcomes.size > REMEMBERED) {
      const oldest = outcomes.keys().next().value
      outcomes.delete(oldest); saidAt.delete(oldest)
    }
  }
  if (existsSync(SAID)) for (const { at, ...row } of since(SAID, Math.max(0, statSync(SAID).size - 1024 * 1024))) {
    if (row.do === undefined) {
      if (row.typed === true || row.held === true) {
        const parsed = typeof at === 'string' ? Date.parse(at) : NaN
        remember(row, undefined, Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined)
      } else { outcomes.delete(row.request_id); saidAt.delete(row.request_id) }
    }
    else if (row.do === 'recall' && row.ok === true && row.recalled === true && typeof row.said === 'string') {
      const prior = outcomes.get(row.said)
      if (prior !== undefined) prior.recalled = true
      else if (typeof row.session === 'string') recalledOutside.add(recallKey(row.session, row.said, row.by, row.agent))
    } else if (row.do === 'held-send' || row.do === 'held-wait') {
      // It went out, or was kept back all the same.
      if (outcomes.has(row.request_id)) Object.assign(outcomes.get(row.request_id), { out: row.out, window: row.out && row.window })
    } else if (row.do === 'in-line') {
      if (outcomes.has(row.request_id)) outcomes.get(row.request_id).queue_id = row.queue_id
    } else if (row.do === 'held-sent' && typeof row.request_id === 'string') {
      const prior = outcomes.get(row.request_id)
      if (prior !== undefined) {
        if (typeof row.window === 'string') prior.window = row.window
        if (row.native === true) prior.native = true
      }
    }
  }

  const logOf = session => { const [harness, own] = session.split(':'), held = acp?.(); return held?.list().some(row => row.id === session) === true ? held.logOf(session) : customLogOf?.(session) ?? HARNESSES[harness]?.log?.(home, own) }
  /** Its row stands at this place of the log, or nobody can tell where. As long as it is being delivered that goes into the note of what came of it. */
  const found = (id, place) => {
    const one = outcomes.get(id)
    if (one === undefined || one.place === place) return
    one.place = place
    const { answer: _, ...note } = one
    if (note.delivered !== undefined) try { write(note) } catch { /* it is known until this program ends */ }
  }
  /** Words wait in a line outside of this program, or in another one than before: the number they have there. */
  const waitsAs = (id, queueId) => {
    const one = outcomes.get(id)
    if (one === undefined) return
    one.queue_id = queueId
    try { write({ do: 'in-line', request_id: id, session: one.session, queue_id: queueId }) } catch { /* it is known until this program ends */ }
  }
  /** For what lies there for a step of Codex (`codex-step.mjs`). */
  const laidAs = key => [...outcomes].find(([, one]) => one.queue_id === key)?.[0], laid = { mine: key => laidAs(key) !== undefined, read: (key, place) => { found(laidAs(key), place) }, moved: (key, queueId) => { waitsAs(laidAs(key), queueId) } }
  /** What is on its way into the log of each session, the sessions that something is being typed into, and when each was last seen at rest, having taken up all it will. */
  const ways = new Map(), typing = new Set(), rested = new Map()
  const wayTo = session => { if (!ways.has(session)) ways.set(session, new SaidWords(session.split(':')[0], () => logOf(session), found)); return ways.get(session) }
  const follow = session => { try { ways.get(session)?.follow() } catch { /* it is read the next time */ } }

  /** What is said to one session goes in one after the other, in the order it came: words after a picture that is still on its way wait for it. */
  const lines = new Map()
  const inLine = session => {
    const before = lines.get(session) ?? Promise.resolve()
    let leave
    const mine = new Promise(go => { leave = go }), both = Promise.all([before, mine])
    lines.set(session, both)
    void both.then(() => { if (lines.get(session) === both) lines.delete(session) })
    return { before, leave }
  }
  /** One window at a time is typed into, while a picture for another session may still be coming in. */
  let last = Promise.resolve()
  const alone = work => { const done = last.then(work); last = done.catch(() => undefined); return done }

  /** Keys whose way there broke may have arrived all the same, unless macOS did not let this program at the Terminal. */
  const mayBeIn = what => error => {
    log(`${what} went wrong: ${error.message.split('\n')[0]}`)
    return /-1743/.test(error.message) ? 'access' : 'typed'
  }

  const drop = files => { for (const { path } of files ?? []) try { unlinkSync(path) } catch { /* it goes with the others after a day */ } }
  /** One picture, piece by piece: each request says how much is here, and that stays when the line breaks. Without its data when it did not come whole. */
  const fetched = async ({ image, type, bytes, sha256 }) => {
    const pieces = []
    for (let here = 0, tries = 0; here < bytes;) {
      const got = await fetchImage(image, here).catch(() => undefined)
      if (got?.code === 'image-gone') return { code: 'image-gone', images: [image] }
      if (got?.data?.length > 0) { pieces.push(got.data); here += got.data.length; tries = 0 } else if (++tries === 3) break; else await pause(retryMs * tries)
    }
    const data = Buffer.concat(pieces)
    return detectImageType(data) === type && createHash('sha256').update(data).digest('hex') === sha256 ? { data } : { code: 'image-lost' }
  }
  /** Brings the pictures of one saying here; each is kept as a file once it is what the home said it is. */
  const bring = async (session, id, images) => {
    const here = new Map(), files = [], without = told => { drop(files); return told }
    for (const [n, one] of images.entries()) {
      const { image, type } = one, { data, ...lost } = here.has(image) ? { data: here.get(image) } : await fetched(one)
      if (data === undefined) return without(lost)
      here.set(image, data)
      try { files.push({ path: savePicture(folder, session, id, n, type, data), type }) } catch (error) {
        log(`a picture for ${session} could not be kept: ${error.message}`)
        return without({ code: 'image-lost' })
      }
    }
    return { files }
  }

  /** The window of a session, to type into it: how the session stands, and how to look at both again. Or `why` nothing can be typed there: also what it asks, but for its answer (`asked`). A console is opened by `open`. */
  const windowOf = async (session, open, asked) => {
    const [harness, own] = session.split(':'), program = PROGRAMS[harness], rows = () => HARNESSES[harness].sessions(home, [], own).find(row => row.id === session)
    /** How the session stands, its process and what shows its window; or why nothing can be typed there. */
    const stands = was => {
      const row = program === undefined ? undefined : rows()
      if (row === undefined) return { why: 'closed' }
      if (row.why === 'exited' || ((row.why === 'dialog' || row.boxed) && !asked)) return { why: row.boxed ? 'dialog' : row.why, boxed: row.boxed }
      const opened = consoles?.(session)
      if (opened !== undefined) return opened.pid === row.pid && (was === undefined || (opened.pid === was.pid && opened.start === was.start)) ? { row, its: opened } : { why: 'closed' }
      // It had a console, and has none that may be typed into any more.
      if (!says) return { why: 'off' }
      const all = processes(), its = all.get(row.pid), by = shownBy(row.pid, all)
      return its === undefined || by === undefined ? { why: 'window' } : { row, its, by }
    }
    let { why, row, its, by, boxed } = stands(), at
    // Found out before anything is typed: what is begun while it gives no answer would be gone. An answer may take seconds, and much can change in them.
    if (by?.name === 'Terminal') ({ why, row, its, by, boxed } = await terminals.ask() ? stands() : { why: 'access' })
    else if (why === undefined && by === undefined) { at = open(its); const { no } = await at.look(); ({ why, row, its, by, boxed } = no === undefined ? stands(its) : { why: no }) }
    if (why !== undefined) return { why, boxed }
    const window = at !== undefined ? consoleWindow(its, at, () => stands(its).why) : by.name === 'Terminal' ? terminalWindow(its) : tmuxWindow(its, by)
    if (window === undefined) return { why: 'window' }
    const log = () => HARNESSES[harness].log(home, own)
    return { harness, own, program, rows, row, window, path: log(), works: row.state === 'working', look: async () => boxOf(harness, await window.screen()), length: () => lengthOf(log()), written: size => since(log(), size) }
  }

  /** Does something in the window of a session, and lets go of it then. */
  const inWindow = inWindowOverride ?? (async (session, does, asked = false) => { let at; try { return await does(await windowOf(session, its => at = consoleOf(its), asked)) } finally { at?.close() } })

  /** Whether something stands half typed at this screen that cannot be put aside. */
  const barred = (harness, screen, aside) => typeIn(boxOf, { screen: () => screen, isIts: () => true, type: () => {} }, harness, '', aside) === 'draft'
  /**
   * Why words that come by themselves may not go into a window now, as its session stands and as it shows: nobody thinks of them at that moment. What is half typed there has to stand
   * unchanged for a while first, and all is looked at once more after that. `soon`: they are for the turn at hand, and the owner's own are not held up then (`watch`).
   */
  const notYet = async ({ harness, rows, row, window }, aside, soon = false, watch = !soon) => {
    const shows = async () => {
      const its = rows(), screen = await window.screen(), box = boxOf(harness, screen)
      if (its?.pid !== row.pid || its.why === 'exited') return { hold: 'closed' }
      if (box === undefined || its.why === 'dialog' || its.boxed) return { hold: 'dialog' }
      if (!soon && (!turnMayBeOver(its, now?.() ?? Date.now()) || turnOf(harness, screen) === 'works')) return { hold: 'busy' }
      return barred(harness, screen, aside) ? { hold: 'draft' } : { box }
    }
    const { hold, box } = await shows()
    if (!watch || hold !== undefined || box.text === '' || box.ahead) return hold
    await pause(stillMs)
    const later = await shows()
    return later.hold ?? (later.box.text === box.text ? undefined : 'draft')
  }
  /** Types words into the window of a session, and sees whether it took them. `not`, for words that the owner does not say at this moment: why they may not go in any more, once their window has been watched for a while. `soon`: as in {@link notYet}. */
  const typeInto = (session, text, mode, begun, not, soon) => inWindow(session, async ({ why, boxed, harness, program, rows, row, window, works, look, length, written }) => {
    if (why !== undefined) return { code: 'window', why, ...(boxed ? { boxed } : {}) }
    const aside = program.aside(home), hold = not && (await notYet({ harness, rows, row, window }, aside, soon, true) ?? not())
    if (hold !== undefined) return hold === 'speaker-not-open' ? { code: hold } : { code: 'window', why: hold }
    // What waits there before ours does. At rest nothing waits.
    const before = works && harness === 'antigravity' ? (await look())?.waits ?? [] : undefined
    const size = length(), from = Date.now()
    let broke = false
    // Antigravity's CLI takes up all that waits as one: behind others these get no row of their own.
    begun(window.name, size, { still: atRest(row), alone: !(before?.length > 0) })
    // A line break behind a backslash is none for these programs, and Enter is one.
    const typed = await window.type(harness, program.typed(text) + (text.endsWith('\\') ? ' ' : ''), aside).catch(error => {
      log(`typing for ${session} went wrong: ${error.message.split('\n')[0]}`)
      // Any other failure may have come after the keys: whether they arrived is looked for below.
      broke = true
      return /-1743/.test(error.message) ? 'access' : 'typed'
    })
    if (typed !== 'typed') return { code: 'window', why: typed, untouched: true }
    const mark = bare(text).slice(0, 200)
    /** Whether something new waits: one more than before, or another at the end, as what waited may have been taken up in the meantime. */
    const isNew = waits => waits.length > before.length || (waits.length > 0 && waits.at(-1) !== before.at(-1))
    /** Whether they stand in its log as said: read, not only written down as waiting. */
    const isRead = () => written(size).some(row => row.type !== 'queue-operation' && bare(row.message?.content ?? row.content ?? '').includes(mark))
    /**
     * Its own records say it: the words stand in its log, or it was at rest and began to work. What waits Antigravity's CLI writes down only when it takes it
     * up, and lists it over its box until then. Claude Code writes down at once that something waits, at times without the words: then they are also gone from
     * the box, once the window has had the time to show them there.
     */
    const took = async ms => {
      for (const began = Date.now(); Date.now() < began + ms; await pause(200)) {
        const now = rows(), more = written(size)
        if (more.some(row => bare(row.message?.content ?? row.content ?? '').includes(mark))) return true
        // Where the typing itself went wrong the words may not have arrived, and something else have set it to work or be waiting. Nor does a box of one of its helpers say that they have.
        if (!broke && !works && now?.state === 'working' && !now.boxed && now.since >= from) return true
        const noted = !broke && Date.now() > began + 800 && more.some(row => row.operation === 'enqueue' && row.content === undefined)
        if (before === undefined && !noted) continue
        const box = await look()
        if (box?.text === '' && (before === undefined || isNew(box.waits))) return true
      }
      return false
    }
    const last = async () => (await look())?.waits.at(-1) ?? ''
    /** What waits in Antigravity's CLI goes into the turn at hand with a key its window names. Anything else in that window, and it goes on waiting. @returns whether it is on its way. */
    const now = async () => SENDS_NAMED.test(await last()) && await window.type(harness, SENDS, '').catch(() => undefined) === 'typed' && await until(async () => isRead() || ON_ITS_WAY.test(await last()), 3_000)
    const has = async () => {
      // That key takes along all that waits there: an agent's words leave what its owner has put there for the end of the turn.
      const sped = works && mode === 'steer' && harness === 'antigravity' && (not === undefined || before.length === 0) && !isRead() && await now()
      return !works || (harness === 'antigravity' && isRead()) ? { delivered: 'steered' } : { delivered: 'queued', until: sped ? 'step' : HARNESSES[harness].untilQueued }
    }
    if (await took(3_000)) return await has()
    // A list that had opened over the box may have taken the Enter. Otherwise it may only be slow to begin.
    await window.enter(harness, bare(text).slice(-20)).catch(() => undefined)
    return await took(5_000) ? await has() : { code: 'window', why: 'unsent' }
  })

  /** Ends the turn a session is in with Escape in its window, and sees whether it is over. What waits there its program takes up by itself then. */
  const stopIn = session => inWindow(session, async ({ why, harness, own, program, rows, window, works, length, written }) => {
    const not = why => ({ ok: false, code: 'window', why })
    if (why !== undefined) return not(why)
    if (!works) return { ok: true, stopped: false }
    const screen = await window.screen(), box = boxOf(harness, screen), seen = box && turnOf(harness, screen), size = length()
    if (seen === undefined) return not('view')
    if (seen !== 'works') return { ok: true, stopped: false, ...(seen === 'helpers' ? { why: seen } : {}) }
    const waited = harness === 'antigravity' ? box.waits.length > 0 : (waitsOf[harness]?.(HARNESSES[harness].log(home, own)) ?? []).length > 0
    const line = { do: 'stop', session, window: window.name }
    // Written down before the key, like words.
    write(line)
    const typed = await window.type(harness, ESCAPE, program.aside(home)).catch(error => {
      log(`the key to stop ${session} went wrong: ${error.message.split('\n')[0]}`)
      // It may have arrived all the same.
      return 'typed'
    })
    if (typed !== 'typed') return not(typed)
    /** What its log says of the end, and whether the next turn has begun since. */
    const told = () => { const more = written(size), at = more.findIndex(row => program.stopped(row) !== undefined); return { how: more[at] && program.stopped(more[at]), next: more.slice(at + 1).some(program.begins) } }
    // Antigravity's CLI writes nothing down of a turn that was stopped before it had answered anything: its window shows it.
    const isOver = async () => told().how !== undefined || rows()?.state !== 'working' || (harness === 'antigravity' && (waited && told().next || turnOf(harness, await window.screen()) === 'rest'))
    if (!await until(isOver, 5_000)) return { ok: false, code: 'stop-unconfirmed' }
    // Its state and its window may be a moment ahead of its log.
    await until(() => told().how !== undefined, 700)
    const resumed = waited && await until(() => told().next, 2_000), { how } = told()
    if (harness === 'antigravity' && how === undefined && !resumed) turnIsOver(own, length())
    return { ok: true, stopped: true, ...(how === 'command' ? { command: 'ended' } : {}), ...(resumed ? { resumed: true } : {}) }
  })
  /** Whether the windows of this machine are typed into, or this one is (re-checks `no-typing` kill switch). */
  const types = session => canType() && (says || consoles?.(session) !== undefined)

  /** Lets `does` answer what Antigravity's CLI asks in the window of a session: `begun` notes that before the first key, `press` presses one line of them ({@link pressIn}). */
  const answer = (session, does) => types(session) ? alone(() => inWindow(session, ({ window, ...its }) => does({
    ...its, begun: () => { write({ do: 'answer', session, window: window.name }) },
    press: async asked => types(session) ? await window.press(asked).catch(mayBeIn(`answering for ${session}`)) : 'off',
  }), true)) : Promise.resolve({ ok: false, code: 'window', why: 'off' })

  /**
   * Lets `does` choose in the list of models of a Claude Code session, in its window: `open` types what brings that up, beside what is half typed there, noted before the first key;
   * `look` says what the window shows: the list, what it asks, or its input box, with the line over it, where a change made at work is told; `press` types keys while it shows `is`
   * ({@link pickIn}), those that leave the list also when nothing is to be typed any more. `until` ends when all of it has taken too long.
   */
  const pick = (session, request, does) => types(session) ? alone(() => inWindow(session, ({ window, ...its }) => {
    const { harness, program } = its, end = Date.now() + PICK_MS, what = `choosing a model for ${session}`
    const over = screen => { const lines = screen.replace(/\x1b\[[0-9;:?]*[ -/]*[@-~]/g, '').trimEnd().split('\n'), rules = lines.flatMap((line, at) => /^──.*─\s*$/.test(line) ? [at] : []); return (lines[rules.at(-2) - 1] ?? '').trim() }
    return does({
      ...its, lined: window?.lined === true, until: (is, ms, ...how) => until(is, Math.min(ms, end - Date.now()), ...how),
      // One look that goes wrong is no end: the list would stay open there.
      look: async () => { const screen = await window.screen().catch(() => ''); return pickerOf(screen) ?? (boxOf(harness, screen) === undefined ? undefined : { box: over(screen) }) },
      open: async () => {
        write({ do: 'model', session, window: window.name, ...(request !== undefined ? { request_id: request } : {}) })
        return await window.type(harness, program.typed('/model'), program.aside(home)).catch(mayBeIn(what))
      },
      press: async (is, keys, leaves = false) => leaves || types(session) ? await window.pick({ is, keys }).catch(mayBeIn(what)) : 'off',
    })
  }, true)) : Promise.resolve({ ok: false, code: 'window', why: 'off' })

  /** Whether this session can receive a held message right now (Pi Web checks its live loopback route; windows check typing). */
  const canDeliverHeld = session => session.startsWith('pi-web:') ? native?.(session) !== undefined : types(session)

  const readInlineImages = files => {
    if (!Array.isArray(files) || files.length === 0) return { images: [] }
    const out = []
    for (const { path, type } of files) {
      try { out.push({ type: 'image', data: readFileSync(path).toString('base64'), mimeType: type }) } catch { return { lost: true } }
    }
    return { images: out }
  }

  /** The line of this program's own behind words in a window. */
  const lastLine = (speaker, atConsole) => agentOf({ speaker }) !== undefined ? AGENT_ENDS : atConsole ? FROM_PAGE : ''
  /** What a held saying goes in as. */
  const asSent = ({ session, text, files = [], atConsole, speaker }) => session.startsWith('pi-web:') ? text : formatWindowWithPictures(text, files.map(({ path }) => path), lastLine(speaker, atConsole))
  /** What lets it in, as a note says it: the browser it came from, or for an agent's the agent, and the delegate its session was opened with. */
  const through = ({ browser, speaker, by }) => agentOf({ speaker }) === undefined ? { browser: { name: browser.name, mark: browser.mark.slice(0, 8) } } : { speaker, by }
  /** The number of words as the log of their session will have them. */
  const inLog = (session, all) => numberOf(session, asLogged(all))
  /** Something goes out under this number now, or (without `out`) was kept back all the same: when, how long the log was then, and the number of its words there; and into which window. */
  const goesOut = (id, out, window) => { if (outcomes.has(id)) Object.assign(outcomes.get(id), { out, window }); return out }
  /**
   * Whether a saying that was sent and not seen to arrive stands in its session's log by now: its very words, as a person's. The same words may have gone out for others, too, no longer before this
   * one than a row takes to come: each of those has a row of its own, the one that was seen or the first that is left since it went out. This one is there when one is left since it went out itself.
   */
  const came = entry => {
    const { session, said, typing } = entry, { at, logFrom } = typing
    // One that an earlier version left while it was sent still has its words themselves.
    const words = typing.words ??= inLog(session, asSent(entry))
    const others = [...outcomes].filter(([id, { out }]) => id !== said && out?.words === words && out.at > at - LATE_LOOKS_MS).map(([, one]) => one)
    const rows = placesOf(session.split(':')[0], logOf(session), Math.min(logFrom, ...others.map(({ out }) => out.logFrom)), text => numberOf(session, text) === words)
    const takes = is => { const n = rows.findIndex(is); if (n >= 0) rows.splice(n, 1) }
    for (const { place } of others) takes(row => row === place)
    for (const { place, out } of others) if (place === undefined) takes(row => row >= out.logFrom)
    const own = rows.find(row => row >= logFrom)
    if (own !== undefined) found(said, own)
    return own !== undefined
  }

  /** Flush one reporter-held owner message into Pi Web (native loopback) or a window with full pre-send re-checks and crash-safe begin marker. */
  const typeHeldIntoWindow = (entry, { stillActive, stillAllowed, markTyping }) => {
    if (entry.session.startsWith('pi-web:')) {
      return (async () => {
        const sendNative = native?.(entry.session)
        if (sendNative === undefined) return { hold: 'closed', untouched: true }
        const loaded = readInlineImages(entry.files)
        if (loaded.lost) return { hold: 'unsure', touched: true }
        const way = wayTo(entry.session)
        let mine, began = false
        typing.add(entry.session)
        try {
          const { untouched, ...told } = await Promise.resolve().then(() => sendNative(entry.text, {
            since,
            mode: 'queue',
            ifIdle: true,
            ...(loaded.images.length > 0 ? { images: loaded.images } : {}),
            begun: (size, row) => {
              began = true
              write({
                do: 'held-send', request_id: entry.said, session: entry.session, native: true, log_from: size, out: markTyping(size),
                ...through(entry),
                characters: [...entry.text].length, typed: true,
              })
              mine = way.expect(entry.said, entry.text, size, { still: atRest(row), peer: false })
            },
          })).catch(() => ({ code: 'window', why: 'closed' }))
          const typed = began && !untouched
          follow(entry.session)
          if (mine !== undefined) { if (typed) way.typed(mine, told.delivered !== undefined); else way.withdraw(mine) }
          if (told.delivered !== undefined) {
            drop(entry.files)
            const prev = outcomes.get(entry.said)
            if (prev !== undefined) prev.native = true
            write({ do: 'held-sent', request_id: entry.said, session: entry.session, native: true, delivered: told.delivered })
            return { delivered: told.delivered }
          }
          if (typed) {
            write({ do: 'held-unsent', request_id: entry.said, session: entry.session, native: true })
            return { hold: 'unsure', touched: true }
          }
          const hold = told.code === 'busy' ? 'busy' : told.why ?? 'closed'
          if (began) { goesOut(entry.said); write({ do: 'held-wait', request_id: entry.said, session: entry.session, native: true, why: hold }) }
          return { hold, untouched: true }
        } finally {
          typing.delete(entry.session)
        }
      })()
    }
    return alone(async () => {
    const all = asSent(entry)
    return await inWindow(entry.session, async ({ why, harness, program, rows, row, window, works, look, length, written }) => {
      if (why !== undefined) return { hold: why, untouched: true }
      // It may have been taken back, or may go in no more, since it was its turn.
      const aside = program.aside(home), hold = await notYet({ harness, rows, row, window }, aside, entry.soon, !entry.soon || agentOf(entry) !== undefined) ?? (!stillActive() ? 'busy' : stillAllowed() ? undefined : types(entry.session) ? 'access' : 'off')
      if (hold !== undefined) return { hold, untouched: true }
      const way = wayTo(entry.session), size = length(), from = Date.now()
      const mine = way.expect(entry.said, all, size, { still: atRest(row), alone: true })
      typing.add(entry.session)
      let broke = false
      try {
        write({
          do: 'held-send', request_id: entry.said, session: entry.session, window: window.name, out: markTyping(size, window.name),
          ...through(entry),
          characters: [...entry.text].length, typed: true,
        })
        const typed = await window.type(harness, program.typed(all) + (all.endsWith('\\') ? ' ' : ''), aside).catch(error => {
          log(`typing held message for ${entry.session} went wrong: ${error.message.split('\n')[0]}`)
          broke = true
          return /-1743/.test(error.message) ? 'access' : 'typed'
        })
        if (typed !== 'typed') {
          way.withdraw(mine); goesOut(entry.said)
          write({ do: 'held-wait', request_id: entry.said, session: entry.session, window: window.name, why: typed })
          return { hold: typed, untouched: true }
        }
        const mark = bare(all).slice(0, 200)
        const took = async ms => {
          for (const began = Date.now(); Date.now() < began + ms; await pause(200)) {
            const nowRow = rows(), more = written(size)
            if (more.some(r => bare(r.message?.content ?? r.content ?? '').includes(mark))) return true
            if (!broke && !works && nowRow?.state === 'working' && !nowRow.boxed && nowRow.since >= from) return true
            const noted = !broke && Date.now() > began + 800 && more.some(r => r.operation === 'enqueue' && r.content === undefined)
            if (!noted) continue
            const b = await look()
            if (b?.text === '') return true
          }
          return false
        }
        let ok = await took(3_000)
        if (!ok && await window.enter(harness, bare(all).slice(-20)).catch(() => true)) ok = await took(5_000)
        follow(entry.session)
        way.typed(mine, ok)
        if (ok) {
          const delivered = works && entry.soon ? 'queued' : 'steered'
          write({ do: 'held-sent', request_id: entry.said, session: entry.session, window: window.name, delivered })
          return { delivered }
        }
        write({ do: 'held-unsent', request_id: entry.said, session: entry.session, window: window.name })
        return { hold: 'unsure', touched: true }
      } finally {
        typing.delete(entry.session)
      }
    })
    })
  }
  const heldQueue = heldWindowQueue(folder, log, {
    letIn, opened: ({ session, speaker, by, opened }) => lets?.one(session, speaker.id, by, opened), types, canDeliver: canDeliverHeld, came, goesOn, note: write, changed: () => onChanged?.(), dropFiles: drop, now, holdMs, lostKeepMs,
    typeHeld: (entry, { markTyping, ...how }) => (typeHeldOverride ?? typeHeldIntoWindow)(entry, { ...how, markTyping: (size, window) => goesOut(entry.said, markTyping(size, inLog(entry.session, asSent(entry))), window) }),
  })
  /** The sessions at whose window a box stood when it was last looked for the words that wait behind one. */
  const boxes = new Set()
  /** Whether such a box has gone since then. */
  const boxGone = () => {
    let gone = false
    for (const session of heldQueue.awaitBox()) {
      let stands = false
      try { stands = claudeCodeState(home, session.split(':')[1])?.status === 'waiting' } catch { /* nothing is written down of any session now */ }
      if (stands) boxes.add(session); else if (boxes.delete(session)) gone = true
    }
    return gone
  }
  /** Ends the turn of a session in a window. */
  const stop = session => types(session) ? alone(() => stopIn(session)) : Promise.resolve({ ok: false, code: 'window', why: 'off' })

  const sameName = (got, wanted) => typeof got === 'string' && (got === wanted || got.replace(/\s+/g, ' ').trim() === wanted.replace(/\s+/g, ' ').trim())
  const readNameBack = (harness, pid, own) => harness === 'antigravity' ? antigravityTitle(home, own) : claudeCodeTitle(home, pid, own)

  /** Renames a session in its window with `/rename <name>`, beside what is half typed there if that can be put aside, without appending the web suffix on Windows consoles, and verifies the disk title within 5 s. Never logs the name text. */
  const renameIn = (session, name, speaker, request) => inWindow(session, async ({ why, harness, own, program, row, window }) => {
    const not = why => ({ ok: false, code: 'window', why })
    const who = readSpeaker(speaker)
    if (who?.kind !== 'owner' || who.via !== undefined) return { ok: false, code: 'owner-voice-required' }
    if (why !== undefined) return not(why)
    write({ do: 'rename', session, characters: [...name].length, window: window.name, ...(request !== undefined ? { request_id: request } : {}) })
    const command = `/rename ${name}`
    const typed = await window.type(harness, program.typed(command) + (command.endsWith('\\') ? ' ' : ''), program.aside(home)).catch(mayBeIn(`renaming ${session}`))
    if (typed !== 'typed') return not(typed)
    let actual
    const confirmed = await until(() => {
      const got = readNameBack(harness, row.pid, own)
      if (!sameName(got, name)) return false
      actual = got
      return true
    }, 5_000)
    return confirmed ? { ok: true, name: actual, shows: 'now' } : { ok: false, code: 'rename-unconfirmed' }
  })
  /** Renames a session in a window (Mac Terminal, tmux, or Windows console), owner-only without deputy `via`. */
  const rename = (session, name, speaker, request) => {
    const who = readSpeaker(speaker)
    if (who?.kind !== 'owner' || who.via !== undefined) return Promise.resolve({ ok: false, code: 'owner-voice-required' })
    return types(session) ? alone(() => renameIn(session, name, speaker, request)) : Promise.resolve({ ok: false, code: 'window', why: 'off' })
  }

  /**
   * Deliver one saying of the owner's, with its pictures, to a held session, a native client, or a window. While the session works `mode` says whether it is to go into the
   * turn at hand (`steer`) or wait for its end (`queue`): it goes the way there is, and what comes back says which that was. One of an agent goes the same ways where the owner
   * has opened the session to it: words alone, led by the line that says whose they are, and without any line that says they are the owner's.
   */
  const say = async ({ session, text: said, request_id: id, browser, speaker, by, images = [], mode, byItself }) => {
    const who = readSpeaker(speaker), isAgent = who?.kind === 'agent', its = isAgent ? lets?.one(session, who.id, by) : undefined, opened = () => lets?.one(session, who.id, by, its.at)
    let text = plain(String(said))
    if (isAgent) {
      if (its === undefined) return { code: 'speaker-not-open' }
      if (images.length > 0) return { code: 'owner-voice-required' }
      // The lines that this program puts there itself it takes from no agent, whatever stands around them.
      const own = plain(String(said).split(/\r\n?|[\n\v\f\u0085\u2028\u2029]/).filter(line => ![FROM_PAGE, AGENT_ENDS].map(readable).includes(readable(line))).join('\n'))
      if (/^[/!]/.test(own)) return { code: 'command' }
      const all = `${agentLead(its.name)}\n\n${own}`
      text = own === '' ? '' : PROGRAMS[session.split(':')[0]]?.unnamed(all) ?? all
    }
    const words = numberOf(session, [text, ...images.map(({ image }) => image)].join('\0')), earlier = outcomes.get(id)
    if (earlier !== undefined) return earlier.words === words ? { ...await earlier.answer, replayed: true } : { code: 'request-id-conflict' }
    if (text === '' && images.length === 0) return { code: 'text' }
    const held = () => acp?.()?.list().some(row => row.id === session) === true
    const nativeRoute = () => native?.(session)
    /**
     * Whether they go into a console of Windows: that takes only what is said there and then (`direct`), by its user from a browser that was let in for just that, or by an agent its
     * user opened the session to from such a one; nothing that is said in its user's place, and nothing that comes by itself.
     */
    const atConsole = () => !held() && consoles?.(session) !== undefined, theirs = who?.kind === 'owner' && who.via === undefined, direct = theirs || isAgent
    const gateNeed = () => held()
      ? { open: true }
      : atConsole()
        ? true
        : nativeRoute() !== undefined
          ? { dest: session.startsWith('codex:') ? 'codex' : session.startsWith('pi-web:') ? 'pi-web' : session.startsWith('claude-code:') ? 'claude-code' : 'window' }
          : { dest: 'window' }
    /** Why they cannot go to the session as it stands now. */
    const nativeOwnerOk = direct || (mode === undefined && who?.kind === 'owner' && who.via?.id === 'a2a-net-goal')
    const not = () => held()
      ? undefined
      : nativeRoute() !== undefined
        ? (session.startsWith('codex:') && !canType()
          ? { code: 'window', why: 'off' }
          : (images.length > 0 && !theirs) || (speaker !== undefined && !nativeOwnerOk)
            ? { code: 'owner-voice-required' }
            : images.length > 0 && nativeRoute().images !== true
              ? { code: 'no-images' }
              : /^[/!]/.test(text)
                ? { code: 'command' }
                : byItself?.() === false
                  ? { code: 'window', why: 'busy' }
                  : undefined)
        : !types(session) || (atConsole() && !direct)
          ? { code: 'window', why: 'off' }
          : /^[/!]/.test(text)
            ? { code: 'command' }
            : undefined
    /** Whether the session is open to the agent still, and the browser that was done from may speak here. */
    const stands = () => { const now = opened(); return now !== undefined && letIn.knows(now.browser, gateNeed()) }
    const gate = () => !isAgent ? letIn(browser, gateNeed()) : stands() ? undefined : { code: 'speaker-not-open' }
    // From a browser that has not been let in no picture is brought here either.
    const closed = not() ?? gate()
    if (closed !== undefined) return closed
    const delegateBy = typeof by === 'string' && by !== '' ? by : undefined
    const from = isAgent ? { kind: 'agent', id: its.id, name: its.name } : who ?? undefined
    const line = {
      request_id: id, session, ...(isAgent ? { opened: its.at } : { browser: { name: browser.name, mark: browser.mark.slice(0, 8) } }), characters: [...text].length, words, speaker: from,
      ...(delegateBy !== undefined ? { by: delegateBy } : {}),
      ...(images.length === 0 ? {} : { images: images.map(({ bytes, sha256 }) => ({ bytes, sha256 })) }),
    }
    const { before, leave } = inLine(session)
    let began
    const outNow = (all, logFrom) => goesOut(id, { at: now?.() ?? Date.now(), logFrom, words: inLog(session, all) })
    // Written down before the first key: cut off after this, it is not typed a second time.
    const begin = row => { began = row; if (row.window !== undefined && outcomes.has(id)) outcomes.get(id).window = row.window; write({ ...row, typed: true }) }
    /** Where nothing was typed the same words may come again. */
    const over = (row, typed, told, files) => {
      const { place, out, queue_id } = outcomes.get(id) ?? {}, note = { ...row, queue_id, typed, ...told, place, out }
      if (typed) remember(note); else { outcomes.delete(id); drop(files) }
      write(note)
      return told
    }
    const deliver = async () => {
      const { files = [], ...lost } = await bring(session, id, images)
      await before
      // The session may have gone into a window in the meantime, or come out of one.
      const no = lost.code === undefined ? not() ?? gate() : lost
      if (no !== undefined) return over(line, false, no, files)
      if (held()) {
        begin(line)
        const there = acp(), told = there.say(session, text, { request_id: id, ...(delegateBy !== undefined ? { by: delegateBy } : {}), ...(isAgent ? { agent: { id: its.id, name: its.name, opened: its.at } } : {}), images: files }).then(out => out !== 'waits'
          ? { delivered: 'steered' }
          // Closed to it since: then they come out of that line again, unless the session has them by now.
          : isAgent && opened() === undefined && there.recall(session, id, delegateBy, its.id).why !== 'read' ? { code: 'speaker-not-open' } : { delivered: 'queued', until: 'turn' }).catch(error => {
          log(`no words for ${session}: ${error instanceof Error ? error.message : String(error)}`)
          return { code: error?.name === 'AcpRefusal' && typeof error.code === 'string' ? error.code : 'failed' }
        })
        // They stand in the session's own line now, also while it is still being taken up.
        leave()
        const answered = await told
        return over(line, answered.delivered !== undefined, answered, files)
      }
      const sendNative = nativeRoute()
      /** The words wait here until the session comes to rest, or (`soon`) until the box in its window is gone. */
      const keep = soon => {
        const queued = heldQueue.hold({
          session, said: id, text, words, files, browser: isAgent ? undefined : browser, speaker: from, by: delegateBy, opened: its?.at, atConsole: atConsole(), soon,
        })
        if (queued.code !== undefined) return over(line, false, queued, files)
        const note = { ...line, held: true, typed: false, ...queued }
        remember(note)
        write(note)
        onChanged?.()
        return queued
      }
      if (mode === 'queue' && direct && (session.startsWith('pi-web:') ? sendNative !== undefined : sendNative === undefined && (session.startsWith('claude-code:') || session.startsWith('antigravity:')))) return keep(false)
      if (sendNative !== undefined) {
        const loaded = readInlineImages(files)
        if (loaded.lost) return over(line, false, { code: 'image-lost' }, files)
        const way = wayTo(session); let mine, logFrom
        typing.add(session)
        const { untouched, ...told } = await Promise.resolve().then(() => sendNative(text, {
          since, mode, agent: isAgent, ...(loaded.images.length > 0 ? { images: loaded.images } : {}),
          begun: (size, row) => { logFrom = size; begin({ ...line, native: true, log_from: size, out: outNow(text, size) }); mine = way.expect(id, text, size, { still: atRest(row), peer: session.startsWith('claude-code:') }) },
          queued: queueId => { waitsAs(id, queueId) },
        }))
          .catch(() => ({ code: 'window', why: 'unsent' })).finally(() => { typing.delete(session); drop(files) })
        const typed = mine !== undefined && !untouched
        follow(session)
        if (mine !== undefined) { if (typed) way.typed(mine, told.delivered !== undefined); else way.withdraw(mine) }
        return over({ ...line, native: true, ...(logFrom !== undefined ? { log_from: logFrom } : {}) }, typed, told, files)
      }
      // A goal's first words come without a `mode`: they are said now or not at all.
      const waits = direct && mode !== undefined
      // Behind those that wait for a box, the owner's behind the owner's alone. Where that has gone and a draft that cannot be put aside keeps them out, it is told at once, as without them.
      if (waits && heldQueue.awaitBox(isAgent).has(session)) {
        const draft = await alone(() => inWindow(session, async ({ why, harness, program, window }) => why === undefined && barred(harness, await window.screen(), program.aside(home))))
        return draft ? over(line, false, { code: 'window', why: 'draft' }, files) : keep(true)
      }
      const all = formatWindowWithPictures(text, files.map(({ path }) => path), lastLine(from, atConsole()))
      let window, mine, way
      const { untouched, boxed, ...told } = await alone(() => {
        way = wayTo(session)
        typing.add(session)
        return typeInto(session, all, mode, (name, size, { alone, ...how }) => { window = name; mine = way.expect(alone ? id : undefined, all, size, how); begin({ ...line, window, out: outNow(all, size) }) },
          isAgent ? (() => !types(session) ? 'off' : gate()?.code) : byItself && (() => !types(session) ? 'off' : !letIn.knows(browser, gateNeed()) ? 'access' : byItself() ? undefined : 'busy'), isAgent)
          .catch(error => { if (mine !== undefined) way.typed(mine, false); throw error }).finally(() => { typing.delete(session) })
      })
      // Any key would have answered the box, so none was pressed.
      if (boxed && waits) { boxes.add(session); return keep(true) }
      const typed = window !== undefined && !untouched
      follow(session)
      if (mine !== undefined) { if (typed) way.typed(mine, told.delivered !== undefined); else way.withdraw(mine) }
      return over({ ...line, ...(window === undefined ? {} : { window }) }, typed, told, files)
    }
    const answer = deliver().finally(leave)
    remember(line, answer)
    try { return await answer } catch (error) {
      // Something else went wrong on the way: what was typed is not typed again, and what was not may come again.
      if (began === undefined) outcomes.delete(id); else remember(began)
      throw error
    }
  }
  /** This program's own line hands a word over to its session now; what this gives back is called once that has answered. */
  const handed = (session, { text, request_id: id }) => {
    const way = wayTo(session), mine = way.expect(id, text, lengthOf(logOf(session)), { held: true })
    return () => { follow(session); way.answered(mine) }
  }
  /** Who said to that session from the home's page what stands at this place of its log, and under which number, as far as the notes go back; undefined for words that came another way. */
  const whose = (session, place) => {
    if (ways.get(session)?.read <= place) follow(session)
    const [id, one] = [...outcomes].find(([, one]) => one.session === session && one.place === place) ?? []
    return one && { speaker: one.speaker ?? OWNER, request_id: id, ...(lined(id) ? { lined: true } : {}) }
  }
  /** Whether these words went into a window with a line of this program's own behind them: an agent's, and into a console of Windows the owner's as well. */
  const lined = id => { const one = outcomes.get(id); return one?.window !== undefined && lastLine(one.speaker, one.window.startsWith('console ')) !== '' }
  /** Which agent said these words, for a page; nothing for the owner's. */
  const sentBy = one => agentOf(one) === undefined ? {} : { from: { kind: 'agent', name: one.speaker.name } }
  /** What waits there, as its log says it, with the number of each that came from the home's page. */
  const numbered = (session, waits) => { follow(session); return waits.map(one => { const id = ways.get(session)?.numberAt(one.place); return { ...one, request_id: id, lined: lined(id), ...sentBy(outcomes.get(id)) } }) }
  /** With each report what was said is looked for, also while nobody has the page open. A session at rest has taken up all it will. */
  const settle = rows => {
    for (const session of ways.keys()) follow(session)
    for (const row of rows) if (atRest(row) && !typing.has(row.id)) { ways.delete(row.id); rested.set(row.id, now?.() ?? Date.now()) }
  }
  /** Where what was sent under a number stands in its session's log; undefined as long as it does not. */
  const placeOf = (session, id) => { follow(session); return outcomes.get(id)?.place }
  /** Whether a note is about words of the owner's own, or with `agent` of that one's. */
  const isFrom = (one, agent) => { const who = readSpeaker(one.speaker); return agent === undefined ? who?.kind === 'owner' && who.via === undefined : agentOf(one) === agent }
  /** Map ordered external queue item ids (e.g. Codex `queuedSubmission.id`) strictly by item id to `{ said, at }` of the owner's words, and of an agent's with `from`, never by text. */
  const queuedIds = (session, queueIds) => {
    const byQueueId = new Map()
    for (const [id, one] of outcomes) {
      if (one.session !== session || one.recalled === true || typeof one.queue_id !== 'string') continue
      if (!isFrom(one, agentOf(one))) continue
      byQueueId.set(one.queue_id, { said: id, at: saidAt.get(id) ?? Date.now(), ...sentBy(one) })
    }
    const out = []
    for (const qid of queueIds) {
      const hit = byQueueId.get(qid)
      if (hit !== undefined) out.push(hit)
    }
    return out
  }
  /** Look up a queued saying by `said` for recall, verifying session, speaker (the owner alone, or that `agent`), and matching delegate `by`. */
  const lookupQueued = (session, said, by, agent) => {
    const one = outcomes.get(said)
    if (one === undefined || one.session !== session || !isFrom(one, agent)) return undefined
    if ((one.by ?? '') !== (by ?? '')) return undefined
    return { queueId: typeof one.queue_id === 'string' ? one.queue_id : undefined, place: one.place, logFrom: one.log_from, window: one.window, native: one.native === true, recalled: one.recalled === true }
  }
  const markRecalled = (said, session, by, agent) => {
    const one = outcomes.get(said)
    if (one !== undefined) one.recalled = true
    else if (typeof session === 'string') recalledOutside.add(recallKey(session, said, by, agent))
  }
  const wasRecalled = (session, said, by, agent) => {
    const one = outcomes.get(said)
    if (one !== undefined) return one.session === session && (one.by ?? '') === (by ?? '') && agentOf(one) === agent && one.recalled === true
    return recalledOutside.has(recallKey(session, said, by, agent))
  }
  const codexRead = chatReader('codex')
  const wasReadAfter = (session, logFrom) => {
    if (!Number.isSafeInteger(logFrom) || logFrom < 0 || !session.startsWith('codex:')) return false
    const path = logOf(session)
    if (path === undefined) return false
    try { return since(path, logFrom).some(row => codexRead(row).role === 'user') } catch { return false }
  }
  const heldQueued = session => heldQueue.list(session)
  const heldStuck = session => heldQueue.stuck(session)
  const hasHeld = session => heldQueue.hasActive(session)
  /** What is seen not to stand in Codex' own line any more: it has been read, or was taken out there. */
  const leftLine = new Set()
  /**
   * Takes what agents said under an opening that stands no more out of Codex' own line, and out of that of the sessions that were opened from the page.
   * @param which - of which session and agent, when not of all.
   * @param tells - is told of each that stands there, or of which nobody can tell.
   */
  const outOfLine = async (which = () => true, tells = () => undefined) => {
    const cameOut = (said, session, agent) => { write({ do: 'recall', session, said, agent, ok: true, recalled: true }); markRecalled(said, session, undefined, agent) }
    for (const { session, said, agent } of acp?.()?.takeClosed() ?? []) { cameOut(said, session, agent); if (which(session, agent)) tells(said) }
    const its = new Map()
    for (const [said, one] of outcomes) {
      const agent = agentOf(one)
      if (!isOver(one) || typeof one.queue_id !== 'string' || one.recalled === true || one.place !== undefined || leftLine.has(said) || !which(one.session, agent)) continue
      its.set(one.session, [...its.get(one.session) ?? [], [said, one.queue_id, agent]])
    }
    await Promise.all([...its].map(async ([session, all]) => {
      const route = native?.(session), there = await route?.listQueue?.().catch(() => undefined)
      for (const [said, queued, agent] of all) {
        if (there !== undefined && !there.includes(queued)) { leftLine.add(said); continue }
        tells(said)
        const out = await route?.recall?.(queued).catch(() => undefined)
        if (out?.recalled === true) cameOut(said, session, agent)
      }
    }))
  }
  /** With each report: what waits goes in, and what an agent said comes back where its session was closed to it, by whichever way, or could not be taken out then. */
  const flushHeld = rows => [...heldQueue.look(rows), outOfLine().catch(error => { log(`what an agent said could not be taken out of a line: ${error instanceof Error ? error.message : String(error)}`) })]
  const recallHeld = async (session, said, by, agent) => {
    const out = await heldQueue.recall(session, said, by, agent)
    if (out?.recalled === true) markRecalled(said, session, by, agent)
    return out
  }
  /**
   * Takes back what an agent said to a session before that was closed to it, or opened anew, and the session does not have yet.
   * @returns the numbers of what came `back`, and of what was on its way in already, is not seen to have been read, or nobody can tell of: `going`.
   */
  const unsay = async (session, agent) => {
    const its = new Set(), isIts = (at, whose) => at === session && whose === agent, mine = () => [...outcomes].filter(([, one]) => isIts(one.session, agentOf(one)) && isOver(one))
    /** Also when somebody else took it back: this may be asked twice, and with each report what was said under an opening that is over comes back by itself. */
    const isBack = said => outcomes.get(said)?.recalled === true || recalledOutside.has(recallKey(session, said, undefined, agent))
    /** Also what has gone out since the session was last at rest, and stands in no log yet. */
    const told = () => {
      follow(session)
      for (const [said, { recalled, place, out }] of mine()) if (recalled !== true && place === undefined && out?.at > (rested.get(session) ?? 0)) its.add(said)
      return { back: [...its].filter(isBack), going: [...its].filter(said => !isBack(said)) }
    }
    const takeBack = () => Promise.all([...heldQueue.takeOut(session, agent).map(async ([said, done]) => { its.add(said); if (await done) markRecalled(said, session, undefined, agent) }), outOfLine(isIts, said => { its.add(said) })])
    const all = async () => {
      const under = mine().filter(([, { answer }]) => answer instanceof Promise)
      for (const [said] of under) its.add(said)
      await takeBack()
      if (under.length === 0) return
      // One that came too late was refused before a key was pressed, and there is no note of it any more; what went into a line on its way comes out of that now.
      await Promise.all(under.map(async ([said, { answer }]) => { await answer.catch(() => undefined); if (!outcomes.has(said)) its.delete(said) }))
      await takeBack()
    }
    await Promise.race([all().catch(error => { log(`what ${session} has of an agent's words could not all be taken back: ${error instanceof Error ? error.message : String(error)}`) }), pause(SHUT_MS)])
    return told()
  }
  return Object.assign(say, { laid, whose, numbered, settle, handed, stop, rename, answer, pick, placeOf, queuedIds, lookupQueued, markRecalled, wasRecalled, wasReadAfter, heldQueued, heldStuck, hasHeld, flushHeld, recallHeld, unsay, boxGone })
}

/** The box on this machine's screen that lets a browser in: true, false, or undefined when nobody pressed anything. Enter presses none of its buttons: somebody may be typing when it comes up. */
const box = (name, letters, opens = false, destinations = [], shows = false) => ran('osascript', ['-l', 'JavaScript', '-e', `
function run([name, letters, opens, dests, shows]) {
  const me = Application.currentApplication(); me.includeStandardAdditions = true; me.activate()
  const list = dests ? dests.split(',').filter(Boolean) : []
  const hasWindow = list.includes('window'), hasCodex = list.includes('codex'), hasPi = list.includes('pi-web'), hasFiles = shows === '1'
  const nativeNames = []
  if (hasCodex) nativeNames.push('Codex')
  if (hasPi) nativeNames.push('Pi Web')
  const filesNote = hasFiles ? '，以及查看会话里的文件' : ''
  let lead
  if (nativeNames.length > 0 && opens !== '1' && !hasWindow) {
    lead = hasFiles
      ? '浏览器「' + name + '」请求以你的身份向这台 Mac 的 ' + nativeNames.join('、') + ' 会话发送消息和答选择题' + filesNote + '。'
      : hasCodex && !hasPi
        ? '浏览器「' + name + '」请求以你的身份向这台 Mac 的 Codex 会话发送消息和答选择题。仅限 Codex（连着后台服务时可插话与停轮，否则进入会话队列）。'
        : hasPi && !hasCodex
          ? '浏览器「' + name + '」请求以你的身份向这台 Mac 的 Pi Web 会话发送消息。仅限 Pi Web（支持发话、插话、排队、停轮与撤回）。'
          : '浏览器「' + name + '」请求以你的身份向这台 Mac 的 ' + nativeNames.join('、') + ' 会话发送消息和答选择题。仅限 ' + nativeNames.join(' 与 ') + '。'
  } else if (nativeNames.length > 0) {
    const extra = '，并向这台 Mac 的 ' + nativeNames.join('、') + ' 会话发送消息和答选择题'
    lead = opens === '1' && hasWindow
      ? '「' + name + '」要往这台电脑的会话窗口里送话、答里面的选择题，会当成你本人打的字；也能在这台电脑上开新会话、替你答应会话要做的事' + extra + filesNote + '。'
      : opens === '1'
        ? '「' + name + '」要在这台电脑上开新会话、往它开的会话里送话并替你答应会话要做的事' + extra + filesNote + '。'
        : '「' + name + '」要往这台电脑的会话窗口里送话、答里面的选择题，会当成你本人打的字' + extra + filesNote + '。'
  } else {
    lead = opens === '1'
      ? '「' + name + '」要往这台电脑的会话里送话、答里面的选择题，会当成你本人打的字；也能在这台电脑上开新会话、替你答应会话要做的事' + filesNote + '。'
      : '「' + name + '」要往这台电脑的会话窗口里送话、答里面的选择题，会当成你本人打的字' + filesNote + '。'
  }
  const { buttonReturned, gaveUp } = me.displayDialog(lead + '\\n\\n短码 ' + letters + '\\n\\n和你眼前网页上的短码一样，才点「允许」，以后这个浏览器不再问。公司里几个人共用的浏览器，请点「不允许」。', { withTitle: 'A2A-NET', buttons: ['不允许', '允许'], withIcon: 'caution', givingUpAfter: ${String(BOX_S)} })
  return gaveUp ? '' : buttonReturned
}`, name, letters, opens ? '1' : '0', Array.isArray(destinations) ? destinations.join(',') : (destinations ? 'codex' : ''), shows ? '1' : '0'], (BOX_S + 30) * 1000).then(out => out.trim() === '' ? undefined : out.trim() === '允许')
