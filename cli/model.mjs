/**
 * The model and the thinking level of a Claude Code session in a window, chosen in its own picker. `/model` with a name behind it would make that the default of every new session;
 * in the picker the key `s` keeps the choice to the session at hand.
 *
 * Each line of keys goes in only where the window still shows what it was made for, and what came of it is seen before the next one; where it has become another list meanwhile, all begins anew. Keys that choose, answer or close go in
 * once: a window that is slow to draw may have taken them all the same, and more of them would go on to what comes behind the list, and end the turn at hand or send what stands half typed there. Of the questions that Claude Code may put then
 * one is answered here, as its owner has answered it by the click: whether to switch to just this model, though the whole talk is read anew. Anything else is gone back from.
 */

import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ALIASES, choiceSaid, defaultEffortOf, EFFORTS, effortsOf, modelOf, nameOf } from '../lib/claude-models.js'
import { choiceSince, eventsPageOf } from '../lib/session-events-page.js'
import { readSpeaker } from '../lib/superagent/host/owner-delegate-scope.js'

// ── What the window shows ──
// The next two run within `osascript` too, by their text: nothing from outside of them is there.

/**
 * What Claude Code's picker shows at the end of a window: its `rows`, of which `on` is pointed at and `has` is the one in use, how many more there are `above` and `below`, the thinking
 * `level` of the row pointed at (`byDefault` when nobody has chosen it), whether it has a line to `search` in, and whether its keys are named there (`once`: the one that keeps a choice
 * to this session). Or what it `asks` then, with the model that Yes would switch `to`, and which answer is pointed at (`on`). Undefined when the window shows neither.
 */
export function pickerOf(screen) {
  const lines = screen.replace(/\x1b\[[0-9;:?]*[ -/]*[@-~]/g, '').split('\n').map(line => line.replace(/\s+$/, ''))
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const flat = text => text.replace(/\s+/g, ' ').trim()
  let top = lines.length - 1
  while (top >= 0 && !/^ {1,4}(Select model|[A-Z][^.]*\?)$/.test(lines[top])) top--
  const under = lines.slice(top + 1), all = flat(under.join(' '))
  // Its keys stand at the very end: anything that is shown over it, or after it, has others.
  if (top < 0 || !/ esc to cancel$/.test(all)) return undefined
  const rows = [], asks = flat(lines[top]) === 'Select model' ? undefined : flat(lines[top]), its = { above: 0, below: 0, search: under.some(line => /^\s*\u2315/.test(line)), once: / s to use this session only /.test(` ${all} `) }
  let at = 0
  for (const line of under) {
    const [head, sign, n, rest] = /^\s*([\u276f>])?\s*(\d+)\.\s+(\S.*)$/.exec(line) ?? [], [, way, more] = /^\s*([\u2191\u2193]) (\d+) more$/.exec(line) ?? [], [, level, own] = /^\s*\S\s+(Low|Medium|High|xHigh|Max) effort\b(\s+\(default\))?/i.exec(line) ?? []
    const from = line.search(/\S/), last = rows[rows.length - 1]
    if (way !== undefined) its[way === '\u2191' ? 'above' : 'below'] = Number(more)
    else if (level !== undefined) { its.level = level.toLowerCase(); if (own !== undefined) its.byDefault = true }
    else if (head !== undefined) {
      at = line.length - rest.length
      const [, name, has, note = ''] = asks === undefined ? /^(.*?)(?:\s+([\u2714\u221a\u2713]))?(?:\s{2,}(\S.*))?$/.exec(rest) : [rest, rest]
      rows.push({ n: Number(n), name, note, ...(has ? { has: true } : {}), ...(sign ? { on: true } : {}) })
      // What a narrow window has no room for stands below: the name goes on where it began, the note further to the right.
    } else if (last !== undefined && its.level === undefined && from >= at) {
      const [, name = '', note = ''] = from > at ? [line, '', line] : /^\s*(.*?)(?:\s{2,}(\S.*))?$/.exec(line)
      last.name = flat(`${last.name} ${name}`); last.note = flat(`${last.note} ${note}`)
    }
  }
  const on = rows.find(row => row.on)?.n
  if (on === undefined) return undefined
  if (asks === undefined) return { rows, ...its }
  // Another question with such an end is none of its own.
  return /^No, go back\b/.test(rows[1]?.name ?? '') && rows.length === 2 ? { asks, ...(/^Yes, switch to /.test(rows[0].name) ? { to: rows[0].name.slice('Yes, switch to '.length) } : {}), on } : undefined
}

/** Types keys into the picker while it shows what they were made for (`is`, a {@link pickerOf} as JSON). @returns `typed`; `moved`, when it shows something else now; or `closed`. */
export function pickIn(pickerOf, window, { is, keys }) {
  if (JSON.stringify(pickerOf(window.screen())) !== is) return 'moved'
  if (!window.isIts()) return 'closed'
  window.type(keys)
  return 'typed'
}

// ── What is chosen there ──

/** So long is a window given to draw the list, and what comes of keys that choose, answer or close: one that is at work with a long talk may take its time. */
const DRAWN_MS = 10_000
const UP = '\u001b[A', DOWN = '\u001b[B', RIGHT = '\u001b[C', LEFT = '\u001b[D', ESCAPE = '\u001b[27u'
const bare = text => text.replace(/\s+/g, ''), place = effort => EFFORTS.findIndex(({ id }) => id === effort)
/** What a row is asked for by: `default`, one of the names that are always there, or a name of somebody's own as it stands. */
export const idOf = ({ name }) => /^Default\b/.test(name) ? 'default' : ALIASES.includes(name.toLowerCase()) ? name.toLowerCase() : name
/** The model that a row stands for by now, as Claude Code names it: "Opus 5.6". */
export const standsFor = ({ name, note = '' }) => /\(currently ([^)]+)\)/.exec(note)?.[1] ?? ((ALIASES.includes(name.toLowerCase()) && note.split(' \u00b7 ')[0]) || name)
const namesOf = row => [row.name, standsFor(row), `${standsFor(row)} (default)`]
/** Whether what Claude Code says of a model means that of a row. */
export const isOf = (row, said) => namesOf(row).some(name => bare(name) === bare(said))
/** The row of a model by its id. One that only the log has so, `claude-opus-5-6`, is the row in use where that stands for it, else another that does, `default` last. */
const askedFor = (rows, model) => rows.find(row => idOf(row) === model || bare(row.name) === bare(model)) ?? rows.find(row => row.has && isOf(row, nameOf(model))) ?? rows.findLast(row => isOf(row, nameOf(model)))

