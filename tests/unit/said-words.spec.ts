// @vitest-environment node
/** Which row of a session's log is which saying from its home's page, where people say the same few words again and again: a wrong number would be believed, a missing one costs little. */
import { appendFileSync, chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SaidWords } from '../../src/said-words.ts'
import { mkdtempSync } from '../temp-dirs.ts'

/** A session's log with the rows that its program writes, and what is told of the page's sayings: the place of the row of each. */
function at(harness = 'claude-code') {
  const path = join(mkdtempSync(join(tmpdir(), 'a2a-said-')), 'one.jsonl'), told: Record<string, number | undefined> = {}, size = (): number => statSync(path).size
  writeFileSync(path, '')
  const log = (row: object): number => { const place = size(), now = new Date().toISOString(); appendFileSync(path, `${JSON.stringify({ ...(harness === 'claude-code' ? { timestamp: now } : { created_at: now }), ...row })}\n`); return place }
  const line = (operation: string, content?: string): number => log({ type: 'queue-operation', operation, ...(content === undefined ? {} : { content }) })
  const row = (content: string, more: object): number => log({ type: 'user', message: { content }, origin: { kind: 'human' }, ...more })
  const way = new SaidWords(harness, () => path, (request, place) => { told[request] = place })
  return {
    path, size, log, way, told,
    /** Words come into the line of what waits; they are taken out of it, or all of it goes back into the box. */
    came: (content?: string) => line('enqueue', content), out: (content: string) => line('remove', content), back: (content: string) => line('popAll', content),
    /** The rows of words that were typed at rest, went in with the next turn, or in the middle of one; those of a held session, of a timer, of an older program and of Antigravity's. */
    typed: (content: string) => row(content, { promptSource: 'typed' }), next: (content: string, more: object = {}) => row(content, { promptSource: 'queued', ...more }), amid: (prompt: string) => log({ type: 'attachment', attachment: { type: 'queued_command', prompt, origin: { kind: 'human' } } }),
    held: (content: string) => row(content, { promptSource: 'sdk' }), timer: (content: string) => log({ type: 'user', message: { content }, isMeta: true, promptSource: 'system' }), old: (content: string) => log({ type: 'user', message: { content } }), agy: (content: string) => log({ type: 'USER_INPUT', step_index: 1, content }),
    peer: (content: string) => log({ type: 'user', origin: { kind: 'peer' }, message: { role: 'user', content: `Another Claude session sent a message:\n${content}\n\nThis came from another Claude session` } }),
    codex: (content: string) => log({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'user_message', message: content } }),
    piWeb: (id: string, parentId: string | null, content: string) => log({ type: 'message', id, parentId, timestamp: new Date().toISOString(), message: { role: 'user', content } }),
    /** The page says something: what stands in the log at the end of its typing, or once its session has answered, and whether it was seen to arrive. */
    page: (request: string | undefined, text: string, meanwhile = (): unknown => undefined, { arrived = true, ...how }: { arrived?: boolean; still?: boolean; held?: boolean; peer?: boolean } = {}) => { const mine = way.expect(request, text, size(), how); meanwhile(); way.follow(); if (how.held === true) way.answered(mine); else way.typed(mine, arrived) },
    /** The numbers of what waits at these places. */
    waits: (...places: number[]) => places.map(place => way.numberAt(place)),
  }
}

