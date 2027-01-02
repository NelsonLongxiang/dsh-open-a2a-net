// @vitest-environment node
/** What another machine tells of its sessions: what of a report is taken, how it is kept, and who stays when the list is cut. */
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { homeNumber } from '../../src/machine.ts'
import { MACHINE_FORGOTTEN_MS, MACHINE_LOST_MS, MachineReports, readMachineReport, reporterOf, REPORTS_MAX, turnWays, type MachineReport } from '../../src/machine-reports.ts'
import { listUserSessions, PromptIdempotency, USER_SESSIONS_MAX, type UserSessionListDeps } from '../../src/user-sessions.ts'
import { mkdtempSync } from '../temp-dirs.ts'

/** The number of the installation of Linux this machine seems to have. */
const linux = vi.hoisted(() => ({ number: '' }))
vi.mock('node:fs/promises', async original => { const fs = await original<typeof import('node:fs/promises')>(); return { ...fs, readFile: async (path: string, ...more: never[]) => { if (path !== '/etc/machine-id') return await fs.readFile(path, ...more); if (linux.number === '') throw new Error('no such file'); return linux.number } } })

const ID = '0123456789ab', HOME = 'ba9876543210', T0 = 1_700_000_000_000
const session = (more: object = {}): object => ({ id: 'claude-code:a', name: 'a', harness: 'claude-code', state: 'idle', ...more })
const body = (sessions: unknown, more: object = {}): object => ({ machine: { id: ID, name: 'a small box' }, home: HOME, sessions, ...more })
const taken = (...sessions: unknown[]): Exclude<ReturnType<typeof readMachineReport>, string> => { const read = readMachineReport(body(sessions)); if (typeof read === 'string') throw new Error(read); return read }
const report = (home = HOME, ...sessions: object[]): MachineReport => { const read = readMachineReport(body(sessions, { home })); if (typeof read === 'string') throw new Error(read); return read.report }