/**
 * Chooses a model with a thinking level in the list that has just been opened, for this session only, and closes it.
 * @param at - `look()`, what the window shows: what {@link pickerOf} tells, `{ box }` where its input box stands, undefined for anything else; `press(is, keys, leaves)`, {@link pickIn};
 *   `lined`, whether an Enter comes behind each line of keys: all goes in as one line then, and what cannot be told before that is not chosen; `until`, which looks again and again.
 * @param asked - the `model` by its id, and the `effort`; without one the level that comes with the model.
 * @returns `rows`, all that the list has, when all were seen; the row it `was` on, with its `level`, where one is in use; and what was `chosen`, `same` where that is what it had, `named`
 *   where its level is not just the one that comes with the model. Or `no`, why nothing was chosen: `unavailable` when the list has no such model or level.
 */
export async function chooseIn({ look, press, lined, until }, { model, effort }) {
  let seen, was, chosen, same, total = Infinity
  const all = new Map()
  /** What the window showed, the list or a question, when keys went in that choose, answer or close: until it is seen to show another none of them goes in any more. */
  let spent
  const kind = now => now.box !== undefined ? 'box' : now.asks !== undefined ? 'asks' : 'rows'
  /** Whether the list is open, or what it asks. */
  const open = now => now !== undefined && now.box === undefined
  /** Waits until the window shows this. The list may be looked at while it is being drawn: it counts as two looks in a row have it. */
  const sees = (is, ms = 2_000) => {
    let last
    return until(async () => {
      const now = await look(), drawn = JSON.stringify(now), stands = now !== undefined && (!open(now) || drawn === last)
      last = drawn
      if (stands) { seen = now; if (kind(now) !== spent) spent = undefined }
      return stands && is(now)
    }, ms, 50, 5)
  }
  /** Types keys that choose, answer or close, for what was seen last. */
  const ends = async (keys, leaves) => { const told = await press(JSON.stringify(seen), keys, leaves); if (told === 'typed') spent = kind(seen); return told }
  /** Types keys for what was seen last, and waits for what is to come of them. @returns why that did not come about: `view` when they went in, and it was not seen. */
  const step = async (keys, is, ms = 2_000, type = () => press(JSON.stringify(seen), keys)) => { const told = await type(keys); return told !== 'typed' ? told : await sees(is, ms) ? undefined : 'view' }
  const pointed = () => seen.rows.find(({ on }) => on).n
  /** The keys that go from the row pointed at to another. */
  const way = row => { const rows = row.n - pointed(); return (rows > 0 ? DOWN : UP).repeat(Math.abs(rows)) }
  /** All in one: out of the line to search in, to a row and a level of it, and the key that chooses them for this session. None where that is not named, or the way to the level not known. */
  const line = (row, level) => {
    const at = effortsOf(standsFor(row)).findIndex(({ id }) => id === level)
    return (!seen.once && !seen.search) || (level !== undefined && at < 0) ? undefined : `${seen.once ? '' : DOWN}${way(row)}${level === undefined ? '' : LEFT.repeat(EFFORTS.length) + RIGHT.repeat(at)}s`
  }
  /**
   * Closes it as it stands. What it asks is answered with No. An Enter right behind Escape would still reach the list, and that saves the row as the default of every new session: there the
   * one in use is chosen once more, for this session. Where that cannot be done it stays open, for its user to close.
   */
  const leave = async () => {
    for (let n = 0; n < 4 && open(seen) && spent === undefined; n++) {
      const inUse = seen.rows?.find(({ has }) => has)
      const keys = seen.asks !== undefined ? `${seen.on === 1 ? DOWN : ''}${lined ? '' : '\r'}` : lined ? inUse && line(inUse, seen.level === was?.level ? undefined : was?.level) : ESCAPE
      if (keys === undefined || !['typed', 'moved'].includes(await ends(keys, true))) return
      await sees(() => spent === undefined, DRAWN_MS)
    }
  }
  const keep = () => { for (const { on, ...row } of seen.rows) all.set(row.n, row) }
  const rows = () => all.size < total ? {} : { rows: [...all.values()].sort((a, b) => a.n - b.n) }
  const wanted = () => askedFor([...all.values()], model)
  /** From what the list shows now to the choice. @returns why that was not made: `moved`, when the list was another by the time that keys were to go in. */
  const choose = async () => {
    // It was asked by somebody else.
    if (seen.rows === undefined) return 'dialog'
    total = seen.above + seen.rows.length + seen.below; all.clear(); keep()
    // It opens at the row that is in use, with the level in force.
    const inUse = seen.rows.find(({ has }) => has); was ??= inUse && { ...inUse, level: seen.level }
    let row = wanted()
    if (lined) {
      if (row === undefined) return 'unavailable'
      // Without its own key the Enter would make it the default of every new session.
      if (!seen.once && !seen.search) return 'view'
    } else {
      // The first key only leaves its line to search in.
      if (!seen.once) { const no = await step(DOWN, now => now.once === true); if (no !== undefined) return no }
      // Down to the last row, and round to the first.
      for (let n = 0; row === undefined && all.size < total && n < 2 * total; n++) {
        const to = pointed() === total ? 1 : Math.min(total, pointed() + seen.rows.length)
        const no = await step(to === 1 ? DOWN : DOWN.repeat(to - pointed()), now => now.rows?.some(({ n, on }) => on && n === to))
        if (no !== undefined) return no
        keep(); row = wanted()
      }
      if (row === undefined) return 'unavailable'
    }
    if (row.has && was !== undefined && (effort === undefined || effort === was.level)) { chosen = was; same = true; return undefined }
    let keys = 's', level = effort ?? (seen.byDefault ? undefined : seen.level)
    if (lined) {
      keys = line(row, effort)
      if (keys === undefined) return 'unavailable'
    } else {
      if (row.n !== pointed()) { const no = await step(way(row), now => now.rows?.some(({ n, on }) => on && n === row.n)); if (no !== undefined) return no }
      const on = now => now.rows?.some(one => one.on && one.n === row.n && one.name === row.name) === true
      // One by one: which levels a model has only the list knows. It has not this one when so many keys do not lead there.
      for (let left = EFFORTS.length - 1; on(seen) && effort !== undefined && seen.level !== effort; left--) {
        const from = seen.level
        if (from === undefined || left === 0) return 'unavailable'
        const no = await step(place(effort) > place(from) ? RIGHT : LEFT, now => !on(now) || now.level !== from)
        if (no !== undefined) return no === 'view' ? 'unavailable' : no
      }
      // Somebody has gone to another row there or has closed it, or it has become another list.
      if (!on(seen)) return 'moved'
      level = seen.level
    }
    const named = effort !== undefined || (level !== undefined && seen.byDefault !== true)
    let no = await step(keys, now => now.rows === undefined, DRAWN_MS, ends)
    for (let n = 0; no === undefined && seen.asks !== undefined; n++) {
      if (n === 3 || seen.asks !== 'Switch model?' || seen.on !== 1 || !isOf(row, seen.to ?? '')) return 'dialog'
      no = await step(lined ? '' : '\r', now => now.box !== undefined, DRAWN_MS, ends)
      // It was just being drawn, or somebody is there as well, and has answered it: back at the list with No, else the session tells.
      if (no === 'moved') no = await sees(() => true) && seen.rows === undefined ? undefined : 'dialog'
    }
    // Once its keys are in it may be chosen, whatever the window shows: the session itself tells.
    if (no !== undefined && no !== 'view') return no
    chosen = { ...row, level, named }
    return undefined
  }
  if (!await sees(open, DRAWN_MS)) return { no: 'view' }
  let no = await choose()
  // It was drawn anew, or its user is there as well: from the beginning, as it stands by now.
  for (let n = 0; no === 'moved' && n < 2 && await sees(open); n++) no = await choose()
  await leave()
  return no === undefined ? { was, chosen, ...(same ? { same } : {}), ...rows() } : { no: no === 'moved' ? 'view' : no, ...rows() }
}

