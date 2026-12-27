/**
 * What `a2a-net user report` tells the home host of the sessions this machine's other harnesses run, for the owner's list there. With
 * `--interval` it goes on, and does what the owner asks of those sessions from the host: it reads a page of one, (`--say`) types the
 * owner's words into its window, or (`--open`) opens and controls held ACP sessions inside allowed folders. This program asks the host
 * each time; the machine opens no port.
 */
import { join } from 'node:path'
import { format } from 'node:util'
import { gzipSync } from 'node:zlib'
import { eventsPageOf, queuedOn, waitsOf } from '../lib/session-events-page.js'
import { IMAGE_PIECE_BYTES } from '../lib/session-images.js'
import { PICTURE_SWEEP_MS, sweepPictures } from '../lib/session-pictures.js'
import { HARNESSES, recentSessionFolders, startedIn } from './report.mjs'
import { collectFolders, heldSessionRow, insideAnyRoot } from './report-open.mjs'
import { askForTerminal, browserGate, noteSaid, processes, sayer, shownBy } from './say.mjs'

const HERE = '/__dsh_a2a/user/sessions'
/** So many questions for pages are worked on at once: on a slow line a long page does not hold up the next. */
const PAGES_AT_ONCE = 3
/** So many of the sessions opened here are told of, the latest first: a home takes 200 in all, and the windows have to find room. */
const HELD_TOLD = 100
/** How long the list of closed sessions holds. */
const CLOSED_AGAIN_MS = 30_000

/**
 * @param o.call - asks the home as the owner's delegate: (method, path, body, ms, headers, signal) gives its answer, and throws when the home cannot be asked.
 * @param o.fails - what a home that cannot be told of sessions at all leads to.
 * @param o.homeName - the home, as a person is told of it.
 * @param o.machine - this machine, `{ id, name }`.
 * @param o.home - which home folder of it this is (`homeNumber`).
 * @param o.files - that folder.
 * @param o.folder - where this client keeps what is its own.
 * @param o.says - whether the owner's words are typed into windows here.
 * @param o.openRoots - native realpaths of allowed folders when `--open` is enabled; undefined when off.
 * @param o.skip - names of folders: the home is not told of a window's session that was started in one of them, or below.
 */
