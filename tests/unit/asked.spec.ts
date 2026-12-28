// @vitest-environment node
/** What Claude Code asks its user is told by the report program of its machine, and an answer goes back by the hook that runs beside the question (`cli/asked.mjs`, `cli/ask-hook.sh`). */
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { asking } from '../../cli/asked.mjs'
import { asks, QUESTIONS } from '../asking.ts'
import { deskWith } from '../desk.ts'

const ONE = 'claude-code:one', GONE = { ok: false, code: 'gone' }, PICKED = [{ id: '0', selected: ['the shelf'] }, { id: '1', selected: ['red', 'blue'], custom: 'and a little grey' }]
afterEach(() => { vi.restoreAllMocks() })
/** So much later, as this program sees it. */
const later = (ms: number): void => { const real = Date.now.bind(Date); vi.spyOn(Date, 'now').mockImplementation(() => real() + ms) }

function at(desk = deskWith()) {
  const dir = join(desk.home, '.a2a', 'asking'), changed = vi.fn(), programs: Array<ReturnType<typeof asking>> = []
  // Both sides look again soon: a second of the hook is one of fifty here.
  const quick = join(desk.home, 'quick'); mkdirSync(quick); writeFileSync(join(quick, 'sleep'), '#!/bin/sh\nexec /bin/sleep 0.02\n'); chmodSync(join(quick, 'sleep'), 0o755)
  const begin = (): ReturnType<typeof asking> => { const program = asking(desk.home, changed, 40); programs.push(program); program.start(); return program }
  onTestFinished(() => { for (const program of programs) program.end() })
  return {
    desk, dir, changed, begin,
    ask: (more: Parameters<typeof asks>[1] = {}) => { const asked = asks(desk, { first: quick, ...more }); onTestFinished(asked.end); return asked },
    told: async (program: ReturnType<typeof asking>) => { await vi.waitFor(() => { expect(program.of(ONE)).toHaveLength(1) }, { timeout: 5_000, interval: 50 }); return program.of(ONE)[0]! },
    /** The files of questions. */
    files: () => readdirSync(dir).filter(name => name !== 'hook.sh' && !name.startsWith('on.')),
  }
}

it('tells what is asked, and hands the answer to Claude Code, which goes on with it', async () => {
  // What is written of an earlier process of this session, or of another session, says nothing about it.
  const d = at(), other = { pid: process.pid, status: 'idle' }; for (const [name, more] of [['0', { sessionId: 'one', statusUpdatedAt: 1 }], ['2', { sessionId: 'two', statusUpdatedAt: Date.now() + 60_000 }]] as const) writeFileSync(join(d.desk.home, '.claude', 'sessions', `${name}.json`), JSON.stringify({ ...other, ...more }))
  // Its folder was there before, open to everybody.
  mkdirSync(d.dir, { recursive: true }); chmodSync(d.dir, 0o755); const program = d.begin(), asked = d.ask(), row = await d.told(program)
  expect(row).toEqual({
    what: 'Which first? / Which colours?', since: expect.any(Number), key: expect.any(String), questions: [
      { id: '0', question: 'Which first?', header: 'Order', options: QUESTIONS[0]!.options, multiSelect: false },
      // What stands in the window alone is said to be missing.
      { id: '1', question: 'Which colours?', header: 'Colours', options: [{ label: 'red' }, { label: 'green' }, { label: 'blue' }], multiSelect: true, cut: true },
    ],
  })
  expect(program.of('claude-code:two')).toEqual([]); expect(d.changed).toHaveBeenCalledTimes(1)
  expect([d.dir, join(d.dir, 'hook.sh'), join(d.dir, `${String(asked.pid)}.json`)].map(path => statSync(path).mode & 0o777)).toEqual([0o700, 0o700, 0o600])
  expect([await program.answer(ONE, 'another', PICKED), await program.answer('claude-code:two', row.key, PICKED)]).toEqual([GONE, GONE])
  const taken = program.answer(ONE, row.key, PICKED); expect(await program.answer(ONE, row.key, [])).toEqual(GONE); expect(await taken).toEqual({ ok: true, taken: true })
  expect(JSON.parse((await asked.over).out)).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput: { questions: QUESTIONS, answers: { 'Which first?': 'the shelf', 'Which colours?': 'red, blue, and a little grey' } } } } })
  await vi.waitFor(() => { expect(program.of(ONE)).toEqual([]) }, { timeout: 5_000 }); expect(d.files()).toEqual([]); expect(d.changed).toHaveBeenCalledTimes(2)
}, 20_000)