describe('a saying from the page stands under its number', () => {
  it('on its own row, whichever way it went in: at rest, with the next turn, in the middle of one', () => {
    const s = at(); let place = 0; s.page('r-1', 'go', () => { place = s.typed('go') }); expect(s.told).toEqual({ 'r-1': place })
    const places: number[] = []; for (const n of [2, 3]) s.page(`r-${String(n)}`, `and ${String(n)}`, () => { places.push(s.came(`and ${String(n)}`)) }); expect(s.waits(...places)).toEqual(['r-2', 'r-3']); expect(s.told).toEqual({ 'r-1': place })
    s.out('and 2'); const amid = s.amid('and 2'), next = s.next('and 3'); s.way.follow(); expect(s.told).toEqual({ 'r-1': place, 'r-2': amid, 'r-3': next })
    // Somebody may have read what waits a moment before that.
    expect(s.waits(...places)).toEqual(['r-2', 'r-3'])
  })
  it('each time when the same is said again after that, with tabs as its program writes them, behind older rows with the same words', () => {
    const s = at(); s.typed('go\ton'); const rows: number[] = []
    for (const n of [1, 2, 3]) s.page(`r-${String(n)}`, 'go\ton\r\n', () => { if (n > 1) s.came('go    on'); rows.push(n > 1 ? s.next('go    on') : s.typed('go    on')) })
    expect(s.told).toEqual({ 'r-1': rows[0], 'r-2': rows[1], 'r-3': rows[2] })
  })
  it('also where its program leaves out signs that do not show, or makes a letter and its mark one', () => {
    const s = at(), rows: number[] = []; for (const [n, [said, logged]] of [['done \u2714\ufe0f', 'done \u2714'], ['one\u200btwo', 'onetwo'], ['cafe\u0301', 'caf\u00e9'], ['\u200b go', 'go'], ['\u{1f469}\u200d\u{1f33e}', '\u{1f469}\u200d\u{1f33e}']].entries()) s.page(`r-${String(n)}`, said!, () => { rows.push(s.typed(logged!)) })
    expect(Object.values(s.told)).toEqual(rows); s.page('r-9', 'cafe', () => { s.typed('caf\u00e9') }); expect(s.told['r-9']).toBeUndefined()
  })
  it('also when it was at rest and works by then, and while others go in that waited before it', () => {
    const s = at(); let place = 0; s.page('r-1', 'go', () => { place = s.came('go') }); expect(s.waits(place)).toEqual(['r-1']); s.came('look')
    let row = 0; s.page('r-2', 'on', () => { row = s.next('go'); s.next('look'); s.way.follow(); place = s.came('on') }); expect(s.told).toEqual({ 'r-1': row }); expect(s.waits(place)).toEqual(['r-2'])
  })
  it('also when hooks hold its row back and more is said meanwhile, and when it waits in the line for minutes', () => {
    const s = at(); let row = 0, place = 0; s.page('r-1', 'go'); s.page('r-2', 'on', () => { row = s.typed('go'); s.way.follow(); place = s.came('on') }); expect(s.waits(place)).toEqual(['r-2'])
    const late = s.next('on', { timestamp: new Date(Date.now() + 300_000).toISOString() }); s.way.follow(); expect(s.told).toEqual({ 'r-1': row, 'r-2': late })
  })
  it('in Antigravity\'s CLI, whose log says nothing of what waits', () => { const s = at('antigravity'); s.page('r-1', 'go'); s.agy('and'); s.way.follow(); expect(s.told).toEqual({}); s.page('r-2', 'on'); const row = s.agy('on'); s.way.follow(); expect(s.told).toEqual({ 'r-2': row }) })
  it('in a session that this program holds: its line has entries without words, before it too, and of a window that is gone', () => {
    const s = at(), rows: number[] = []; s.came('go'); s.page('r-1', 'go', () => { s.came(); rows.push(s.held('go')) }, { held: true }); expect(s.told).toEqual({ 'r-1': rows[0] })
    s.came(); s.page('r-2', 'go', () => { s.came(); rows.push(s.held('go')) }, { held: true }); expect(s.told).toEqual({ 'r-1': rows[0], 'r-2': rows[1] })
    // A timer that says the same is no person.
    s.page('r-3', 'look', () => { s.came(); s.timer('look'); rows.push(s.held('look')) }, { held: true }); expect(s.told['r-3']).toBe(rows[2])
    // Somebody goes on with it in a window.
    const place = s.size(); s.page('r-4', 'and on', () => { s.came('and on') }); expect(s.waits(place)).toEqual(['r-4'])
  })
})

