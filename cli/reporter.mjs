/**
 * What `a2a-net user report` tells the home host of the sessions this machine's other harnesses run, for the owner's list there. With
 * `--interval` it goes on, and does what the owner asks of those sessions from the host: it reads a page of one, or (`--say`) types the
 * owner's words into its window. This program asks the host each time; the machine opens no port.
 */
import { gzipSync } from 'node:zlib'
import { eventsPageOf } from '../lib/session-events-page.js'
import { HARNESSES } from './report.mjs'
import { askForTerminal, processes, sayer, shownBy } from './say.mjs'

const HERE = '/__dsh_a2a/user/sessions'
/** So many questions for pages are worked on at once: on a slow line a long page does not hold up the next. */
const PAGES_AT_ONCE = 3
const pause = ms => new Promise(go => { setTimeout(go, ms) })

/**
 * @param o.call - asks the home as the owner's delegate: (method, path, body, ms, headers) gives its answer, and throws when the home cannot be asked.
 * @param o.fails - what a home that cannot be told of sessions at all leads to.
 * @param o.homeName - the home, as a person is told of it.
 * @param o.machine - this machine, `{ id, name }`.
 * @param o.home - which home folder of it this is (`homeNumber`).
 * @param o.files - that folder.
 * @param o.folder - where this client keeps what is its own.
 * @param o.says - whether the owner's words are typed into windows here.
 */
export function reporter({ call, fails, homeName, machine, home, files, folder, says }) {
  const log = text => { console.log(`${new Date().toISOString()} ${text}`) }
  let told = new Set(), packs = true
  /** What is long goes packed, a fifth of its size. A home of an earlier release cannot read that: it says so, and is not sent it again. */
  const send = async (path, body) => {
    if (packs) {
      const out = await call('POST', path, gzipSync(JSON.stringify(body)), 30_000, { 'Content-Encoding': 'gzip' })
      if (out.code !== 'malformed-body') return out
      packs = false
    }
    return await call('POST', path, JSON.stringify(body), 30_000)
  }

  /** Tell of the sessions once. @returns the home's answer, with what is missing in it. */
  const report = async () => {
    let except = '', all
    // One harness whose files cannot be read does not take the sessions of the others off the list.
    const rows = Object.entries(HARNESSES).flatMap(([harness, { sessions }]) => { try { return sessions(files) } catch (error) { except += `; not read: ${harness} (${error.message})`; return [] } })
    /** Whether the owner can speak in its window, or why not. */
    const voice = ({ why, pid }) => why === 'exited' ? { mute: 'exited' } : !says ? { mute: 'off' } : shownBy(pid, all ??= processes()) === undefined ? { mute: 'window' } : { say: true }
    const sessions = rows.map(({ pid, ...row }) => ({ ...row, ...voice({ ...row, pid }) }))
    told = new Set(sessions.map(row => row.id))
    const out = await send(HERE, { machine, home, sessions })
    // A host from before there were reports has the list for reading only.
    if (out.code === 'method') fails(`the host at ${homeName} is older than this program and takes no reports: upgrade it first`)
    for (const { at, field } of out.left ?? []) except += `; not taken: ${String(sessions[at]?.id)} (its ${field})`
    return { out, except }
  }

  /** The page of a session that is asked for. The newest says how the session stands at this moment. Where that cannot be read, what the home was told last stands. */
  const page = ({ session, id, ...asked }) => {
    const [harness, own] = session.split(':'), stands = () => { try { return HARNESSES[harness].sessions(files).find(row => row.id === session) } catch { return undefined } }
    // A session that has said nothing yet has no log.
    const path = HARNESSES[harness].log(files, own), found = path === undefined ? { events: [] } : eventsPageOf[harness](path, asked)
    const { state, why, since } = (asked.before === undefined ? stands() : undefined) ?? {}
    return state === undefined ? found : { ...found, now: { ...found.now, state, why, since } }
  }
  const say = says ? sayer(files, folder, log) : undefined

  /** Wait at the home for questions of one kind, and answer them one after the other. An older home knows of none, or of pages alone. */
  const serve = async (kind, every) => {
    for (;;) {
      const since = Date.now()
      const { ok, ask } = await call('GET', `${HERE}/asked?machine=${machine.id}&home=${home}${kind === 'say' ? '&for=say' : ''}`, undefined, 60_000).catch(() => ({}))
      if (ok !== true) { await pause(every * 1000); continue }
      // A home answers when there is a question, or after a while without one. If it says at once that there is none, it is not asked again at that speed.
      if (ask === undefined) { if (Date.now() - since < 1_000) await pause(1_000); continue }
      const words = ask.text !== undefined, bring = async body => { const out = await send(`${HERE}/asked`, { ask: ask.id, ...body }); if (out.ok !== true) throw new Error(String(out.error ?? out.code)) }
      try {
        await bring(!told.has(ask.session) ? {} : !words ? { page: page(ask) } : say === undefined ? {} : { said: await say(ask) })
      } catch (error) {
        // The owner is told at once that there is none, and whoever looks after this program why.
        log(`no ${words ? 'words into' : 'page of'} ${ask.session}: ${error.message}`)
        await bring({}).catch(() => undefined)
      }
    }
  }

  return {
    once: report,
    /** Again every so many seconds until it is stopped. It says something when the outcome changes, not every time. */
    async on(every) {
      for (let last, served = false; ; await pause(every * 1000)) {
        const now = await report().then(({ out, except }) => out.ok === true ? `${machine.name} (${machine.id}) reports to ${homeName} every ${String(every)} s${says ? ' and types what the owner says' : ''}${except}` : `not reported: ${String(out.error ?? out.code)}`, error => `not reported: ${String(error.cause?.code ?? error.message)}`)
        if (now !== last) log(now)
        last = now
        if (served || now.startsWith('not reported')) continue
        served = true
        for (let n = 0; n < PAGES_AT_ONCE; n++) void serve('page', every)
        if (says) void serve('say', every)
        // A Mac asks once whether this program may control its Terminal: now, not at the owner's first words.
        if (says && [...processes().values()].some(one => one.name === 'Terminal') && !await askForTerminal()) log('macOS has not let this program control the Terminal: allow it in System Settings, Privacy & Security, Automation')
      }
    },
  }
}
