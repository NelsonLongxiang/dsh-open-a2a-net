// @vitest-environment node
/** What Codex asks its user while it works on: read from its record, and answered in the words of its own window. */
import { appendFileSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { answerCodex } from '../../cli/asked-codex.mjs'
import { indexedReader } from '../../src/reported-chats.ts'
import { chatReader, codexReply } from '../../src/session-chat-log.ts'
import { eventsPageOf } from '../../src/session-events-page.ts'
import { codexAt, place, reply, THREAD, TWO } from '../codex.ts'
import { mkdtempSync } from '../temp-dirs.ts'

const QUESTIONS = TWO.map(({ title, options }, n) => ({ id: String(n), question: title, options: options.map(label => ({ label })) }))
async function session(form = {}) {
  const home = mkdtempSync(join(tmpdir(), 'codex-asks-')), codex = codexAt(home, form), reader = indexedReader('codex', () => false), row = async () => (await reader.sessions(home))[0]!
  codex.starts(); codex.user('plan the trip')
  return { home, codex, reader, row }
}

describe.each([['what Codex asks', {}], ['what an older session of Codex asks', { legacy: true }]])('%s', (_, form) => {
  it('stands in the row of its session, which works on, until each question is answered', async () => {
    const { codex, row } = await session(form), since = codex.asks('call_1')
    expect(await row()).toMatchObject({ state: 'working', waiting: [{ what: 'Which harbour first? / Which day suits?', since, key: 'call_1', questions: QUESTIONS }] })
    codex.user(reply([place('call_1', 0), 'Which harbour first?', 'The south one'])); codex.ends()
    expect(await row()).toMatchObject({ state: 'idle', waiting: [{ what: 'Which day suits?', since, key: 'call_1', questions: [QUESTIONS[1]] }] })
    codex.user(reply([place('call_1', 1), 'Which day suits?', 'any day'])); expect(await row()).not.toHaveProperty('waiting')
  })

  it('is over when its user says something else; what it asks later stands by itself, also without answers to choose from', async () => {
    const { codex, row } = await session(form); codex.asks('call_1'); codex.asks('call_2', [{ title: 'Who comes along?', options: null }])
    expect((await row()).waiting?.map(({ key, questions }) => [key, questions?.length])).toEqual([['call_1', 2], ['call_2', 1]])
    codex.user('never mind, go on'); expect(await row()).not.toHaveProperty('waiting')
    codex.says('gone on'); codex.asks('call_3', [{ title: 'Who comes along?', options: null }]); expect((await row()).waiting).toEqual([{ what: 'Who comes along?', since: expect.any(Number), key: 'call_3', questions: [{ id: '0', question: 'Who comes along?' }] }])
  })

  it('is answered as a whole by a reply that names only the call, and by several in one message', async () => {
    const { codex, row } = await session(form); codex.asks('call_1'); codex.asks('call_2')
    codex.user(`# Context from my IDE setup:\n\n## Open tabs:\n- a.ts\n\n## My request for Codex:\n${reply(['call_1', 'Which harbour first?', 'both'])}`); expect((await row()).waiting).toMatchObject([{ key: 'call_2' }])
    codex.user(reply([place('call_2', 0), 'Which harbour first?', 'The north one'], [place('call_2', 1), 'Which day suits?', 'Friday'])); expect(await row()).not.toHaveProperty('waiting')
  })

  it('is read on from where the record ended: a line counts once it is whole, and a record made anew, or grown by more than is read at once, begins anew', async () => {
    const { codex, reader, row } = await session(form); codex.asks('call_1'); await row(); const keys = (): unknown[] | undefined => reader.asks(THREAD)?.now().map(({ key }) => key)
    expect(keys()).toEqual(['call_1'])
    const whole = codex.row('event_msg', { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: 'something else' }] } })
    appendFileSync(codex.path, whole.slice(0, 90)); expect(keys()).toEqual(['call_1']); appendFileSync(codex.path, whole.slice(90)); expect(keys()).toEqual([])
    codex.asks('call_2'); expect(keys()).toEqual(['call_2'])
    const [first] = readFileSync(codex.path, 'utf8').split('\n'); writeFileSync(codex.path, `${first!}\n`); expect(keys()).toEqual([])
    codex.asks('call_3'); expect(keys()).toEqual(['call_3'])
    appendFileSync(codex.path, `${JSON.stringify({ type: 'event_msg', payload: { type: 'other', text: 'x'.repeat(4 * 1024 * 1024) } })}\n`); codex.asks('call_4'); expect(keys()).toEqual(['call_4'])
    const later = codex.path.replace('T08', 'T09'); writeFileSync(later, `${first!}\n`); codex.asks('call_5'); await row(); expect(keys()).toEqual([])
    codex.goes(later); codex.asks('call_6'); expect(keys()).toEqual(['call_6']); renameSync(later, `${later}.old`); symlinkSync(`${later}.old`, later); codex.asks('call_7'); expect(keys()).toEqual(['call_6'])
    rmSync(later); expect(keys()).toEqual(['call_6']); rmSync(later.replace('T09', 'T08')); expect(await row()).toBeUndefined(); expect(keys()).toBeUndefined()
  })

  it('that cannot be told is left out, and takes nothing else off the list', async () => {
    const { codex, row } = await session(form)
    codex.asks('call_1', [{ title: ' ' }]); codex.asks('c'.repeat(201)); codex.asks(' '); codex.asks('call_2', []); codex.asks('call_2', [{ title: 'Which?', options: [1 as never] }]); codex.calls('call_2', {}); codex.answers('call_2', '{"accepted":true}')
    appendFileSync(codex.path, codex.row('response_item', { type: 'function_call', name: 'request_user_input_async', arguments: '{"questions":[{', call_id: 'call_2' })); codex.asks('call_3'); expect((await row()).waiting).toMatchObject([{ key: 'call_3' }])
    for (let n = 0; n < 20; n++) codex.asks(`more_${String(n)}`)
    expect((await row()).waiting?.map(({ key }) => key)).toEqual(Array.from({ length: 16 }, (_, n) => `more_${String(n + 4)}`))
  })
})

