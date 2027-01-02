/**
 * What `a2a-net user report` tells the home host of the sessions this machine's other harnesses run, for the owner's list there. With
 * `--interval` it goes on, and does what the owner asks of those sessions from the host: it reads a page of one, (`--say`) types the
 * owner's words into its window and hands over their answer to what Claude Code (`asked.mjs`) or Antigravity (`asked-agy.mjs`) asks there, (`--send-to`) types them into Claude Code's window or hands them to the native client on Windows or macOS, and to Codex
 * their answer to what it asks (`asked-codex.mjs`), (`--files`) gives a file of a session (`files.mjs`), or (`--open`) opens and controls held ACP
 * sessions inside allowed folders. This program asks the host each time; the machine opens no port.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { format } from 'node:util'
import { gzipSync } from 'node:zlib'
import { additionalSessions } from '../lib/report-limits.js'
import { detectSystem } from '../lib/machine.js'
import { createMachineSampler, findRootPidsByName, readSystemProcesses, sumSharedGroupMiB, sumSubtreeMiB } from '../lib/machine-stats.js'
import { eventsPageOf, queuedOn, waitsOf } from '../lib/session-events-page.js'
import { IMAGE_PIECE_BYTES } from '../lib/session-images.js'
import { PICTURE_SWEEP_MS, sweepPictures } from '../lib/session-pictures.js'
import { asking } from './asked.mjs'
import { agyAsks, answerAntigravity, askedOf } from './asked-agy.mjs'
import { answerCodex } from './asked-codex.mjs'
import { closedWindows } from './closed-windows.mjs'
import { codexSteps } from './codex-step.mjs'
import { filesHere } from './files.mjs'
import { goalAsked, standingGoals } from './goals.mjs'
import { sessionLets } from './lets.mjs'
import { windowModels } from './model.mjs'
import { HARNESSES, recentSessionFolders, reportSources, startedIn } from './report.mjs'
import { collectFolders, heldSessionRow, insideAnyRoot } from './report-open.mjs'
import { browserGate, noteSaid, processes, sayer, shownBy, since, terminalAsker } from './say.mjs'
import { windowsProcesses, WINDOWS_PROCS_TIMEOUT_MS } from './windows-console.mjs'

const HERE = '/__dsh_a2a/user/sessions'
/** The version this program runs, not the one that lies on the disk by now: read once, when it starts. */
const { version: VERSION } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
/** So many questions for pages are worked on at once: on a slow line a long page does not hold up the next. */
const PAGES_AT_ONCE = 3
/** And so many for files, which are longer still. */
const FILES_AT_ONCE = 3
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
 * @param o.shows - whether files of the sessions are given to the home.
 * @param o.openRoots - native realpaths of allowed folders when `--open` is enabled; undefined when off.
 * @param o.sources - validated discovery sources. Held ACP sessions are managed separately.
 * @param o.sendTo - explicit opt-in for native client text delivery, independent from `--say`.
 * @param o.skip - names of folders: the home is not told of a window's session that was started in one of them, or below.
 */
