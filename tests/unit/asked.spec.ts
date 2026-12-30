// @vitest-environment node
/** What Claude Code asks its user is told by the report program of its machine, and an answer goes back by the hook that runs beside the question (`cli/asked.mjs`, `cli/ask-hook.sh`). */
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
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
    files: () => readdirSync(dir).filter(name => name !== 'hook.sh' && name !== 'hook.mjs' && !name.startsWith('on.')),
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
  writeFileSync(join(d.dir, `${String(process.pid)}.json`), 'not a question'); d.desk.session({ status: 'waiting', statusUpdatedAt: Date.now() }); const again = d.begin(); expect(again.of(ONE)).toEqual([]); expect(readdirSync(d.dir).sort()).toEqual(['hook.mjs', 'hook.sh', mine])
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

it('cross-platform hook.mjs answers via USERPROFILE (Windows mode), handles in-window/turned-away/dead-reporter exit, and leaves no files behind', async () => {
  const d = at(), program = d.begin()
  expect(existsSync(join(d.dir, 'hook.mjs'))).toBe(true)

  // 1. Official PermissionRequest hook response over hook.mjs with USERPROFILE only (no HOME)
  const asked = d.ask({ hook: 'mjs', userProfileOnly: true, tickMs: 20 })
  const row = await d.told(program)
  expect(row.questions).toHaveLength(2)
  expect(await program.answer(ONE, row.key, PICKED)).toEqual({ ok: true, taken: true })
  expect(JSON.parse((await asked.over).out)).toEqual({
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest',
      decision: {
        behavior: 'allow',
        updatedInput: {
          questions: QUESTIONS,
          answers: { 'Which first?': 'the shelf', 'Which colours?': 'red, blue, and a little grey' },
        },
      },
    },
  })
  await vi.waitFor(() => { expect(program.of(ONE)).toEqual([]) }, { timeout: 5_000 })
  expect(d.files()).toEqual([])

  // 2. Answered in window -> hook.mjs exits 0 with empty stdout and cleans up
  const inWin = d.ask({ hook: 'mjs', userProfileOnly: true, tickMs: 20 })
  const rowWin = await d.told(program)
  inWin.inWindow({ 'Which first?': 'the boxes' })
  expect(await inWin.over).toEqual({ code: 0, out: '' })
  expect(await program.answer(ONE, rowWin.key, PICKED)).toEqual(GONE)
  expect(d.files()).toEqual([])

  // 3. Reporter dies and stays away past 60 ticks -> hook.mjs exits 0 cleanly and cleans up
  const alone = d.ask({ hook: 'mjs', userProfileOnly: true, tickMs: 15 })
  await d.told(program)
  program.end()
  expect(await alone.over).toEqual({ code: 0, out: '' })
  expect(d.files()).toEqual([])

  // 4. Without any running reporter -> hook.mjs exits 0 immediately without waiting
  const nobody = String(spawnSync('/usr/bin/true').pid)
  writeFileSync(join(d.dir, `on.${nobody}`), '')
  const instant = d.ask({ hook: 'mjs', userProfileOnly: true })
  expect(await instant.over).toEqual({ code: 0, out: '' })
  expect(d.files()).toEqual([])
}, 30_000)