describe('a report', () => {
  it('says whose it is, or is none', () => {
    for (const [bad, field] of [[null, 'machine.id'], [[], 'machine.id'], [body([], { machine: { id: 'BOARD', name: 'x' } }), 'machine.id'], [body([], { machine: { id: ID, name: ' \n' } }), 'machine.name'],
      [body([], { machine: { id: ID, name: 'x'.repeat(101) } }), 'machine.name'], [body([], { home: undefined }), 'home'], [body([], { home: '/home/me' }), 'home'], [body({}), 'sessions']] as const) expect(readMachineReport(bad), field).toBe(field)
    expect(readMachineReport(body([], { machine: { id: ID, name: ' the\nbox' } }))).toMatchObject({ report: { machine: { name: 'the box' } } })
    expect(readMachineReport(body([], { machine: { id: ID, name: 'x'.repeat(100), url: 'http://x' }, more: 1 }))).toEqual({ report: { machine: { id: ID, name: 'x'.repeat(100) }, home: HOME, sessions: [] }, left: [] })
  })

  it('keeps every session that is as it should be, and names the others with what is wrong with them', () => {
    const bad: Array<[unknown, string]> = [[null, 'harness'], [session({ harness: 'Claude' }), 'harness'], [session({ id: 'antigravity:a' }), 'id'], [session({ id: 'claude-code:../a' }), 'id'], [session({ name: '\u0007' }), 'name'],
      [session({ state: 'on the way' }), 'state'], [session({ why: 'A' }), 'why'], [session({ said: { text: 'x', at: 1.5 } }), 'said']]
    const { report: { sessions }, left } = taken(...bad.map(([row]) => row), session())
    expect(sessions).toEqual([session()])
    expect(left).toEqual(bad.map(([, field], at) => ({ at, field })))
    for (const [more, field] of [[{ said: { text: ' ', at: T0 } }, 'said'], [{ said: { text: 'x'.repeat(2001), at: T0 } }, 'said'], [{ name: 'x'.repeat(201) }, 'name'], [{ mtimeMs: 'now' }, 'mtimeMs'], [{ since: 1.5 }, 'since'], [{ since: 0 }, 'since'], [{ id: `claude-code:${'x'.repeat(129)}` }, 'id'],
      [{ waiting: 'x' }, 'waiting'], [{ waiting: [{ what: 'x' }] }, 'waiting'], [{ waiting: [{ what: 'x'.repeat(501), since: T0 }] }, 'waiting'], [{ waiting: [{ what: 'x', since: T0, by: 'friday' }] }, 'waiting'],
      [{ waiting: [{ what: 'x', since: T0, seq: -1 }] }, 'waiting'], [{ waiting: Array(17).fill({ what: 'x', since: T0 }) }, 'waiting']] as const) expect(taken(session(more)), JSON.stringify(more).slice(0, 80)).toEqual({ report: expect.objectContaining({ sessions: [] }), left: [{ at: 0, field }] })
    // It names a few, not all of a long list; and no more than 200 sessions are taken, whichever they are.
    const many = taken(...Array.from({ length: 30 }, () => null), ...Array.from({ length: 210 }, (_, n) => session({ id: `claude-code:${String(n)}` })))
    expect(many.report.sessions).toHaveLength(200); expect(many.left).toHaveLength(8)
    expect(taken(...Array.from({ length: 201 }, (_, n) => session({ id: `claude-code:${String(n)}` }))).left).toEqual([{ at: 200, field: 'number' }])
  })

  it('is built from the fields that are known, at their full length, with each name on one line', () => {
    const full = { why: 'dialog', since: T0, waiting: Array(16).fill({ what: '😀'.repeat(500), by: '2026-01-09', since: T0, seq: 0 }), said: { text: `${'😀'.repeat(1998)}\n�`, at: T0 }, mtimeMs: T0, name: '箱'.repeat(200) }
    expect(taken(session({ ...full, can: ['stop'], machine: { id: 'x' }, reporter: 'x' })).report.sessions).toEqual([session(full)])
    expect(taken(session({ name: 'the\nboxes \u001b[31m\u009bred\u2028', waiting: [{ what: 'which\r\none', since: T0 }] })).report.sessions).toEqual([session({ name: 'the boxes [31m red', waiting: [{ what: 'which one', since: T0 }] })])
  })

  it('has what a session asks, as it can be answered, only under a key', () => {
    const question = { id: '0', question: 'Which first?', header: 'Order', options: [{ label: 'the boxes', description: 'they are in the way' }, { label: 'the shelf' }], multiSelect: false, cut: true }, matter = { what: 'Which first?', since: T0, key: 'k-1' }
    const told = (more: object): unknown => taken(session({ waiting: [{ ...matter, ...more }] })).report.sessions[0]!.waiting![0]
    expect(told({ questions: [{ ...question, more: 1, options: question.options.map(option => ({ ...option, preview: 'x' })) }] })).toEqual({ ...matter, questions: [question] })
    expect(told({ key: undefined, questions: [question] })).toEqual({ what: 'Which first?', since: T0 })
    for (const bad of ['x', [], [{ ...question, id: 0 }], [question, question], [{ ...question, options: [{ label: '' }] }]]) expect(told({ questions: bad })).toEqual(matter)
  })

  it('says what can be done with the turn of a session, each way by itself; what is not known is left out', () => {
    const told = (ways: unknown): unknown => taken(session({ ways })).report.sessions[0]!.ways, ways = { steer: true, queue: true, stop: 'no-server', model: true }
    expect(told({ ...ways, more: true })).toEqual(ways); expect(told({ ...ways, steer: 1, stop: 'No server', model: 'Not now' })).toEqual({ queue: true }); for (const bad of [undefined, null, 'x', [], {}, { steer: false }]) expect(told(bad), JSON.stringify(bad)).toBeUndefined()
  })

  it('takes until when a limit has stopped a session, of no other', () => {
    const until = T0 + 60_000
    expect(taken(session({ state: 'stopped', why: 'limit', until })).report.sessions[0]).toMatchObject({ why: 'limit', until }); expect(taken(session({ state: 'stopped', why: 'error', until })).report.sessions[0]).not.toHaveProperty('until')
    expect(taken(session({ state: 'stopped', why: 'limit', until: 'soon' })).left).toEqual([{ at: 0, field: 'until' }])
  })

  it('takes since when a box has stood in the window of a session, at work or not', () => {
    for (const how of [{ state: 'working' }, { state: 'stopped', why: 'dialog' }]) expect(taken(session({ ...how, dialogSince: T0 })).report.sessions[0]).toMatchObject({ ...how, dialogSince: T0 })
    expect(taken(session({ state: 'working', dialogSince: 'long' })).left).toEqual([{ at: 0, field: 'dialogSince' }])
  })

  it('takes since when words wait for a session that is not at work, and what keeps them out', () => {
    const stuck = { since: T0, why: 'draft' }; expect(taken(session({ stuck })).report.sessions).toEqual([session({ stuck })]); expect(taken(session({ stuck: { ...stuck, text: 'go' } })).report.sessions[0]!.stuck).toEqual(stuck)
    for (const bad of [null, 'draft', { since: T0 }, { why: 'draft' }, { since: 'x', why: 'draft' }, { since: T0, why: 'No word' }]) expect(taken(session({ stuck: bad })).left, JSON.stringify(bad)).toEqual([{ at: 0, field: 'stuck' }])
  })

  it('takes when the window of a session was closed, of no other that stopped; it is told also of a machine that is not heard of any more', () => {
    const shut = { state: 'stopped', why: 'exited', mute: 'exited', closedAt: T0 }
    expect(taken(session(shut)).report.sessions).toEqual([session(shut)]); expect(taken(session({ ...shut, why: 'dialog' })).report.sessions[0]).not.toHaveProperty('closedAt')
    for (const closedAt of ['now', 0, 1.5]) expect(taken(session({ ...shut, closedAt })).left).toEqual([{ at: 0, field: 'closedAt' }])
    let now = T0; const reports = new MachineReports('', () => now); reports.take(report(HOME, session(shut)), 'd1'); now += MACHINE_LOST_MS + 1
    expect(reports.sessions()[0]).toMatchObject({ state: 'lost', mute: 'exited', closedAt: T0 }); expect(reports.sessions()[0]).not.toHaveProperty('why')
  })

  it('tells of a session whose log lies on two machines where it is open, or where something happened in it last and it can still be read; only two that are open leave it unclear which one is meant', () => {
    const shut = { state: 'stopped', why: 'exited', mute: 'exited' }, at = (n: number): object => ({ mtimeMs: T0 + n })
    const told = (...of: object[]): unknown[] => { let now = T0; const reports = new MachineReports('', () => now); of.forEach((one, i) => { reports.take(report(String(i).padStart(12, '0'), session(one)), `d${String(i)}`); now += MACHINE_LOST_MS / 2 }); return reports.sessions().map(({ mtimeMs = T0, ambiguous }) => [mtimeMs - T0, ambiguous === true]) }
    // Where there are four of them, the first two have not been heard of for long: closed everywhere, one that can still be read stays; else the last that was at work.
    for (const [of, rows] of [[[{ ...shut, ...at(9) }, at(5)], [[5, false]]], [[at(5), { ...shut, ...at(9) }], [[5, false]]], [[{ ...shut, ...at(5) }, { ...shut, ...at(9) }, { ...shut, ...at(7) }], [[9, false]]], [[shut, { ...shut, ...at(1) }], [[1, false]]],
      [[at(5), { ...shut, ...at(9) }, at(7)], [[5, true], [7, true]]], [[{ ...shut, ...at(9) }, { ...shut, ...at(3) }, { ...shut, ...at(4) }, at(2)], [[2, false]]],
      [[{ ...shut, ...at(9) }, { ...shut, ...at(4) }, { ...shut, ...at(3) }, { ...shut, ...at(4) }], [[4, false]]], [[{ ...shut, ...at(3) }, { ...shut, ...at(9) }, ...['b', 'c'].map(id => ({ id: `claude-code:${id}` }))], [[9, false], [0, false], [0, false]]]] as const) expect(told(...of)).toEqual(rows)
  })

  it('keeps rename on eligible sessions and strips it on held, exited, dialog, or muted window rows', () => {
    expect(taken(session({ say: true, rename: true })).report.sessions[0]!.rename).toBe(true)
    expect(taken({ id: 'codex:019b0000-0000-7000-8000-000000000001', harness: 'codex', name: 'c', state: 'idle', rename: true }).report.sessions[0]!.rename).toBe(true)
    for (const ineligible of [
      session({ say: true, rename: true, folder: '/w', asksFirst: true }),
      session({ rename: true, mute: 'off' }),
      session({ rename: true, state: 'stopped', why: 'exited' }),
      session({ rename: true, state: 'stopped', why: 'dialog' }),
    ]) expect(taken(ineligible).report.sessions[0]!.rename).toBeUndefined()
    expect(readMachineReport(body([], { renames: true }))).toMatchObject({ report: { renames: true } })
  })

  it('accepts valid standing goal state on eligible sessions and rejects malformed goal objects', () => {
    const good = { state: 'active', rounds: 1, maxRounds: 20 }
    expect(taken(session({ say: true, goals: true, goal: good })).report.sessions[0]).toMatchObject({ goals: true, goal: good })
    expect(taken(session({ say: true, goals: true, goal: { state: 'stopped', why: 'paused', rounds: 3, maxRounds: 20 } })).report.sessions[0]?.goal).toEqual({ state: 'stopped', why: 'paused', rounds: 3, maxRounds: 20 })
    // Malformed goal drops the row with field 'goal'
    expect(taken(session({ say: true, goal: { state: 'weird', rounds: 1, maxRounds: 20 } })).left).toEqual([{ at: 0, field: 'goal' }])
    expect(taken(session({ say: true, goal: { state: 'active', rounds: 1, maxRounds: 0 } })).left).toEqual([{ at: 0, field: 'goal' }])
    // Pi Web and held ACP cannot advertise goals: true
    expect(taken({ id: 'pi-web:019b0000-0000-7000-8000-000000000001', harness: 'pi-web', name: 'p', state: 'idle', say: true, delivery: 'native', goals: true }).report.sessions[0]!.goals).toBeUndefined()
    expect(taken(session({ say: true, folder: '/w', asksFirst: true, goals: true })).report.sessions[0]!.goals).toBeUndefined()
  })
})