describe('and under none, on no row and nowhere in the line, where nobody can tell whose the words are', () => {
  /** What is told in the end: nothing, or that it is not known any more. */
  const none = (s: ReturnType<typeof at>): void => { s.way.follow(); expect(Object.values(s.told).filter(place => place !== undefined)).toEqual([]) }

  it('while a window is opened in which others speak, before what this program handed over is answered for', () => {
    // The same words by hand: their entry is not that of what was handed over, which has none with its words.
    const s = at(), mine = s.way.expect('r-1', 'look', s.size(), { held: true }), same = s.came('look'); s.way.follow(); expect(s.waits(same)).toEqual([undefined]); s.held('look'); s.next('look'); none(s); s.way.answered(mine)
    // Other words by hand still wait when the page says them too, now into the window.
    const t = at(), first = t.way.expect('r-1', 'look', t.size(), { held: true }), theirs = t.came('go'); t.held('look'); t.way.follow(); t.way.answered(first); expect(t.told['r-1']).toBeGreaterThan(theirs)
    let own = 0; t.page('r-2', 'go', () => { own = t.came('go') }); expect(t.waits(theirs, own)).toEqual([undefined, undefined]); t.next('go'); t.way.follow(); expect(t.told['r-2']).toBeUndefined()
    // What was handed over failed; what comes into the line without its words after that is somebody's.
    const u = at(), failed = u.way.expect('r-1', 'look', u.size(), { held: true }); u.way.answered(failed); u.came(); u.page('r-2', 'go', () => { u.came('go') }); u.next('go'); none(u)
  })
  it('while the same words are on their way twice: from the page, by hand, from a timer, whichever came first', () => {
    for (const go of ['go', '<my-part> go']) for (const other of ['page', 'hand', 'timer'] as const) for (const first of [true, false]) {
      const s = at(), places: number[] = [], theirs = (): void => { if (other === 'page') s.page('r-0', go, () => { places.push(s.came(go)) }); else places.push(s.came(go)) }
      if (first) theirs(); s.page('r-1', go, () => { places.push(s.came(go)) }); if (!first) theirs()
      s.way.follow(); expect(s.waits(...places), `${other} ${String(first)}`).toEqual([undefined, undefined]); for (const mine of [first, !first]) if (mine || other !== 'timer') s.next(go); else s.timer(go); none(s)
      // Once both have their rows it goes on as before.
      const row = s.size(); s.page('r-2', go, () => { s.came(go); s.next(go) }); expect(s.told['r-2'], `${other} ${String(first)}`).toBeGreaterThan(row)
    }
    // Both come into the line while it is typed.
    const both = at(), entries: number[] = []; both.page('r-1', 'go', () => { for (let n = 0; n < 2; n++) { entries.push(both.came('go')); both.way.follow() } }); expect(both.waits(...entries)).toEqual([undefined, undefined]); both.next('go'); both.next('go'); none(both)
    // What came while the first was typed is somebody else's, as that never went in: it waits before the second, and its row comes first, also minutes later.
    for (const never of ['withdrawn', 'unseen']) for (const row of ['amid', 'next'] as const) {
      const t = at(), mine = t.way.expect('r-0', 'go', t.size()), theirs = t.came('go'); t.way.follow(); if (never === 'withdrawn') t.way.withdraw(mine); else t.way.typed(mine, false)
      let own = 0; t.page('r-1', 'go', () => { own = t.came('go') }); expect(t.waits(theirs, own), never).toEqual([undefined, undefined]); t[row]('go'); t.way.follow(); expect(t.told['r-1'], never).toBeUndefined()
    }
    // Somebody says the same by hand in the same second, and stands there first; its own entry comes late, while the same is typed once more and never goes in.
    for (const never of ['withdrawn', 'unseen']) for (const harness of ['claude-code', 'antigravity']) {
      const t = at(harness), late = (): number => harness === 'claude-code' ? t.came('go') : t.agy('go'); t.page('r-1', 'go', () => { if (harness === 'claude-code') t.typed('go'); else t.agy('go') }); expect(t.told['r-1'], harness).toBe(0)
      const mine = t.way.expect('r-2', 'go', t.size()); late(); t.way.follow(); if (never === 'withdrawn') t.way.withdraw(mine); else t.way.typed(mine, false); none(t)
    }
    // Pictures without words are told apart by nothing at all; an empty line in what somebody says is none.
    const p = at('antigravity'), alone = (): number => p.log({ type: 'USER_INPUT', step_index: 1, content: '<USER_REQUEST>\n\n</USER_REQUEST>', media: [{ mime_type: 'image/png', uri: '/kept/1.png' }] })
    p.page('r-1', '', alone); p.agy('one\n\ntwo'); p.way.follow(); expect(p.told['r-1']).toBe(0); alone(); none(p)
    // Its own row is not written yet, and the same comes into the line.
    const s = at(); s.page('r-1', 'go'); const place = s.came('go'); s.way.follow(); expect(s.waits(place)).toEqual([undefined]); s.typed('go'); s.next('go'); none(s)
    // An entry came while they were typed, and they went in at once: then it is somebody else's.
    for (const how of ['typed', 'old'] as const) { const t = at(); let entry = 0; t.page('r-1', 'go', () => { entry = t.came('go') }); expect(t.waits(entry)).toEqual(['r-1']); t[how]('go'); none(t); expect(t.waits(entry), how).toEqual([undefined]) }
  })
  it('while something waits of which the log does not say the words: that may be any', () => {
    const s = at(); s.page('r-1', 'go', () => { s.came() }); s.next('go'); none(s); const place = s.size(); s.page('r-2', 'on', () => { s.came('on') }); expect(s.waits(place)).toEqual([undefined])
  })
  it('when they went back into the box, or were taken out and never written down, and somebody says them again', () => {
    for (const gone of ['back', 'out'] as const) for (const works of [true, false]) {
      const s = at(), place = s.size(); s.page('r-1', 'go', () => { s.came('go') }); s[gone]('go'); if (works) s.came('go'); s[works ? 'next' : 'typed']('go'); none(s); expect(s.waits(place), gone).toEqual([undefined]); if (works) s.next('go'); none(s)
    }
  })
  it('when several went in as one, also where that reads like another that waits', () => {
    const s = at(); s.page('r-1', 'go\non', () => { s.came('go\non') }); for (const words of ['go', 'on']) s.came(words); s.next('go\non', { mergedSendUuids: ['a'] }); none(s)
    const own = s.next('go\non'); s.way.follow(); expect(s.told).toEqual({ 'r-1': own })
  })
  it('when its program does not say whether a row had waited, as older ones do not: what waited may have been taken back, and this be somebody else\'s', () => {
    const s = at(); s.page('r-1', 'go', () => { s.came('go') }); s.old('go'); none(s); let row = 0; s.page('r-2', 'on', () => { row = s.old('on') }); expect(s.told).toEqual({ 'r-2': row })
    // Other words that wait are not touched by it.
    const t = at(); t.came('look'); t.page('r-1', 'go', () => { row = t.came('go') }); t.old('look'); t.way.follow(); expect(t.waits(row)).toEqual(['r-1'])
  })
  it('when they did not stand in the log at the end of their typing, whether they were seen to arrive or not: they may still come, and be taken for what is said next', () => {
    for (const how of ['unseen', 'seen'] as const) { const s = at(); s.page('r-1', 'go', undefined, { arrived: how !== 'unseen' }); s.page('r-2', 'go', () => { s.typed('go') }); s.typed('go'); none(s) }
    // What was not typed at all is in nobody's way.
    const s = at(), mine = s.way.expect('r-1', 'go', 0); s.way.withdraw(mine); s.page('r-2', 'go', () => { s.typed('go') }); expect(s.told).toEqual({ 'r-2': 0 })
  })
  it('when their session answered without them, or they stand nowhere long after they were typed: then they never come, whoever says them next', () => {
    for (const [harness, how] of [['claude-code', 'typed'], ['claude-code', 'next'], ['antigravity', 'agy']] as const) { const s = at(harness); s.page('r-1', 'go', undefined, { held: true }); if (how === 'next') s.came('go'); s[how]('go'); none(s) }
    // Somebody says them in a window while they are handed over: Claude Code tells its own rows apart.
    for (const how of ['typed', 'next'] as const) { const s = at(); s.page('r-1', 'go', () => { if (how === 'next') s.came('go'); s[how]('go') }, { held: true }); none(s) }
    for (const [ms, there] of [[29_000, true], [31_000, false]] as const) { const s = at(); s.page('r-1', 'go'); s.log({ type: 'user', message: { content: 'go' }, promptSource: 'typed', timestamp: new Date(Date.now() + ms).toISOString() }); s.way.follow(); expect(s.told['r-1'], String(ms)).toBe(there ? 0 : undefined) }
  })
  it('when another row came in its place: it went in as part of other words, or not at all', () => {
    const s = at('antigravity'); s.page('r-1', 'go'); s.agy('the lids\ngo'); s.agy('go'); none(s)
    // Neither when that row may be one of those before it, of which nobody knows whether they went in.
    const t = at('antigravity'); t.page('r-1', 'go'); t.agy('the lids'); t.page('r-2', 'on'); t.agy('go'); t.agy('on'); none(t)
  })
  it('while its log cannot be read, nor what the end of a line that was being written may be', () => {
    // What waited there further up nobody knows then; a short log is read as a whole the next time.
    for (const size of [5, 5 * 1024 * 1024]) {
      const s = at(); rmSync(s.path); mkdirSync(s.path); s.way.typed(s.way.expect('r-1', 'go', size), true); rmSync(s.path, { recursive: true }); writeFileSync(s.path, ''); if (size > 5) s.log({ type: 'x', filler: 'x'.repeat(size) }); s.typed('go'); none(s)
      const place = s.size(); s.page('r-2', 'on', () => { s.typed('on') }); expect(s.told).toEqual(size > 5 ? {} : { 'r-2': place })
    }
    const t = at(), row = `${JSON.stringify({ type: 'user', message: { content: 'go' } })}\n`; appendFileSync(t.path, row.slice(0, 20)); t.page('r-1', 'go', () => { appendFileSync(t.path, row.slice(20)) }); none(t)
  })
  it('for what stood in the line before the page said anything, near its log\'s end also when it was taken out since; but not at rest, where nothing waits', () => {
    for (const taken of [true, false]) { const s = at(); s.came('go'); if (taken) s.out('go'); s.page('r-1', 'go', () => { s.came('go') }); for (let n = 0; n < 2; n++) s.next('go'); none(s) }
    // Further up it is what its log has as waiting, a timer's too.
    for (const [timer, go] of [[true, 'go'], [false, 'go'], [false, '<my-part> go']] as const) { const s = at(); if (timer) { s.came(go); s.timer(go) } s.came(go); s.log({ type: 'x', filler: 'x'.repeat(2 * 1024 * 1024) }); const place = s.size(); s.page('r-1', go, () => { s.came(go) }); expect(s.waits(place), String(timer)).toEqual([undefined]) }
    const t = at(); t.came('go'); let row = 0; t.page('r-1', 'go', () => { row = t.typed('go') }, { still: true }); expect(t.told).toEqual({ 'r-1': row })
  })
})