it('hook.mjs flushes >80 KiB answers without pipe truncation, drops corrupt stdin/answer/json, handles CJK+spaces USERPROFILE, chunked UTF-8, POSIX perms, and late answers', async () => {
  const d = at(), program = d.begin()
  // 1. POSIX permissions on asking/, hook.mjs, and <pid>.json
  const askedPerm = d.ask({ hook: 'mjs', userProfileOnly: true, tickMs: 20 })
  await d.told(program)
  expect([d.dir, join(d.dir, 'hook.mjs'), join(d.dir, `${String(askedPerm.pid)}.json`)].map(p => statSync(p).mode & 0o777)).toEqual([0o700, 0o700, 0o600])
  askedPerm.inWindow({ 'Which first?': 'the shelf' })
  expect(await askedPerm.over).toEqual({ code: 0, out: '' })

  // 2. Large >90 KiB answer over real pipe must NOT truncate at 65,536 bytes!
  const askedBig = d.ask({ hook: 'mjs', userProfileOnly: true, tickMs: 20 })
  const rowBig = await d.told(program)
  const bigCustom = 'long-confirm-detail-'.repeat(4_800) // 96,000 bytes (> 65,536 pipe buffer!)
  const bigAnswer = JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest',
      decision: { behavior: 'allow', updatedInput: { questions: QUESTIONS, answers: { 'Which first?': 'the shelf', 'Which colours?': bigCustom } } },
    },
  })
  expect(Buffer.byteLength(bigAnswer, 'utf8')).toBeGreaterThan(90_000)
  writeFileSync(join(d.dir, `${String(askedBig.pid)}.answer`), bigAnswer)
  const bigOut = await askedBig.over
  expect(bigOut.code).toBe(0)
  expect(bigOut.out.length).toBe(bigAnswer.length)
  expect(JSON.parse(bigOut.out).hookSpecificOutput.decision.updatedInput.answers['Which colours?']).toBe(bigCustom)
  await vi.waitFor(() => { expect(program.of(ONE)).toEqual([]) }, { timeout: 5_000 })
  expect(d.files()).toEqual([])
  expect(rowBig.key).toBeTruthy()

  // 3. Corrupt .answer file (invalid JSON) -> hook.mjs silently exits 0 with empty stdout and cleans up
  const askedBadAns = d.ask({ hook: 'mjs', userProfileOnly: true, tickMs: 20 })
  await d.told(program)
  writeFileSync(join(d.dir, `${String(askedBadAns.pid)}.answer`), '{truncated-bad-json')
  expect(await askedBadAns.over).toEqual({ code: 0, out: '' })
  await vi.waitFor(() => { expect(program.of(ONE)).toEqual([]) }, { timeout: 5_000 })
  expect(d.files()).toEqual([])

  // 4. Corrupt stdin (invalid JSON) -> hook.mjs exits 0 immediately without creating .json
  const badStdin = spawn(process.execPath, [join(d.dir, 'hook.mjs'), '20'], {
    env: { USERPROFILE: d.desk.home, PATH: process.env.PATH ?? '' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let badOut = ''
  badStdin.stdout.on('data', c => { badOut += String(c) })
  badStdin.stdin.end('{not valid json')
  expect(await new Promise(resolve => badStdin.on('close', code => resolve({ code, out: badOut })))).toEqual({ code: 0, out: '' })
  expect(d.files()).toEqual([])

  // 5. Corrupt <pid>.json + stray <pid>.given in asking/ -> cleaned up by asking().look()
  writeFileSync(join(d.dir, '99999991.json'), '{broken')
  writeFileSync(join(d.dir, '99999991.given'), '{"secret":"leftover"}')
  await vi.waitFor(() => { expect(d.files()).toEqual([]) }, { timeout: 5_000 })

  // 6. USERPROFILE with spaces & CJK + chunked stdin splitting multi-byte UTF-8 across writes
  const cjkHome = join(d.desk.home, 'Users', '张 三')
  const cjkAsking = join(cjkHome, '.a2a', 'asking')
  mkdirSync(join(cjkHome, '.claude', 'sessions'), { recursive: true })
  writeFileSync(join(cjkHome, '.claude', 'sessions', `${String(process.pid)}.json`), JSON.stringify({ pid: process.pid, sessionId: 'cjk-1', status: 'waiting', statusUpdatedAt: Date.now() }))
  mkdirSync(cjkAsking, { recursive: true })
  const cjkProg = asking(cjkHome, vi.fn(), 40)
  onTestFinished(() => cjkProg.end())
  cjkProg.start()
  const chunkChild = spawn(process.execPath, [join(cjkAsking, 'hook.mjs'), '20'], {
    env: { USERPROFILE: cjkHome, PATH: process.env.PATH ?? '' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let chunkOut = ''
  chunkChild.stdout.on('data', c => { chunkOut += String(c) })
  const cjkPayload = Buffer.from(JSON.stringify({ session_id: 'cjk-1', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: '选哪个方案？', options: [{ label: '方案甲' }, { label: '方案乙' }] }] } }), 'utf8')
  const splitAt = cjkPayload.indexOf(Buffer.from('选', 'utf8')) + 1 // split mid-UTF8 character!
  chunkChild.stdin.write(cjkPayload.subarray(0, splitAt))
  await new Promise(r => setTimeout(r, 20))
  chunkChild.stdin.end(cjkPayload.subarray(splitAt))
  const cjkJsonPath = join(cjkAsking, `${String(chunkChild.pid)}.json`)
  await vi.waitFor(() => {
    expect(existsSync(cjkJsonPath)).toBe(true)
    expect(cjkProg.of('claude-code:cjk-1')).toHaveLength(1)
  }, { timeout: 5_000 })
  const cjkAns = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput: { answers: { '选哪个方案？': '方案甲' } } } } })
  writeFileSync(join(cjkAsking, `${String(chunkChild.pid)}.answer`), cjkAns)
  expect(await new Promise(resolve => chunkChild.on('close', code => resolve({ code, out: chunkOut })))).toEqual({ code: 0, out: cjkAns })

  // 7. Late answer (SIGSTOP + timeout): reporter drops files on timeout; after SIGCONT hook.mjs exits 0 with empty stdout
  const late = d.ask({ hook: 'mjs', userProfileOnly: true, tickMs: 20 })
  const lateRow = await d.told(program)
  process.kill(late.pid, 'SIGSTOP')
  onTestFinished(() => { try { process.kill(late.pid, 'SIGCONT') } catch { /* gone */ } })
  const lateAns = program.answer(ONE, lateRow.key, PICKED)
  await new Promise(go => { setTimeout(go, 100) })
  later(30_000)
  expect(await lateAns).toEqual({ ok: false, code: 'failed' })
  vi.restoreAllMocks()
  expect(d.files()).toEqual([])
  process.kill(late.pid, 'SIGCONT')
  expect(await late.over).toEqual({ code: 0, out: '' })
}, 30_000)

