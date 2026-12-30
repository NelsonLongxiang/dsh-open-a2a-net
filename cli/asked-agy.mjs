/**
 * What Antigravity's CLI asks its user in a window of this machine (`ask_question`), so that the owner can answer on a page of their own as well. The conversation's log says what is
 * asked, and what became of it. The answer goes in as the keys that somebody at the window would press, question by question (`pressIn` in `say.mjs`): each line of them only
 * while the window shows just what the log says. Whichever answer comes first counts.
 */
import { statSync } from 'node:fs'
import { questionLine, questionsFrom } from '../lib/owner-asks.js'
import { ANSWERED, antigravityAsks, HARNESSES } from './report.mjs'
import { plain, until } from './say.mjs'

/** So long has a window to show what comes after a line of keys. The home waits half a minute for all of it. */
const SHOWN_MS = 5_000, ALL_MS = 25_000
const bare = text => text.replace(/\s+/g, '')

/** What a conversation asks, as its row tells it: with a key where it can be answered from here, else to look at only. Between two options of the same words nobody can tell which is meant. */
export function askedOf(asks, answerable) {
  if (asks?.questions === undefined || !(asks.since > 0)) return []
  const { key, since, questions } = asks, clear = questions.every(({ options }) => new Set(options).size === options.length)
  const told = answerable && clear ? questionsFrom(questions.map(({ question, options, many }, n) => ({ id: String(n), question, options: options.map(label => ({ label })), multiSelect: many }))) : undefined
  return [{ what: questionLine(questions), since, ...(told === undefined ? {} : { key, questions: told }) }]
}

/** Looks after the conversations on the list, from their logs: whether one of them has begun to ask something since it was told of, or does not ask it any more. */
export function agyAsks(home) {
  let open = []
  return {
    told(rows) { open = rows.filter(row => row.harness === 'antigravity' && row.why !== 'exited').map(({ id, asks }) => ({ own: id.slice('antigravity:'.length), key: asks?.().key })) },
    news() {
      let any = false
      for (const one of open) {
        try {
          one.path ??= HARNESSES.antigravity.log(home, one.own)
          const { size } = statSync(one.path)
          if (size === one.size) continue
          const key = antigravityAsks(one.path)?.key
          if (key !== one.key) any = true
          Object.assign(one, { size, key })
        } catch { /* It has none yet, or it is gone: the next report tells. */ }
      }
      return any
    },
  }
}

/** Answers what a conversation asks in its window. @param say - the way into the windows (`sayer`). It is taken when the log says that these are the answers it got. */
export const answerAntigravity = (say, session, key, answers) => say.answer(session, async ({ why, program, path, length, written, begun, press }) => {
  const not = why => ({ ok: false, code: 'window', why }), gone = { ok: false, code: 'gone' }
  if (why !== undefined) return not(why)
  const asks = antigravityAsks(path), stands = () => antigravityAsks(path)?.key === key
  if (asks?.key !== key || asks.questions === undefined) return gone
  const { questions } = asks, size = length(), end = Date.now() + ALL_MS
  const wanted = questions.map(({ options, many }, n) => {
    const { selected, custom = '' } = answers.find(one => one.id === String(n)), words = plain(custom)
    // What is passed over gets an empty box: any key that leaves a single choice without one gives up all the questions.
    return { places: options.flatMap((label, place) => selected.includes(label) ? [place] : []), words, own: words !== '' || (!many && selected.length === 0) }
  })
  const steps = wanted.flatMap(({ places, words, own }, at) => [
    { at, box: false, places, own }, ...(own ? [{ at, box: true, keys: words === '' ? '' : program.typed(words) + (words.endsWith('\\') ? ' ' : '') }] : []),
  ])
  begun()
  for (const [n, step] of steps.entries()) {
    let told
    // Each state is typed into once: after a line whose fate is not known the window shows whether it has arrived.
    await until(async () => (told = await press({ questions, first: n === 0, ...step })) !== 'wait' || !stands(), Math.min(SHOWN_MS, end - Date.now()))
    if (told !== 'typed') return stands() ? not(told === 'wait' ? 'unsent' : told) : gone
  }
  if (!await until(() => !stands(), end - Date.now())) return not('unsent')
  const got = written(size).find(row => row.type === 'GENERIC' && ANSWERED.test(row.content))
  const ours = wanted.map(({ places, words }, n) => `A${String(n + 1)}:${[...places.map(place => questions[n].options[place]), ...(words === '' ? [] : [words])].join(',')}`).join('')
  return got !== undefined && bare(got.content.replace(ANSWERED, 'A1:')) === bare(ours) ? { ok: true, taken: true } : gone
})
