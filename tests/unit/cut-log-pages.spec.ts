// @vitest-environment node
/** Pages of a DSH session whose log was cut at a compaction: they read on in the copy that was made of it before, as if nothing had been cut. */
import { mkdtempSync } from '../temp-dirs.ts'
import { createHash, randomBytes } from 'node:crypto'
import { appendFileSync, chmodSync, copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { dshEventsPage, dshLast, dshShift, type EventsAsked, type EventsPage, type PageEvent } from '../../src/session-events-page.ts'

interface Line { readonly type: string; readonly seq?: number; readonly time: number; readonly data: Record<string, any>; readonly surfaceOp?: unknown }
const ID = 'session-abababab12341234', ALL: EventsAsked = { limit: 100, chars: 4000 }, MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
let clock = 1000
const line = (type: string, data: object = {}, more: object = {}): Line => ({ type, time: clock++, data, ...more })
const text = (words: string): object => ({ type: 'text', text: words })
const said = (words: string, kind = 'user'): Line => line('user/message', { content: [text(words)], source: { kind } })
const answered = (...content: object[]): Line => line('assistant/message', { message: { role: 'assistant', content } })
const called = (id: string): object => ({ type: 'tool-call', id, name: 'count', arguments: '{}' })
const result = (id: string, words: string): Line => line('tool/result', { message: { role: 'tool', toolCallId: id, content: [text(words)] } })
const began = (turn: number): Line => line('turn/start', { turn }), ended = (turn: number, reason: object = { kind: 'completed' }): Line => line('turn/end', { turn, reason })
/** What a host writes when it compacts: the model goes on with a summary, and the log keeps everything. */
const compacted = (name: string): Line[] => [line('compaction/start', { compactionId: name }), line('compaction/summary', { compactionId: name }), line('compaction/end', { compactionId: name }),
  line('user/message', { content: [text(`all of ${name} in short`)], source: { kind: 'compact-checkpoint' } }, { surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 } })]
/** Two turns, and a third that is compacted in its middle. One line after that only the host has a use for. */
const history = (): Line[] => [
  line('session/start'), began(1), said('count the boxes'), answered(text('first the left'), called('c1')), result('c1', 'three'), answered(text('three on the left')), ended(1),
  began(2), said('and the lids?', 'a2a-relay'), answered(called('c2')), result('c2', 'five'), said('it is noon', 'time-context'), answered(text('five lids')), ended(2),
  began(3), said('and the pallets?'), answered(text('one moment'), called('c3')), result('c3', 'two'), ...compacted('k1'),
  line('session-log-deepseek/delivery-accepted'), answered(text('two pallets')), ended(3),
]
const later = (): Line[] => [began(4), said('thanks'), answered(text('gladly')), ended(4)]
/** The host compacted once more, and nothing was cut there. */
const again = (): Line[] => [began(5), said('and the crates?'), ...compacted('k2'), answered(text('none')), ended(5)]
const numbered = (lines: readonly Line[]): Line[] => lines.map((row, seq) => ({ ...row, seq }))
const jsonl = (rows: readonly unknown[]): string => rows.map(row => JSON.stringify(row) + '\n').join('')

/**
 * What a cut leaves of a log: a first turn of its own with what people said, then what the model still had before its eyes and all that follows the
 * compaction, without what only the host used, with turns and lines numbered anew.
 */
function left(rows: readonly Line[], name: string): Line[] {
  const at = rows.findIndex(row => row.type === 'compaction/summary' && row.data.compactionId === name)
  const words = rows.slice(0, at - 1).filter(row => row.type === 'user/message' && row.data.source.kind === 'user')
  let turn = 2
  const tail = rows.slice(at - 3).filter(row => row.type !== 'session-log-deepseek/delivery-accepted').map(row => row.type === 'turn/start' ? { ...row, data: { turn: ++turn } } : row.type === 'turn/end' ? { ...row, data: { ...row.data, turn } } : row)
  return numbered([{ ...began(1), time: 1 }, ...words, { ...ended(1), time: 1 }, { ...began(2), time: 1 }, ...tail])
}

