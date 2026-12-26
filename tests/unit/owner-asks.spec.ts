// @vitest-environment node
/** What a session asks of a person, as the owner's list has it: kept until somebody has answered, and never in the way of the answer. */
import { getEventListeners } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { OwnerAsks, questionsFrom, runCodeUntil, type Asking } from '../../src/owner-asks.ts'
import { answerOwnerAsk, checkAnswers } from '../../src/user-session-answer.ts'
import { PromptIdempotency } from '../../src/user-sessions.ts'

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: 5000 }) })
afterEach(() => { vi.useRealTimers() })
const never = (): Promise<never> => new Promise(() => {})
const held = <T>(): { answer: Promise<T>; give(value: T): void; fail(error: Error): void } => { let give!: (value: T) => void, fail!: (error: Error) => void; const answer = new Promise<T>((yes, no) => { give = yes; fail = no }); return { answer, give, fail } }

it('keeps what each session asks, in the order it asked, until somebody has answered or nobody can', async () => {
  const asks = new OwnerAsks(), page = held<string>(), leave = held<string>()
  const first = asks.during({ agent: { id: 'a' }, questions: [{ question: ' the left\n\tor the right? ' }, { question: 'how many?' }] }, () => page.answer)
  vi.setSystemTime(6000)
  const second = asks.during({ agent: { id: 'a' }, toolName: 'bash', callId: 'c1', reason: 'to use the net' }, () => leave.answer)
  void asks.during({ agent: { id: 'b' }, questions: [{ question: 'is the plan right?', intent: { callId: 'c2' } }] }, never)
  void asks.during({ agent: { id: 'b' }, questions: [{ question: 'by noon?' }], wait: { callId: 'c3' } }, never)
  expect(asks.of('a')).toEqual([{ what: 'the left or the right? / how many?', since: 5000 }, { what: 'bash: to use the net', since: 6000, call: 'c1' }])
  expect(asks.of('b')).toEqual([{ what: 'is the plan right?', since: 6000, call: 'c2' }, { what: 'by noon?', since: 6000, call: 'c3' }]); expect(asks.of('c')).toEqual([])
  page.give('the left'); expect(await first).toBe('the left'); expect(asks.of('a')).toEqual([expect.objectContaining({ call: 'c1' })])
  leave.fail(new Error('nobody is there')); await expect(second).rejects.toThrow('nobody is there'); expect(asks.of('a')).toEqual([]); expect(asks.of('b')).toHaveLength(2)
})

it('one that is taken back waits for nobody, though its answer never comes; and nothing is left on a turn that goes on', async () => {
  const asks = new OwnerAsks(), turn = new AbortController(), page = held<string>()
  const answered = asks.during({ agent: { id: 'a' }, questions: [{ question: 'one' }], signal: turn.signal }, () => page.answer); page.give('yes'); await answered
  expect(getEventListeners(turn.signal, 'abort')).toEqual([])
  void asks.during({ agent: { id: 'a' }, questions: [{ question: 'two' }], signal: turn.signal }, never); expect(asks.of('a')).toHaveLength(1)
  turn.abort(); expect(asks.of('a')).toEqual([])
})

it('is one line of no more than 500 characters, whatever is asked, and what it cannot read is no hindrance', async () => {
  const asks = new OwnerAsks(), odd: object[] = [{ questions: [{ question: `${'😀 '.repeat(600)}` }] }, { toolName: 'bash' }, {}, { questions: 'x', toolName: 'bash' }, { questions: [null, { question: 7 }], callId: 7 }]
  for (const one of odd) expect(await asks.during({ agent: { id: 'a' }, ...one }, async () => asks.of('a')), JSON.stringify(one).slice(0, 40)).toStrictEqual([{ what: expect.any(String), since: 5000 }])
  const said = async (one: object): Promise<string> => (await asks.during({ agent: { id: 'a' }, ...one }, async () => asks.of('a')))[0]!.what
  expect([...await said(odd[0]!)]).toHaveLength(500); for (const [n, what] of [[1, 'bash'], [2, ''], [3, 'bash'], [4, '']] as const) expect(await said(odd[n]!), String(n)).toBe(what)
  // Nothing that is handed on turns into words by itself, for that may fail.
  expect(await said({ questions: [{ question: Object.create(null) }, { question: 'one?' }, { question: '' }, { question: 'two?' }] })).toBe('one? / two?'); expect(await said({ toolName: Object.create(null), reason: 'why' })).toBe('why')
  expect(await asks.during({ questions: [{ question: 'whose?' }] }, async () => 'answered')).toBe('answered'); expect(asks.of('a')).toEqual([])
})