describe('a number that was told is taken back', () => {
  it('when the same words come once more within moments, into the line or as a row: the first may have been somebody else\'s', () => {
    for (const second of [(s: ReturnType<typeof at>) => s.came('go'), (s: ReturnType<typeof at>) => s.came(), (s: ReturnType<typeof at>) => s.typed('go')]) {
      const s = at(); s.page('r-1', 'go', () => { s.typed('go') }); expect(s.told).toEqual({ 'r-1': 0 }); s.came('on'); s.typed('on'); s.way.follow(); expect(s.told).toEqual({ 'r-1': 0 }); second(s); s.way.follow(); expect(s.told).toStrictEqual({ 'r-1': undefined })
    }
  })
  it('when they come among others that went in with them, as Antigravity takes up what waits, or when it is not said', () => {
    for (const words of ['go\nthe lids', 'the lids\ngo\nand on']) { const s = at('antigravity'); s.page('r-1', 'go', () => { s.agy('go') }); s.agy('going\non the go'); s.way.follow(); expect(s.told).toEqual({ 'r-1': 0 }); s.agy(words); s.way.follow(); expect(s.told).toStrictEqual({ 'r-1': undefined }) }
    // Behind others the page's words have no number: a row that is theirs, or that of the first after all.
    const a = at('antigravity'); a.page('r-1', 'go', () => { a.agy('go') }); a.page(undefined, 'go'); a.agy('go'); a.way.follow(); expect(a.told).toStrictEqual({ 'r-1': undefined })
    const s = at(); s.page('r-1', 'go', () => { s.typed('go') }); s.log({ type: 'queue-operation', operation: 'enqueue', content: 'go', timestamp: undefined }); s.way.follow(); expect(s.told).toStrictEqual({ 'r-1': undefined })
  })
  it('but not when they come later than what was typed can take, as long as the log says what waits', () => {
    const later = (s: ReturnType<typeof at>, row: object): void => { s.log({ ...row, timestamp: new Date(Date.now() + 31_000).toISOString() }); s.way.follow() }
    const s = at(); s.page('r-1', 'go', () => { s.typed('go') }); later(s, { type: 'queue-operation', operation: 'enqueue', content: 'go' }); later(s, { type: 'user', message: { content: 'go' }, promptSource: 'typed' }); expect(s.told).toEqual({ 'r-1': 0 })
    const t = at('antigravity'); t.page('r-1', 'go', () => { t.agy('go') }); expect(t.told).toEqual({ 'r-1': 0 }); t.log({ type: 'USER_INPUT', step_index: 2, content: 'go', created_at: new Date(Date.now() + 600_000).toISOString() }); t.way.follow(); expect(t.told).toStrictEqual({ 'r-1': undefined })
  })
  it('when it turns out that nothing was typed, or that nobody saw it arrive', () => {
    for (const how of ['not typed', 'unseen'] as const) { const s = at(), mine = s.way.expect('r-1', 'go', 0); s.typed('go'); s.way.follow(); expect(s.told).toEqual({ 'r-1': 0 }); if (how === 'unseen') s.way.typed(mine, false); else s.way.withdraw(mine); expect(s.told, how).toStrictEqual({ 'r-1': undefined }) }
  })
})