describe('what the owner can do from here with the turn of a session elsewhere', () => {
  const told = (more: object): Parameters<typeof turnWays>[0] => ({ ...session(more), machine: { id: ID, name: 'x', seenAt: T0 }, reporter: 'r', ...more }) as never, all = { steer: true, queue: true, stop: true, recall: true, model: true }, held = { folder: '/w', asksFirst: true }
  it('is told way by way, with the reason where there is none', () => {
    const both = (why: string): object => ({ steer: why, stop: why, recall: why, model: why }), some = { steer: 'no-server', queue: true, stop: 'no-server', recall: 'no-entry', model: 'dialog' }
    /** Whether it can be opened to an agent is told beside them, in the table below. */
    const turn = (...row: Parameters<typeof turnWays>): object => { const { lets: _, ...ways } = turnWays(...row); return ways }
    for (const [more, says, does, ways] of [
      [{ say: true, ways: all }, true, true, all], [{ say: true, ways: some }, true, true, some], [{ say: true, ways: { steer: true, stop: 'no-entry' } }, true, true, { steer: true, stop: 'no-entry', recall: 'older', model: 'older' }],
      // Its machine does not wait here for the one, or for the other.
      [{ say: true, ways: all }, false, true, { steer: 'lost', queue: 'lost', stop: true, recall: true, model: true }], [{ say: true, ways: all }, true, false, { ...all, stop: 'lost', recall: 'lost', model: 'lost' }], [{ say: true, ways: some }, false, false, { ...some, queue: 'lost' }],
      // Its report program is of an earlier release. It could already end the turns of sessions that were opened from here.
      [{ say: true }, true, true, both('older')], [{ say: true, ...held }, true, true, { steer: 'no-entry', queue: true, stop: true, recall: 'older', model: 'no-entry', asks: 'older' }],
      // Only one that was opened from here is told whether to ask, by a report program that knows of it, also while it asks.
      ...[[{}, 'older'], [{ asks: true }, true]].map(([more, asks]) => [{ say: true, ...held, state: 'stopped', why: 'dialog', ways: { ...all, ...more as object } }, true, true, { ...all, model: 'no-entry', asks }] as const), [{ say: true, ...held, ways: { ...all, asks: true } }, true, false, { ...all, stop: 'lost', recall: 'lost', model: 'no-entry', asks: 'lost' }], [{ say: true, ways: { ...all, asks: true } }, true, true, all],
      [{ say: true, ways: all, ambiguous: true }, true, true, both('ambiguous')], [{ say: true, ways: all, state: 'lost' }, true, true, both('lost')], [{ ways: all, mute: 'window' }, true, true, both('window')],
      // What waits for a window that is closed can be taken back all the same.
      [{ ways: { recall: true }, mute: 'exited' }, true, true, { ...both('exited'), recall: true }], [{ ways: { recall: true }, mute: 'exited' }, true, false, { ...both('exited'), recall: 'lost' }], [{ mute: 'exited' }, true, true, both('exited')],
      [{ ways: all }, true, true, { ...both('off'), recall: true }], [{ ways: { steer: true, stop: true } }, true, true, both('off')], [{ ways: all, state: 'stopped', why: 'dialog' }, true, true, both('dialog')],
      // Only Claude Code has a list of models to choose from, in a window of its own: whatever else stands in the way of the others, they have none.
      ...[{ harness: 'codex', delivery: 'native' }, { harness: 'antigravity' }, { delivery: 'native' }, held].flatMap(other => [[{ say: true, ways: all, ...other }, true, true, { ...all, model: 'no-entry', ...(other === held ? { asks: 'older' } : {}) }], [{ ways: all, mute: 'exited', ...other }, true, true, { ...both('exited'), recall: true, model: 'no-entry', ...(other === held ? { asks: 'exited' } : {}) }]] as const),
    ] as ReadonlyArray<readonly [object, boolean, boolean, object]>) expect(turn(told(more), says, does), `${JSON.stringify(more)} ${String(says)} ${String(does)}`).toEqual(ways)
  })

  it('can open it to an agent wherever words of theirs go in, also while a question stands in its window; not by an older program there', () => {
    for (const [more, does, lets] of [
      [{ say: true, lets: true }, true, true], [{ say: true, lets: true }, false, 'lost'], [{ say: true }, true, 'older'], [{ say: true }, false, 'older'],
      [{ say: true, lets: true, harness: 'codex', delivery: 'native' }, true, true], [{ say: true, lets: true, harness: 'pi-web', delivery: 'native' }, true, true], [{ say: true, lets: true, harness: 'antigravity' }, true, true], [{ say: true, lets: true, ...held }, true, true],
      // Whoever is asked something there can be told of by nobody now, and is still the owner's to open.
      [{ lets: true, state: 'stopped', why: 'dialog' }, true, true], [{ lets: true, mute: 'dialog' }, true, true],
      [{ lets: true }, true, 'off'], [{ lets: true, mute: 'window' }, true, 'window'], [{ lets: true, mute: 'exited' }, true, 'exited'], [{ lets: true, mute: 'access' }, true, 'access'],
      [{ say: true, lets: true, state: 'lost' }, true, 'lost'], [{ say: true, lets: true, ambiguous: true }, true, 'ambiguous'],
    ] as ReadonlyArray<readonly [object, boolean, true | string]>) expect(turnWays(told(more), true, does).lets, `${JSON.stringify(more)} ${String(does)}`).toBe(lets)
  })

  it('stands on the list: the open ways among what can be done, the reasons beside them', () => {
    const rows = [told({ id: 'claude-code:a', say: true, ways: all, lets: true }), told({ id: 'claude-code:b', say: true, ways: { steer: 'no-server', queue: true, stop: 'no-server', recall: 'no-entry' } }), told({ id: 'claude-code:c', mute: 'window' })]
    const list = (does: boolean, says = true): unknown[] => listUserSessions({
      live: () => false, joined: () => true, archived: () => false, agent: () => undefined, role: () => null, taint: () => {}, idem: new PromptIdempotency(), ids: () => [], name: id => id, team: () => null, reported: () => rows, says: () => says, does: () => does,
    }).sessions.map(row => { expect(row).not.toHaveProperty('ways'); expect(row).not.toHaveProperty('lets'); return [row.id.at(-1), row.can, row.cannot] })
    expect(list(true)).toEqual([['a', ['say', 'steer', 'queue', 'stop', 'recall', 'model', 'lets'], undefined], ['b', ['say', 'queue'], { steer: 'no-server', stop: 'no-server', recall: 'no-entry', model: 'older', lets: 'older' }], ['c', [], { steer: 'window', stop: 'window', recall: 'window', model: 'window', lets: 'window' }]])
    // Nobody there waits for words, or for something to do: what waits until a turn is over has no reason of its own.
    expect(list(false)[0]).toEqual(['a', ['say', 'steer', 'queue'], { stop: 'lost', recall: 'lost', model: 'lost', lets: 'lost' }]); expect(list(true, false)[0]).toEqual(['a', ['stop', 'recall', 'model', 'lets'], { steer: 'lost' }])
  })
})