/** A session of a host with its log on disk, packed or plain. */
function session(rows: readonly Line[], packed = true) {
  const home = mkdtempSync(join(tmpdir(), 'a2a-cut-')), folder = join(home, 'sessions', '--work--', ID), copies = join(home, 'session-cut-backups', ID), name = packed ? 'session.v4.jsonl.zstd' : 'session.v4.jsonl', path = join(folder, name)
  mkdirSync(folder, { recursive: true })
  const pieces = (lines: readonly unknown[], of: number): Buffer => packed ? Buffer.concat(Array.from({ length: Math.ceil(lines.length / of) }, (_, n) => zstdCompressSync(jsonl(lines.slice(n * of, (n + 1) * of))))) : Buffer.from(jsonl(lines))
  const header = { type: 'session', version: 4, id: ID }
  let held = numbered(rows), cuts = 0
  writeFileSync(path, Buffer.concat([pieces([header], 1), pieces(held, 3)]))
  return {
    path, copies,
    add(lines: readonly Line[]) { const more = lines.map((row, n) => ({ ...row, seq: held.length + n })); held = [...held, ...more]; appendFileSync(path, pieces(more, 2)) },
    /** As the tool does it that cuts a log: first the copy and what it says of the cut, then the new log in place of the old one. */
    cut(compaction: string): string {
      const stem = join(copies, `${name}.${String(1_700_000_000_000 + cuts++)}-0a1b2c3d`), before = { beforeBytes: statSync(path).size, beforeEvents: held.length }
      mkdirSync(copies, { recursive: true }); copyFileSync(path, `${stem}.bak`)
      this.becomes(left(held, compaction))
      const now = readFileSync(path)
      writeFileSync(`${stem}.meta.json`, JSON.stringify({ sessionId: ID, ...before, afterBytes: now.length, afterSha256: createHash('sha256').update(now).digest('hex'), afterEvents: held.length }))
      return `${stem}.bak`
    },
    /** Another log in its place. */
    becomes(lines: readonly Line[]) { held = [...lines]; writeFileSync(`${path}.new`, packed ? Buffer.concat([pieces([header], 1), pieces(held, held.length)]) : pieces([header, ...held], 1)); renameSync(`${path}.new`, path) },
    undo(copy: string, lines: readonly Line[]) { copyFileSync(copy, `${path}.new`); renameSync(`${path}.new`, path); held = numbered(lines) },
  }
}

const words = ({ data }: PageEvent): string => ((data.content ?? (data.message as { content?: unknown } | undefined)?.content ?? []) as Array<{ text?: string; id?: string }>).map(block => block.text ?? block.id).join('|')
/** What an event is, whatever its place and its turn are called. */
const told = (events: readonly PageEvent[]): string[] => events.map(event => `${event.type} ${String(event.time)} ${words(event)}${event.steps === undefined ? '' : ` +${String(event.steps)}`}`)
/** All events from the newest page back to the beginning. */
function walk(path: string, asked: EventsAsked, before?: number): PageEvent[] {
  const pages: EventsPage[] = []
  do { const page = dshEventsPage(path, { ...asked, ...(before !== undefined ? { before } : {}) }); pages.unshift(page); before = page.next } while (before !== undefined && pages.length < 200)
  const events = pages.flatMap(page => page.events)
  expect(events.every((event, n) => n === 0 || event.seq > events[n - 1]!.seq)).toBe(true)
  return events
}
const whole = (rows: readonly Line[]): string => session(rows).path

