// @vitest-environment node
/** A prompt a plugin delivers on a timer or an event is not the person's own input, wherever it lands in a turn. */
import { describe, expect, it } from 'vitest'
import { isScheduledPrompt, sessionSource } from '../../src/node-self.ts'
import { personMessageFrom } from '../../src/superagent/session-reads.ts'

let seq = 0
const said = (id: string, text: string, source: object) => ({ type: 'user/message', time: ++seq, data: { id, source, content: [{ type: 'text', text }] } })
const person = (id: string, text: string) => said(id, text, { kind: 'user', rpcId: 'req-1' })
const scheduled = (id: string, what = 'prompt-template-cast') => said(id, 'a card says something', { kind: 'user', scheduled: what })
const start = (turn: number) => ({ type: 'turn/start', time: ++seq, data: { turn } })
const end = (turn: number) => ({ type: 'turn/end', time: ++seq, data: { turn } })

describe('a scheduled prompt is not the person\'s message', () => {
  it('is told by the scheduled field on a user message, and only there', () => {
    expect(isScheduledPrompt({ kind: 'user', scheduled: 'x' })).toBe(true)
    for (const source of [{ kind: 'user' }, { kind: 'user', rpcId: 'req-1' }, { kind: 'a2a-relay', scheduled: 'x' }, undefined, null]) expect(isScheduledPrompt(source), JSON.stringify(source)).toBe(false)
  })

  it('on its own it answers nothing, so its text is never read as the person\'s', () => {
    expect(personMessageFrom([start(1), scheduled('c1')])).toBeUndefined()
    expect(personMessageFrom([scheduled('c1')])).toBeUndefined()
  })

  it('arriving during the person\'s turn, the turn still answers the person', () => {
    const events = [start(1), person('p1', 'go ahead'), scheduled('c1'), { type: 'assistant/message', time: ++seq, data: {} }, scheduled('c2', 'prompt-template-lesson')]
    expect(personMessageFrom(events)).toMatchObject({ id: 'p1', text: 'go ahead' })
  })

  it('opening a turn of its own, it does not reach back to what the person said before', () => {
    expect(personMessageFrom([start(1), person('p1', 'go ahead'), end(1), start(2), scheduled('c1')])).toBeUndefined()
    expect(personMessageFrom([person('p1', 'go ahead'), start(2), scheduled('c1')])).toBeUndefined()
    expect(personMessageFrom([person('p1', 'go ahead'), end(1), scheduled('c1')])).toBeUndefined()
  })

  it('leaves a turn without one as it was: the person\'s message is read across the turn\'s own events', () => {
    expect(personMessageFrom([start(1), person('p1', 'go ahead'), end(1), start(2)])).toMatchObject({ id: 'p1' })
  })

  it('does not count as input from a person when the session\'s source is judged', () => {
    expect(sessionSource([scheduled('c1')])).toMatchObject({ local: false, via: 'no-input', evidence: false })
    expect(sessionSource([person('p1', 'hi'), scheduled('c1')])).toEqual({ local: true })
  })
})
