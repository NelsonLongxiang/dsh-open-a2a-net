/**
 * goals.mjs: a standing goal for a session of another harness. Each time the session comes to rest it is told to go on, in the way the owner's
 * own words go there, until it says that it is done or cannot go on, the owner pauses the goal, or its rounds are used up. `goals.json` keeps
 * how far each is, who set it, where in the session's own log the words stand that did (what the goal is stands there alone), and in `unsure`,
 * in their order, the numbers of the words that set it or were to change it since of which nobody can tell whether the session has them.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readSpeaker } from '../lib/superagent/host/owner-delegate-scope.js'

/** So many rounds before the owner is asked again. */
const ROUNDS = 20
/** A round that brought no answer is followed by the next only after a while, each time twice as long: a line that is down, a limit that is reached. */
const AGAIN_MS = 60_000, AGAIN_MOST_MS = 30 * 60_000
/** Words that never turned up in the log are taken for lost after this. */
const LOST_MS = 30 * 60_000
/** While the owner speaks to the session it is let be: the goal goes on when nothing has been said there for so long. */
const TALK_MS = 3 * 60_000
/** Grace window after sending a goal prompt before an idle row with no answer/error is treated as user-stopped (covers log-write -> status-working lag). */
export const GRACE_MS = 15_000
/** One that went no further for so long is forgotten; while it is active, that counts from the day its session was last seen to run. */
const DAY_MS = 24 * 60 * 60_000, FORGOTTEN_MS = 7 * DAY_MS

/** What follows `/goal`; undefined for any other text. */
export const goalAsked = text => /^\/(?:goal|目标)(?=$|\s)(.*)$/s.exec(String(text).trim())?.[1].trim()