it('rebuilds questions with per-field caps (never cutting option labels), rejects approval intent, and allows plan-review', () => {
  const longLabel = 'Option-' + 'A'.repeat(250)
  const built = questionsFrom([{
    id: 'q1',
    question: 'q'.repeat(2500),
    header: 'h'.repeat(300),
    detail: 'd'.repeat(9000),
    options: [{ label: longLabel, description: 'e'.repeat(600) }, { label: 'Reject' }],
    intent: { kind: 'plan-review', callId: 'c-plan' },
  }])
  expect(built).toHaveLength(1)
  expect(built![0]).toMatchObject({ id: 'q1', cut: true })
  expect([...built![0]!.question]).toHaveLength(2000)
  expect([...built![0]!.header!]).toHaveLength(200)
  expect([...built![0]!.detail!]).toHaveLength(8000)
  expect(built![0]!.options![0]!.label).toBe(longLabel)
  expect([...built![0]!.options![0]!.description!]).toHaveLength(500)
  expect(questionsFrom([{ id: 'a1', question: 'Allow?', detail: 'rm', options: [{ label: 'Allow' }], intent: { kind: 'approval' } }])).toBeUndefined()
  expect(questionsFrom([{ id: 'b1', question: 'Bad opt?', options: [{ label: '' }] }])).toBeUndefined()
})

it('computes until for ask_user_question inside run_code from tool/call time + min(timeoutMs ?? defaultMs, maxMs), and omits it for direct calls or missing limits', () => {
  const limits = { defaultMs: 120_000, maxMs: 600_000 }
  const sess = (events: unknown[]) => ({ events })
  // Default timeoutMs
  expect(runCodeUntil(sess([
    { type: 'tool/call', time: 2000, data: { callId: 'rc1', name: 'run_code', arguments: JSON.stringify({ code: 'ask()' }) } },
    { type: 'tool/ptc-dispatch-start', time: 2100, data: { rootCallId: 'rc1', subCallId: 'sub1', name: 'ask_user_question' } },
  ]), limits)).toBe(122_000)
  // Explicit timeoutMs capped at maxMs
  expect(runCodeUntil(sess([
    { type: 'tool/call', time: 2000, data: { callId: 'rc1', name: 'run_code', arguments: JSON.stringify({ timeoutMs: 999_999 }) } },
    { type: 'tool/ptc-dispatch-start', time: 2100, data: { rootCallId: 'rc1', subCallId: 'sub1', name: 'ask_user_question' } },
  ]), limits)).toBe(602_000)
  // Explicit timeoutMs under maxMs
  expect(runCodeUntil(sess([
    { type: 'tool/call', time: 5000, data: { callId: 'rc1', name: 'run_code', arguments: JSON.stringify({ timeoutMs: 30_000 }) } },
    { type: 'tool/ptc-dispatch-start', time: 5100, data: { rootCallId: 'rc1', subCallId: 'sub1', name: 'ask_user_question' } },
  ]), limits)).toBe(35_000)
  // Direct ask_user_question (tool/call before any tool/ptc-dispatch-start) -> undefined even if earlier run_code dispatched ask_user_question
  expect(runCodeUntil(sess([
    { type: 'tool/call', time: 1500, data: { callId: 'rc0', name: 'run_code', arguments: '{}' } },
    { type: 'tool/ptc-dispatch-start', time: 1600, data: { rootCallId: 'rc0', subCallId: 'sub0', name: 'ask_user_question' } },
    { type: 'tool/call', time: 2000, data: { callId: 'ask1', name: 'ask_user_question', arguments: '{}' } },
  ]), limits)).toBeUndefined()
  // Missing limits -> undefined (never guesses)
  expect(runCodeUntil(sess([
    { type: 'tool/call', time: 2000, data: { callId: 'rc1', name: 'run_code', arguments: '{}' } },
    { type: 'tool/ptc-dispatch-start', time: 2100, data: { rootCallId: 'rc1', subCallId: 'sub1', name: 'ask_user_question' } },
  ]), undefined)).toBeUndefined()
})

it('validates answers matching DSH ui-user-questions rules without leaking question or answer text in errors', () => {
  const qs = questionsFrom([
    { id: 's', question: 'SECRET_Q_TEXT', options: [{ label: 'OPT_A' }, { label: 'OPT_B' }] },
    { id: 'm', question: 'Many?', options: [{ label: 'X' }, { label: 'Y' }], multiSelect: true },
  ])!
  expect(checkAnswers(qs, [{ id: 'm', selected: ['X', 'Y'], custom: ' plus Z ' }, { id: 's', selected: ['OPT_A'] }])).toEqual([
    { id: 's', selected: ['OPT_A'] },
    { id: 'm', selected: ['X', 'Y'], custom: 'plus Z' },
  ])
  expect(checkAnswers(qs, [{ id: 's', selected: [], custom: 'other' }, { id: 'm', selected: [] }])).toEqual([
    { id: 's', selected: [], custom: 'other' },
    { id: 'm', selected: [] },
  ])
  for (const bad of [
    [],
    [{ id: 's', selected: ['OPT_A'] }],
    [{ id: 's', selected: ['OPT_A'] }, { id: 'm', selected: ['X'] }, { id: 'extra', selected: [] }],
    [{ id: 's', selected: ['OPT_A'] }, { id: 's', selected: ['OPT_B'] }],
    [{ id: 's', selected: ['SECRET_BAD_CHOICE'] }, { id: 'm', selected: [] }],
    [{ id: 's', selected: ['OPT_A', 'OPT_B'] }, { id: 'm', selected: [] }],
    [{ id: 's', selected: ['OPT_A'], custom: 'SECRET_CUSTOM' }, { id: 'm', selected: [] }],
    [{ id: 's', selected: ['OPT_A'] }, { id: 'm', selected: ['X', 'X'] }],
    [{ id: 's', selected: [], custom: 'x'.repeat(8001) }, { id: 'm', selected: [] }],
  ]) {
    const out = checkAnswers(qs, bad)
    expect(typeof out, JSON.stringify(bad).slice(0, 60)).toBe('string')
    expect(out as string).not.toContain('SECRET_')
  }
})