it('a question that is left out has no answer', async () => {
  const d = at(), program = d.begin(), asked = d.ask(), row = await d.told(program)
  expect(await program.answer(ONE, row.key, [{ id: '0', selected: [] }, { id: '1', selected: ['green'] }])).toEqual({ ok: true, taken: true })
  expect(JSON.parse((await asked.over).out).hookSpecificOutput.decision.updatedInput.answers).toEqual({ 'Which colours?': 'green' })
}, 20_000)

it('is over as soon as somebody answers in the window, turns it away there or ends the session; what comes afterwards is not taken', async () => {
  const d = at(), program = d.begin(), waits = Date.now(), nobody = spawnSync('/usr/bin/true').pid
  for (const over of [
    (asked: ReturnType<typeof asks>) => { asked.inWindow({ 'Which first?': 'the boxes' }) }, (asked: ReturnType<typeof asks>) => { asked.turnedAway() },
    () => { d.desk.session({ status: 'waiting', statusUpdatedAt: waits, pid: nobody }) },
  ]) {
    const asked = d.ask({ waits }), row = await d.told(program); over(asked)
    expect(await asked.over).toEqual({ code: 0, out: '' }); await vi.waitFor(() => { expect(program.of(ONE)).toEqual([]) }, { timeout: 5_000 }); expect(d.files()).toEqual([]); expect(await program.answer(ONE, row.key, PICKED)).toEqual(GONE)
  }
  // Both at once: what the session's log has is what is told.
  const asked = d.ask(), row = await d.told(program), answered = program.answer(ONE, row.key, PICKED); asked.inWindow({ 'Which first?': 'the boxes' }); expect(await answered).toEqual(GONE)
}, 40_000)

it('the same asked again right after it was answered is a question of its own, with an answer of its own', async () => {
  const d = at(), program = d.begin(), first = d.ask(), before = await d.told(program); first.inWindow({ 'Which first?': 'the boxes' }); const again = d.ask({ waits: Date.now() + 1 })
  expect((await first.over).out).toBe(''); const row = await d.told(program); expect(row.key).not.toBe(before.key); expect(await program.answer(ONE, before.key, PICKED)).toEqual(GONE); expect(await program.answer(ONE, row.key, PICKED)).toEqual({ ok: true, taken: true }); expect((await again.over).out).not.toBe('')
}, 20_000)

it('lets go of a question that does not stand in the window by itself', async () => {
  const d = at(), program = d.begin()
  // The session waits for something else, for a minute already; and a Claude Code that shows a question only after its hooks have ended.
  for (const waits of [Date.now() - 60_000, null]) {
    const asked = d.ask({ waits }); await vi.waitFor(() => { expect(d.files()).toEqual([`${String(asked.pid)}.json`]) }, { timeout: 5_000 }); await new Promise(go => { setTimeout(go, 300) }); expect(d.files()).toHaveLength(1)
    later(10_000); expect(await asked.over).toEqual({ code: 0, out: '' }); expect(program.of(ONE)).toEqual([]); vi.restoreAllMocks()
  }
  expect(d.changed).not.toHaveBeenCalled(); expect(d.files()).toEqual([])
}, 30_000)

it('goes on after the report program was away, and gives up when that stays away', async () => {
  const d = at(), before = d.begin(), asked = d.ask(), row = await d.told(before); before.end(); expect(existsSync(join(d.dir, `on.${String(process.pid)}`))).toBe(false)
  await new Promise(go => { setTimeout(go, 200) }); const program = d.begin(); expect((await d.told(program)).key).toBe(row.key); expect(await program.answer(ONE, row.key, PICKED)).toEqual({ ok: true, taken: true }); await asked.over
  const alone = d.ask(); await d.told(program); program.end(); d.changed.mockClear(); expect(await alone.over).toEqual({ code: 0, out: '' }); expect(d.files()).toEqual([]); await new Promise(go => { setTimeout(go, 100) }); expect(d.changed).not.toHaveBeenCalled()
}, 30_000)