export function reporter({ call, bytes, fails, homeName, machine, home, files, folder, says, openRoots, skip = [] }) {
  const log = text => { console.log(`${new Date().toISOString()} ${text}`) }
  let told = new Set(), packs = true, stopping = false, lastStatus
  let acp, doer, heldRowFn, readDoesFn
  const shutdown = new AbortController()
  const openOn = Array.isArray(openRoots) && openRoots.length > 0
  const letIn = says || openOn ? browserGate(folder, log, openOn) : undefined

  const pause = ms => new Promise(go => {
    if (stopping) { go(); return }
    const onStop = () => { clearTimeout(t); go() }
    const t = setTimeout(() => { shutdown.signal.removeEventListener('abort', onStop); go() }, ms)
    shutdown.signal.addEventListener('abort', onStop, { once: true })
  })

  /** What is long goes packed, a fifth of its size. A home of an earlier release cannot read that: it says so, and is not sent it again. */
  const send = async (path, body) => {
    if (packs) {
      const out = await call('POST', path, gzipSync(JSON.stringify(body)), 30_000, { 'Content-Encoding': 'gzip' }, shutdown.signal)
      if (out.code !== 'malformed-body') return out
      packs = false
    }
    return await call('POST', path, JSON.stringify(body), 30_000, undefined, shutdown.signal)
  }

  /** The sessions that were closed here, newest first. Every log of the harnesses is looked at for it, and while a session works there is a report each second. */
  let closed = [], lookedAt = 0
  const closedNow = open => {
    if (Date.now() - lookedAt >= CLOSED_AGAIN_MS) { closed = acp.closed(cwd => startedIn(cwd, skip)); lookedAt = Date.now() }
    return closed.filter(one => !open.has(one.id))
  }

  /** Tell of the sessions once. @returns the home's answer, with what is missing in it. */
  const report = async () => {
    let except = '', all
    // A session that somebody opened in a window again is that window's.
    acp?.reconcileNativeWindows()
    const held = acp === undefined ? [] : acp.list().sort((a, b) => b.mtimeMs - a.mtimeMs)
    const heldRows = held.slice(0, HELD_TOLD).map(s => heldSessionRow(files, s, acp, heldRowFn)), heldIds = new Set(heldRows.map(row => row.id))
    // One harness whose files cannot be read does not take the sessions of the others off the list.
    const rows = Object.entries(HARNESSES).flatMap(([harness, { sessions }]) => { try { return sessions(files, skip).filter(row => !heldIds.has(row.id)) } catch (error) { except += `; not read: ${harness} (${error.message})`; return [] } })
    /** Whether the owner can speak in its window, or why not. */
    const voice = ({ why, pid }) => why === 'exited' ? { mute: 'exited' } : !says ? { mute: 'off' } : shownBy(pid, all ??= processes()) === undefined ? { mute: 'window' } : { say: true }
    const sessions = [...heldRows, ...rows.map(({ pid, ...row }) => ({ ...row, ...voice({ ...row, pid }) }))]
    told = new Set(sessions.map(row => row.id))
    say?.settle(sessions)
    const images = says || openOn ? { images: true } : {}
    const payload = acp === undefined
      ? { machine, home, sessions, ...images }
      : { machine, home, sessions, ...images, opens: acp.installed(), folders: collectFolders(openRoots, held, recentSessionFolders(files, skip), { homeDir: files }), closed: closedNow(new Set([...held, ...rows.filter(row => row.why !== 'exited')].map(row => row.id))) }
    const out = await send(HERE, payload)
    // A host from before there were reports has the list for reading only.
    if (out.code === 'method') fails(`the host at ${homeName} is older than this program and takes no reports: upgrade it first`)
    for (const { at, field } of out.left ?? []) except += `; not taken: ${String(sessions[at]?.id)} (its ${field})`
    return { out, except }
  }

  /** The page of a session that is asked for. The newest says how the session stands at this moment, and what waits for it. Where that cannot be read, what the home was told last stands. */
  const page = ({ session, id, ...rest }) => {
    const asked = { ...rest, whose: place => say?.whose(session, place) }, newest = asked.before === undefined
    const [harness, own] = session.split(':')
    const held = acp?.list().find(row => row.id === session)
    const stands = () => { try { return HARNESSES[harness]?.sessions(files).find(row => row.id === session) } catch { return undefined } }
    // A session that has said nothing yet has no log.
    const path = held !== undefined ? acp.logOf(session) : HARNESSES[harness]?.log(files, own)
    const reader = eventsPageOf[harness], waits = waitsOf[harness]
    const { state, why, since, activeAt, model, effort, context } = newest ? held ?? stands() ?? {} : {}, working = state === 'working'
    // Read before the page: what is taken up in between stands in both then, not in neither. At rest nothing waits.
    const inLog = held === undefined && path !== undefined && (working || why === 'dialog') ? waits?.(path) ?? [] : []
    const queued = state === undefined || (held === undefined && waits === undefined) ? {} : { queued: queuedOn(held !== undefined ? acp.waiting(session) : say?.numbered(session, inLog) ?? inLog, asked) }
    const found = path === undefined || typeof reader !== 'function' ? { events: [] } : reader(path, asked)
    if (state === undefined) return found
    return { ...found, ...queued, now: { ...found.now, state, why, ...(held === undefined ? { since } : { since: working ? since : undefined, activeAt: working ? activeAt : undefined, model, effort, context }) } }
  }
  const fetchImage = (image, from) => bytes(`${HERE}/asked?machine=${machine.id}&home=${home}&image=${image}&from=${String(from)}`, IMAGE_PIECE_BYTES, shutdown.signal)
  const say = says || openOn ? sayer(files, folder, log, { letIn, says, acp: () => acp, fetchImage }) : undefined

  return {
    once: report,
    /** Again every so many seconds until it is stopped. It says something when the outcome changes, not every time. */
    async on(every) {
      let line = Promise.resolve(), soon = false, soonTimer, served = false
      const logStatus = now => { if (now !== lastStatus) { log(now); lastStatus = now } }

      if (says || openOn) {
        // What the owner sent more than a day ago is gone from here, also what an earlier start of this program had left.
        sweepPictures(folder)
        const sweep = setInterval(() => { sweepPictures(folder) }, PICTURE_SWEEP_MS)
        shutdown.signal.addEventListener('abort', () => { clearInterval(sweep) }, { once: true })
      }

      const startLoops = () => {
        if (served) return
        served = true
        for (let n = 0; n < PAGES_AT_ONCE; n++) void serve('page', every)
        if (says || openOn) void serve('say', every)
        if (openOn) void serve('does', every)
        // A Mac asks once whether this program may control its Terminal: now, not at the owner's first words.
        if (says && [...processes().values()].some(one => one.name === 'Terminal')) {
          void askForTerminal().then(ok => { if (!ok) log('macOS has not let this program control the Terminal: allow it in System Settings, Privacy & Security, Automation') })
        }
      }

      const reportOnce = async () => {
        if (stopping) return
        try {
          const { out, except } = await report()
          const opens = acp === undefined ? '' : `, opens ${acp.installed().join(' and ') || 'no session: neither agy nor claude-agent-acp was found'}`
          const now = out.ok === true
            ? `${machine.name} (${machine.id}) reports to ${homeName} every ${String(every)} s${says ? ' and types what the owner says' : ''}${opens}${except}`
            : `not reported: ${String(out.error ?? out.code)}`
          logStatus(now)
          if (!now.startsWith('not reported')) startLoops()
        } catch (error) {
          if (!stopping) logStatus(`not reported: ${String(error?.cause?.code ?? error?.message ?? error)}`)
        }
      }
      const tell = () => (line = line.then(reportOnce))
      const changed = () => {
        if (soon || stopping) return
        soon = true
        soonTimer = setTimeout(() => { soon = false; soonTimer = undefined; void tell() }, 1_000)
      }

      if (openOn) {
        const [{ AcpSessions }, harnessMod] = await Promise.all([import('../lib/acp-sessions.js'), import('../lib/harness-sessions.js')])
        heldRowFn = harnessMod.heldRow
        readDoesFn = harnessMod.readDoes
        const acpLog = { warn: (fmt, ...args) => { console.error(`${new Date().toISOString()} ${format(fmt, ...args)}`) } }
        acp = await AcpSessions.at({
          dir: join(folder, 'acp'),
          home: files,
          log: acpLog,
          changed,
          handed: (id, word) => say.handed(id, word),
          validateFolder: f => insideAnyRoot(f, openRoots, { homeDir: files }),
        })
        doer = new harnessMod.SessionsDoer(acp, acpLog)
        let signals = 0, ending
        const onSignal = () => {
          signals += 1
          if (signals >= 2) process.exit(1)
          stopping = true
          if (soonTimer !== undefined) { clearTimeout(soonTimer); soonTimer = undefined }
          shutdown.abort()
          const finishExit = () => { process.exit(0) }
          ending ??= Promise.resolve(acp?.end()).then(finishExit, finishExit)
        }
        for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, onSignal)
      }

      const bring = async (ask, body) => { const out = await send(`${HERE}/asked`, { ask: ask.id, ...body }); if (out.ok !== true) throw new Error(String(out.error ?? out.code)) }

      const handleDoes = async ask => {
        const what = readDoesFn(ask.does)
        if (what === undefined) {
          await bring(ask, { did: { ok: false, code: 'failed' } }).catch(() => undefined)
          return
        }
        if (what.do !== 'stop') {
          const closed = letIn?.(ask.browser)
          if (closed !== undefined) {
            await bring(ask, { did: { ok: false, code: closed.code, ...(closed.confirm !== undefined ? { confirm: closed.confirm } : {}) } }).catch(() => undefined)
            return
          }
        }
        const reqKey = typeof ask.request === 'string' ? ask.request : undefined
        const did = await doer.do(what, reqKey)
        if (what.do === 'open' || what.do === 'answer') {
          noteSaid(folder, {
            ...(reqKey !== undefined ? { request_id: reqKey } : {}),
            ...(ask.browser ? { browser: { name: ask.browser.name, mark: String(ask.browser.mark).slice(0, 8) } } : {}),
            do: what.do,
            ...(what.do === 'open' ? (did.ok && did.id !== undefined ? { session: did.id } : {}) : { session: what.session }),
            ok: did.ok,
            ...(did.ok ? {} : { code: did.code }),
          })
        }
        if (what.do === 'open' && did.ok) await tell()
        try { await bring(ask, { did }) } catch (error) {
          if (!stopping) log(`answer for ${what.do} not sent: ${error.message}`)
        }
      }

      /** Bring the page of a session, or what came of the words to one. */
      const handle = async ask => {
        const words = ask.text !== undefined
        try {
          await bring(ask, !told.has(ask.session) ? {} : !words ? { page: page(ask) } : say === undefined ? {} : { said: await say(ask) })
        } catch (error) {
          // The owner is told at once that there is none, and whoever looks after this program why.
          if (!stopping) log(`no ${words ? 'words into' : 'page of'} ${ask.session}: ${error.message}`)
          await bring(ask, {}).catch(() => undefined)
        }
      }

      /** Wait at the home for questions of one kind, and answer them one after the other (or concurrently for `does`). */
      const serve = async (kind, sec) => {
        const suffix = kind === 'say' ? '&for=say' : kind === 'does' ? '&for=does' : ''
        while (!stopping) {
          const since = Date.now()
          const { ok, ask } = await call('GET', `${HERE}/asked?machine=${machine.id}&home=${home}${suffix}`, undefined, 60_000, undefined, shutdown.signal).catch(() => ({}))
          if (stopping) break
          if (ok !== true) { await pause(sec * 1000); continue }
          // A home answers when there is a question, or after a while without one. If it says at once that there is none, it is not asked again at that speed.
          if (ask === undefined) { if (Date.now() - since < 1_000) await pause(1_000); continue }
          // By what is asked for, not by the line it came in: an earlier version of the home knows no `does`, and hands out questions for pages there.
          if (ask.does !== undefined) {
            void handleDoes(ask).catch(err => { if (!stopping) log(`action failed: ${err instanceof Error ? err.message : String(err)}`) })
            continue
          }
          const handled = handle(ask)
          // What is said to one session does not hold up what is said to another: a picture may be minutes on its way. `say` keeps the order within each.
          if (ask.text === undefined) await handled
        }
      }

      while (!stopping) {
        await tell()
        if (stopping) break
        await pause(every * 1000)
      }
      if (stopping && openOn) await new Promise(() => {})
    },
  }
}