const WORDS = {
  zh: {
    first: (goal, most) => `${goal}\n\n这是一个常设目标：你每次停下来，A2A-NET 会替我接着说「接着做」，最多 ${most} 轮，不用等我回话。全部做完时，回答的最后一行单独写「目标完成」；做不下去，或连着两轮没有新东西，最后一行单独写「目标停下：」加上缺什么。`,
    next: (n, most) => `接着做刚才立的目标（A2A-NET 替我接的第 ${n}/${most} 轮）。全部做完，最后一行单独写「目标完成」；做不下去，最后一行单独写「目标停下：」加上缺什么。`,
    how: { active: '目标在做', paused: '目标停着', complete: '目标做完了', blocked: '目标停下了，会话说做不下去', 'round-limit': '目标停下了，轮数用完' },
    at: (n, most) => `，第 ${n}/${most} 轮`, none: '没有目标', cleared: '目标撤掉了', stands: '已经有一个没做完的目标：先撤掉它，或者用 /goal edit 改', empty: '要写目标是什么',
  },
  en: {
    first: (goal, most) => `${goal}\n\nThis is a standing goal: each time you come to rest A2A-NET says "go on" for me, for up to ${most} rounds, without waiting for me. When all of it is done, end your answer with "GOAL DONE" on a line of its own; when you cannot go on, or two rounds in a row brought nothing new, end it with "GOAL STOPPED:" and what is missing, on a line of its own.`,
    next: (n, most) => `Go on with the goal set before (round ${n}/${most}, said for me by A2A-NET). When all of it is done, end with "GOAL DONE" on a line of its own; when you cannot go on, with "GOAL STOPPED:" and what is missing.`,
    how: { active: 'the goal is being worked on', paused: 'the goal is paused', complete: 'the goal is reached', blocked: 'the goal has stopped: the session says it cannot go on', 'round-limit': 'the goal has stopped: its rounds are used up' },
    at: (n, most) => `, round ${n}/${most}`, none: 'there is no goal', cleared: 'the goal is taken away', stands: 'an unfinished goal stands: clear it first, or change it with /goal edit', empty: 'say what the goal is',
  },
}
/** What comes behind a goal in the words that set it, up to the number of its rounds. */
const BEHIND = Object.values(WORDS).map(({ first }) => first('', '\0').split('\0')[0])
/** The goal itself as it was said, beside what is kept of it: `goals.json` never has it, a program that was started anew reads it in the session's log. */
const GOAL = Symbol('goal')
/** The goal itself, out of the words that set it; undefined when these are others. */
export function goalIn(said) {
  const end = Math.max(...BEHIND.map(words => String(said).lastIndexOf(words)))
  return end < 0 ? undefined : said.slice(0, end)
}
/** The changes of a goal that nobody can tell the outcome of, and the goal with others than these. */
const doubts = goal => goal?.unsure ?? [], doubting = (goal, unsure) => ({ ...goal, unsure: unsure.length > 0 ? unsure : undefined })
/** Of these numbers those behind one; all, when it is not among them. */
const behind = (numbers, one) => numbers.slice(numbers.indexOf(one) + 1)
/** The goal with what the words `said` made of it turned into what `to` gives for that, also where it has been set or changed since. */
const within = (goal, said, to) => goal === undefined ? undefined : goal.request === said ? to(goal) : { ...goal, before: within(goal.before, said, to) }
/** How an answer ends the goal: by its last lines, whatever they are dressed up with. */
export function endOf(answer) {
  for (const line of String(answer).trimEnd().split('\n').slice(-3)) {
    const bare = line.replace(/^[\s>*_`#「『“‘"'【-]+/, '')
    if (/^(?:目标完成|GOAL DONE)[\s。.!！*_`」』”’"'】]*$/.test(bare)) return 'complete'
    if (/^(?:目标停下|GOAL STOPPED)(?=[\s：:。.*_`」』”’"'】]|$)/.test(bare)) return 'blocked'
  }
  return undefined
}

/** Whether a reported session row is currently at rest (turn finished, not working, not blocked by a dialog, exit, pending question, or window queue): then its goal may go on. */
export function turnAtRest(row) {
  return row !== undefined && row.state !== 'working' && row.why !== 'dialog' && row.why !== 'exited' && !(row.waiting?.length > 0) && !(row.queued > 0)
}

/**
 * @param folder - where this client keeps what is its own.
 * @param log - says a line to whoever looks after this program.
 * @param o.say - has words delivered to a session (`sayer`).
 * @param o.letIn - whether a browser may speak here (`browserGate`); `letIn.knows` tells it without asking anybody.
 * @param o.placeOf - where the words sent under a number stand in the session's log; undefined as long as they do not.
 * @param o.saidAt - the words of a person that stand at such a place.
 * @param o.after - what stands behind such a place: the `answer` given last, whether a `person` has spoken since, and whether somebody `stopped` it there.
 * @param o.hasHeld - whether a session has reporter-held owner messages waiting or flushing (those go before the next goal round).
 */
export function standingGoals(folder, log, { say, letIn, placeOf, saidAt = () => undefined, after, canGoal = () => true, hasHeld = () => false, recheck, now: clock = () => Date.now() }) {
  const FILE = join(folder, 'goals.json')
  let all
  try { all = new Map(Object.entries(JSON.parse(readFileSync(FILE, 'utf8')))) } catch { all = new Map() }
  const keep = () => { writeFileSync(`${FILE}.tmp`, `${JSON.stringify(Object.fromEntries(all), null, 2)}\n`, { mode: 0o600 }); renameSync(`${FILE}.tmp`, FILE) }
  const set = (id, goal) => { all.set(id, goal); keep(); return goal }
  const stopped = ({ next, ...goal }, why) => ({ ...goal, state: 'stopped', why })
  /** The sessions that a step is just being taken for. */
  const busy = new Set()
  /** By session, in their order, the numbers of the words on their way there that set its goal or change it: where no goal stands they can be written down on none. */
  const flying = new Map()
  /** One-shot grace timers per session so expiry triggers a single recheck without waiting for the next long interval. */
  const graceTimers = new Map()
  const clearGrace = id => {
    const t = graceTimers.get(id)
    if (t !== undefined) { clearTimeout(t); graceTimers.delete(id) }
  }
  const scheduleGrace = (id, ms) => {
    if (recheck === undefined || graceTimers.has(id)) return
    const t = setTimeout(() => { graceTimers.delete(id); recheck() }, Math.max(50, ms))
    t.unref?.()
    graceTimers.set(id, t)
  }

  const shown = goal => { const w = WORDS[goal.zh ? 'zh' : 'en']; return w.how[goal.why ?? 'active'] + w.at(goal.rounds, goal.maxRounds) }

  /** `/goal …` as the host's own sessions take it. @returns what came of it, or why the words cannot go there. */
  const command = async ask => {
    const { session, text, browser, speaker, by, request_id: id } = ask, asked = goalAsked(text), goal = all.get(session)
    const w = WORDS[(asked === '' || /^(?:pause|resume|clear)$/.test(asked) ? goal?.zh ?? true : /\p{Script=Han}/u.test(asked)) ? 'zh' : 'en']
    const told = (text, kind = 'success') => ({ delivered: 'command', result: { kind, text } })
    const who = readSpeaker(speaker)
    if (who?.kind !== 'owner' || who.via !== undefined) return { code: 'owner-voice-required' }
    if (!canGoal(session) && !(goal !== undefined && (asked === '' || asked === 'pause' || asked === 'clear'))) return { code: 'command' }
    const closed = letIn(browser, { dest: session.startsWith('codex:') ? 'codex' : 'window' })
    if (closed !== undefined) return closed
    // The answer to the same request may have been lost on the way.
    if (goal?.request === id) return { ...told(shown(goal)), replayed: true }
    if (asked === '') return told(goal === undefined ? w.none : shown(goal))
    if (asked === 'pause' || asked === 'resume' || asked === 'clear') {
      if (goal === undefined) return told(w.none, 'error')
      if (asked === 'clear') { clearGrace(session); all.delete(session); keep(); return told(w.cleared) }
      if (asked === 'pause') { clearGrace(session); return told(shown(goal.state === 'active' ? set(session, stopped(goal, 'paused')) : goal)) }
      if (goal.why === 'complete') return told(shown(goal), 'error')
      clearGrace(session)
      const { why, ...rest } = goal
      return told(shown(set(session, { ...rest, state: 'active', by: { browser, speaker: who }, quiet: 0, maxRounds: goal.rounds >= goal.maxRounds ? goal.rounds + ROUNDS : goal.maxRounds, next: 0 })))
    }
    const edit = /^edit\s+(\S.*)$/s.exec(asked)?.[1], unfinished = goal !== undefined && goal.why !== 'complete'
    if (asked === 'edit') return told(w.empty, 'error')
    const line = flying.get(session) ?? new Set()
    // One that is on its way itself stands behind the goal that stands now.
    if (edit === undefined ? unfinished && !line.has(id) : !unfinished) return told(edit === undefined ? w.stands : w.none, 'error')
    const maxRounds = edit === undefined ? ROUNDS : goal.rounds + ROUNDS, again = doubts(goal).includes(id)
    flying.set(session, line.add(id))
    // Written down first: cut off after this, or without a word of what came of it, nobody can tell what the goal is until it is set or changed anew.
    if (goal !== undefined && !again) set(session, doubting(goal, [...doubts(goal), id]))
    let later
    const { code, why, confirm, delivered, replayed } = await say({ session, text: w.first(edit ?? asked, ROUNDS), browser, speaker: who, by, request_id: id }).finally(() => { later = behind([...line], id); line.delete(id) })
    const now = all.get(session), unsure = doubts(now), at = unsure.indexOf(id)
    // This number is done with, by a request before this one: long ago, and the goal has been set or changed since, taken back or cleared; or just now. It sets none anew. One that was cut off while it was delivered is not done with.
    const old = replayed === true && (delivered !== undefined || (goal !== undefined && !again))
    // Surely nothing of it got there, or it did long ago, and the goal has been set or changed since: the goal is what it was.
    if (at >= 0 && !again && (old || (code !== undefined && why !== 'unsent'))) set(session, doubting(now, unsure.filter(one => one !== id)))
    if (code !== undefined) return { code, ...(why === undefined ? {} : { why }), ...(confirm === undefined ? {} : { confirm }) }
    if (old) return { ...told(all.has(session) ? shown(all.get(session)) : w.none), replayed: true }
    clearGrace(session)
    // What was in doubt before it no longer matters, unless this is taken back (`before`); what was said after it does. One that was cut off while it was delivered is in doubt itself.
    return told(shown(set(session, doubting({
      state: 'active', rounds: edit === undefined ? 1 : goal.rounds + 1, maxRounds, zh: w === WORDS.zh, by: { browser, speaker: who }, request: id, asked: id, at: clock(), quiet: 0,
      before: now && doubting(now, unsure.slice(0, Math.max(at, 0))), [GOAL]: edit ?? asked,
    }, [...new Set([...(delivered === undefined ? [id] : []), ...behind(unsure, id), ...later])]))))
  }

  /** What is to be done for a session as it stands now: nothing, the end of its goal, or the next round. */
  const due = (goal, row) => {
    if (row.why === 'interrupted') return { why: 'paused' }
    // It works, somebody has to press something there first, or nobody can speak to it; held owner words go before the next goal round.
    if (!turnAtRest(row) || row.goals !== true || hasHeld(row.id)) return undefined
    const now = clock()
    if (now < (goal.next ?? 0)) return undefined
    // The owner has just said to go on, whatever stands there.
    if (goal.next === 0) return { quiet: 0 }
    // Its account gives nothing before then: a round said now would be a round lost.
    if (row.until > now) return undefined
    const place = placeOf(row.id, goal.asked)
    if (place === undefined) return now - goal.at < LOST_MS ? undefined : { quiet: goal.quiet + 1 }
    const { answer, person, stopped, errored } = after(row.id, place)
    if (stopped) return { why: 'paused' }
    const end = answer === undefined ? undefined : endOf(answer)
    if (end !== undefined) return { why: end }
    const failed = errored === true || row.why === 'error' || row.why === 'limit'
    // No answer and no error row yet: allow GRACE_MS (15 s) after sending before treating an idle row as user-stopped
    // (covers the brief window where the message is in the log before the harness flips its status to `working`).
    if (answer === undefined && !failed) {
      const left = GRACE_MS - (now - goal.at)
      if (left > 0) return { waitMs: left }
      return { why: 'paused' }
    }
    if (answer === undefined ? now - goal.at < Math.min(AGAIN_MS * 2 ** goal.quiet, AGAIN_MOST_MS) : person && now - (row.mtimeMs ?? 0) < TALK_MS) return undefined
    return goal.rounds >= goal.maxRounds ? { why: 'round-limit' } : { quiet: answer === undefined ? goal.quiet + 1 : 0 }
  }
  const step = async (id, goal, { why, quiet }) => {
    if (why !== undefined) { set(id, stopped(goal, why)); return }
    const { browser, speaker } = goal.by
    // Taken back on this machine: no box asks for it, and nobody speaks in its name any more.
    if (!letIn.knows(browser, { dest: id.startsWith('codex:') ? 'codex' : 'window' })) { set(id, stopped(goal, 'paused')); return }
    const n = goal.rounds + 1, asked = randomUUID(), { next, ...rest } = goal
    // Written down first: cut off after this, the same round is not said twice.
    set(id, { ...rest, rounds: n, asked, at: clock(), quiet })
    const said = await say({ session: id, text: WORDS[goal.zh ? 'zh' : 'en'].next(n, goal.maxRounds), browser, speaker: { ...speaker, via: { id: 'a2a-net-goal', name: 'A2A-NET' } }, request_id: asked, byItself: () => all.get(id)?.asked === asked && all.get(id).state === 'active' && !(flying.get(id)?.size > 0) })
    // Not a round when it did not get there: restore the earlier cursor when nothing was typed so the next check sees the same completed turn.
    const now = all.get(id)
    if (said.code !== undefined && now?.asked === asked) {
      const retry = said.code === 'window' && (said.why === 'draft' || said.why === 'busy')
        ? { rounds: goal.rounds, asked: goal.asked, at: goal.at, quiet: goal.quiet, next: goal.next === 0 ? 0 : clock() + 10_000 }
        : { rounds: goal.rounds, ...(said.untouched === true || (said.code === 'window' && said.why !== 'unsent') ? { asked: goal.asked, at: goal.at } : {}), quiet: goal.quiet + 1, next: clock() + Math.min(AGAIN_MS * 2 ** goal.quiet, AGAIN_MOST_MS) }
      set(id, { ...now, ...retry })
      log(`the goal of ${id} waits: ${said.code}${said.why ? ` (${said.why})` : ''}`)
    }
  }

  return {
    command,
    /** Somebody has stopped the session on the owner's page: its goal does not set it going again. */
    pause: id => { clearGrace(id); const goal = all.get(id); if (goal?.state === 'active') set(id, stopped(goal, 'paused')) },
    /** What was said to a session was taken back before it had it. Where that set or changed its goal, what stood there before stands again, and what was in doubt since is so still; one that was stopped since stays so. */
    recalled(id, said) {
      const goal = all.get(id), left = within(goal, said, one => one.before && doubting(one.before, [...doubts(one.before), ...doubts(one).filter(other => other !== said)]))
      if (goal === undefined) return
      if (left === undefined) { all.delete(id); keep() } else set(id, left.state === 'active' && goal.state !== 'active' ? stopped(left, goal.why) : left)
    },
    /** Nobody can tell whether what was said to a session has been taken back: where that set or changed its goal, nobody can tell what the goal is, unless those words are found in its log. */
    doubted(id, said) { const goal = all.get(id); if (goal !== undefined) set(id, within(goal, said, one => (one.place ?? placeOf(id, said)) === undefined ? doubting(one, [said, ...doubts(one)]) : one)) },
    /** Whether the owner has just said that the goal of a session goes on, and it has not yet. */
    goesOn: id => all.get(id)?.state === 'active' && all.get(id).next === 0,
    /** How far the goal of a session is, for its row. */
    of: id => { const goal = all.get(id); return goal === undefined ? {} : { goal: { state: goal.state, ...(goal.why === undefined ? {} : { why: goal.why }), rounds: goal.rounds, maxRounds: goal.maxRounds } } },
    /** What the goal of a session is, for its page: in the words it was set or last changed with, which each have an id of their own. Nothing as long as nobody can tell. */
    words: id => {
      const goal = all.get(id), objective = doubts(goal).length > 0 ? undefined : goal?.[GOAL] ?? (goal?.place === undefined ? undefined : goalIn(saidAt(id, goal.place)))
      return objective === undefined ? {} : { goal: { id: goal.request, objective } }
    },
    /** Take the next step for each session that is due, as the rows of a report show them. */
    look(rows) {
      // A saying is known by its number for a while only, and a goal may take longer.
      for (const { id } of rows) {
        const goal = all.get(id), place = goal !== undefined && goal.place === undefined ? placeOf(id, goal.request) : undefined
        if (place !== undefined) set(id, doubting({ ...goal, place, before: undefined }, doubts(goal).filter(one => one !== goal.request)))
      }
      for (const row of rows) {
        const goal = all.get(row.id)
        if (goal === undefined || goal.state !== 'active' || busy.has(row.id)) { clearGrace(row.id); continue }
        const what = due(goal, row)
        if (what === undefined) { clearGrace(row.id); continue }
        if (what.waitMs !== undefined) { scheduleGrace(row.id, what.waitMs); continue }
        clearGrace(row.id)
        busy.add(row.id)
        void step(row.id, goal, what).catch(error => { log(`the goal of ${row.id} did not go on: ${error.message}`) }).finally(() => { busy.delete(row.id) })
      }
      const last = goal => Math.max(goal.at, goal.seen ?? 0)
      for (const { id, why } of rows) { const goal = all.get(id); if (goal?.state === 'active' && why !== 'exited' && clock() - last(goal) > DAY_MS) set(id, { ...goal, seen: clock() }) }
      const old = [...all].filter(([, goal]) => clock() - last(goal) > FORGOTTEN_MS)
      if (old.length > 0) { for (const [id] of old) { clearGrace(id); all.delete(id) } keep() }
    },
  }
}
