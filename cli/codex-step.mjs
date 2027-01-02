/**
 * Words into the turn at hand of Codex where no server can be asked for that, as in its desktop app. After each tool Codex runs the hooks its user has let it run, and its
 * model reads what such a one prints before it goes on. Ours (`codex-hook.mjs`) gives it one saying each time. The words lie in ~/.a2a/codex-hook, each in a file of its own:
 * in `wait` until a hook takes them, in `taken` until their row stands in the session's log. What its turn ends without goes into Codex' own line, by way of `moving`.
 * That line and the log have them under our number then, so they are never taken for the same words of somebody else. What a hook gives has none there: a row is theirs only if a hook gave
 * it after they left here, and it was not counted for the same words already.
 */
import { randomUUID } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { codexTurn } from '../lib/reported-chats.js'
import { asLogged, placesOf } from '../lib/said-words.js'
import { fromStep, inStep } from '../lib/session-chat-log.js'
import { askCodexStdio } from './codex-server.mjs'
import { codexOwnLine } from './session-delivery.mjs'

/** So long Codex lets the hook run, in seconds. */
const RUNS_S = 20
/** What the hook prints stands in the log once all the hooks of that tool have ended, and others may take minutes: nothing is brought back while the turn goes on. So long after it is over, or was stopped, nothing comes any more. */
const OVER_MS = 2_000
/** A turn whose log has stood still for so long has nobody any more who runs it. While the machine sleeps, which shows by a look that comes so late, nothing is written. */
const STILL_MS = 3_600_000, SLEPT_MS = 60_000
/** The hook takes nothing when this program has not been heard of for a minute. And so long after the last report its home knows of this machine: what waits here goes in only as long. */
const TOUCH_MS = 10_000, HEARD_MS = 900_000
const AGAIN_MS = 30_000
const NAME = /^([0-9a-f-]{36})\.([01])\.\d{13}\.(\d+)\.([0-9a-f-]{36})\.txt$/i

const folderOf = home => join(home, '.a2a', 'codex-hook'), settingsOf = home => join(home, '.codex', 'hooks.json')
const quoted = path => `'${path.replaceAll("'", "'\\''")}'`
/** What Codex runs. Its user lets exactly this line run, so it stays the same whatever this package changes. */
const lineOf = home => process.platform === 'win32' ? `cmd.exe /d /c "${join(folderOf(home), 'hook.cmd')}"` : `/bin/sh ${quoted(join(folderOf(home), 'hook.sh'))}`
const settings = home => existsSync(settingsOf(home)) ? JSON.parse(readFileSync(settingsOf(home), 'utf8')) : {}
const isOurs = (home, hook) => hook?.command === lineOf(home)
const standsIn = (home, all) => (all.hooks?.PostToolUse ?? []).some(group => group?.hooks?.some(hook => isOurs(home, hook)))

/** Lays the hook's program where that line looks for it. Where no words wait the line ends without starting Node. */
function layHook(home) {
  const dir = folderOf(home), windows = process.platform === 'win32', lay = (name, put) => { put(join(dir, `${name}.new`)); renameSync(join(dir, `${name}.new`), join(dir, name)) }
  for (const at of [dir, ...['wait', 'taken', 'moving'].map(name => join(dir, name))]) { mkdirSync(at, { recursive: true, mode: 0o700 }); if (!windows) chmodSync(at, 0o700) }
  lay('hook.mjs', to => copyFileSync(fileURLToPath(new URL('./codex-hook.mjs', import.meta.url)), to))
  lay(windows ? 'hook.cmd' : 'hook.sh', to => writeFileSync(to, windows
    ? `@echo off\r\nif not exist "%~dp0wait\\*.txt" exit /b 0\r\n"${process.execPath}" "%~dp0hook.mjs" "%~dp0."\r\n`
    : `cd "$(dirname "$0")" || exit 0\nset -- wait/*.txt\n[ -e "$1" ] || exit 0\nexec ${quoted(process.execPath)} hook.mjs .\n`))
}

