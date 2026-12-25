// @vitest-environment node
/** What a session asks of a person, as the owner's list has it: kept until somebody has answered, and never in the way of the answer. */
import { getEventListeners } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { OwnerAsks } from '../../src/owner-asks.ts'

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