it('hook.mjs requires a fresh on.<pid> mtime (<= 60s abs), survives brief sleep and steady touches, and start() preserves older reporters\' stale on.<pid>', async () => {
  const d = at()
  // Install hook.mjs via a quick start/end cycle, then test with controlled on.<pid> files.
  d.begin().end()

  const other = spawn('/bin/sleep', ['60'])
  onTestFinished(() => { other.kill() })
  const otherSign = join(d.dir, `on.${String(other.pid)}`)
  const setAgeMs = (file: string, deltaMs: number): void => {
    const t = (Date.now() + deltaMs) / 1_000
    utimesSync(file, t, t)
  }

  // 1a. Foreign alive PID whose on.<pid> is already stale (> 60s old) -> exits 0 immediately with empty stdout, no leftover files
  writeFileSync(otherSign, '')
  setAgeMs(otherSign, -120_000)
  const staleAtStart = d.ask({ hook: 'mjs', userProfileOnly: true, tickMs: 15 })
  const staleStartOut = await Promise.race([
    staleAtStart.over,
    new Promise<'hung'>(resolve => { setTimeout(() => resolve('hung'), 2_000) }),
  ])
  expect(staleStartOut).toEqual({ code: 0, out: '' })
  expect(d.files()).toEqual([])

  // 1b. Foreign alive PID whose on.<pid> becomes stale mid-wait (simulating Windows PID reuse after reporter exit) -> exits after 60 ticks, empty stdout, files cleaned
  setAgeMs(otherSign, 0)
  const staleMidWait = d.ask({ hook: 'mjs', userProfileOnly: true, tickMs: 15 })
  const staleJson = join(d.dir, `${String(staleMidWait.pid)}.json`)
  await vi.waitFor(() => { expect(existsSync(staleJson)).toBe(true) }, { timeout: 5_000 })
  setAgeMs(otherSign, -120_000)
  const staleOutcome = await Promise.race([
    staleMidWait.over,
    new Promise<'hung'>(resolve => { setTimeout(() => resolve('hung'), 4_000) }),
  ])
  expect(staleOutcome).toEqual({ code: 0, out: '' })
  expect(d.files()).toEqual([])

  // 1c. Clock dialed back slightly (mtime 30s in the future, |delta| <= 60s) counts as fresh; far future (+120s) counts as stale
  setAgeMs(otherSign, 120_000)
  const farFuture = d.ask({ hook: 'mjs', userProfileOnly: true, tickMs: 15 })
  const farFutureOut = await Promise.race([
    farFuture.over,
    new Promise<'hung'>(resolve => { setTimeout(() => resolve('hung'), 2_000) }),
  ])
  expect(farFutureOut).toEqual({ code: 0, out: '' })
  expect(d.files()).toEqual([])

  setAgeMs(otherSign, 30_000)
  const clockBack = d.ask({ hook: 'mjs', userProfileOnly: true, tickMs: 15 })
  const clockBackJson = join(d.dir, `${String(clockBack.pid)}.json`)
  await vi.waitFor(() => { expect(existsSync(clockBackJson)).toBe(true) }, { timeout: 5_000 })
  const okAns = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput: { questions: QUESTIONS, answers: { 'Which first?': 'the shelf' } } } } })
  writeFileSync(join(d.dir, `${String(clockBack.pid)}.answer`), okAns)
  expect(await clockBack.over).toEqual({ code: 0, out: okAns })
  expect(d.files()).toEqual([])

  // 2. Steady touches keep hook.mjs waiting past 60 ticks and still deliver answer cleanly
  setAgeMs(otherSign, 0)
  const kept = d.ask({ hook: 'mjs', userProfileOnly: true, tickMs: 15 })
  const keptJson = join(d.dir, `${String(kept.pid)}.json`)
  await vi.waitFor(() => { expect(existsSync(keptJson)).toBe(true) }, { timeout: 5_000 })
  const toucher = setInterval(() => { setAgeMs(otherSign, 0) }, 150)
  onTestFinished(() => { clearInterval(toucher) })
  await new Promise(r => { setTimeout(r, 1_300) }) // > 60 ticks at 15ms
  expect(existsSync(keptJson)).toBe(true)
  writeFileSync(join(d.dir, `${String(kept.pid)}.answer`), okAns)
  expect(await kept.over).toEqual({ code: 0, out: okAns })
  clearInterval(toucher)
  expect(d.files()).toEqual([])

  // 3. Machine slept: on.<pid> goes stale for ~15 ticks, then gets touched fresh -> gone resets to 0 and hook keeps waiting
  setAgeMs(otherSign, 0)
  const slept = d.ask({ hook: 'mjs', userProfileOnly: true, tickMs: 25 })
  const sleptJson = join(d.dir, `${String(slept.pid)}.json`)
  await vi.waitFor(() => { expect(existsSync(sleptJson)).toBe(true) }, { timeout: 5_000 })
  setAgeMs(otherSign, -300_000) // stale during sleep
  await new Promise(r => { setTimeout(r, 350) }) // ~14 ticks (< 60)
  setAgeMs(otherSign, 0) // reporter wakes up and touches on.<pid>
  await new Promise(r => { setTimeout(r, 1_300) }) // +52 ticks (> 66 total ticks since start, proving gone reset!)
  expect(existsSync(sleptJson)).toBe(true)
  writeFileSync(join(d.dir, `${String(slept.pid)}.answer`), okAns)
  expect(await slept.over).toEqual({ code: 0, out: okAns })
  expect(d.files()).toEqual([])

  // 4. Older 0.8.44 reporter's stale on.<alivePid> is NOT removed by start(); dead PID is still removed; new reporter touches its own on.<pid> every 10s
  setAgeMs(otherSign, -600_000)
  const deadPid = String(spawnSync('/usr/bin/true').pid)
  const deadSign = join(d.dir, `on.${deadPid}`)
  writeFileSync(deadSign, '')
  const program = d.begin()
  expect(existsSync(otherSign)).toBe(true)
  expect(existsSync(deadSign)).toBe(false)
  const mySign = join(d.dir, `on.${String(process.pid)}`)
  const t0 = statSync(mySign).mtimeMs
  // Wait 120ms (< 10s): mtime should NOT have been touched yet
  await new Promise(r => { setTimeout(r, 120) })
  expect(statSync(mySign).mtimeMs).toBe(t0)
  // Advance wall clock by 10.5s: look() must touch on.<process.pid>
  later(10_500)
  await vi.waitFor(() => { expect(statSync(mySign).mtimeMs).toBeGreaterThan(t0 + 9_000) }, { timeout: 5_000, interval: 40 })
  vi.restoreAllMocks()

  // 5. Reporter-side clock dialed back by 15s: Math.abs(now - touched) >= 10s still refreshes on.<pid>
  const tBeforeBack = statSync(mySign).mtimeMs
  later(-15_000)
  await vi.waitFor(() => { expect(statSync(mySign).mtimeMs).toBeLessThan(tBeforeBack - 10_000) }, { timeout: 5_000, interval: 40 })
  vi.restoreAllMocks()

  // 6. Deleting on.<pid> mid-run or making asking/ unwritable never throws in look() and look() keeps working afterward
  rmSync(mySign, { force: true })
  later(12_000)
  await vi.waitFor(() => { expect(existsSync(mySign)).toBe(true) }, { timeout: 5_000, interval: 40 })
  vi.restoreAllMocks()
  // Delete mySign FIRST, then chmod dir to 0o500 so writeFileSync(here) genuinely fails with EACCES on macOS/Linux!
  rmSync(mySign, { force: true })
  chmodSync(d.dir, 0o500)
  onTestFinished(() => { try { chmodSync(d.dir, 0o700) } catch { /* gone */ } })
  later(25_000)
  await new Promise(r => { setTimeout(r, 150) }) // several look() ticks while dir is read-only — EACCES must be caught
  expect(existsSync(mySign)).toBe(process.getuid?.() === 0) // root writes there all the same
  vi.restoreAllMocks()
  chmodSync(d.dir, 0o700)
  // After dir becomes writable again, look() is still alive: recreates mySign and picks up a real question!
  later(36_000)
  await vi.waitFor(() => { expect(existsSync(mySign)).toBe(true) }, { timeout: 5_000, interval: 40 })
  vi.restoreAllMocks()
  const afterRo = d.ask({ hook: 'mjs', userProfileOnly: true, tickMs: 15 })
  await d.told(program)
  writeFileSync(join(d.dir, `${String(afterRo.pid)}.answer`), okAns)
  expect(await afterRo.over).toEqual({ code: 0, out: okAns })
  program.end()

  // 7. Intermittent disconnects summing > 60 ticks (5 x 350ms stale bursts separated by 150ms fresh touches:
  //    each burst <= 23 ticks < 60 even at 15ms/tick, while 5 bursts >= 70 ticks > 60 even under 25ms/tick Linux load)
  setAgeMs(otherSign, 0)
  const flaky = d.ask({ hook: 'mjs', userProfileOnly: true, tickMs: 15 })
  const flakyJson = join(d.dir, `${String(flaky.pid)}.json`)
  await vi.waitFor(() => { expect(existsSync(flakyJson)).toBe(true) }, { timeout: 5_000 })
  for (let round = 0; round < 5; round++) {
    setAgeMs(otherSign, -300_000)
    await new Promise(r => { setTimeout(r, 350) })
    setAgeMs(otherSign, 0)
    await new Promise(r => { setTimeout(r, 150) })
  }
  expect(existsSync(flakyJson)).toBe(true)
  writeFileSync(join(d.dir, `${String(flaky.pid)}.answer`), okAns)
  expect(await flaky.over).toEqual({ code: 0, out: okAns })
  expect(d.files()).toEqual([])
}, 30_000)