it('a home folder is told from others by its path and by the installation it is in', async () => {
  const number = async (path: string, of = ''): Promise<string> => { linux.number = of; return await homeNumber(path) }, numbers = [await number('/home/me'), await number('/home/you'), await number('/home/me', 'one\n'), await number('/home/me', 'two\n')]
  for (const one of numbers) expect(one).toMatch(/^[0-9a-f]{12}$/)
  expect(new Set(numbers).size).toBe(4); expect(await number('/home/me', 'one\n')).toBe(numbers[2])
})

describe('what was reported', () => {
  const at = (): string => join(mkdtempSync(join(tmpdir(), 'a2a-reports-')), 'a2a', 'machine-reports.json')
  it('stands until the next report from the same home folder on the same machine, also over a restart, in a file for the owner alone', () => {
    const path = at(), reports = new MachineReports(path, () => T0), other = 'cccccccccccc'
    expect(existsSync(path)).toBe(false)
    expect([reports.take(report(HOME, session(), session({ id: 'claude-code:b' })), 'd1'), reports.take(report(other, session({ id: 'claude-code:c' })), 'd1'), reports.take(report(HOME, session()), 'd1')]).toEqual([true, true, true])
    const rows = [HOME, other].map((home, n) => ({ ...session({ id: `claude-code:${'ac'[n]!}` }), machine: { id: ID, name: 'a small box', seenAt: T0 }, reporter: reporterOf(ID, home) }))
    expect(reports.sessions()).toEqual(rows)
    const again = new MachineReports(path, () => T0); expect(again.sessions()).toEqual(rows); expect([again.hears(reporterOf(ID, HOME), 'd1'), again.hears(reporterOf(ID, HOME), '')]).toEqual([true, false])
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
    // One row that cannot be read does not take the others with it, and a file that is none begins anew.
    writeFileSync(path, JSON.stringify([{ machine: 1, seenAt: T0 }, null, ...JSON.parse(readFileSync(path, 'utf8')) as unknown[]])); expect(new MachineReports(path, () => T0).sessions()).toEqual(rows)
    writeFileSync(path, '{'); const anew = new MachineReports(path, () => T0); expect(anew.sessions()).toEqual([]); expect(anew.take(report(), 'd1')).toBe(true)
  })

  it('comes from whom the owner let report: another delegate is a new reporter to the audit, and too many homes are not taken', () => {
    let now = T0
    const reports = new MachineReports('', () => now), own = reporterOf(ID, HOME), homes = Array.from({ length: REPORTS_MAX }, (_, n) => String(n).padStart(12, '0'))
    expect(reports.hears(own, 'd1')).toBe(false)
    reports.take(report(), 'd1'); expect([reports.hears(own, 'd1'), reports.hears(own, 'd2'), reports.hears(reporterOf(ID, homes[0]!), 'd1')]).toEqual([true, false, false])
    now += MACHINE_LOST_MS; expect(reports.hears(own, 'd1')).toBe(true); now++; expect(reports.hears(own, 'd1')).toBe(false)
    expect(homes.map(home => reports.take(report(home), 'd1'))).toEqual([...Array(REPORTS_MAX - 1).fill(true), false])
    expect(reports.take(report(), 'd1')).toBe(true)
    // Those nobody has heard of for a week make room.
    now += MACHINE_FORGOTTEN_MS + 1; expect(reports.take(report(homes.at(-1)), 'd1')).toBe(true); expect(reports.sessions()).toEqual([])
  })
})