it('a question stands before its user once Codex has accepted the call; one it refused never does', async () => {
  const { codex, row } = await session(); const since = codex.calls('call_1', { questions: TWO }); expect(await row()).not.toHaveProperty('waiting')
  codex.answers('call_0', '{"accepted":true}'); expect(await row()).not.toHaveProperty('waiting'); codex.answers('call_1', '{"accepted":true}'); expect(await row()).toMatchObject({ waiting: [{ since, key: 'call_1' }] })
  codex.calls('call_2', { questions: TWO }); codex.answers('call_2', 'unsupported call: request_user_input_async'); codex.says('the call gave {"accepted":true}'); expect((await row()).waiting).toHaveLength(1)
})

describe('an answer to it', () => {
  it('has the very form in which Codex\'s own window sends one', () => {
    expect(codexReply('call_two6', [{ place: 0, question: 'Which harbour first?', answer: 'The south one' }])).toBe(
      '<send_user_message_question_reply>\n[{"answer":"The south one","question":"Which harbour first?","questionItemId":"[\\"request_user_input_async\\",\\"call_two6\\",0]"}]\n</send_user_message_question_reply>')
    // What Codex wrote is no name of a tool when it comes back; what the person says may be one. A long question is cut between two characters.
    const [, rows] = codexReply('c$1', [{ place: 1, question: `Use $deploy\nor @docs? ${'港'.repeat(300)}`, answer: 'ask $deploy "now"' }]).split('\n')
    expect(rows).toContain('"answer":"ask $deploy \\"now\\""'); expect(rows!.replace(/"answer":"[^,]*,/, '')).not.toMatch(/[$@]/)
    const [{ question, questionItemId }] = JSON.parse(rows!) as [Record<string, string>]; expect(questionItemId).toBe(place('c$1', 1)); expect(question).toMatch(/^Use \$deploy or @docs\? 港+$/); expect(Buffer.byteLength(question!)).toBeGreaterThan(509); expect(Buffer.byteLength(question!)).toBeLessThanOrEqual(512)
  })

  it('is shown below its question on a page; what only looks like one stays as it is', async () => {
    const { codex } = await session(), read = chatReader('codex'), odd = [reply(), `${reply(['a', 'b', 'c'])} and more`, reply(['a', 'b', 'c']).replace('"question"', '"else"'), reply(['a', 'b', 'c']).replace(']', ''), reply(['a', 'b', 'c']).replace('</send', '</sent')]
    codex.user(reply([place('call_1', 0), 'Which harbour first?', 'The south one'], [place('call_1', 1), 'Which day suits?', 'Friday'])); for (const text of odd) codex.user(text)
    const other = { type: 'function_call', name: 'request_user_input', call_id: 'c', arguments: JSON.stringify({ questions: TWO }) }; expect(read({ type: 'response_item', payload: other })).not.toHaveProperty('asks')
    expect(read({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'c', output: 'refused' } })).not.toHaveProperty('accepted')
    const texts = eventsPageOf.codex!(codex.path, { limit: 20, chars: 4000 }).events.map(({ data }) => (data as { content: Array<{ text: string }> }).content[0]!.text)
    expect(texts).toEqual(['plan the trip', '> Which harbour first?\n\nThe south one\n\n> Which day suits?\n\nFriday', ...odd])
    expect(read({ type: 'event_msg', payload: { type: 'user_message', message: reply(['call_1', 'Which?', 'this']) } })).toMatchObject({ text: '> Which?\n\nthis', replied: ['call_1'] })
  })
})

describe('the owner\'s answer from the page', () => {
  /** The session is told of; `line` is what happens to words that are handed over. */
  async function open(line: (codex: ReturnType<typeof codexAt>, text: string) => object | undefined = (codex, text) => { codex.user(text) }) {
    const { home, codex, reader, row } = await session(), sent: string[] = []; codex.asks('call_1'); await row()
    const way = async (text: string, { begun }: { begun(size: number): void }): Promise<object> => { begun(statSync(codex.path).size); sent.push(text); return line(codex, text) ?? { delivered: 'queued' } }
    return { answer: (key: string, answers: object[], send: typeof way | undefined = way) => answerCodex(reader.asks(THREAD), send, key, answers), home, codex, reader, sent, left: async () => ((await row()).waiting ?? []).map(({ key, questions }) => [key, questions!.map(({ id }) => id)]) }
  }
  const [north, own, none] = [{ id: '0', selected: ['The north one'] }, { id: '1', selected: [], custom: 'the day after' }, (id: string) => ({ id, selected: [] })]

  it('goes into the line of its session, all in one, and is taken when the record has it', async () => {
    const { answer, codex, sent, left } = await open(); codex.ends(); expect(await left()).toEqual([['call_1', ['0', '1']]])
    expect(await answer('call_1', [north, own])).toEqual({ ok: true, taken: true })
    expect(sent).toEqual([reply([place('call_1', 0), 'Which harbour first?', 'The north one'], [place('call_1', 1), 'Which day suits?', 'the day after'])]); expect(await left()).toEqual([])
    expect(await answer('call_1', [north, own])).toEqual({ ok: false, code: 'gone' }); expect(sent).toHaveLength(1)
  })

  it('waits there while the session works, and the question is not told any more; one that was passed over is not either', async () => {
    const { answer, codex, sent, left } = await open(() => ({ delivered: 'queued', until: 'turn' }))
    expect(await answer('call_1', [north, none('1')])).toEqual({ ok: true, taken: false, until: 'turn' }); expect(sent).toEqual([reply([place('call_1', 0), 'Which harbour first?', 'The north one'])]); expect(await left()).toEqual([])
    codex.asks('call_2'); expect(await answer('call_2', [none('0'), none('1')])).toEqual({ ok: true, taken: true }); expect(sent).toHaveLength(1); expect(await left()).toEqual([])
  })

  it('is refused when somebody has answered in the window, or part of it; two at once are one', async () => {
    const { answer, codex, sent, left } = await open(); codex.user(reply([place('call_1', 0), 'Which harbour first?', 'The south one']))
    expect(await answer('call_1', [north, own])).toEqual({ ok: false, code: 'gone' }); expect(sent).toEqual([]); expect(await left()).toEqual([['call_1', ['1']]])
    codex.ends(); expect(await Promise.all([answer('call_1', [own]), answer('call_1', [own])])).toEqual([{ ok: true, taken: true }, { ok: false, code: 'gone' }]); expect(sent).toHaveLength(1)
  })

  it('that did not go in can be given again; without a way in there is none', async () => {
    const outs: Array<() => object> = [() => ({ code: 'window', why: 'unsent' }), () => { throw new Error('no such program') }]
    const { answer, codex, sent, left } = await open((_, text) => outs.shift()?.() ?? codex.user(text) as never); codex.ends()
    expect(await answer('call_1', [north, own])).toEqual({ ok: false, code: 'failed' }); expect(await left()).toEqual([['call_1', ['0', '1']]])
    await expect(answer('call_1', [north, own])).rejects.toThrow('no such program'); expect(await left()).toEqual([['call_1', ['0', '1']]])
    expect(await answerCodex((await open()).reader.asks(THREAD), undefined, 'call_1', [north, own])).toEqual({ ok: false, code: 'gone' }); expect(await answerCodex(undefined, vi.fn(), 'call_1', [north])).toEqual({ ok: false, code: 'gone' }); expect(sent).toHaveLength(2)
  })

  it('that a session at rest does not take up in twelve seconds waits in its line, also when its user answers one of the questions there meanwhile and says something else', async () => {
    const { answer, codex, left } = await open(({ user }) => { user(reply([place('call_1', 0), 'Which harbour first?', 'The south one'])); user('never mind') }); codex.ends(); let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now += 4_000); onTestFinished(() => { vi.restoreAllMocks() })
    expect(await answer('call_1', [north, own])).toEqual({ ok: true, taken: false }); expect(await left()).toEqual([])
  })

  it('the row of a session is news as soon as a question comes or goes, also right after it was told, and at nothing else', async () => {
    const { answer, home, codex, reader, left } = await open(), news = async (): Promise<unknown[]> => [reader.news(), await left(), reader.news()]; expect(reader.news()).toBe(false)
    codex.asks('call_2'); await reader.sessions(home, [], THREAD); expect(await news()).toEqual([true, [['call_1', ['0', '1']], ['call_2', ['0', '1']]], false])
    codex.says('still at it'); expect(reader.news()).toBe(false); codex.user(reply([place('call_1', 0), 'Which harbour first?', 'both'])); expect(await news()).toEqual([true, [['call_1', ['1']], ['call_2', ['0', '1']]], false])
    await answer('call_2', [none('0')]); expect(await news()).toEqual([true, [['call_1', ['1']], ['call_2', ['1']]], false]); codex.user('something else'); expect(await news()).toEqual([true, [], false])
  })
})