export function reporter({ call, bytes, fails, homeName, machine, home, files, folder, says, shows = false, openRoots, skip = [], sources = reportSources(), sendTo = [], detectOs = detectSystem, makeSampler = createMachineSampler }) {
  const log = text => { console.log(`${new Date().toISOString()} ${text}`) }
  let told = new Set(), packs = true, stopping = false, lastStatus
  /** Whether the home has answered a report of this program: until then it cannot be told what was closed to an agent while none ran here. */
  let isHeard = false
  let acp, doer, heldRowFn, readDoesFn, questions, statsSampler, statsInit, daemonMode = false
  const shutdown = new AbortController()
  const ensureSampler = async () => {
    if (statsSampler !== undefined) return statsSampler
    statsInit ??= Promise.resolve(detectOs()).then(system => {
      if (stopping) return undefined
      statsSampler = makeSampler({
        system,
        ...(process.platform === 'win32' ? { timeoutMs: WINDOWS_PROCS_TIMEOUT_MS } : {}),
        includeProcesses: true,
        readProcesses: ms => readSystemProcesses(system, ms, process.platform === 'win32' ? windowsProcesses : undefined),
      })
      if (daemonMode) statsSampler.start()
      return statsSampler
    })
    return await statsInit
  }
  const windowProcesses = () => { try { return processes() } catch { return new Map() } }
  const readers = new Map(), resolvedReaders = new Map()
  const readerFor = async name => {
    const source = HARNESSES[name]
    if (!readers.has(name)) {
      const opening = Promise.resolve(source.open ? source.open() : source).then(r => { resolvedReaders.set(name, r); return r })
      readers.set(name, opening)
    }
    return await readers.get(name)
  }
  const openOn = Array.isArray(openRoots) && openRoots.length > 0
  const hasHeldFile = existsSync(join(folder, 'held-queue.json'))
  const speaking = says || openOn || sendTo.length > 0
  const letIn = speaking || hasHeldFile ? browserGate(folder, log, openOn, sendTo, says, shows) : undefined
  let routes = new Map(), works = new Map(), goalCapable = new Set(), triggerChanged
  const agy = agyAsks(files), shut = closedWindows(files, folder, skip), lets = sessionLets(folder)
  /** Nothing is typed into a console of Windows any more as soon as somebody has put this file here. */
  const typing = () => !existsSync(join(folder, 'no-typing'))
  /** How many of them go into a console window. */
  const typedInto = ways => [...ways.values()].filter(way => way.console !== undefined).length
  const given = shows ? { files: true } : {}, once = get => { let got; return () => got ??= get?.() }
  /** What can be done with a session beside a box that asks its user for leave: Escape would answer that, and so would the keys for a list that does not open there. */
  const beside = ways => ({ ...ways, stop: 'dialog', ...(ways.model === undefined ? {} : { model: 'dialog' }) })
  /** Attach standing goal state (`goal`) and eligibility (`goals: true`) to rows that support it: Codex via native `codex queue` and Mac window-typed Claude Code / Antigravity. */
  const goalOn = (row, eligible) => goals === undefined ? row : { ...row, ...(eligible ? { goals: true } : {}), ...goals.of(row.id) }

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
    const heldRows = held.slice(0, HELD_TOLD).map(s => ({ ...heldSessionRow(files, s, acp, heldRowFn), ...given })), heldIds = new Set(heldRows.map(row => row.id))
    // One harness whose files cannot be read does not take the sessions of the others off the list.
    const next = new Map(), standing = new Map()
    const discovered = await Promise.all(sources.map(async harness => {
      try {
        const reader = await readerFor(harness), found = await reader.sessions(files, skip, undefined, { log }), windows = reader.windows?.(files, found)
        if (windows !== undefined) standing.set(harness, windows)
        const rows = found.filter(row => !heldIds.has(row.id))
        let piDeliveryVerified, codexRouteReady
        if (sendTo.includes(harness)) {
          try {
            const { nativeRoutes } = await import('./session-delivery.mjs')
            const found = await nativeRoutes(harness, rows, { home: files, reader, skip, typing, current: id => !stopping && routes.has(id), steps })
            for (const [id, send] of found) next.set(id, send)
            if (harness === 'pi-web') piDeliveryVerified = found.size > 0
            if (harness === 'codex' && found.size > 0) codexRouteReady = true
          } catch {
            if (harness === 'codex') codexRouteReady = false
            except += '; delivery unavailable: ' + harness + (harness === 'codex' ? ' (set A2A_CODEX_BIN to the absolute path of a Codex executable supporting "queue")' : '')
          }
        }
        // Without a way in, what Codex asks can only be answered where it runs.
        const canRenameIndexed = speaking && (says || sendTo.includes(harness)) && (
          harness === 'codex'
            ? typing() && (codexRouteReady !== undefined ? codexRouteReady : await (await import('./session-delivery.mjs')).codexRenameBinary(files) !== undefined)
            : harness === 'pi-web'
              ? (piDeliveryVerified !== undefined ? piDeliveryVerified : await (await import('./session-delivery.mjs')).piRenameAvailable(files, reader).catch(() => undefined) !== undefined)
              : false
        )
        return rows.map(row => {
          const way = next.get(row.id)
          const renameWindow = way?.console !== undefined && row.why !== 'dialog' && row.why !== 'exited' && !row.boxed
          const renamed = canRenameIndexed || renameWindow ? { rename: true } : {}
          const built = way === undefined
            ? { ...row, ...given, waiting: row.waiting?.map(({ key, questions, ...matter }) => matter), ...renamed }
            : way.console !== undefined && row.why === 'dialog' && !row.boxed
              ? { ...row, ...given, mute: 'dialog', ...renamed }
              : { ...row, ...given, say: true, ways: way.console !== undefined && row.boxed ? beside(way.ways) : way.ways, ...(way.console === undefined ? { delivery: 'native', ...(way.images === true ? { images: true } : {}) } : {}), ...renamed }
          return row.harness === 'codex' ? goalOn(built, way !== undefined && way.console === undefined) : built
        })
      } catch (error) {
        except += '; not read: ' + harness + (HARNESSES[harness].indexed ? '' : ' (' + error.message + ')')
        return []
      }
    }))
    const extra = [], rows = []
    discovered.forEach((list, i) => {
      if (HARNESSES[sources[i]].indexed) extra.push(list)
      else rows.push(...list)
    })
    // Sample machine CPU/memory/processes every 15 minutes (5s timeout, fail-soft).
    // In daemon mode (`on()`), reporting NEVER waits on OS detection or sampling: read latest() synchronously, omit until ready.
    let sample
    if (daemonMode) {
      if (statsSampler !== undefined) {
        statsSampler.triggerIfDue()
        sample = statsSampler.latest()
      }
    } else {
      const sampler = await ensureSampler().catch(() => undefined)
      if (sampler !== undefined) sample = await sampler.sampleIfDue()
    }
    const procMap = sample?.processes ?? new Map()
    const ownSessionRoots = new Set([
      ...held.filter(s => s.running && typeof s.pid === 'number' && s.pid > 0).map(s => s.pid),
      ...rows.filter(r => r.why !== 'exited' && typeof r.pid === 'number' && r.pid > 0).map(r => r.pid),
    ])
    const measuredMemory = pid => {
      if (procMap.size === 0 || typeof pid !== 'number' || pid <= 0) return undefined
      const mib = sumSubtreeMiB(procMap, pid, ownSessionRoots)
      return mib === undefined ? undefined : { mib, how: 'measured' }
    }
    const heldRowsWithMem = heldRows.map((row, idx) => {
      const s = held[idx]
      const mem = s?.running ? measuredMemory(s.pid) : undefined
      return mem === undefined ? row : { ...row, memory: mem }
    })
    /** Attach shared process memory to Codex and Pi Web rows (same group counted once by consumers). */
    const withSharedMemory = list => {
      if (procMap.size === 0 || list.length === 0) return list
      const harness = list[0]?.harness
      if (harness === 'pi-web') {
        const srv = resolvedReaders.get('pi-web')?.piServer(files)
        if (srv === undefined) return list
        const mib = sumSharedGroupMiB(procMap, [srv.pid, srv.nextPid])
        if (mib === undefined) return list
        const memory = { mib, how: 'shared', group: `pi-web:${machine.id}:${home}` }
        return list.map(row => ({ ...row, memory }))
      }
      if (harness === 'codex') {
        const roots = findRootPidsByName(procMap, 'codex')
        if (roots.length === 0) return list
        const mib = sumSharedGroupMiB(procMap, roots)
        if (mib === undefined) return list
        const memory = { mib, how: 'shared', group: `codex:${machine.id}:${home}` }
        return list.map(row => ({ ...row, memory }))
      }
      return list
    }
    // Recalling or clearing held/expired messages never types into any window or needs an online native server, so keep `recall` open whenever held items exist.
    const withHeldRecall = row => {
      if ((say?.heldQueued(row.id).length ?? 0) === 0) return row
      const stuck = row.state === 'working' ? undefined : say.heldStuck(row.id)
      return { ...row, ...(row.mute === 'window' && !typing() ? { mute: 'off' } : {}), ways: { ...(row.ways ?? {}), recall: true }, ...(stuck === undefined ? {} : { stuck }) }
    }
    const extraWithMem = extra.map(list => withSharedMemory(list).map(withHeldRecall))
    /** Whether the owner can speak in its window, or why not. */
    const voice = ({ harness, why, pid, boxed }) => {
      if (why === 'exited' || !says || !typing() || process.platform === 'win32') return { mute: why === 'exited' ? why : 'off' }
      const by = shownBy(pid, all ??= windowProcesses())
      if (by === undefined) return { mute: 'window' }
      if (by.name === 'Terminal' && !terminals.answers()) return { mute: 'access' }
      if (why === 'dialog' && !boxed) return { mute: 'dialog' }
      // At a box that asks for leave words wait until it is gone. Escape, or a name, would answer it.
      return { say: true, ...(boxed ? { ways: beside(HARNESSES[harness].ways) } : { ways: HARNESSES[harness].ways, rename: true }), ...(process.platform !== 'win32' && (harness === 'claude-code' || harness === 'antigravity') ? { goals: true } : {}) }
    }
    const ended = shut.look(standing, new Set([...rows, ...held].map(row => row.id)))
    works = new Map([...rows, ...ended].map(row => [row.id, once(row.works)]))
    agy.told(rows)
    const sessions = [...heldRowsWithMem, ...rows.map(({ pid, boxed, ...row }) => {
      const mem = row.why === 'exited' ? undefined : measuredMemory(pid)
      const withMem = mem === undefined ? row : { ...row, memory: mem }
      if (withMem.say === true) return withHeldRecall(withMem)
      const heard = sendTo.includes(withMem.harness) ? { mute: withMem.why === 'dialog' || withMem.why === 'exited' ? withMem.why : withMem.harness === 'claude-code' ? 'window' : 'off' } : voice({ ...withMem, pid, boxed })
      // Antigravity's windows are answered with keys: only where words can be typed as well.
      const asked = [...(questions?.of(withMem.id) ?? []), ...askedOf(withMem.asks?.(), heard.mute === 'dialog')]
      const built = { ...withMem, ...shut.at(withMem), ...(asked.length > 0 ? { waiting: [...asked, ...(withMem.waiting ?? [])].slice(0, 16) } : {}), ...heard }
      const withGoal = built.harness === 'claude-code' || built.harness === 'antigravity' ? goalOn(built, built.goals === true) : built
      return withHeldRecall(withGoal)
    })]
    const images = speaking ? { images: true } : {}
    const statsField = sample?.stats !== undefined ? { stats: { ...sample.stats, versions: { reporter: VERSION } } } : {}
    const payload = acp === undefined
      ? { machine, home, sessions, ...images, renames: true, lets: lets.list(), ...statsField }
      : { machine, home, sessions, ...images, renames: true, lets: lets.list(), ...statsField, opens: acp.installed(), folders: collectFolders(openRoots, held, recentSessionFolders(files, skip), { homeDir: files }), closed: closedNow(new Set([...held, ...rows.filter(row => row.why !== 'exited')].map(row => row.id))) }
    const included = additionalSessions(payload, extraWithMem)
    sessions.push(...included)
    const omitted = extraWithMem.reduce((n, list) => n + list.length, 0) - included.length
    if (omitted) except += '; report full: ' + omitted + ' indexed sessions left out'
    sessions.push(...additionalSessions(payload, [ended.map(row => withHeldRecall({ ...row, ...given }))]))
    const candidates = new Set(sessions.map(row => row.id))
    for (const id of told) if (!candidates.has(id)) told.delete(id)
    for (const id of routes.keys()) if (!candidates.has(id) || !next.has(id)) routes.delete(id)
    say?.settle(sessions)
    const out = await send(HERE, payload)
    // A host from before there were reports has the list for reading only.
    if (out.code === 'method') fails(`the host at ${homeName} is older than this program and takes no reports: upgrade it first`)
    for (const { at, field } of out.left ?? []) {
      except += `; not taken: ${String(sessions[at]?.id)} (its ${field})`
      candidates.delete(sessions[at]?.id)
    }
    if (out.ok === true) {
      told = candidates
      routes = new Map([...next].filter(([id]) => told.has(id)))
      goalCapable = new Set(sessions.filter(row => row.goals === true && told.has(row.id)).map(row => row.id))
      // What the owner has closed to an agent while this machine could not be reached is closed before anything else goes in.
      for (const one of Array.isArray(out.close) ? out.close : []) close(one)
      if (!isHeard) { isHeard = true; acp?.resumeQueued() }
      try { lets.seen(told) } catch (error) { log(`which sessions are open to an agent could not be written down: ${error instanceof Error ? error.message : String(error)}`) }
      // Held owner words flush strictly before standing goals when a session comes to rest.
      const flushed = say?.flushHeld(sessions) ?? []
      if ([...routes.keys()].some(id => id.startsWith('codex:'))) void Promise.allSettled(flushed).then(() => { steps?.goOn() })
      goals?.look(sessions.filter(row => told.has(row.id)))
    } else { routes.clear(); goalCapable.clear() }
    return { out, except }
  }

  /** Closes a session to an agent, as the home says: not one that has been opened anew since `at`. What waits there of its words comes back with `flushHeld`. */
  const close = ({ session, agent, at }) => {
    if (typeof session !== 'string' || typeof agent !== 'string' || !Number.isSafeInteger(at)) return
    try { lets.close(session, agent, at) } catch (error) { log(`${session} could not be closed to an agent: ${error instanceof Error ? error.message : String(error)}`) }
  }

  /** The page of a session that is asked for. The newest says how the session stands at this moment, and what waits for it. Where that cannot be read, what the home was told last stands. */
  const page = async ({ session, id, ...rest }) => {
    const asked = { ...rest, whose: place => say?.whose(session, place) }, newest = asked.before === undefined
    const [harness, own] = session.split(':')
    const held = acp?.list().find(row => row.id === session)
    const source = held === undefined ? await readerFor(harness) : undefined
    const stands = async () => { try { return (await source.sessions(files, skip, own)).find(row => row.id === session) } catch { return undefined } }
    const liveRow = newest && held === undefined ? await stands() : undefined
    if (!told.has(session)) return undefined
    const path = held !== undefined ? acp.logOf(session) : source.log(files, own)
    if (path === undefined && HARNESSES[harness]?.indexed) return undefined
    const reader = eventsPageOf[harness], waits = waitsOf[harness]
    const { state, why, since, activeAt, model, effort, context } = newest ? held ?? liveRow ?? {} : {}, working = state === 'working'
    // Read before the page: what is taken up in between stands in both then, not in neither. At rest nothing waits unless Codex holds a queue on disk.
    const route = routes.get(session)
    let queued = {}
    if (state !== undefined || (newest && (harness === 'claude-code' || harness === 'antigravity' || harness === 'pi-web'))) {
      if (held !== undefined) {
        queued = { queued: queuedOn(acp.waiting(session), asked) }
      } else if (route?.listQueue !== undefined) {
        const qids = await route.listQueue().catch(() => undefined)
        if (qids !== undefined) queued = { queued: queuedOn(say?.queuedIds(session, qids) ?? []) }
      } else if (harness === 'claude-code' || harness === 'antigravity' || harness === 'pi-web') {
        const inLog = waits !== undefined && path !== undefined && (working || why === 'dialog') ? waits(path) ?? [] : []
        const numbered = say?.numbered(session, inLog) ?? inLog
        const heldItems = say?.heldQueued(session) ?? []
        if (state !== undefined ? (waits !== undefined || heldItems.length > 0 || speaking) : heldItems.length > 0) queued = { queued: queuedOn([...numbered, ...heldItems], asked) }
      } else if (waits !== undefined) {
        const inLog = path !== undefined && (working || why === 'dialog') ? waits(path) ?? [] : []
        queued = { queued: queuedOn(say?.numbered(session, inLog) ?? inLog, asked) }
      }
    }
    const found = path === undefined || typeof reader !== 'function' ? { events: [] } : reader(path, asked)
    if (state === undefined) return { ...found, ...queued }
    return { ...found, ...queued, now: { ...(models?.now(session, found.now) ?? found.now), state, why, ...(held === undefined ? { ...goalOf(session), since } : { since: working ? since : undefined, activeAt: working ? activeAt : undefined, model, effort, context }) } }
  }
  /** What the goal of a session is; nothing where that cannot be read, and the page is given all the same. */
  const goalOf = session => { try { return goals?.words(session) } catch (error) { log(`the goal of ${session} is not on its page: ${error instanceof Error ? error.message : String(error)}`); return undefined } }
  const logFor = session => {
    const [harness, own] = session.split(':')
    return resolvedReaders.get(harness)?.log?.(files, own)
  }
  /** What a session has here: the folders it works in, its log and the reader for that. */
  const placesOf = session => {
    const [harness, own] = session.split(':'), held = acp?.list().find(row => row.id === session), log = held !== undefined ? acp.logOf(session) : logFor(session)
    // Antigravity keeps what a conversation makes beside its log.
    return { folders: [held !== undefined ? held.folder : works.get(session)?.() ?? resolvedReaders.get(harness)?.folder?.(own), harness === 'antigravity' && log !== undefined ? join(log, '..', '..', '..') : undefined], log, read: eventsPageOf[harness] }
  }
  const fileOf = shows ? filesHere({ home: files, folder, of: placesOf }) : undefined
  const fetchImage = (image, from) => bytes(`${HERE}/asked?machine=${machine.id}&home=${home}&image=${image}&from=${String(from)}`, IMAGE_PIECE_BYTES, shutdown.signal)
  const terminals = terminalAsker(log, shutdown.signal)
  const say = speaking || hasHeldFile ? sayer(files, folder, log, { letIn, lets, says, typing, terminals, acp: () => acp, fetchImage, native: id => routes.get(id)?.console === undefined ? routes.get(id) : undefined, consoles: id => typing() ? routes.get(id)?.console : undefined, logOf: logFor, onChanged: () => triggerChanged?.(), goesOn: id => goals?.goesOn(id) }) : undefined
  /** Words for the turn at hand of Codex, where no server takes them in. */
  const steps = sendTo.includes('codex') ? codexSteps(files, { ...say.laid, logOf: id => logFor(`codex:${id}`), typing, changed: () => triggerChanged?.(), log }) : undefined
  const wordsOf = one => { const said = (one.data.message ?? one.data).content; return typeof said === 'string' ? said : (said ?? []).map(part => part.type === 'reasoning' ? '' : (part.text ?? '')).join('\n') }
  /** What a person said to a session at a byte offset of its log. */
  const saidAt = (session, place) => {
    const path = logFor(session), [one] = path === undefined ? [] : eventsPageOf[session.split(':')[0]](path, { before: place + 1, limit: 1, chars: Infinity }).events
    return one?.seq === place ? wordsOf(one) : undefined
  }
  /** What stands in the log of a session behind a byte offset: last visible assistant answer, whether a real person spoke since, whether it was stopped by Esc, and whether an error row was recorded. */
  const after = (session, place) => {
    const { log, read } = placesOf(session), events = (log === undefined || typeof read !== 'function' ? [] : read(log, { limit: 40, chars: Infinity, said: true }).events).filter(one => one.seq > place)
    const isInterrupt = one => one.type === 'user/message' && /^\[Request interrupted by user/.test(wordsOf(one))
    const persons = events.filter(one => one.type === 'user/message' && one.data?.source?.kind !== 'host' && !isInterrupt(one))
    const answer = events.findLast(one => one.type === 'assistant/message' && wordsOf(one).trim() !== '')
    let agyCanceled = false, errored = false
    if (log !== undefined) {
      if (session.startsWith('antigravity:')) {
        for (const row of since(log, place)) {
          if (row.type === 'USER_INPUT') { agyCanceled = false; errored = false }
          else if (row.status === 'CANCELED') agyCanceled = true
          else if (row.type === 'ERROR_MESSAGE') errored = true
        }
      } else if (session.startsWith('claude-code:')) {
        for (const row of since(log, place)) {
          if (row.type === 'user') errored = false
          else if (row.isApiErrorMessage === true) errored = true
        }
      }
    }
    const stopped = agyCanceled || (events.at(-1) !== undefined && isInterrupt(events.at(-1)))
    return { answer: answer && wordsOf(answer), person: persons.length > 0, stopped, errored }
  }
  let onGoalRecheck
  const goals = speaking && say !== undefined ? standingGoals(folder, log, { say, letIn, placeOf: say.placeOf, saidAt, after, canGoal: id => goalCapable.has(id), hasHeld: id => say.hasHeld(id), recheck: () => onGoalRecheck?.() }) : undefined
  const models = say === undefined ? undefined : windowModels(folder, { say, logOf: logFor })

  return {
    once: report,
    /** Again every so many seconds until it is stopped. It says something when the outcome changes, not every time. */
    async on(every) {
      daemonMode = true
      void ensureSampler().catch(() => undefined)
      let line = Promise.resolve(), soon = false, soonTimer, served = false
      const logStatus = now => { if (now !== lastStatus) { log(now); lastStatus = now } }

      if (says || openOn || sendTo.includes('claude-code') || sendTo.includes('pi-web')) {
        // What the owner sent more than a day ago is gone from here, also what an earlier start of this program had left.
        sweepPictures(folder)
        const sweep = setInterval(() => { sweepPictures(folder) }, PICTURE_SWEEP_MS)
        shutdown.signal.addEventListener('abort', () => { clearInterval(sweep) }, { once: true })
      }

      const startLoops = () => {
        if (served) return
        served = true
        for (let n = 0; n < PAGES_AT_ONCE; n++) void serve('page', every)
        if (speaking) void serve('say', every)
        if (doer !== undefined) void serve('does', every)
        if (shows) for (let n = 0; n < FILES_AT_ONCE; n++) void serve('file', every)
      }

      const reportOnce = async () => {
        if (stopping) return
        try {
          const { out, except } = await report()
          const opens = acp === undefined ? '' : `, opens ${acp.installed().join(' and ') || 'no session: neither agy nor claude-agent-acp was found'}`
          const now = out.ok === true
            ? `${machine.name} (${machine.id}) reports to ${homeName} every ${String(every)} s${says ? ' and types what the owner says' : ''}${shows ? ' and gives files' : ''}${sendTo.length ? `, native delivery: ${String(routes.size)}${typedInto(routes) > 0 ? ` (${String(typedInto(routes))} typed into their windows)` : ''}` : ''}${opens}${except}`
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
      onGoalRecheck = changed
      triggerChanged = changed

      /** Ends the turn of a session that this program did not open: over the way into its program, or with a key in its window. */
      const endTurn = async id => {
        if (!told.has(id)) return { ok: false, code: 'unknown-session' }
        if (id.startsWith('codex:') && !typing()) return { ok: false, code: 'window', why: 'off' }
        const did = await (routes.get(id)?.stop?.() ?? say.stop(id))
        changed()
        return did
      }
      /** Renames a session on this machine (window `/rename`, Codex `app-server`, or Pi Web `PATCH`), never held ACP sessions. */
      const renameSession = async (id, name, speaker, reqKey) => {
        if (!told.has(id)) return { ok: false, code: 'unknown-session' }
        if (acp?.list().some(row => row.id === id) === true) return { ok: false, code: 'window', why: 'window' }
        if (id.startsWith('codex:')) {
          if ((!says && !sendTo.includes('codex')) || !typing()) return { ok: false, code: 'window', why: 'off' }
          const { codexRenameBinary, renameCodex } = await import('./session-delivery.mjs')
          return await renameCodex(files, resolvedReaders.get('codex'), await codexRenameBinary(), id.slice('codex:'.length), name)
        }
        if (id.startsWith('pi-web:')) {
          if (!says && !sendTo.includes('pi-web')) return { ok: false, code: 'window', why: 'off' }
          const { renamePi } = await import('./session-delivery.mjs')
          return await renamePi(files, resolvedReaders.get('pi-web'), id.slice('pi-web:'.length), name)
        }
        return await say.rename(id, name, speaker, reqKey)
      }
      /** Recalls one queued message (`held` ACP, `codex`, or reporter-held Claude Code / Antigravity window) of the owner's, or of an agent the session is open to, strictly matching whose it is and the delegate `by`. */
      const recallSession = async (id, said, speaker, by) => {
        if (!told.has(id)) return { ok: false, code: 'unknown-session' }
        const agent = speaker?.kind === 'agent' ? speaker.id : undefined
        if (agent === undefined && (speaker?.kind !== 'owner' || speaker.via !== undefined)) return { ok: false, code: 'owner-voice-required' }
        if (agent !== undefined && lets.one(id, agent, by) === undefined) return { ok: false, code: 'speaker-not-open' }
        if (acp?.list().some(row => row.id === id) === true) {
          const out = acp.recall(id, said, by, agent)
          if (out.recalled) {
            if (!out.replayed) { say?.markRecalled(said, id, by, agent); changed() }
            return { ok: true, recalled: true, ...(out.replayed ? { replayed: true } : {}) }
          }
          if (say?.wasRecalled(id, said, by, agent) === true) return { ok: true, recalled: true, replayed: true }
          const read = out.why === 'read' || (agent === undefined ? say?.placeOf(id, said) : say?.lookupQueued(id, said, by, agent)?.place) !== undefined
          return { ok: true, recalled: false, why: read ? 'read' : 'gone' }
        }
        const route = routes.get(id)
        const usesHeld = id.startsWith('pi-web:')
          || ((id.startsWith('claude-code:') || id.startsWith('antigravity:')) && route?.recall === undefined
            && (route === undefined || route.console !== undefined || (say?.heldQueued(id).length ?? 0) > 0 || say?.wasRecalled(id, said, by, agent) === true))
        if (usesHeld) {
          const heldOut = await say?.recallHeld(id, said, by, agent)
          if (heldOut !== undefined) return heldOut
          const info = say?.lookupQueued(id, said, by, agent)
          if (info?.recalled === true || (info === undefined && say?.wasRecalled(id, said, by, agent) === true)) {
            return { ok: true, recalled: true, replayed: true }
          }
          if (info === undefined) return { ok: true, recalled: false, why: 'gone' }
          const read = info.place !== undefined || say?.placeOf(id, said) !== undefined || info.window !== undefined || info.native === true
          return { ok: true, recalled: false, why: read ? 'read' : 'gone' }
        }
        if (route?.recall === undefined) {
          const why = route?.ways?.recall
          return { ok: false, code: 'no-recall', why: typeof why === 'string' ? why : 'no-entry' }
        }
        const info = say?.lookupQueued(id, said, by, agent)
        if (info?.recalled === true || (info === undefined && say?.wasRecalled(id, said, by, agent) === true)) {
          return { ok: true, recalled: true, replayed: true }
        }
        if (info === undefined) {
          return { ok: true, recalled: false, why: 'gone' }
        }
        if (info.queueId === undefined) {
          const read = info.place !== undefined || say?.placeOf(id, said) !== undefined
          return { ok: true, recalled: false, why: read ? 'read' : 'gone' }
        }
        const out = await route.recall(info.queueId)
        if (out.code === 'recall-unconfirmed') goals?.doubted(id, said)
        if (!out.ok) return out
        if (out.recalled) {
          say?.markRecalled(said, id, by, agent)
          goals?.recalled(id, said)
          changed()
          return { ok: true, recalled: true }
        }
        const read = info.place !== undefined || say?.placeOf(id, said) !== undefined || say?.wasReadAfter(id, info.logFrom) === true
        // They stand in its line no more. Unless they stand in its log, somebody may have taken them out there.
        goals?.doubted(id, said)
        return { ok: true, recalled: false, why: read ? 'read' : 'gone' }
      }
      /** Opens a session to an agent, with the delegate of the owner's and from the browser that this was asked with; or closes it to that one. Either counts at once; what it said there before, and the session does not have yet, is then taken back. */
      const openTo = async (id, agent, opens) => {
        if (opens === undefined) lets.close(id, agent.id)
        else if (told.has(id)) lets.open(id, agent, opens.by, opens.browser)
        else return { ok: false, code: 'unknown-session' }
        // Its home hears of it before that is over: what is closed there while this machine is away is the opening it knows of.
        void tell()
        const { back, going } = await say?.unsay(id, agent.id) ?? { back: [], going: [] }
        return { ok: true, opened: lets.of(id), back, going }
      }
      /** What a session can run on, or the switch to what was `asked`: of Claude Code in a window of its own. */
      const modelsOf = async (id, asked, speaker, reqKey) => {
        if (!told.has(id)) return { ok: false, code: 'unknown-session' }
        if (!id.startsWith('claude-code:') || acp?.list().some(row => row.id === id) === true) return { ok: false, code: 'window', why: 'window' }
        if (asked === undefined) return models.of(id)
        const did = await models.choose(id, asked, speaker, reqKey)
        // A report that went out meanwhile has it at the open list.
        changed()
        return did
      }
      steps?.start()
      // What Codex and Antigravity ask stands in their logs: a question that has come or gone is told at once.
      if (sources.includes('codex')) setInterval(() => { if (resolvedReaders.get('codex')?.news()) changed() }, 1_000)
      if (sources.includes('antigravity')) setInterval(() => { if (agy.news()) changed() }, 1_000)
      // What the owner said while a box stood in a window goes in as soon as that is gone.
      if (sources.includes('claude-code')) setInterval(() => { if (say?.boxGone()) changed() }, 1_000)
      if (speaking || hasHeldFile) {
        const [{ AcpSessions }, harnessMod] = await Promise.all([openOn ? import('../lib/acp-sessions.js') : {}, import('../lib/harness-sessions.js')])
        heldRowFn = harnessMod.heldRow
        readDoesFn = harnessMod.readDoes
        const acpLog = { warn: (fmt, ...args) => { console.error(`${new Date().toISOString()} ${format(fmt, ...args)}`) } }
        if (says || sendTo.includes('claude-code')) {
          questions = asking(files, changed)
          try { questions.start() } catch (error) { log(`questions of Claude Code can only be answered in its windows: ${error.message}`) }
        }
        if (openOn) acp = await AcpSessions.at({
          dir: join(folder, 'acp'),
          home: files,
          log: acpLog,
          changed,
          handed: (id, word) => say.handed(id, word),
          lets: (id, agent, by, opened) => isHeard ? lets.one(id, agent, by, opened) !== undefined : undefined,
          validateFolder: f => insideAnyRoot(f, openRoots, { homeDir: files }),
        })
        doer = new harnessMod.SessionsDoer(acp, acpLog, (id, key, answers) => id.startsWith('codex:')
          ? (!typing() ? Promise.resolve({ ok: false, code: 'window', why: 'off' }) : answerCodex(resolvedReaders.get('codex')?.asks(id.slice('codex:'.length)), routes.get(id), key, answers))
          : id.startsWith('antigravity:') && told.has(id) ? answerAntigravity(say, id, key, answers) : questions?.answer(id, key, answers) ?? Promise.resolve({ ok: false, code: 'gone' }), endTurn, renameSession, recallSession, modelsOf, openTo)
      }
      if (says || openOn || sendTo.length > 0 || process.platform === 'win32') {
        // What it has begun ends with it: the sessions it opened, the resident helper, and a question to the Terminal that still stands open.
        let signals = 0, ending
        const onSignal = () => {
          signals += 1
          if (signals >= 2) process.exit(1)
          stopping = true
          if (soonTimer !== undefined) { clearTimeout(soonTimer); soonTimer = undefined }
          shutdown.abort()
          statsSampler?.dispose()
          questions?.end()
          steps?.end()
          const finishExit = () => { process.exit(0) }
          ending ??= Promise.resolve(acp?.end()).then(finishExit, finishExit)
        }
        for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, onSignal)
      }

      const SLOW_ASK_MS = 5_000, askGot = new WeakMap()
      const isoAt = ms => new Date(ms).toISOString()
      const askKindOf = ask => ask.does !== undefined
        ? `does:${typeof ask.does?.do === 'string' && /^[a-z0-9_-]{1,32}$/i.test(ask.does.do) ? ask.does.do : 'unknown'}`
        : ask.file !== undefined ? 'file' : ask.text !== undefined ? 'say' : 'page'
      /** Send one answer back to the host and log one diagnostic line (id, kind, timestamps, reply) ONLY when > 5s or failed/rejected/late. Never logs session names, message text, or file paths. */
      const bring = async (ask, body) => {
        const gotAt = askGot.get(ask) ?? Date.now(), doneAt = Date.now(), kind = askKindOf(ask)
        let out, err
        try { out = await send(`${HERE}/asked`, { ask: ask.id, ...body }) } catch (e) { err = e }
        const sentAt = Date.now(), totalMs = Math.max(0, sentAt - gotAt)
        const failed = err !== undefined || out?.ok !== true
        const late = out?.ok === true && out.taken === false
        if (totalMs > SLOW_ASK_MS || failed || late) {
          const reply = err !== undefined
            ? `error=${String(err?.cause?.code ?? err?.code ?? 'network').slice(0, 40)}`
            : out?.ok === true
              ? `ok=true,taken=${String(out.taken !== false)}`
              : `ok=false,code=${String(out?.code ?? 'error').slice(0, 40)}`
          if (!stopping) log(`ask id=${String(ask.id)} kind=${kind} got=${isoAt(gotAt)} done=${isoAt(doneAt)} sent=${isoAt(sentAt)} reply=${reply} total_ms=${totalMs}`)
        }
        if (err !== undefined) throw err
        if (out.ok !== true) throw new Error(String(out.error ?? out.code))
      }

      const handleDoes = async ask => {
        const what = readDoesFn(ask.does)
        if (what === undefined) {
          await bring(ask, { did: { ok: false, code: 'failed' } }).catch(() => undefined)
          return
        }
        // To close one to an agent is never in the way, and an agent takes back its own words with the right to speak there.
        if (what.do !== 'stop' && what.do !== 'models' && !(what.do === 'lets' && !what.on) && !(what.do === 'recall' && what.speaker.kind === 'agent')) {
          const isHeldAcp = what.do === 'open' || what.do === 'permit' || (typeof what.session === 'string' && acp?.list().some(row => row.id === what.session) === true)
          const ccWay = typeof what.session === 'string' && what.session.startsWith('claude-code:') ? routes.get(what.session) : undefined
          const need = isHeldAcp
            ? { open: true }
            : typeof what.session === 'string' && what.session.startsWith('codex:')
              ? { dest: 'codex' }
              : typeof what.session === 'string' && what.session.startsWith('pi-web:')
                ? { dest: 'pi-web' }
                : typeof what.session === 'string' && what.session.startsWith('claude-code:')
                  ? (what.do === 'answer'
                    ? (sendTo.includes('claude-code') ? { dest: 'claude-code' } : { dest: 'window' })
                    : ccWay?.console !== undefined
                      ? true
                      : (ccWay !== undefined || sendTo.includes('claude-code'))
                        ? { dest: 'claude-code' }
                        : { dest: 'window' })
                  : { dest: 'window' }
          const closed = letIn?.(ask.browser, need)
          if (closed !== undefined) {
            await bring(ask, { did: { ok: false, code: closed.code, ...(closed.confirm !== undefined ? { confirm: closed.confirm } : {}) } }).catch(() => undefined)
            return
          }
        }
        const reqKey = typeof ask.request === 'string' ? ask.request : undefined
        const did = await doer.do(what.do === 'lets' && what.on ? { ...what, browser: ask.browser } : what, reqKey)
        if (what.do === 'stop' && did.ok) goals?.pause(what.session)
        // Nothing was done for a look.
        if (what.do !== 'models') try { noteSaid(folder, {
          ...(reqKey !== undefined ? { request_id: reqKey } : {}),
          ...(ask.browser ? { browser: { name: ask.browser.name, mark: String(ask.browser.mark).slice(0, 8) } } : {}),
          do: what.do,
          ...(what.do === 'open' ? (did.ok && did.id !== undefined ? { session: did.id } : {}) : { session: what.session }),
          ...(what.do === 'rename' ? { characters: [...what.name].length } : {}),
          ...(what.do === 'recall' ? { said: what.said, ...(what.by !== undefined ? { by: what.by } : {}), ...(what.speaker.kind === 'agent' ? { agent: what.speaker.id } : {}) } : {}),
          ...(what.do === 'lets' ? { agent: what.agent.id, on: what.on, ...(what.on ? { by: what.by } : {}) } : {}),
          ...(what.do === 'asks' ? { asks_first: what.asksFirst } : {}),
          ...(what.do === 'model' ? { model: what.model, ...(what.effort !== undefined ? { effort: what.effort } : {}) } : {}),
          ok: did.ok,
          ...(did.ok ? {} : { code: did.code, ...(did.why === undefined ? {} : { why: did.why }) }),
          ...(what.do === 'stop' && did.ok ? { stopped: did.stopped } : {}),
          ...(what.do === 'recall' && did.ok ? { recalled: did.recalled, ...(did.replayed === true ? { replayed: true } : {}), ...(did.why !== undefined ? { why: did.why } : {}) } : {}),
        }) } catch (error) {
          // It is done: whoever asked for it is told so all the same.
          if (!stopping) log(`${what.do} not noted: ${error.message}`)
        }
        if ((what.do === 'open' || what.do === 'rename' || what.do === 'asks' || (what.do === 'lets' && what.on)) && did.ok) await tell()
        try { await bring(ask, { did }) } catch (error) {
          if (!stopping) log(`answer for ${what.do} not sent: ${error.message}`)
        }
      }

      /** Bring the page of a session, a file of one, or what came of the words to it. */
      const handle = async ask => {
        const words = ask.text !== undefined
        try {
          if (!told.has(ask.session)) { await bring(ask, {}); return }
          if (ask.file !== undefined) { await bring(ask, await fileOf?.(ask) ?? {}); return }
          if (!words) { await bring(ask, { page: await page(ask) }); return }
          const kind = ask.session.split(':')[0]
          // An older home knows no such answer, and is told that commands are not taken.
          const goal = ask.commands === true && ask.images === undefined && goalAsked(ask.text) !== undefined
          if (!say || (!routes.has(ask.session) && !(goal && goals?.of(ask.session)?.goal !== undefined) && (HARNESSES[kind]?.indexed ||
              (sendTo.includes(kind) && !acp?.list().some(row => row.id === ask.session))))) {
            await bring(ask, {}); return
          }
          const said = await (goal ? goals.command(ask) : say(ask))
          await bring(ask, { said })
          if (said.delivered && !said.replayed && (goal || routes.has(ask.session))) changed()
        } catch (error) {
          // The owner is told at once that there is none, and whoever looks after this program why.
          if (!stopping) log(`no ${words ? 'words into' : ask.file !== undefined ? 'file of' : 'page of'} ${ask.session}: ${error.message}`)
          await bring(ask, {}).catch(() => undefined)
        }
      }

      /** Wait at the home for questions of one kind, and answer them one after the other (or concurrently for `does`). */
      const ASK_WAIT_MS = 30_000, RETRY_BASE_MS = 1_000
      const serve = async (kind, sec) => {
        const suffix = kind === 'page' ? '' : `&for=${kind}`, maxWaitMs = Math.max(0, sec * 1000)
        // Fast 1 s retry is granted once after a long-poll line was established (returned an ask or held open >= 1 s) and then dropped; unestablished drops and repeated errors wait full `--interval`.
        let established = false, fastUsed = false
        while (!stopping) {
          const since = Date.now()
          const { ok, ask } = await call('GET', `${HERE}/asked?machine=${machine.id}&home=${home}${suffix}`, undefined, ASK_WAIT_MS, undefined, shutdown.signal).catch(() => ({}))
          if (stopping) break
          if (ok !== true) {
            if (established && !fastUsed) {
              fastUsed = true
              await pause(Math.min(RETRY_BASE_MS, maxWaitMs))
            } else {
              await pause(maxWaitMs)
            }
            continue
          }
          const heldMs = Date.now() - since
          if (ask !== undefined || heldMs >= 1_000) { established = true; fastUsed = false }
          // A home answers when there is a question, or after a while without one. If it says at once that there is none, it is not asked again at that speed.
          if (ask === undefined) { if (heldMs < 1_000) await pause(1_000); continue }
          askGot.set(ask, Date.now())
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
      // A signal has ended it, and the exit comes from there.
      await new Promise(() => {})
    },
  }
}
