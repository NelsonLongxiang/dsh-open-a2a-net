// @vitest-environment node
/** Sessions whose window is closed, in the report of a machine: which rows there are of them, when each was closed, and what stands while nobody can tell. */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { expect, it, onTestFinished } from 'vitest'
import { closedWindows } from '../../cli/closed-windows.mjs'

const MIN = 60_000, DAY = 24 * 60 * MIN, T = 1_790_000_000_000, A = 'claude-code:a', B = 'claude-code:b', C = 'antigravity:c'
const temp = (): string => { const d = mkdtempSync(join(tmpdir(), 'a2a-closed-')); onTestFinished(() => { rmSync(d, { recursive: true, force: true }) }); return d }
const one = (id: string, at = T) => ({ id, name: `The ${id}`, folder: '/work', at }), open = (...ids: string[]) => new Map([['claude-code', new Set(ids)]])
const row = (id: string, more: object = {}): object => ({ id, name: `The ${id}`, harness: id.split(':')[0], state: 'stopped', why: 'exited', mute: 'exited', works: expect.any(Function), mtimeMs: T, ...more })
/** A machine on which it is said what is found to be closed, and noted what was looked for. */
function machine(folder = temp()) {
  const m = { folder, file: join(folder, 'closed-windows.json'), now: T, more: false, found: {} as Record<string, Array<ReturnType<typeof one>> | undefined>, asked: [] as Array<{ harness: string; since: number; open: string[]; leaves: boolean[] }>,
    begin: () => closedWindows(temp(), folder, ['tmp'], { now: () => m.now, probe: { windows: (_: string, harness: string, { open, since, leaves }: { open: Set<string>; since: number; leaves: (folder: string) => boolean }) => {
      m.asked.push({ harness, since, open: [...open], leaves: ['/work', '/work/tmp/x'].map(leaves) }); const sessions = m.found[harness]; return sessions === undefined ? undefined : { sessions, more: m.more }
    } } }) }
  return m
}

it('a session stays on the list when its window is closed, with the moment it was, until it is open again', () => {
  const m = machine(), shut = m.begin(); m.found['claude-code'] = [one(B)]
  // Nobody saw when that one was closed.
  const [first] = shut.look(open(A), new Set([A])); expect(first).toEqual(row(B)); expect(first.works()).toBe('/work'); expect(m.asked).toEqual([{ harness: 'claude-code', since: T - 14 * DAY, open: [A], leaves: [false, true] }])
  m.now += MIN; m.found['claude-code'] = [one(A), one(B)]; expect(shut.look(open(), new Set())).toEqual([row(A, { closedAt: T + MIN }), row(B)])
  // It is written down for the owner alone, by the number of the session: the next program knows it too.
  expect(JSON.parse(readFileSync(m.file, 'utf8'))).toEqual({ [A]: T + MIN }); if (process.platform !== 'win32') expect(statSync(m.file).mode & 0o777).toBe(0o600)
  const next = m.begin(); m.now += MIN; expect(next.look(open(), new Set())).toEqual([row(A, { closedAt: T + MIN }), row(B)])
  // Opened again it is one of the others, though what was found before still has it; and the next time it is closed is another one.
  expect(next.look(open(A), new Set([A]))).toEqual([row(B)]); expect(JSON.parse(readFileSync(m.file, 'utf8'))).toEqual({}); m.now += MIN; expect(next.look(open(), new Set())).toEqual([row(A, { closedAt: T + 3 * MIN }), row(B)])
  expect(next.look(open(A), new Set([A]))).toEqual([row(B)]); expect(next.look(new Map(), new Set())).toEqual([row(B)]); m.now += MIN; expect(next.look(open(), new Set())).toEqual([row(A, { closedAt: T + 4 * MIN }), row(B)])
  // What the report tells of in another way, as one that the owner has opened from the page, is not told of twice.
  expect(next.look(open(), new Set([A]))).toEqual([row(B)])
})