// ── The sessions of this machine ──

const PROVIDER = 'claude-code'
/** So long is it waited for that the session says what was chosen. */
const TOLD_MS = 5_000
/** A list that nobody has seen yet has these at least. */
const UNSEEN = ALIASES.map(name => ({ name: `${name[0].toUpperCase()}${name.slice(1)}` }))
/** What the picker offers beside its own: only the sessions it was given to have these. */
const isOwn = ({ note = '' }) => /^Custom model\b/.test(note)
const list = row => { const model = standsFor(row), defaultEffort = defaultEffortOf(model); return { provider: PROVIDER, id: idOf(row), name: row.name, ...(row.note ? { note: row.note } : {}), efforts: effortsOf(model), ...(defaultEffort === undefined ? {} : { defaultEffort }) } }
const its = ({ level, ...row }) => ({ provider: PROVIDER, model: idOf(row), name: standsFor(row), ...(level === undefined ? {} : { effort: level }) })

/**
 * The models of the Claude Code sessions in windows of this machine, and the one each of them has.
 * @param folder - where this client keeps what is its own: the list as a window showed it last, for the sessions whose own nobody has opened yet.
 * @param say - opens the list in the window of a session (`pick` of `say.mjs`).
 * @param logOf - where the log of a session lies.
 */