it('races external answer against downstream, aborts downstream signal without unhandled rejection, cleans listeners, and falls through if limits() throws', async () => {
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  try {
    const asks = new OwnerAsks()
    const turn = new AbortController()
    let seenSignal: AbortSignal | undefined
    const downstream = held<unknown>()
    const req: Asking = { agent: { id: 's1' }, signal: turn.signal, questions: [{ id: 'q1', question: 'Left or right?', options: [{ label: 'Left' }, { label: 'Right' }] }] }
    const pending = asks.during(req, () => { seenSignal = req.signal; return downstream.answer })
    const [row] = asks.of('s1')
    expect(row?.key).toBeTruthy()
    expect(seenSignal).toBeDefined()
    expect(seenSignal).not.toBe(turn.signal)

    expect(asks.answer('s1', row!.key!, [{ id: 'q1', selected: ['Left'] }])).toBe(true)
    expect(seenSignal!.aborted).toBe(true)
    expect(asks.answer('s1', row!.key!, [{ id: 'q1', selected: ['Right'] }])).toBe(false)
    expect(await pending).toEqual({ answers: [{ id: 'q1', selected: ['Left'] }] })

    downstream.fail(new Error('gateway cancelled'))
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(unhandled).toEqual([])
    expect(getEventListeners(turn.signal, 'abort')).toEqual([])
    expect(asks.of('s1')).toEqual([])

    // Error inside limits() falls through cleanly without failing the question
    const faulty = new OwnerAsks(() => { throw new Error('boom') })
    expect(await faulty.during({ agent: { id: 's1' }, questions: [{ id: 'q1', question: 'Still works?' }] }, async () => 'ok')).toBe('ok')
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

it('answerOwnerAsk checks speaker, seat, request_id replay/conflict, gone (incl. bad key), answers, and audit-before-deliver', () => {
  const SID = 'session-0123456789abcdef'
  const OWNER = { kind: 'owner', id: 'u1', name: 'M' }
  const idem = new PromptIdempotency()
  const qs = questionsFrom([{ id: 'q1', question: 'Go?', options: [{ label: 'Yes' }] }])!
  let open = [{ what: 'Go?', since: 1, key: 'k1', questions: qs }]
  const delivered: unknown[] = []
  const deps = {
    live: (id: string) => id === SID,
    joined: (id: string) => id === SID,
    archived: () => false,
    asked: (id: string) => id === SID ? open : [],
    deliver: (id: string, key: string, answers: readonly unknown[]) => {
      if (!open.some(o => o.key === key)) return false
      open = []
      delivered.push({ id, key, answers })
      return true
    },
  }
  const base = { id: SID, key: 'k1', answers: [{ id: 'q1', selected: ['Yes'] }], speaker: OWNER, requestId: undefined, auditRequestId: 'r0', delegate: { id: 'd1', name: 'web' }, scope: ['session.owner-voice'] as const }
  // Non-owner speaker -> 403 owner-voice-required with answer-specific next
  expect(answerOwnerAsk(deps, idem, { ...base, speaker: undefined }, () => true)).toMatchObject({ status: 403, response: { code: 'owner-voice-required', next: expect.stringContaining('only the owner answers') } })
  // Bad / missing key -> 409 gone (no 400 key)
  expect(answerOwnerAsk(deps, idem, { ...base, key: undefined }, () => true)).toMatchObject({ status: 409, response: { code: 'gone' } })
  // Audit fails -> 503 audit, nothing delivered
  expect(answerOwnerAsk(deps, idem, base, () => false)).toMatchObject({ status: 503, response: { code: 'audit' } })
  expect(delivered).toHaveLength(0)
  // Succeeds with request_id, replays same, conflicts different
  expect(answerOwnerAsk(deps, idem, { ...base, requestId: 'req-1' }, () => true)).toMatchObject({ status: 200, response: { ok: true, id: SID, key: 'k1', taken: true, request_id: 'req-1' } })
  expect(answerOwnerAsk(deps, idem, { ...base, requestId: 'req-1' }, () => true)).toMatchObject({ status: 200, response: { ok: true, taken: true, replayed: true } })
  expect(answerOwnerAsk(deps, idem, { ...base, requestId: 'req-1', answers: [{ id: 'q1', selected: [] }] }, () => true)).toMatchObject({ status: 409, response: { code: 'request-id-conflict' } })
  expect(delivered).toHaveLength(1)
})