/**
 * Puts the hook into Codex' settings (`on`), or takes it out again (`off`), and nothing else in them changes; there is a copy of how they were. Codex runs it once its user has let it.
 * @returns whether that changed anything, and the copy.
 */
export function codexHook(home, on) {
  const at = settingsOf(home), was = settings(home), { hooks = {} } = was
  if (typeof was !== 'object' || was === null || Array.isArray(was) || (hooks.PostToolUse !== undefined && !Array.isArray(hooks.PostToolUse))) throw new Error(`${at} is not as Codex writes it: nothing was changed`)
  if (on) layHook(home)
  if (standsIn(home, was) === on) return { changed: false }
  let n = Date.now(); while (existsSync(`${at}.before-a2a-net-${String(n)}`)) n += 1 // a copy never takes the place of another
  const copy = existsSync(at) ? `${at}.before-a2a-net-${String(n)}` : undefined
  if (copy !== undefined) copyFileSync(at, copy)
  const others = (hooks.PostToolUse ?? []).map(group => group?.hooks?.some(hook => isOurs(home, hook)) ? { ...group, hooks: group.hooks.filter(hook => !isOurs(home, hook)) } : group).filter(group => !(Array.isArray(group?.hooks) && group.hooks.length === 0))
  const ours = on ? [{ hooks: [{ type: 'command', command: lineOf(home), commandWindows: lineOf(home), timeout: RUNS_S, additionalContextLimit: 0 }] }] : []
  const { PostToolUse: _, ...rest } = hooks, all = [...others, ...ours]
  mkdirSync(join(home, '.codex'), { recursive: true })
  // Where that is a link, the file it leads to is changed, and the link stays; who may read it stays as well.
  const to = copy === undefined ? at : realpathSync(at), mode = copy === undefined ? 0o600 : statSync(to).mode & 0o777
  writeFileSync(`${to}.new`, `${JSON.stringify({ ...was, hooks: { ...rest, ...(all.length > 0 ? { PostToolUse: all } : {}) } }, null, 2)}\n`, { mode: 0o600 }); chmodSync(`${to}.new`, mode); renameSync(`${to}.new`, to)
  return { changed: true, copy }
}

/** Whether Codex runs the hook as things stand: `absent` from its settings, `trusted`, or how else Codex has it; undefined when it does not say. */
export async function codexHookStands(home, file) {
  try { if (!standsIn(home, settings(home))) return 'absent' } catch { return 'absent' }
  if (file === undefined) return undefined
  const out = await askCodexStdio(file, { ...process.env, CODEX_HOME: join(home, '.codex') }, 'hooks/list', { cwds: [folderOf(home)] }, 10_000)
  const found = out?.result?.data?.[0]?.hooks?.find(hook => isOurs(home, hook))
  return found === undefined ? undefined : found.enabled === false ? 'off' : found.trustStatus
}

/**
 * @param home - the home folder of the harnesses.
 * @param logOf - the log of a session by its number; undefined where it has none.
 * @param mine - whether words lie here under that number for this program. Another one of its kind may use the same folder.
 * @param read - hears where such words stand in the session's log.
 * @param moved - hears that they wait in Codex' own line from now on, under which number.
 * @param line - that line: `put(id, text, key)` puts words there under our number and gives `{ id }`, the one they have there, `{}` when nobody knows whether they arrived, undefined when they did not; `list(id)` gives `{ id, key }` of all that wait, undefined when it cannot be read.
 */
