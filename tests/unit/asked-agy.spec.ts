// @vitest-environment node
/** What Antigravity's CLI asks in its window is told by the report program of its machine, and the owner's answer goes in there as keys (`cli/asked-agy.mjs`, `pressIn` in `cli/say.mjs`), at a made-up desk. */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { deskWith, SCREENS, type Asks, type Desk } from '../desk.ts'
import { mkdtempSync } from '../temp-dirs.ts'

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })
const UP = '\u001b[A', DOWN = '\u001b[B', pasted = (text: string): string => `\u001b[200~${text}\u001b[201~`, ONE = 'antigravity:one', TAKEN = { ok: true, taken: true }, GONE = { ok: false, code: 'gone' }
const not = (why: string): object => ({ ok: false, code: 'window', why }), one = (question: string, options: readonly string[], several = false): Asks['questions'][number] => ({ question, options, is_multi_select: several })
const WHERE = one('Where does the lamp go?', ['by the door', 'in the hall', '✓ on the shelf']), DAYS = one('Which days?', ['Monday', 'Tuesday', 'Friday'], true), WHEN = one('Until when?', ['six', 'eight'])

/** The way into the windows of a desk at which a conversation is open. `picks`: of each question the places of the chosen options, and own words. */
async function at(first: Partial<Desk> = {}) {
  const desk = deskWith({ harness: 'antigravity', ...first }), folder = join(desk.home, 'cli'), logged: string[] = []
  vi.stubEnv('PATH', desk.path); vi.resetModules(); mkdirSync(folder)
  const { sayer } = await import('../../cli/say.mjs'), { agyAsks, answerAntigravity, askedOf } = await import('../../cli/asked-agy.mjs'), { antigravityAsks } = await import('../../cli/report.mjs')
  const say = sayer(desk.home, folder, (line: string) => { logged.push(line) }, { letIn: () => undefined }), asks = () => antigravityAsks(desk.record) as { key: string; since: number; questions?: Array<{ question: string; options: string[]; many: boolean }> } | undefined
  return {
    ...desk, folder, logged, asks, askedOf, watch: agyAsks(desk.home), asked: desk.asks,
    answer: (picks: ReadonlyArray<readonly [readonly number[], string?]>, key = asks()?.key ?? 'none') => {
      const questions = asks()?.questions
      return answerAntigravity(say, ONE, key, picks.map(([places, custom], n) => ({ id: String(n), selected: places.map(place => questions?.[n]?.options[place] ?? '?'), ...(custom === undefined ? {} : { custom }) }))) as Promise<object>
    },
    /** What the conversation got. */
    got: () => readFileSync(desk.record, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { content?: string }).filter(row => /\nA1:/.test(row.content ?? '')).map(row => row.content!.slice(row.content!.indexOf('A1:'))),
    /** The first line of keys has arrived, and what it did there stands. */
    moved: (how: Partial<Asks> = { at: 1 }) => vi.waitFor(() => { expect((JSON.parse(readFileSync(join(desk.home, '..', 'desk.json'), 'utf8')) as Desk).asks).toMatchObject(how) }, 10_000),
    notes: () => { try { return readFileSync(join(folder, 'said.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as object) } catch { return [] } },
  }
}

describe.each(['Terminal', 'tmux'] as const)('the answer goes into the window of %s, and the log says that the conversation got it', by => {
  it('one after the other: one option, several, and own words of two lines; each line of keys ends with its Enter', async () => {
    const d = await at({ by }); d.asked([WHERE, DAYS, WHEN])
    expect(await d.answer([[[2]], [[0, 2]], [[], 'half past seven,\nearlier when it rains']])).toEqual(TAKEN)
    expect(d.typed()).toEqual([`${DOWN}${DOWN}\r`, ` ${DOWN}${DOWN} \r`, `${DOWN}${DOWN}\r`, `${pasted('half past seven,\nearlier when it rains')}\r`]); expect(d.got()).toEqual(['A1: ✓ on the shelf\nA2: Monday, Friday\nA3: half past seven,\nearlier when it rains'])
  })

  it('what is passed over gets an empty box, or none of several: the last one as well, and all of them', async () => {
    const d = await at({ by }); d.asked([WHERE, DAYS, WHEN]); expect(await d.answer([[[1]], [[]], [[]]])).toEqual(TAKEN); expect(d.got()).toEqual(['A1: in the hall\nA2: \nA3: ']); d.asked([WHERE, DAYS]); expect(await d.answer([[[]], [[]]])).toEqual(TAKEN); expect(d.got()[1]).toBe('A1: \nA2: ')
    expect(d.typed()).toEqual([`${DOWN}\r`, '\r', `${DOWN}${DOWN}\r`, '\r', `${DOWN}${DOWN}${DOWN}\r`, '\r', '\r'])
  })
})

it('what stands there counts from where somebody has left it: the row pointed at, and what is ticked', async () => {
  const d = await at(); d.asked([one('Which ones?', ['lamp', 'switch', 'wire', 'tape'], true)]); d.hand(`${DOWN} ${DOWN} ${DOWN}${DOWN}`)
  expect(await d.answer([[[0, 2], 'and a ladder']])).toEqual(TAKEN); expect(d.got()).toEqual(['A1: lamp, wire, and a ladder']); expect(d.typed()).toEqual([`${UP.repeat(4)} ${DOWN} ${DOWN.repeat(3)}\r`, `${pasted('and a ladder')}\r`])
  // In the row for own words Enter would open their box.
  d.asked([DAYS]); d.hand(`${DOWN.repeat(3)}`); expect(await d.answer([[[]]])).toEqual(TAKEN); expect(d.typed()[2]).toBe(`${UP}\r`); expect(d.got()[1]).toBe('A1: ')
})

it('own words go in as text: what begins like a command, control characters, the path of a picture, a backslash at the end', async () => {
  const d = await at(); d.asked([WHERE, WHEN, WHERE, WHEN])
  expect(await d.answer([[[], '/compact'], [[], 'one\u001b[27u\r\ntwo\u0003'], [[], 'see /a/b.png there'], [[], 'to the end\\']])).toEqual(TAKEN)
  expect(d.typed().filter((_, n) => n % 2 === 1)).toEqual([`${pasted('/compact')}\r`, `${pasted('one[27u\ntwo')}\r`, `${pasted('see /a/b.p')}${pasted('ng there')}\r`, `${pasted('to the end\\')} \r`])
  expect(d.got()).toEqual(['A1: /compact\nA2: one[27u\ntwo\nA3: see /a/b.png there\nA4: to the end\\ '])
})

it('a window breaks the texts as it likes, cuts the line of its keys short and shows a part of a long list', async () => {
  const cabinets = Array.from({ length: 12 }, (_, n) => `cabinet ${String(n + 1)} at the wall behind the stairs, 💡\ufe0f second from the left`), d = await at(); d.asked([one('Which **cabinet** is the one for `lamps`, wires\nand the rest?', cabinets), WHERE, WHERE], { columns: 24, fits: 4 })
  expect(await d.answer([[[10]], [[0]], [[], 'nowhere']])).toEqual(TAKEN); expect(d.got()).toEqual([`A1: ${cabinets[10]!}\nA2: by the door\nA3: nowhere`])
  d.asked([one('Which one, then?', cabinets)], { fits: 4 }); d.hand(DOWN.repeat(12)); expect(await d.answer([[[7]]])).toEqual(TAKEN); expect(d.got()[1]).toBe(`A1: ${cabinets[7]!}`)
  // What is ticked in a row out of sight nobody can tell.
  d.asked([one('Which ones?', cabinets, true)], { fits: 4 }); const before = d.typed().length; expect(await d.answer([[[1]]])).toEqual(not('view')); expect(d.typed()).toHaveLength(before)
})

it('a slow window is waited for, and no line goes in twice', async () => {
  const d = await at({ by: 'tmux' }); d.asked([WHERE, WHERE, WHEN], { lag: 400 }); expect(await d.answer([[[1]], [[], 'nowhere'], [[1]]])).toEqual(TAKEN); expect(d.typed()).toHaveLength(4); expect(d.got()).toEqual(['A1: in the hall\nA2: nowhere\nA3: eight'])
})

describe('where the window does not show just this, nothing is pressed', () => {
  it.each<[string, string, (screen: string) => string]>([
    ['its box for words', 'view', () => SCREENS.antigravity()], ['another question', 'view', screen => screen.replaceAll('lamp', 'ladder')], ['another option', 'view', screen => screen.replace('in the hall', 'in the hut')],
    ['fewer options', 'view', screen => screen.replace(/ {2}3\. .*\n {2}4/, '  3')], ['a list that ends early', 'view', screen => screen.replace(/ {2}3\. .*\n {2}4\. .*\n/, '')], ['one of more questions', 'view', screen => screen.replace('Question 1/1', 'Question 1/2')], ['no row pointed at', 'view', screen => screen.replace('> 1.', '  1.')],
    ['two rows pointed at', 'view', screen => screen.replace('  2.', '> 2.')], ['more below it', 'view', screen => screen.replace('esc to cancel', '  a page\nesc to cancel')], ['nothing below it', 'view', screen => screen.replace(/esc to cancel.*\n/, '')],
    ['other keys', 'view', screen => screen.replace('↑/↓ Navigate', 'enter Continue')], ['words behind the list', 'view', screen => screen.replace('Write-in...', 'Write-in... or not')], ['nothing', 'view', () => ''],
  ])('%s', async (_, why, changed) => {
    const d = await at(); d.asked([WHERE]); const { screen } = JSON.parse(readFileSync(join(d.home, '..', 'desk.json'), 'utf8')) as Desk, other = changed(screen); expect(other).not.toBe(screen); d.set({ screen: other })
    expect(await d.answer([[[1]]])).toEqual(not(why)); expect(d.typed()).toEqual([])
    d.set({ screen }); expect(await d.answer([[[1]]])).toEqual(TAKEN)
  })

  it('or somebody has begun to answer there: another of its questions, own words, one that was chosen before', async () => {
    const d = await at(), kinds: Array<[Asks['questions'], string]> = [[[WHERE, WHEN], '\r'], [[WHERE], `${DOWN.repeat(3)}\r`], [[WHERE], `${DOWN.repeat(3)}\r${pasted('nowh')}`]]
    for (const [questions, keys] of kinds) { d.asked(questions); d.hand(keys); expect(await d.answer(questions.map(() => [[1]] as const))).toEqual(not('draft')) }
    d.asked([WHERE, WHEN]); const desk = JSON.parse(readFileSync(join(d.home, '..', 'desk.json'), 'utf8')) as Desk; d.set({ screen: desk.screen.replace('> 1. ', '> 1. ✓ ') }); expect(await d.answer([[[1]], [[1]]])).toEqual(not('draft'))
    expect(d.typed()).toEqual([])
    // Also in the box that was opened for the answer.
    d.asked([WHERE], { lag: 3_000 }); const late = d.answer([[[], 'nowhere']]); await d.moved({ box: '' }); d.hand('up there'); expect(await late).toEqual(not('draft')); expect(d.typed()).toHaveLength(1)
  })

  it('or its process is not in front there, its window is none that is known, or typing is stopped, also in the middle', async () => {
    const d = await at(); d.asked([WHERE]); d.set({ front: 4242 }); expect(await d.answer([[[1]]])).toEqual(not('closed')); d.set({ front: process.pid, by: 'sshd' }); expect(await d.answer([[[1]]])).toEqual(not('window'))
    d.set({ by: 'tmux' }); writeFileSync(join(d.folder, 'no-typing'), ''); expect(await d.answer([[[1]]])).toEqual(not('off')); expect(d.typed()).toEqual([])
    rmSync(join(d.folder, 'no-typing')); d.asked([WHERE, WHEN], { lag: 3_000 }); const answer = d.answer([[[1]], [[1]]]); await d.moved(); writeFileSync(join(d.folder, 'no-typing'), ''); expect(await answer).toEqual(not('off')); expect(d.typed()).toHaveLength(1)
  })

  it('or macOS does not let it; where the typing itself went wrong, the window tells whether the keys have arrived', async () => {
    const d = await at(); d.asked([WHERE, WHEN]); d.set({ breaks: 'after' }); expect(await d.answer([[[1]], [[0]]])).toEqual(TAKEN); expect(d.got()).toEqual(['A1: in the hall\nA2: six'])
    d.asked([WHERE]); d.set({ breaks: 'before' }); let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now += 700); expect(await d.answer([[[1]]])).toEqual(not('unsent')); expect(d.typed()).toHaveLength(2)
    d.set({ breaks: false, allowed: false }); expect(await d.answer([[[1]]])).toEqual(not('access')); expect(d.logged.join('\n')).not.toMatch(/hall|lamp/)
  })
})

it('whoever answers first counts: one that was answered at the window is gone, also while the answer goes in, and when all were given up', async () => {
  const d = await at(); const key = d.asked([WHERE]); d.hand('\r'); expect(await d.answer([[[1]]], key)).toEqual(GONE); expect(d.typed()).toEqual([]); d.asked([WHERE]); expect(await d.answer([[[1]]], key)).toEqual(GONE); expect(d.typed()).toEqual([])
  d.asked([WHERE, WHEN], { lag: 3_000 }); const late = d.answer([[[1]], [[1]]]); await d.moved(); d.hand('\r'); expect(await late).toEqual(GONE); expect(d.typed()).toHaveLength(1); expect(d.got().at(-1)).toBe('A1: in the hall\nA2: six')
  d.asked([WHERE, WHEN], { lag: 3_000 }); const none = d.answer([[[1]], [[1]]]); await d.moved(); d.log({ type: 'GENERIC', status: 'CANCELED', content: 'Step was canceled' }); expect(await none).toEqual(GONE)
})

it('a key that somebody presses in the same moment is not passed over in silence: the log has another answer then', async () => {
  const d = await at(); d.asked([WHERE]); const { asks } = JSON.parse(readFileSync(join(d.home, '..', 'desk.json'), 'utf8')) as Desk; d.set({ asks: { ...asks!, on: [1] } }); expect(await d.answer([[[1]]])).toEqual(GONE); expect(d.typed()).toEqual([`${DOWN}\r`]); expect(d.got()).toEqual(['A1: ✓ on the shelf'])
})

it('is noted before the first key, without a word of the question or the answer', async () => {
  const d = await at(); d.asked([WHERE]); await d.answer([[[], 'nowhere']]); expect(d.notes()).toEqual([{ at: expect.any(String), do: 'answer', session: ONE, window: 'Terminal ttys901' }]); expect(d.logged).toEqual([])
})

describe('what is asked, from the log', () => {
  it('stands until its answers are there, its user has said something else, or all that was called with it is done', async () => {
    const d = await at(), done = (status = 'DONE', content = 'Created At: x\nCompleted At: y\nDuration: 1s\nall 3 files'): void => { d.log({ type: 'GENERIC', status, content }) }; expect(d.asks()).toBeUndefined()
    const key = d.asked([WHERE, DAYS]); expect(d.asks()).toEqual({ key, since: Number(key.split('-')[1]), questions: [{ question: WHERE.question, options: WHERE.options, many: false }, { question: DAYS.question, options: DAYS.options, many: true }] })
    d.log({ type: 'SYSTEM_MESSAGE', content: 'a task has ended' }); expect(d.asks()?.key).toBe(key); d.hand(`\r\r`); expect(d.asks()).toBeUndefined()
    // Beside a command it waits on when that is done, whatever that command says.
    const beside = d.asked([WHERE], { beside: ['run_command'] }); done('DONE', 'Created At: x\nCompleted At: y\nthe list\nA1: of paper'); expect(d.asks()?.key).toBe(beside); d.hand('\r'); expect(d.asks()).toBeUndefined()
    d.asked([WHERE], { beside: ['run_command'] }); d.hand('\r'); expect(d.asks()).toBeUndefined(); d.asked([WHERE], { beside: ['a', 'b'] }); done(); done('ERROR'); expect(d.asks()).toBeDefined(); done(); expect(d.asks()).toBeUndefined()
    d.asked([WHERE]); done('INVALID', 'invalid arguments'); expect(d.asks()).toBeUndefined(); d.asked([WHERE], { beside: ['run_command'] }); done('CANCELED'); expect(d.asks()).toBeUndefined()
    d.asked([WHERE]); d.log({ type: 'USER_INPUT', content: 'never mind' }); expect(d.asks()).toBeUndefined(); d.asked([WHERE]); d.log({ type: 'PLANNER_RESPONSE', content: 'gone on' }); expect(d.asks()).toBeUndefined()
    // However much is written behind it.
    const far = d.asked([WHERE], { beside: ['run_command'] }); d.log({ type: 'GENERIC', status: 'DONE', content: 'x'.repeat(300_000) }); expect(d.asks()?.key).toBe(far)
  })

  it('is told with a key where it can be answered from here, else to look at only', async () => {
    const d = await at(), key = d.asked([WHERE, DAYS]), asks = d.asks()!, what = `${WHERE.question} / ${DAYS.question}`, of = ({ question, options }: Asks['questions'][number], id: string, multiSelect: boolean): object => ({ id, question, options: options.map(label => ({ label })), multiSelect })
    expect(d.askedOf(asks, true)).toEqual([{ what, since: asks.since, key, questions: [of(WHERE, '0', false), of(DAYS, '1', true)] }]); expect(d.askedOf(asks, false)).toEqual([{ what, since: asks.since }]); expect(d.askedOf(undefined, true)).toEqual([])
    // Between two of the same words nobody can tell which is meant; and a question that is made otherwise only stands in the window.
    d.asked([one('Which?', ['this', 'this'])]); expect(d.askedOf(d.asks(), true)).toEqual([{ what: 'Which?', since: expect.any(Number) }])
    for (const questions of [[], [{ question: ' ', options: ['a'] }], [{ question: 'Which?', options: [{ label: 'a' }] }], [{ question: 'Which?' }], [{ question: 'Which?', options: [], is_multi_select: true }], { question: 'Which?' }]) {
      d.log({ type: 'PLANNER_RESPONSE', step_index: 5, created_at: '2026-01-01T00:00:00Z', tool_calls: [{ name: 'ask_question', args: { questions } }] }); expect(d.asks(), JSON.stringify(questions)).toEqual({ key: '5-1767225600000', since: 1_767_225_600_000 }); expect(d.askedOf(d.asks(), true)).toEqual([])
      expect(await d.answer([[[0]]])).toEqual(GONE)
    }
  })

  it('is news when it has come or gone since it was told of', async () => {
    const d = await at(), { watch } = d, row = (asks?: object): object => ({ harness: 'antigravity', id: ONE, state: 'idle', ...(asks === undefined ? {} : { asks: () => asks }) }); expect(watch.news()).toBe(false); watch.told([{ harness: 'antigravity', id: 'antigravity:none' }, { harness: 'claude-code', id: 'claude-code:one' }, row()]); expect(watch.news()).toBe(false)
    d.log({ type: 'USER_INPUT', content: 'go' }); expect(watch.news()).toBe(false); d.asked([WHERE]); expect(watch.news()).toBe(true); expect(watch.news()).toBe(false)
    // A log that has not grown is not read again.
    const text = readFileSync(d.record, 'utf8'); writeFileSync(d.record, text.replace('"ask_question"', '"ask_nothing."')); expect(watch.news()).toBe(false); writeFileSync(d.record, text); d.hand('\r'); expect(watch.news()).toBe(true)
    // One that had come before it was told of is news too, unless that was told.
    d.asked([WHEN]); watch.told([row()]); expect(watch.news()).toBe(true); watch.told([row(d.asks())]); expect(watch.news()).toBe(false); watch.told([{ ...row(), why: 'exited' }]); expect(watch.news()).toBe(false)
    const { agyAsks } = await import('../../cli/asked-agy.mjs'), bare = agyAsks(mkdtempSync(join(tmpdir(), 'a2a-bare-'))); bare.told([row()]); expect(bare.news()).toBe(false)
  })
})