/**
 * What may happen in a window, by chance: a person at it, a timer and the page say the same few words, and they go in as that program does it; between whiles this
 * program holds the session, and hands over what the page says. Beside the log stands whose each row and each entry is.
 */
function course(harness: string, seed: number): { told: number; wrong: string[] } {
  let state = seed, working = false, line: Array<{ who: string; text: string; place: number }> = [], back: typeof line = [], draft = false, n = 0
  const rnd = (): number => (state = (Math.imul(state ^ (state >>> 15), 2246822519) + 0x9e3779b9) >>> 0) / 2 ** 32, chance = (p: number): boolean => rnd() < p, pick = <T>(list: readonly T[]): T => list[Math.floor(rnd() * list.length)]!
  const claude = harness === 'claude-code', s = at(harness), whose = new Map<number, string>(), late: Array<() => void> = [], wrong: string[] = [], words = (): string => pick(['go on', 'go on', 'and on', 'go on\nand on', '<my-part> go on', `more ${String(state)}`])
  /** Those of the page that were typed while the same was said by hand: Antigravity's log says nothing until they have a row, and the number stands on the first until then. */
  const both = new Set<string>()
  const settled = (): void => { for (const own of late.splice(0)) own() }
  const row = (who: string, text: string, write: (text: string) => number): void => {
    // What went back into Antigravity's box, and is said again as it was before anything else, at once or line by line, is still the page's.
    const again = back.find(one => one.text === text)?.who ?? who, own = (): void => { both.delete(who); whose.set(write(text), who === 'hand' || who === 'several' ? again : who) }; back = []
    // Hooks of Claude Code's run before a row is written: other rows may come in between.
    if (claude && chance(0.4)) late.push(own); else { settled(); own() }
  }
  const arrive = (who: string, text: string): void => { if (working) line.push({ who, text, place: claude ? s.came(chance(0.03) ? undefined : text) : -1 }); else { working = true; row(who, text, claude ? s.typed : s.agy) } }
  const acts: Record<string, () => void> = {
    hand: () => { draft = false; arrive('hand', words()) },
    timer: () => { if (!claude) return; const text = words(), place = s.came(text); if (working) line.push({ who: 'timer', text, place }); else { working = true; row('timer', text, s.timer) } },
    page: () => {
      if (draft) return
      const id = `r-${String(++n)}`, text = words(), mine = s.way.expect(claude || line.length === 0 ? id : undefined, text, s.size()), fate = rnd()
      if (chance(0.5)) { const act = pick(claude ? ['hand', 'timer', 'step', 'end'] : ['hand', 'end']); if (!claude && act === 'hand') both.add(id); acts[act]!() }
      if (fate < 0.05) { s.way.withdraw(mine); return }
      if (fate > 0.1) arrive(id, text); s.way.follow(); s.way.typed(mine, fate > 0.1)
    },
    step: () => { if (claude && working) for (const { who, text } of line.splice(0, chance(0.7) ? 9 : 1)) { s.out(text); if (chance(0.9)) row(who, text, who === 'timer' ? s.timer : s.amid) } },
    end: () => {
      settled(); working = line.length > 0; const all = line.splice(0); if (all.length === 0) return
      if (all.length === 1 || (claude && chance(0.7))) for (const { who, text } of all) row(who, text, who === 'timer' ? s.timer : claude ? s.next : s.agy)
      else { for (const { who } of all) both.delete(who); row('several', all.map(one => one.text).join('\n'), text => claude ? s.next(text, { mergedSendUuids: all.slice(1) }) : s.agy(text)) }
    },
    back: () => { if (line.length === 0) return; if (claude) s.back('all'); else { back.push(...line); draft = true } line = [] },
    look: () => { s.way.follow() },
    held: () => {
      if (working || line.length > 0 || late.length > 0) return
      const id = `r-${String(++n)}`, text = words(), mine = s.way.expect(id, text, s.size(), { held: true }); if (claude) s.came(chance(0.1) ? text : undefined)
      // At times its session answers without it, or somebody has it open in a window by then.
      if (claude && chance(0.2)) whose.set(s.typed(words()), 'hand'); if (chance(0.7)) whose.set((claude ? s.held : s.agy)(text), id)
      s.way.follow(); s.way.answered(mine)
    },
  }
  for (let k = 0; k < 40; k++) {
    acts[pick(['hand', 'hand', 'timer', 'page', 'page', 'page', 'step', 'end', 'end', 'end', 'back', 'held', 'look'])]!()
    if (chance(0.5)) settled(); if (late.length > 0) continue
    s.way.follow(); for (const [id, place] of Object.entries(s.told)) if (place !== undefined && whose.get(place) !== id && !both.has(id)) wrong.push(`${String(seed)}: ${id} on a row of ${String(whose.get(place))}`)
    if (claude) for (const { who, place } of line) { const id = s.way.numberAt(place); if (id !== undefined && id !== who) wrong.push(`${String(seed)}: ${id} beside what waits of ${who}`) }
  }
  rmSync(s.path); return { told: Object.values(s.told).filter(place => place !== undefined).length, wrong }
}
it.each(['claude-code', 'antigravity'])('in any order of these things no number stands on a row or beside an entry that is somebody else\'s (%s)', harness => {
  const all = Array.from({ length: 400 }, (_, seed) => course(harness, seed + 1)); expect(all.flatMap(one => one.wrong)).toEqual([]); expect(all.reduce((sum, one) => sum + one.told, 0)).toBeGreaterThan(300)
}, 30_000)

