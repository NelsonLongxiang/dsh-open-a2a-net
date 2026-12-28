/**
 * The owner's answer from a page of their own to what Codex asks its user on this machine (`CodexAsks` in src/reported-chats.ts). Codex does not wait for an
 * answer: it works on, and its terminal takes the question down when the turn is over. The answer goes into the line of its session, in the words its own window
 * and app use; a session at rest takes it up at once, one at work when its turn is over.
 */
import { chatReader, codexQuestion, codexReply } from '../lib/session-chat-log.js'
import { since } from './say.mjs'

const read = chatReader('codex')
/** Codex looks into the line of a session at rest every ten seconds. */
const TAKEN_MS = 12_000

/**
 * @param asks - what the session asks, or undefined when the home was not told of it.
 * @param send - the way in for words to it, or undefined.
 */
export async function answerCodex(asks, send, key, answers) {
  const asked = asks?.now().find(one => one.key === key)?.questions ?? [], own = answers.map(one => one.id)
  if (send === undefined || !own.every(id => asked.some(one => one.id === id))) return { ok: false, code: 'gone' }
  const given = answers.flatMap(({ id, selected, custom }) => {
    const answer = custom ?? selected[0]
    return answer === undefined ? [] : [{ place: Number(id), question: asked.find(one => one.id === id).question, answer }]
  })
  // From here on nobody answers these a second time.
  asks.over(key, own)
  if (given.length === 0) return { ok: true, taken: true }
  const back = () => { asks.over(key, own, false) }
  let from
  try {
    const { delivered, until } = await send(codexReply(key, given), { since, begun: size => { from = size } })
    if (delivered === undefined) { back(); return { ok: false, code: 'failed' } }
    if (until !== undefined) return { ok: true, taken: false, until }
    for (const end = Date.now() + TAKEN_MS; ; await new Promise(go => { setTimeout(go, 200) })) {
      const replied = since(asks.path, from).flatMap(row => read(row).replied ?? [])
      if (given.every(({ place }) => replied.includes(codexQuestion(key, place)))) return { ok: true, taken: true }
      if (Date.now() >= end) return { ok: true, taken: false }
    }
  } catch (error) { back(); throw error }
}