export function codexSteps(home, { logOf, mine, read, moved, typing = () => true, changed = () => undefined, log = () => undefined, line = codexOwnLine(home) }) {
  const dir = folderOf(home), file = one => join(dir, one.where, one.name)
  /** What a hook has taken: in which turn, and since when that is over. The rows that were counted already; what has gone in, whether or not its file could be taken away; what goes into Codex' line just now, or is not to go there again yet; and what went there. */
  const seen = new Map(), counted = new Set(), done = new Set(), busy = new Map(), went = new Map()
  let until = 0, touched = 0, looked = Date.now(), woke = 0, last = 0, line_ = Promise.resolve(), timer, told = { at: 0 }
  const clear = path => { try { unlinkSync(path) } catch { /* at the next look */ } }, finish = one => { done.add(one.key); clear(file(one)); changed() }
  const lies = where => {
    let names = []
    try { names = readdirSync(join(dir, where)) } catch { /* there is none yet */ }
    return names.sort().flatMap(name => {
      const [, id, kind, from, key] = NAME.exec(name) ?? []
      if (done.has(key)) { clear(join(dir, where, name)); return [] }
      return key !== undefined && mine(key) ? [{ name, where, id, from: Number(from), key, agents: kind === '1' }] : []
    })
  }
  const all = () => ['taken', 'moving', 'wait'].flatMap(lies), goes = (one, where, from = one.from) => { const name = one.name.split('.').map((part, n) => n === 3 ? from : part).join('.'); renameSync(file(one), join(dir, where, name)); return { ...one, name, from, where } }
  const wordsOf = one => fromStep(readFileSync(file(one), 'utf8')) ?? ''
  /** Where they stand in the log as said since they left here: under their number, or where a hook gave them in a row that is not counted for the same words already. */
  const placeOf = one => { const path = logOf(one.id), words = asLogged(wordsOf(one)); return path === undefined ? undefined : placesOf('codex', path, one.from, (text, hooked, key) => one.where === 'taken' ? hooked && text === words : key === one.key).find(place => !counted.has(`${one.id}:${String(place)}`)) }
  /** The turn a session is in, as long as somebody seems to run it. Where its log is too long to tell, it is the one that was `known`. */
  const runs = (id, known = '?') => { const path = logOf(id); return path === undefined || Date.now() - Math.max(statSync(path).mtimeMs, woke) > STILL_MS ? undefined : codexTurn(path, known)?.id }
  const isRead = one => {
    const place = placeOf(one)
    if (place === undefined) return false
    const words = wordsOf(one); counted.add(`${one.id}:${String(place)}`); read(one.key, place); seen.delete(one.key); finish(one)
    // Also after a new start that row is not the one of the same words which another hook of that tool took.
    if (one.where === 'taken') for (const other of lies('taken')) if (other.key !== one.key && other.id === one.id && other.from <= place && wordsOf(other) === words) goes(other, 'taken', place + 1)
    return true
  }
  const isIn = (one, queueId) => { seen.delete(one.key); went.set(one.key, queueId); moved(one.key, queueId); finish(one) }
  /** Out of `moving` they go only once it is known where they are: nothing is put there twice. */
  const settle = async (one, puts) => {
    if (puts) {
      const put = await line.put(one.id, wordsOf(one), one.key)
      if (put === undefined) goes(one, 'wait'); else if (put.id !== undefined) isIn(one, put.id); else seen.set(one.key, {})
      return
    }
    const there = await line.list(one.id), queued = there?.find(({ key }) => key === one.key), was = seen.get(one.key), turn = runs(one.id, was?.turn)
    // What a turn begins with is out of that line before it stands in the log: the hooks of its user's prompt may run in between.
    if (queued !== undefined) isIn(one, queued.id)
    else if (isRead(one) || there === undefined) return
    // After a new start they may have left only now.
    else if (was === undefined) seen.set(one.key, {})
    else if (turn === undefined || (was.turn !== undefined && turn !== was.turn)) { seen.delete(one.key); goes(one, 'wait') }
    // The turn counts from the second look on: what was still on its way at the first one is in that line by then.
    else seen.set(one.key, { looked: true, turn: was.looked && turn })
  }
  const moves = (one, puts = false) => {
    line_ = line_.then(() => settle(one, puts)).catch(error => { log(`words for codex:${one.id} are not in its line yet: ${error instanceof Error ? error.message : String(error)}`) }).finally(() => { busy.set(one.key, { until: Date.now() + AGAIN_MS }) })
    busy.set(one.key, { until: Infinity, done: line_ })
  }
  const look = () => {
    const now = Date.now()
    if (now - looked > SLEPT_MS) woke = now
    looked = now
    if (!typing()) until = 0
    const may = now < until
    try {
      if (!may) { rmSync(join(dir, 'on'), { force: true }); touched = 0 } else if (Math.abs(now - touched) >= TOUCH_MS) { writeFileSync(join(dir, 'on'), '', { mode: 0o600 }); touched = now }
      for (const one of lies('taken')) {
        // The names of others may have changed with it.
        if (isRead(one)) return look()
        const turn = runs(one.id, seen.get(one.key)?.turn), was = seen.get(one.key) ?? { turn }
        if (was.turn === '?') was.turn = turn
        if (turn === undefined || turn !== was.turn) was.over ??= now
        seen.set(one.key, was)
        if (now - was.over >= OVER_MS) { goes(one, 'wait'); seen.delete(one.key) }
      }
      if (!may) return
      const free = one => !(busy.get(one.key)?.until > now)
      for (const one of lies('moving')) if (free(one)) moves(one)
      for (const one of lies('wait')) if (free(one) && logOf(one.id) !== undefined && runs(one.id) === undefined) moves(goes(one, 'moving', statSync(logOf(one.id)).size), true)
    } catch (error) { if (error?.code !== 'ENOENT') log(`the words for a step of Codex could not be looked at: ${error instanceof Error ? error.message : String(error)}`) }
  }
  return {
    start() {
      // Words that were still being written when this program was ended were never told of as laid.
      try { for (const name of readdirSync(join(dir, 'wait'))) if (name.endsWith('.txt.new') && Date.now() - statSync(join(dir, 'wait', name)).mtimeMs > 60_000) clear(join(dir, 'wait', name)) } catch { /* there is none yet */ }
      try { if (standsIn(home, settings(home))) layHook(home) } catch (error) { log(`the hook of Codex could not be laid: ${error instanceof Error ? error.message : String(error)}`) }
      timer = setInterval(look, 1_000); look()
    },
    /** The home has heard of this machine, and what may not go in any more has been taken back. */
    goOn() { until = Date.now() + HEARD_MS; look() },
    end() { clearInterval(timer); rmSync(join(dir, 'on'), { force: true }) },
    look,
    /** Whether Codex runs the hook. It is asked again once its settings have changed. */
    async hooked(program) {
      const stamp = ['hooks.json', 'config.toml'].map(name => { const stat = statSync(join(home, '.codex', name), { throwIfNoEntry: false }); return `${String(stat?.mtimeMs)}:${String(stat?.size)}` }).join()
      if (told.stamp !== stamp && Date.now() - told.at >= TOUCH_MS) { const is = await codexHookStands(home, program); told = { at: Date.now(), ...(is === undefined ? {} : { stamp }), is } }
      return told.is === 'trusted'
    },
    /** Lays words for the next step of a session, under a number that `mine` knows already. `from`: so long its log was. */
    lay(id, key, text, from, agents) {
      last = Math.max(Date.now(), last + 1)
      if (!existsSync(join(dir, 'wait'))) { layHook(home); touched = 0 }
      const at = join(dir, 'wait', `${id}.${agents ? '1' : '0'}.${String(last)}.${String(from)}.${key}.txt`)
      writeFileSync(`${at}.new`, inStep(text, agents), { mode: 0o600 }); renameSync(`${at}.new`, at)
      look()
    },
    newKey: randomUUID,
    /** The numbers of what waits here for a session, or is on its way from here. */
    waiting(id) { look(); return all().filter(one => one.id === id).map(one => one.key) },
    /** @returns whether they came back, undefined when nobody can tell; or `{ queueId }` of what is not here: the number it has in Codex' own line. */
    async recall(key) {
      const end = Date.now() + 5_000
      for (let was = false; ; was = true, await pause(100)) {
        await busy.get(key)?.done
        look()
        const one = all().find(one => one.key === key)
        if (one === undefined) return was && !went.has(key) ? false : { queueId: went.get(key) ?? key }
        // A hook that comes at the same moment finds them, or this does.
        if (one.where === 'wait') try { unlinkSync(file(one)); changed(); return true } catch { /* it may still be there */ }
        if (Date.now() >= end) return undefined
      }
    },
  }
}