it('reads its log on from where it ended, and nothing when there is nothing new', () => {
  const s = at(); s.page('r-1', 'go', () => { s.typed('go') }); expect(s.way.read).toBe(s.size()); chmodSync(s.path, 0); expect(() => { s.way.follow() }).not.toThrow(); chmodSync(s.path, 0o600)
})

describe('peer inbox and window/ACP channels never cross-attribute', () => {
  it('a window or ACP saying never claims a peer inbox row with the same words, and a peer row does not retract a window saying', () => {
    for (const how of [{}, { held: true }] as const) {
      const s = at()
      s.page('r-win', 'go', () => { s.peer('go') }, how)
      expect(s.told).toEqual({})
      const own = how.held ? s.held('go') : s.typed('go')
      s.way.follow()
      expect(s.told).toEqual(how.held ? {} : { 'r-win': own })
      if (!how.held) {
        // Another session sending the same words via peer inbox must not retract the owner's window attribution.
        s.peer('go')
        s.way.follow()
        expect(s.told).toEqual({ 'r-win': own })
      }
    }
  })

  it('a peer inbox saying only claims a peer row, never a person row (typed, queued, or sdk), and retracts on a second peer row', () => {
    for (const humanRow of ['typed', 'next', 'held'] as const) {
      const s = at()
      s.page('r-peer', 'go', () => { s[humanRow]('go') }, { peer: true })
      expect(s.told, humanRow).toEqual({})
      const pRow = s.peer('go')
      s.way.follow()
      expect(s.told, humanRow).toEqual({ 'r-peer': pRow })
      // A subsequent human row with the same text does not retract peer attribution.
      s.typed('go')
      s.way.follow()
      expect(s.told, humanRow).toEqual({ 'r-peer': pRow })
      // A second peer row within LATE_MS DOES retract peer attribution (ambiguous peer delivery).
      s.peer('go')
      s.way.follow()
      expect(s.told, humanRow).toStrictEqual({ 'r-peer': undefined })
    }
    // Real Claude Code peer flow: enqueue followed by peer row.
    const s = at(); let qPlace = 0, pPlace = 0
    s.page('r-peer-q', 'go', () => { qPlace = s.came('go') }, { peer: true })
    expect(s.waits(qPlace)).toEqual(['r-peer-q'])
    pPlace = s.peer('go'); s.way.follow()
    expect(s.told).toEqual({ 'r-peer-q': pPlace })
  })

  it('tracks codex and pi-web sayings by log position', () => {
    const cx = at('codex'); cx.codex('go')
    let p1 = 0; cx.page('r-cx', 'go', () => { p1 = cx.codex('go') }); expect(cx.told).toEqual({ 'r-cx': p1 })
    const pw = at('pi-web'); pw.log({ type: 'session', id: 's1', timestamp: new Date().toISOString() }); pw.piWeb('1', null, 'go')
    let p2 = 0; pw.page('r-pw', 'go', () => { p2 = pw.piWeb('2', '1', 'go') }); expect(pw.told).toEqual({ 'r-pw': p2 })
  })
})