it('the moment is told for as long as nothing has happened in it since', () => {
  const m = machine(), shut = m.begin(); m.found['claude-code'] = [one(A, T + 2 * MIN)]; shut.look(open(A), new Set([A]))
  // What its program wrote while it ended may be a little later than the report without it.
  m.now += MIN; expect(shut.look(open(), new Set())).toEqual([row(A, { mtimeMs: T + 2 * MIN, closedAt: T + MIN })])
  // It was opened again, spoken to and closed between two reports, or while this program did not run: nobody saw when that was.
  m.found['claude-code'] = [one(A, T + 2 * MIN + 1)]; m.now += 5 * MIN; expect(shut.look(open(), new Set())).toEqual([row(A, { mtimeMs: T + 2 * MIN + 1 })])
})

it('what the report tells of in another way takes no place away from the others, and is looked for at once when it is told of no longer', () => {
  const m = machine(), shut = m.begin(); m.found['claude-code'] = []; shut.look(open(A), new Set([B])); expect(m.asked[0]!.open).toEqual([A, B])
  // Ended by force it is told of by the file that its program left, until somebody sweeps that away.
  m.now += MIN; expect(shut.look(open(), new Set([A, B]))).toEqual([]); m.found['claude-code'] = [one(A)]; m.now += MIN; expect(shut.look(open(), new Set([A, B]))).toEqual([]); expect(m.asked).toHaveLength(2)
  m.now += MIN; expect(shut.look(open(), new Set([B]))).toEqual([row(A, { closedAt: T + MIN })]); m.now += MIN; shut.look(open(), new Set([B])); expect(m.asked).toHaveLength(3)
})

it('it is looked for at once when a window is closed, with the next report while there is more to read, and else every five minutes', () => {
  const m = machine(), shut = m.begin(), looks = (after: number, ...ids: string[]): number => { m.now += after; shut.look(open(...ids), new Set(ids)); return m.asked.length }
  m.found['claude-code'] = []; expect([looks(0, A, B), looks(MIN, A, B), looks(3 * MIN, A, B), looks(MIN, A, B), looks(MIN, A), looks(MIN, A), looks(MIN, A, B), looks(3 * MIN, A, B)]).toEqual([1, 1, 1, 2, 3, 3, 3, 4])
  m.more = true; m.found['claude-code'] = [one(C)]; expect(looks(5 * MIN, A, B)).toBe(5); m.now += MIN; expect(shut.look(open(A, B), new Set([A, B]))).toEqual([row(C)]); m.more = false; expect([m.asked.length, looks(MIN, A, B), looks(MIN, A, B)]).toEqual([6, 7, 7])
})

it('while nobody can tell what is open, or what is closed, what was known stands', () => {
  const m = machine(), shut = m.begin(), both = new Map([['claude-code', new Set([A])], ['antigravity', new Set([C])]]); m.found = { 'claude-code': [one(B)], antigravity: [] }
  expect(shut.look(both, new Set([A, C]))).toEqual([row(B)])
  // Of Antigravity nobody knows which are open now: that is no window closed. It comes back as it was.
  m.now += MIN; m.found.antigravity = [one(C)]; expect(shut.look(open(A), new Set([A]))).toEqual([row(B)]); expect(shut.look(both, new Set([A, C]))).toEqual([row(B)])
  // A window is closed, but the logs cannot be read: they are looked at again with the next report.
  m.found['claude-code'] = undefined; both.set('claude-code', new Set()); expect(shut.look(both, new Set([C]))).toEqual([row(B)]); m.found['claude-code'] = [one(A), one(B)]; m.now += MIN; expect(shut.look(both, new Set([C]))).toEqual([row(A, { closedAt: T + MIN }), row(B)])
})

it('told are the thirty that moved last, and the moment of each for two weeks', () => {
  const m = machine(), shut = m.begin(), many = Array.from({ length: 25 }, (_, i) => one(`claude-code:n${String(i)}`, T - i)), others = Array.from({ length: 25 }, (_, i) => one(`antigravity:n${String(i)}`, T - i)); m.found = { 'claude-code': many, antigravity: others }
  const told = shut.look(new Map([['claude-code', new Set([A])], ['antigravity', new Set()]]), new Set([A])); expect(told.map(({ mtimeMs }) => T - mtimeMs)).toEqual(Array.from({ length: 30 }, (_, i) => Math.floor(i / 2)))
  shut.look(open(), new Set()); m.now += 14 * DAY - 1; shut.look(open(), new Set()); expect(shut.at({ id: A, why: 'exited' })).toEqual({ closedAt: T }); m.now += 1; shut.look(open(), new Set()); expect(shut.at({ id: A, why: 'exited' })).toEqual({})
})

