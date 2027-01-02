/**
 * What Claude Code asks its user on this machine, so that the owner can answer on a page of their own as well. Beside such a question Claude Code runs `ask-hook.sh`,
 * which lays the question into ~/.a2a/asking and waits; the question stands in its window all the same, and whichever answer comes first counts. This side tells of
 * the question, hands the answer over, and takes the question away once it is over: the hook is not told when somebody answers in the window.
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { questionLine, questionsFrom } from '../lib/owner-asks.js'
import { claudeCodeLog, claudeCodeState, isThere } from './report.mjs'
import { since } from './say.mjs'

const pause = ms => new Promise(go => { setTimeout(go, ms) })
/** A question stands in the window at about the time its hook begins. A Claude Code that shows it only after its hooks have ended gets it back so soon. */
const SHOWN_MS = 10_000
/** The hook looks for the answer once a second; what the session got stands in its log a moment later, on a busy machine some seconds. */
const TAKEN_MS = 20_000
/** Refresh our `on.<pid>` mtime at most every 10 s so `hook.mjs` can tell a live reporter from a reused PID on Windows. */
const TOUCH_MS = 10_000

/** The questions of one call, each under its place. An option may come with a picture of what it leads to: that is for the window. */
const questionsOf = asked => questionsFrom((Array.isArray(asked) ? asked : []).map((one, n) => ({
  ...one, id: String(n), ...(Array.isArray(one?.options) && one.options.some(option => option?.preview !== undefined) ? { cut: true } : {}),
})))

/**
 * @param home - the home folder of the harnesses.
 * @param changed - called when a question has come or gone.
 * @param every - how long until it looks again, in ms.
 */
export function asking(home, changed, every = 1_000) {
  const dir = join(home, '.a2a', 'asking'), at = name => join(dir, name), here = at(`on.${String(process.pid)}`)
  /** By the number of the hook's process: what is asked, and since when its session waits for that, as Claude Code has it. */
  const open = new Map()
  let timer, touched = 0, running = false
  const standing = () => [...open.values()].filter(one => one.waits !== undefined)
  const drop = pid => { for (const end of ['json', 'answer', 'given']) try { rmSync(at(`${pid}.${end}`), { force: true }) } catch { /* not a file of ours */ } }
  const begin = pid => {
    const began = Math.trunc(statSync(at(`${pid}.json`)).mtimeMs), { session_id: session, tool_input: input } = JSON.parse(readFileSync(at(`${pid}.json`), 'utf8')), questions = questionsOf(input?.questions)
    return questions === undefined || typeof session !== 'string' ? undefined : { pid, session, input, questions, began, key: `${pid}-${String(began)}` }
  }
  /** Whether a question still stands. One that is asked while the session waits for something else already is answered in the window. */
  const stands = one => {
    const { status, statusUpdatedAt: its, pid } = claudeCodeState(home, one.session) ?? {}, waits = status === 'waiting' && isThere(pid)
    if (waits && Math.abs(its - one.began) < SHOWN_MS) one.waits ??= its
    return one.waits === undefined ? Date.now() - one.began < SHOWN_MS : waits && its === one.waits
  }
  const look = () => {
    const now = Date.now()
    if (running && Math.abs(now - touched) >= TOUCH_MS) {
      try {
        const atSec = now / 1_000
        utimesSync(here, atSec, atSec)
        touched = now
      } catch (error) {
        if (error?.code === 'ENOENT') {
          try { mkdirSync(dir, { recursive: true, mode: 0o700 }); writeFileSync(here, '', { mode: 0o600 }); touched = now } catch { /* best-effort */ }
        }
      }
    }
    const before = standing().map(one => one.key).join()
    let names = []
    try { names = readdirSync(dir) } catch { /* somebody has cleared it away: no hook can wait there */ }
    const pids = names.flatMap(name => /^(\d+)\.json$/.exec(name)?.[1] ?? [])
    for (const pid of open.keys()) if (!pids.includes(pid)) open.delete(pid)
    for (const pid of pids) {
      try {
        const one = open.get(pid) ?? begin(pid)
        if (one !== undefined && isThere(Number(pid)) && stands(one)) { open.set(pid, one); continue }
      } catch { /* not one, or gone in between */ }
      open.delete(pid); drop(pid)
    }
    if (standing().map(one => one.key).join() !== before) changed()
  }

  return {
    start() {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      if (process.platform !== 'win32') chmodSync(dir, 0o700)
      // Under names that stay the same over upgrades: this is what stands in Claude Code's settings.
      copyFileSync(fileURLToPath(new URL('./ask-hook.mjs', import.meta.url)), at('hook.mjs.new'))
      if (process.platform !== 'win32') chmodSync(at('hook.mjs.new'), 0o700)
      renameSync(at('hook.mjs.new'), at('hook.mjs'))
      if (process.platform !== 'win32') {
        copyFileSync(fileURLToPath(new URL('./ask-hook.sh', import.meta.url)), at('hook.new'))
        chmodSync(at('hook.new'), 0o700)
        renameSync(at('hook.new'), at('hook.sh'))
      }
      for (const name of readdirSync(dir)) if (/^on\.\d+$/.test(name) && !isThere(Number(name.slice(3)))) rmSync(at(name), { force: true })
      writeFileSync(here, '', { mode: 0o600 })
      touched = Date.now()
      running = true
      timer = setInterval(look, every)
      look()
    },
    end() { running = false; clearInterval(timer); rmSync(here, { force: true }) },
    /** What a session asks, as its row tells it. */
    of: id => standing().filter(one => id === `claude-code:${one.session}`).map(({ questions, began, key }) => ({ what: questionLine(questions), since: began, key, questions })),
    /** Hands an answer over. It is taken when the session's log says that these are the answers it got. */
    async answer(id, key, answers) {
      look()
      const one = standing().find(one => one.key === key && id === `claude-code:${one.session}`)
      if (one === undefined || existsSync(at(`${one.pid}.answer`))) return { ok: false, code: 'gone' }
      const { questions } = one.input, log = claudeCodeLog(home, one.session), size = statSync(log).size
      const given = Object.fromEntries(answers.flatMap(({ id: n, selected, custom }) => {
        const asked = questions[Number(n)], words = [...selected, ...(custom === undefined ? [] : [custom])]
        return asked === undefined || words.length === 0 ? [] : [[asked.question, words.join(', ')]]
      }))
      writeFileSync(at(`${one.pid}.given`), JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput: { ...one.input, answers: given } } } }), { mode: 0o600 })
      renameSync(at(`${one.pid}.given`), at(`${one.pid}.answer`))
      for (const end = Date.now() + TAKEN_MS; ; await pause(200)) {
        const got = since(log, size).find(row => row.toolUseResult?.questions?.[0]?.question === questions[0].question)?.toolUseResult.answers
        if (got !== undefined) return questions.every(({ question }) => got[question] === given[question]) ? { ok: true, taken: true } : { ok: false, code: 'gone' }
        // Asked after the look: the machine may have slept in between.
        if (Date.now() >= end) break
      }
      drop(one.pid)
      return { ok: false, code: 'failed' }
    },
  }
}