describe('pages of a session whose log was cut', () => {
  it.each([[true, 1], [true, 3], [true, 100], [false, 3]])('have all that was before the cut, in its order, with the numbers it had (packed: %s, %d on a page)', (packed, limit) => {
    const rows = history(), more = [...later(), ...again()], cut = session(rows, packed), was = walk(whole(rows), ALL)
    cut.cut('k1'); cut.add(more)
    for (const asked of [{ limit, chars: 4000 }, { limit, chars: 4000, said: true }]) expect(told(walk(cut.path, asked))).toEqual(told(walk(whole([...rows, ...more]), asked)))
    const events = walk(cut.path, { limit, chars: 4000 }), upTo = was.findIndex(event => words(event) === 'two pallets')
    expect(events.slice(0, upTo).map(event => event.seq)).toEqual(was.slice(0, upTo).map(event => event.seq))
    // One place alone is read there too, as somebody does who takes the whole of a text.
    expect(told(dshEventsPage(cut.path, { ...ALL, limit: 1, before: was[2]!.seq + 1 }).events)).toEqual(told([was[2]!]))
  })

  it('go on through every cut that was made, one after the other', () => {
    const rows = history(), more = [...later(), ...again()], log = session(rows)
    log.cut('k1'); log.add(more); log.cut('k2'); log.add(later())
    writeFileSync(join(log.copies, 'z.meta.json'), 'nothing of a cut')
    const events = walk(log.path, { limit: 2, chars: 4000 }), was = walk(whole([...rows, ...more]), ALL)
    expect(told(events).slice(0, was.length)).toEqual(told(was)); expect(events).toHaveLength(was.length + 4)
    expect(events[1]!.seq).toBe(was[1]!.seq)
  })

  it('go on from a page that was read before the cut', () => {
    const rows = history(), log = session(rows), { events, next } = dshEventsPage(log.path, { limit: 4, chars: 4000 })
    log.cut('k1')
    expect(told([...walk(log.path, { limit: 4, chars: 4000 }, next), ...events])).toEqual(told(walk(whole(rows), ALL)))
  })

  it('are those of the log alone when the cut was undone, or when the log was begun anew', () => {
    const rows = [...history(), ...later(), ...later(), ...later()], log = session(rows), copy = log.cut('k1')
    expect(dshShift(log.path)).toBeGreaterThan(0)
    log.undo(copy, rows); log.add(later())
    expect(told(walk(log.path, { limit: 3, chars: 4000 }))).toHaveLength(walk(whole(rows), ALL).length + 4); expect(dshShift(log.path)).toBe(0)
    chmodSync(copy, 0); expect(walk(log.path, ALL)).toHaveLength(walk(whole(rows), ALL).length + 4); chmodSync(copy, 0o600)
    const anew = numbered([line('session/start'), began(1), said('hello'), ...[1, 2, 3, 4].map(n => answered(text(`step ${String(n)}`))), ...compacted('other'), answered(text('hello')), ended(1)])
    log.becomes(anew)
    expect(told(walk(log.path, ALL))).toEqual(told(walk(whole(anew), ALL)))
  })

  it('are those of the log alone after a cut was undone, also when the log had been compacted before, and the copy is gone', () => {
    const rows = [line('session/start'), began(1), said('hello'), ...compacted('k0'), answered(text('hello')), ended(1), ...history()], log = session(rows), copy = log.cut('k1')
    log.undo(copy, rows); rmSync(copy)
    expect(told(walk(log.path, { limit: 3, chars: 4000 }))).toEqual(told(walk(whole(rows), ALL))); expect(dshShift(log.path)).toBe(0)
  })

  it('go on in the copy also when the host has written the log anew in another form since', () => {
    const rows = history(), log = session(rows), was = told(walk(whole(rows), ALL))
    log.cut('k1')
    const now = readFileSync(log.path), first = now.indexOf(MAGIC, 4)
    writeFileSync(log.path, Buffer.concat([zstdCompressSync(jsonl([{ type: 'session', version: 5, id: ID }])), now.subarray(first)]))
    expect(told(walk(log.path, { limit: 3, chars: 4000 }))).toEqual(was)
  })

  // On Windows a file is read all the same when its rights are taken away.
  it.skipIf(process.platform === 'win32')('go as far as the log itself does while what says of the cut cannot be read, and are whole again after that', () => {
    const rows = history(), more = later(), log = session(rows), meta = log.cut('k1').replace('.bak', '.meta.json'), says = readFileSync(meta)
    log.add(more)
    // Half of it is there while it is being copied.
    for (const [none, again] of [[() => { chmodSync(meta, 0) }, () => { chmodSync(meta, 0o600) }], [() => { writeFileSync(meta, says.subarray(0, 40)) }, () => { writeFileSync(meta, says) }]] as const) {
      none(); expect(walk(log.path, { ...ALL, said: true }).map(words)).toEqual(['count the boxes', 'and the pallets?', 'one moment', 'two pallets', 'thanks', 'gladly']); again()
    }
    expect(told(walk(log.path, { limit: 3, chars: 4000 }))).toEqual(told(walk(whole([...rows, ...more]), ALL)))
  })

  it('show what is newer than a broken piece of an older copy, whichever it is', () => {
    const rows = history(), more = [...later(), ...again()], last = later()
    for (let n = 1; n < 8; n++) {
      const log = session(rows)
      log.cut('k1'); log.add(more); const copy = log.cut('k2'), bytes = readFileSync(copy), pieces: number[] = []; log.add(last)
      for (let at = bytes.indexOf(MAGIC); at >= 0; at = bytes.indexOf(MAGIC, at + 4)) pieces.push(at)
      expect(pieces).toHaveLength(8); writeFileSync(copy, Buffer.from(bytes).fill(0, pieces[n]! + 15, pieces[n + 1]))
      expect(dshEventsPage(log.path, { limit: 2, chars: 4000 }).events.map(words), String(n)).toEqual(['gladly', ''])
      const shown = walk(log.path, { limit: 3, chars: 4000 }).map(words); expect(shown.slice(-6), String(n)).toEqual(['none', '', '', 'thanks', 'gladly', ''])
      expect(shown.some(word => word.startsWith('更早的内容在备份里')), String(n)).toBe(true)
    }
  })

  it.each(['is not there', 'is cut short', ...(process.platform === 'win32' ? [] : ['cannot be read'])])('say at the cut that there is more when the copy %s, and keep what the log has', how => {
    const rows = history(), log = session(rows), copy = log.cut('k1')
    if (how === 'is not there') rmSync(copy)
    else if (how === 'is cut short') truncateSync(copy, statSync(copy).size - 40)
    else chmodSync(copy, 0)
    const shown = walk(log.path, { limit: 2, chars: 4000 }).filter(event => !event.type.startsWith('turn/'))
    expect(shown.map(words)).toEqual(['count the boxes', 'and the pallets?', 'one moment|c3', 'two', `更早的内容在备份里，现在读不到：session-cut-backups/${ID}`, 'two pallets'])
    expect(shown[4]).toMatchObject({ type: 'user/message', data: { source: { kind: 'host' } } })
    expect(walk(log.path, { ...ALL, said: true }).map(words)).toEqual(['count the boxes', 'and the pallets?', 'one moment', 'two pallets'])
    if (how !== 'cannot be read') return
    chmodSync(copy, 0o600)
    expect(told(walk(log.path, ALL))).toEqual(told(walk(whole(rows), ALL)))
  })

  it.skipIf(process.platform === 'win32')('end where the copy cannot be read on, also when that comes later, and go on by themselves once it can', () => {
    const rows = history(), log = session(rows), copy = log.cut('k1'), page = dshEventsPage(log.path, { limit: 4, chars: 4000 }), bytes = readFileSync(copy), told = `更早的内容在备份里，现在读不到：session-cut-backups/${ID}`
    const older = (): PageEvent[] => walk(log.path, { limit: 4, chars: 4000 }, page.next)
    chmodSync(copy, 0)
    const [only, ...more] = older()
    expect([words(only!), only!.seq, more]).toEqual([told, page.next! - 1, []])
    chmodSync(copy, 0o600)
    // One of its pieces is not what it was: the first with events in it, then the one before that, which has none.
    const first = bytes.indexOf(MAGIC, 4), broken = (from: number): Buffer => Buffer.from(bytes).fill(0, from + 15, bytes.indexOf(MAGIC, from + 4))
    writeFileSync(copy, broken(first))
    const some = older()
    expect(words(some[0]!)).toBe(told); expect(some[0]!.seq).toBe(some[1]!.seq - 1); expect(some.length).toBeGreaterThan(2)
    for (const now of [broken(0), bytes]) { writeFileSync(copy, now); expect(older().map(words)).toEqual(walk(whole(rows), ALL).map(words).slice(0, -4)) }
  })

  it('answer whoever has the newest event with what came after it, also when that stands before the cut', () => {
    const log = session([...history().slice(0, -3)]), asked = { limit: 3, chars: 4000 }
    log.cut('k1')
    const newest = dshEventsPage(log.path, asked).events.at(-1)!
    expect(words(newest)).toBe('two'); expect(newest.seq).toBeLessThan(dshShift(log.path) + 9)
    expect(dshEventsPage(log.path, { ...asked, after: newest.seq })).toMatchObject({ events: [] })
    log.add(later())
    const { events, next, anew } = dshEventsPage(log.path, { ...ALL, after: newest.seq })
    expect([events.map(words), next, anew]).toEqual([['', 'thanks', 'gladly', ''], undefined, undefined])
  })

  it('take the place of all that was shown for whoever asks by a number the log itself has', () => {
    const log = session(history())
    log.cut('k1'); log.add([...later(), ...later()])
    const page = dshEventsPage(log.path, { limit: 3, chars: 4000, after: 12 })
    expect([page.anew, page.events.length, page.next]).toEqual([true, 3, page.events[0]!.seq])
    const { anew } = dshEventsPage(whole([...history(), ...later()]), { limit: 3, chars: 4000, after: 12 })
    expect(anew).toBeUndefined()
  })

  it('are there however large the log is, or a copy of it', () => {
    const rows = [...history().slice(0, 3), said(randomBytes(1_200_000).toString('base64')), ...history().slice(3)], log = session(rows), copy = log.cut('k1'), meta = copy.replace('.bak', '.meta.json'), size = 300 * 1024 * 1024
    // Its last piece was never written whole.
    truncateSync(copy, size); writeFileSync(meta, JSON.stringify({ ...JSON.parse(readFileSync(meta, 'utf8')) as object, beforeBytes: size }))
    expect(told(walk(log.path, { limit: 5, chars: 4000 }))).toEqual(told(walk(whole(rows), ALL)))
    rmSync(copy); expect(walk(log.path, ALL).filter(event => words(event).startsWith('更早的内容在备份里'))).toHaveLength(1)
    const before = walk(log.path, ALL); truncateSync(log.path, size); expect(walk(log.path, ALL)).toEqual(before)
  })
})

it('what a session with a cut log said last, and the words after which it broke off, are found where they stand and named as on its pages', () => {
  const rows = [...history().slice(0, -5), ...compacted('k9')], log = session(rows)
  log.cut('k9')
  expect(dshLast(log.path, 100).said).toEqual({ text: 'one moment', at: rows.find(row => row.data.message?.content[0]?.text === 'one moment')!.time })
  log.add([began(4), said('go on'), ended(4, { kind: 'error', error: { code: 'SERVER' } })])
  const { failed } = dshLast(log.path, 100), asked = walk(log.path, ALL).find(event => words(event) === 'go on')!
  expect(failed).toMatchObject({ code: 'SERVER', after: asked.seq })
})