export function windowModels(folder, { say, logOf }) {
  const FILE = join(folder, 'models.json')
  /** By session: its list as it was seen last, and what was chosen for it here that its log does not say yet. */
  const lists = new Map(), chosen = new Map()
  const known = session => {
    if (lists.has(session)) return lists.get(session)
    try { const rows = JSON.parse(readFileSync(FILE, 'utf8')); return rows.length > 0 && rows.every(({ name, note }) => typeof name === 'string' && typeof note === 'string') ? rows : UNSEEN } catch { return UNSEEN }
  }
  const keep = (session, rows) => {
    lists.set(session, rows)
    const others = rows.filter(row => !isOwn(row)).map(({ name, note }) => ({ name, note }))
    try { writeFileSync(`${FILE}.tmp`, `${JSON.stringify(others)}\n`, { mode: 0o600 }); renameSync(`${FILE}.tmp`, FILE) } catch { /* they are asked for again with the next choice */ }
  }
  /** What a session has now: as its log says it (`told`), or what was chosen at work since, which stands there only with the next answer. */
  const now = (session, told = {}) => {
    const mine = chosen.get(session), path = mine === undefined ? undefined : logOf(session)
    if (path === undefined) return told
    const stands = choiceSince(path, mine)
    if (stands === undefined) { chosen.delete(session); return told }
    chosen.set(session, stands)
    return { ...told, model: stands.model, effort: stands.effort }
  }
  const models = (session, current) => {
    const rows = known(session).map(list)
    return current === undefined || rows.some(({ id }) => id === current.model) ? rows : [...rows, { ...list({ name: current.model }), name: current.name }]
  }
  /** The models to choose from for a session, and the one it has, where its log says that. */
  const of = session => {
    const path = logOf(session), { model, effort } = now(session, path === undefined ? {} : eventsPageOf[PROVIDER](path, { limit: 40, chars: 0 }).now)
    const row = model === undefined ? undefined : askedFor(known(session), model) ?? { name: model }
    const current = row && { ...its(row), name: nameOf(model), ...(effort === undefined ? {} : { effort }) }
    return { ok: true, ...(current === undefined ? {} : { current }), models: models(session, current) }
  }
  /** Chooses a model with a thinking level for a session, in its window: what its owner asks for, nobody for them. */
  const choose = async (session, asked, speaker, request) => {
    const who = readSpeaker(speaker), not = why => ({ ok: false, code: 'window', why })
    if (who?.kind !== 'owner' || who.via !== undefined) return { ok: false, code: 'owner-voice-required' }
    return await say.pick(session, request, async ({ why, row, works, length, written, lined, look, open, press, until }) => {
      // A list that is opened over something its user is asked would answer that.
      if (why !== undefined || row.why === 'dialog' || row.boxed) return not(why ?? 'dialog')
      const typed = await open(), size = length()
      if (typed !== 'typed') return not(typed)
      const { no, was, chosen: to, same, rows } = await chooseIn({ look, press, lined, until }, asked)
      if (rows !== undefined) keep(session, rows.map(({ has, ...row }) => ({ ...row, ...(row.n === (to ?? was)?.n ? { has: true } : {}) })))
      if (no !== undefined) return no === 'unavailable' ? { ok: false, code: 'model-unavailable', models: models(session, was && its(was)) } : not(no)
      const told = () => ({ ok: true, ...(was === undefined ? {} : { was: its(was) }), current: its(to) })
      if (same) return told()
      /** At rest its log says it, at work a line over its box, which a narrow window cuts short. */
      const says = line => {
        const { name, effort } = choiceSaid(line) ?? {}, cut = line.replace(/\u2026$/, '')
        if (cut !== line) return namesOf(to).some(its => cut.length > `Set model to ${its}`.length && `Set model to ${its} for this session only with ${to.level} effort`.startsWith(cut))
        if (name === undefined || !isOf(to, name)) return false
        // In one line nobody has seen which levels the model has. It names the one that is set, if that is another than before.
        if (lined && asked.effort !== undefined) to.level = effort ?? (asked.effort === was?.level ? was.level : undefined)
        return effort === undefined || to.level === undefined || effort === to.level
      }
      const inLog = () => written(size).some(({ type, message }) => type === 'user' && typeof message?.content === 'string' && says(/^<local-command-stdout>(.*)/.exec(message.content)?.[1].replace(/<\/local-command-stdout>$/, '') ?? ''))
      if (!await until(async () => inLog() || says((await look())?.box ?? ''), TOLD_MS)) return { ok: false, code: 'model-unconfirmed' }
      chosen.set(session, { model: modelOf(standsFor(to)), effort: to.level, named: to.named, from: length() })
      return { ...told(), ...(works ? { from: { model: 'next', effort: 'turn' } } : {}) }
    })
  }
  return { of, now, choose }
}