it('counts anew how long the report program is away once it has been there again', async () => {
  const d = at(); let program = d.begin(); const asked = d.ask(), { key } = await d.told(program)
  for (let n = 0; n < 3; n++) { program.end(); await new Promise(go => { setTimeout(go, 800) }); program = d.begin(); expect((await d.told(program)).key).toBe(key); await new Promise(go => { setTimeout(go, 150) }) }
  asked.turnedAway(); expect(await asked.over).toEqual({ code: 0, out: '' })
}, 30_000)

it('one report program does not end for another that runs on the same machine', async () => {
  const d = at(); d.begin().end(); const other = spawn('/bin/sleep', ['60']), sign = join(d.dir, `on.${String(other.pid)}`); onTestFinished(() => { other.kill() }); writeFileSync(sign, '')
  const program = d.begin(), asked = d.ask(), row = await d.told(program); program.end(); expect(existsSync(sign)).toBe(true)
  await new Promise(go => { setTimeout(go, 300) }); expect(d.files()).toEqual([`${String(asked.pid)}.json`]); const again = d.begin(); expect((await d.told(again)).key).toBe(row.key); asked.turnedAway(); expect((await asked.over).out).toBe('')
}, 20_000)

it('without a report program the hook is over at once, and leftovers of programs and hooks that are gone are cleared away', async () => {
  const d = at(), program = d.begin(), nobody = String(spawnSync('/usr/bin/true').pid), mine = `on.${String(process.pid)}`; program.end()
  // With a second of its own that lasts one: it does not wait at all.
  for (const signs of [[], [`on.${nobody}`]]) { for (const sign of signs) writeFileSync(join(d.dir, sign), ''); expect(await d.ask({ first: undefined }).over).toEqual({ code: 0, out: '' }); expect(d.files()).toEqual([]) }
  for (const name of [`${nobody}.json`, `${nobody}.answer`]) writeFileSync(join(d.dir, name), JSON.stringify({ session_id: 'one', tool_input: { questions: QUESTIONS } }))
  writeFileSync(join(d.dir, `${String(process.pid)}.json`), 'not a question'); d.desk.session({ status: 'waiting', statusUpdatedAt: Date.now() }); const again = d.begin(); expect(again.of(ONE)).toEqual([]); expect(readdirSync(d.dir).sort()).toEqual(['hook.sh', mine])
}, 20_000)

it('what the session got is told as taken, also when the machine has slept since', async () => {
  const d = at(), program = d.begin(), asked = d.ask(), row = await d.told(program), answered = program.answer(ONE, row.key, PICKED)
  await asked.over; later(20_000); expect(await answered).toEqual({ ok: true, taken: true })
})

it('an answer that never stands in the session\'s log is not told as taken, and is not taken afterwards', async () => {
  const d = at(), program = d.begin(), deaf = d.ask({ deaf: true }), row = await d.told(program), answered = program.answer(ONE, row.key, PICKED); expect((await deaf.over).out).not.toBe('')
  later(20_000); expect(await answered).toEqual({ ok: false, code: 'failed' }); vi.restoreAllMocks(); expect(d.files()).toEqual([])
  await vi.waitFor(() => { expect(program.of(ONE)).toEqual([]) }, { timeout: 5_000 }); const asleep = d.ask(), its = await d.told(program); process.kill(asleep.pid, 'SIGSTOP'); const late = program.answer(ONE, its.key, PICKED); await new Promise(go => { setTimeout(go, 100) }); later(20_000)
  expect(await late).toEqual({ ok: false, code: 'failed' }); vi.restoreAllMocks(); process.kill(asleep.pid, 'SIGCONT'); expect(await asleep.over).toEqual({ code: 0, out: '' })
}, 30_000)