it('of a list that is cut none of the host\'s own sessions goes for those told of, and of these the ones that wait or have stopped stay', () => {
  const told = (id: string, more: object): ReturnType<NonNullable<UserSessionListDeps['reported']>>[number] => ({ ...session({ id: `claude-code:${id}`, mtimeMs: T0, ...more }), machine: { id: ID, name: 'x', seenAt: T0 }, reporter: 'r' }) as never
  const deps = (own: number, reported: ReturnType<NonNullable<UserSessionListDeps['reported']>>): UserSessionListDeps => ({
    live: () => false, joined: () => true, archived: () => false, agent: () => undefined, role: () => null, taint: () => {}, idem: new PromptIdempotency(),
    ids: () => Array.from({ length: own }, (_, n) => `session-${String(n).padStart(8, '0')}`), name: id => id, team: () => null, mtimeMs: id => T0 - 1000 + Number(id.slice(8)), reported: () => reported, reads: reporter => reporter === 'r',
  })
  const quiet = Array.from({ length: USER_SESSIONS_MAX }, (_, n) => told(`q${String(n)}`, { mtimeMs: T0 + n })), needs = [told('stopped', { state: 'stopped', why: 'limit', mtimeMs: 1 }), told('waits', { waiting: [{ what: 'x', since: T0 }], mute: 'dialog', mtimeMs: 2 })]
  const { sessions, truncated } = listUserSessions(deps(3, [...quiet, ...needs])), ids = sessions.map(row => row.id)
  expect(truncated).toBe(true); expect(ids).toHaveLength(USER_SESSIONS_MAX + 3)
  expect(ids.slice(-5)).toEqual(['session-00000002', 'session-00000001', 'session-00000000', 'claude-code:waits', 'claude-code:stopped'])
  // The two that were quiet for longest made room.
  expect(ids).not.toContain('claude-code:q0'); expect(ids).not.toContain('claude-code:q1'); expect(ids).toContain('claude-code:q2')
  expect(sessions[0]).toMatchObject({ can: ['read'] }); expect(sessions[0]).not.toHaveProperty('reporter')
  expect(listUserSessions(deps(3, needs)).truncated).toBe(false)
  // One whose window is closed goes before them all, however lately it was at work.
  const shut = told('shut', { state: 'stopped', why: 'exited', mute: 'exited', mtimeMs: T0 + 9_000 }), all = listUserSessions(deps(3, [shut, ...quiet, ...needs.slice(1)])).sessions.map(row => row.id)
  expect(all).toHaveLength(USER_SESSIONS_MAX + 3); expect(all).not.toContain('claude-code:shut'); expect(all).not.toContain('claude-code:q0'); expect(all).toContain('claude-code:q1'); expect(listUserSessions(deps(3, [shut, ...needs])).sessions[0]).toMatchObject({ id: 'claude-code:shut' })
  const own = listUserSessions(deps(USER_SESSIONS_MAX + 1, needs)); expect(own.truncated).toBe(true); expect(own.sessions).toHaveLength(USER_SESSIONS_MAX + 2); expect(own.sessions.map(row => row.id)).not.toContain('session-00000000')
})