it('one whose program ended without a word has its moment as well, and nothing else that stopped', () => {
  const m = machine(), shut = m.begin(); m.found['claude-code'] = []; shut.look(open(A), new Set([A])); m.now += MIN; shut.look(open(), new Set([A]))
  expect([shut.at({ id: A, why: 'exited' }), shut.at({ id: A, why: 'dialog' }), shut.at({ id: A }), shut.at({ id: B, why: 'exited' })]).toEqual([{ closedAt: T + MIN }, {}, {}, {}])
})

it('what cannot be written down is known for as long as this program runs; what cannot be read is no reason to stop', () => {
  const folder = temp(); mkdirSync(join(folder, 'closed-windows.json.tmp')); const m = machine(folder), shut = m.begin(); m.found['claude-code'] = [one(A)]; shut.look(open(A), new Set([A])); expect(shut.look(open(), new Set())).toEqual([row(A, { closedAt: T })])
  writeFileSync(m.file, '{"claude-co'); expect(m.begin().look(open(), new Set())).toEqual([row(A)])
})

it('its row says what its log says of it: when something last happened, and the words said last, cut short', () => {
  const home = temp(), long = 'so many boxes '.repeat(40).trim(), projects = join(home, '.claude', 'projects', '-work'), agy = join(home, '.gemini', 'antigravity-cli'), logs = join(agy, 'brain', 'c', '.system_generated', 'logs'), now = Date.now() - MIN, iso = (at: number): string => new Date(at).toISOString()
  for (const dir of [projects, join(home, '.claude', 'sessions'), join(agy, 'annotations'), join(agy, 'conversations'), logs]) mkdirSync(dir, { recursive: true })
  const common = { cwd: '/work', entrypoint: 'cli' }
  writeFileSync(join(projects, 'a.jsonl'), [{ type: 'user', ...common, timestamp: iso(now - 9000), message: { role: 'user', content: 'how many?' }, origin: { kind: 'human' } }, { type: 'assistant', ...common, timestamp: iso(now - 5000), message: { content: [{ type: 'text', text: long }] } }, { type: 'custom-title', customTitle: 'The boxes' }].map(line => JSON.stringify(line)).join('\n'))
  writeFileSync(join(agy, 'conversations', 'c.db'), ''); writeFileSync(join(logs, 'transcript_full.jsonl'), [{ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(now - 8000), content: 'which lamp?' }, { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(now - 7000), content: 'The red one.' }].map(line => JSON.stringify(line)).join('\n'))
  const db = new DatabaseSync(join(agy, 'conversation_summaries.db')); db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, last_modified_time INTEGER, workspace_uris TEXT)'); db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run('c', 'The lamp', now - 4000, JSON.stringify([pathToFileURL('/work').href])); db.close()
  const shut = closedWindows(home, home, []), told = shut.look(new Map([['claude-code', new Set()], ['antigravity', new Set()]]), new Set())
  // The name a person gave it counts before the one on Antigravity's own list, and is cut as that of an open one: a host takes no longer one.
  for (const [given, name] of [['The red lamp', 'The red lamp'], ['x'.repeat(300), 'x'.repeat(200)]]) { writeFileSync(join(agy, 'annotations', 'c.pbtxt'), `title: "${given!}"\n`); expect(closedWindows(home, home, []).look(new Map([['antigravity', new Set()]]), new Set())).toMatchObject([{ id: C, name }]) }
  expect(told).toEqual([row(A, { name: 'The boxes', mtimeMs: now - 5000, said: { at: now - 5000, text: [...long].slice(0, 300).join('') } }), row(C, { name: 'The lamp', mtimeMs: now - 7000, said: { at: now - 7000, text: 'The red one.' } })])
})