describe('a session of another machine that its owner has opened to an agent', () => {
  const A = 'claude-code:a', B = 'claude-code:b', HELPER = { id: 'mcp:helper', name: '小帮手' }, own = reporterOf(ID, HOME), DAY = 24 * 60 * 60_000
  const open = (id = A, more: object = {}): object => ({ session: id, ...HELPER, at: T0, by: 'd-1', ...more })
  const told = (lets?: unknown, more: object = {}): MachineReport => { const read = readMachineReport(body([session(), session({ id: B, name: 'b' })], { ...(lets === undefined ? {} : { lets }), ...more })); if (typeof read === 'string') throw new Error(read); return read.report }
  const opened = (reports: MachineReports): unknown[] => reports.sessions().map(row => row.opened?.map(one => one.id))

  it('says so on its row, with the delegate it was opened with; what is not as it should be is left out, and a program without such a list opens none', () => {
    const reports = new MachineReports('', () => T0); reports.take(told([open(), open(A, { id: 'mcp:other', name: 'Other', by: 'd-2' }), open('claude-code:gone'), null, 7, open('../a'), open(B, { at: 'x' }), open(B, { by: '' }), open(B, { id: '' }), open(B, { name: 'x'.repeat(33) })]), 'rep')
    expect(reports.sessions().map(({ lets, opened: its }) => [lets, its])).toEqual([[true, [{ ...HELPER, at: T0, by: 'd-1' }, { id: 'mcp:other', name: 'Other', at: T0, by: 'd-2' }]], [true, undefined]])
    expect(told(Array.from({ length: 201 }, (_, n) => open(`claude-code:${String(n)}`))).lets).toHaveLength(200); expect(told([open('../a')]).lets).toEqual([]); expect(told('x')).not.toHaveProperty('lets')
    reports.take(told(), 'rep'); for (const row of reports.sessions()) { expect(row).not.toHaveProperty('lets'); expect(row).not.toHaveProperty('opened') }
  })

  it('is closed here at once when its owner closes it, and its machine is told so until it has closed it; opened again later it is open', () => {
    let now = T0; const reports = new MachineReports('', () => now); reports.take(told([open(), open(B)]), 'rep'); expect(reports.closes(own)).toEqual([])
    reports.lets(A, HELPER.id, false); expect(opened(reports)).toEqual([undefined, [HELPER.id]]); expect(reports.closes(own)).toEqual([{ session: A, agent: HELPER.id, at: T0 }])
    // A report that was on its way, or a machine that could not be reached: it still has it, and is told once more.
    now += MACHINE_LOST_MS * 3; reports.take(told([open(), open(B)]), 'rep'); expect(opened(reports)).toEqual([undefined, [HELPER.id]]); expect(reports.closes(own)).toHaveLength(1)
    // Opened anew while that stands, it is the later one that counts, whatever that machine's clock says of today; as long as it has not got there, the one before stays closed.
    reports.lets(A, HELPER.id, true); reports.take(told([open(), open(B)]), 'rep'); expect(opened(reports)).toEqual([undefined, [HELPER.id]]); expect(reports.closes(own)).toHaveLength(1); reports.take(told([open(A, { at: T0 + 1 }), open(B)]), 'rep'); expect(opened(reports)).toEqual([[HELPER.id], [HELPER.id]]); expect(reports.closes(own)).toEqual([])
    reports.take(told([open()]), 'rep'); expect(opened(reports)).toEqual([[HELPER.id], undefined])
    // Another agent's stays as it is.
    reports.take(told([open(), open(A, { id: 'mcp:other', name: 'Other' })]), 'rep'); reports.lets(A, HELPER.id, false); expect(opened(reports)).toEqual([['mcp:other'], undefined])
  })

  it('is closed also when it was opened a moment ago and no report has told of it; what is opened long after that is another matter', () => {
    let now = T0; const reports = new MachineReports('', () => now); reports.take(told([]), 'rep'); reports.lets(A, HELPER.id, false); expect(reports.closes(own)).toEqual([])
    now += 60_000; reports.take(told([]), 'rep'); reports.take(told([open()]), 'rep'); expect(opened(reports)).toEqual([undefined, undefined]); expect(reports.closes(own)).toEqual([{ session: A, agent: HELPER.id, at: T0 }])
    // From now on it is known which one was meant.
    reports.take(told([open(A, { at: T0 + 1 })]), 'rep'); expect(opened(reports)).toEqual([[HELPER.id], undefined])
    reports.take(told([]), 'rep'); reports.lets(A, HELPER.id, false); now += 5 * 60_000; reports.take(told([]), 'rep'); reports.take(told([open()]), 'rep'); expect(opened(reports)).toEqual([[HELPER.id], undefined])
    // Closed and opened again before any report: it is open.
    reports.take(told([]), 'rep'); reports.lets(A, HELPER.id, false); reports.lets(A, HELPER.id, true); reports.take(told([open()]), 'rep'); expect(opened(reports)).toEqual([[HELPER.id], undefined])
  })

  it('is closed on a machine that was away for weeks, and over a restart of this host; a machine nobody closed anything on is forgotten after a week as before', () => {
    let now = T0; const file = join(mkdtempSync(join(tmpdir(), 'a2a-lets-')), 'machine-reports.json'), begin = (): MachineReports => new MachineReports(file, () => now), away = 'aa9876543210', quiet = 'bb9876543210'
    let reports = begin(); reports.take(told([open()], { home: away }), 'rep'); reports.take(told([open(B)], { home: quiet, sessions: [session({ id: B })] }), 'rep'); reports.lets(A, HELPER.id, false); expect(reports.where(B, HELPER.id)).toHaveLength(2)
    now += 29 * DAY; reports = begin(); reports.take(told([]), 'rep'); expect(reports.where(A, HELPER.id).map(({ reporter }) => reporter)).toEqual([reporterOf(ID, away), own]); expect(reports.where(B, HELPER.id)).toHaveLength(2)
    // It is heard of again: it is told before anything is done there, and stands on no row as open meanwhile.
    reports = begin(); reports.take(told([open()], { home: away }), 'rep'); expect(reports.sessions().flatMap(row => row.opened ?? [])).toEqual([]); expect(reports.closes(reporterOf(ID, away))).toEqual([{ session: A, agent: HELPER.id, at: T0 }])
    now += 30 * DAY + 1; reports.take(told([]), 'rep'); expect(reports.where(A, HELPER.id).map(({ reporter }) => reporter)).toEqual([own])
    // What is not as it was written in the file is no note, and the others stand.
    reports.take(told([open()], { home: away }), 'rep'); reports.lets(A, HELPER.id, false); const rows = JSON.parse(readFileSync(file, 'utf8')) as Array<{ home: string; shut?: unknown[] }>, mine = rows.find(row => row.home === away)!; mine.shut = [null, { session: A }, { session: A, agent: HELPER.id, noted: 'x' }, { session: A, agent: HELPER.id, noted: now, at: 'x' }, ...mine.shut!]
    writeFileSync(file, JSON.stringify(rows)); expect(begin().closes(reporterOf(ID, away))).toEqual([{ session: A, agent: HELPER.id, at: T0 }]); mine.shut = 'x' as never; writeFileSync(file, JSON.stringify(rows)); expect(begin().closes(reporterOf(ID, away))).toEqual([])
  })

  it('is closed with the delegate it was opened with, on the row and on its machine, without a word of its owner\'s', () => {
    const over = new Set<string>(), reports = new MachineReports('', () => T0, id => over.has(id)); reports.take(told([open(), open(B, { by: 'd-2' })]), 'rep'); expect(opened(reports)).toEqual([[HELPER.id], [HELPER.id]])
    over.add('d-1'); expect(opened(reports)).toEqual([undefined, [HELPER.id]]); expect(reports.closes(own)).toEqual([{ session: A, agent: HELPER.id, at: T0 }]); reports.take(told([open(), open(B, { by: 'd-2' })]), 'rep'); expect(reports.closes(own)).toHaveLength(1)
  })

  it('is asked to be closed of every machine that tells of it or has it open, and of one that cannot open any it is known', () => {
    const reports = new MachineReports('', () => T0); reports.take(told([open()], { home: 'aa9876543210', sessions: [] }), 'rep'); reports.take(told(undefined, { home: 'bb9876543210' }), 'rep'); reports.take(told([], { sessions: [session({ id: B })] }), 'rep')
    expect(reports.where(A, HELPER.id).map(({ reporter, older }) => [reporter, older])).toEqual([[reporterOf(ID, 'aa9876543210'), false], [reporterOf(ID, 'bb9876543210'), true]]); expect(reports.where(A, 'mcp:other')).toHaveLength(1); expect(reports.where('claude-code:none', HELPER.id)).toEqual([])
  })
})
