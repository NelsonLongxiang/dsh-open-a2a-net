/** Words that waited when the host was stopped in the normal way: which of them the log still has to give back. */
import { describe, expect, it } from 'vitest'
import { givenUpAtStop, noteAtStop, readWaitedAtStop, takenNotBegun } from '../../src/words-over-stop.ts'

const STOP = 1_000, say = (id: string, kind = 'user'): object => ({ id, role: 'user', content: [{ type: 'text', text: id }], source: { kind } })
const row = (time: number, type: string, data: object = {}): object => ({ type, time, data })
const comes = (time: number, target: string, start: number, ...ids: string[]): object => row(time, 'agent/inbox/spliced', { target, start, inserted: ids.map(id => say(id, id.startsWith('goal') ? 'goal' : 'user')) })
const goes = (time: number, target: string, start: number, removedCount: number, outcome?: string): object => row(time, 'agent/inbox/spliced', { target, start, removedCount, inserted: [], ...(outcome === undefined ? {} : { outcome }) })
const NOTED = Object.fromEntries(['a', 'b', 'c', 'steered', 'goal-1', 'context'].map(id => [id, STOP])), given = (...events: object[]) => givenUpAtStop(events, NOTED), lost = (...events: object[]): string[] => given(...events).words.map(message => String(message.id))
const begun = [row(1, 'turn/start'), row(2, 'step/start')], over = row(1_002, 'turn/end', { reason: { kind: 'aborted', reason: { kind: 'disposed' } } })

describe('words that waited when the host was stopped', () => {
  it('are found in the order in which they would have been heard', () => {
    expect(lost(...begun, comes(10, 'next-turn', 0, 'a'), comes(11, 'next-turn', 1, 'b'), comes(12, 'next-step', 0, 'steered'), goes(1_001, 'next-step', 0, 1, 'canceled'), goes(1_001, 'next-turn', 0, 2, 'canceled'), over)).toEqual(['steered', 'a', 'b'])
  })
  it('are not those that somebody took back before, nor those the session has heard', () => {
    expect(lost(comes(1, 'next-turn', 0, 'heard'), row(2, 'turn/start'), goes(3, 'next-turn', 0, 1), row(4, 'step/start'), comes(10, 'next-turn', 0, 'a', 'b', 'c'), goes(999, 'next-turn', 1, 1, 'canceled'), goes(1_001, 'next-turn', 0, 2, 'canceled'), over)).toEqual(['a', 'c'])
  })
  it('are also those that were taken for a step that never began', () => {
    expect(lost(comes(1, 'next-turn', 0, 'a', 'b'), row(2, 'turn/start'), goes(3, 'next-turn', 0, 1), goes(1_001, 'next-turn', 0, 1, 'canceled'), over)).toEqual(['a', 'b'])
  })
  it('are not those that wait again already, nor what a goal said to itself', () => {
    expect(lost(...begun, comes(10, 'next-turn', 0, 'a', 'goal-1', 'b'), goes(1_001, 'next-turn', 0, 3, 'canceled'), over, comes(2_000, 'next-turn', 0, 'a'))).toEqual(['b'])
    // Put back after the new start, and then taken back by a person.
    expect(lost(...begun, comes(10, 'next-turn', 0, 'a'), goes(1_001, 'next-turn', 0, 1, 'canceled'), over, comes(2_001, 'next-turn', 0, 'a'), goes(2_500, 'next-turn', 0, 1, 'canceled'))).toEqual([])
    expect(lost(comes(1, 'next-turn', 0, 'a'), row(2, 'turn/start'), goes(3, 'next-turn', 0, 1), comes(1_001, 'next-turn', 0, 'a'), over)).toEqual([])
  })
  it('are those of every stop since they last waited, and nothing that somebody took back in between', () => {
    const twice = [...begun, comes(10, 'next-turn', 0, 'a'), goes(1_001, 'next-turn', 0, 1, 'canceled'), over, comes(2_000, 'next-turn', 0, 'withdrawn', 'b'), goes(2_100, 'next-turn', 0, 1, 'canceled'), goes(3_001, 'next-turn', 0, 1, 'canceled')]
    expect(givenUpAtStop(twice, { a: STOP, b: 3_000 }).words.map(({ id }) => id)).toEqual(['a', 'b'])
  })
  it('begin a turn, unless they are only what the host lays beside the next step', () => {
    const beside = (kind: string): object => row(10, 'agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [say('context', kind)] }), out = goes(1_001, 'next-step', 0, 1, 'canceled')
    expect(['agent-instructions', 'user', 'a2a-relay'].map(kind => given(beside(kind), out).begins)).toEqual([false, true, true])
    expect(given(beside('agent-instructions'), goes(12, 'next-step', 0, 1), over)).toMatchObject({ words: [{ id: 'context' }], begins: false })
    expect(given(beside('agent-instructions'), comes(11, 'next-turn', 0, 'a'), out, goes(1_001, 'next-turn', 0, 1, 'canceled')).begins).toBe(true)
  })
  it('are known from the log while they are taken for a step that has not begun', () => {
    const taken = [comes(1, 'next-turn', 0, 'a', 'b'), row(2, 'turn/start'), goes(3, 'next-turn', 0, 1)], ids = (...events: object[]): string[] => takenNotBegun(events).map(({ id }) => id)
    expect(ids(...taken, comes(4, 'next-turn', 1, 'c'))).toEqual(['a']); expect(ids(...taken, row(5, 'step/start'))).toEqual([]); expect(ids(...taken, over)).toEqual([]); expect(ids(row(1, 'turn/start'))).toEqual([])
  })
  it('are not said twice: one that was heard between the signal and the end stays heard', () => {
    // Taken and not begun at a first stop, put back, noted by the second, and heard before that one ended the session.
    const twice = [comes(10, 'next-turn', 0, 'a'), row(11, 'turn/start'), goes(12, 'next-turn', 0, 1), row(501, 'turn/end'), comes(600, 'next-turn', 0, 'a'), row(1_001, 'turn/start'), goes(1_002, 'next-turn', 0, 1), row(1_003, 'step/start'), row(1_004, 'turn/end')]
    expect(lost(...twice)).toEqual([])
  })
  it('are noted from both queues and from what was just taken, without what a ticket says to its member', () => {
    const word = (id: string) => say(id) as never, taken = [comes(1, 'next-turn', 0, 'taken'), row(2, 'turn/start'), goes(3, 'next-turn', 0, 1)], note = (ran: boolean, earlier?: Parameters<typeof noteAtStop>[1]) => noteAtStop({ ran, queued: [word('a'), word('card'), word('steered')], events: taken }, earlier, 9, id => id === 'card')
    expect(note(true, { at: 1, ran: false, words: { old: 1, a: 1 } })).toEqual({ at: 9, ran: true, words: { old: 1, a: 9, steered: 9, taken: 9 } }); expect(note(false)).toEqual({ at: 9, ran: false, words: { a: 9, steered: 9 } })
    expect(noteAtStop({ ran: true, queued: [word('card')], events: [] }, undefined, 9, () => true)).toBeUndefined()
  })
  it('are read from the file only as they were written', () => {
    const one = { at: STOP, ran: true, words: { a: STOP } }
    expect(readWaitedAtStop(one)).toEqual(one); expect([1, null, {}, { ...one, ran: 1 }, { ...one, words: { a: 'x' } }].map(readWaitedAtStop)).toEqual([undefined, undefined, undefined, undefined, undefined])
  })
})
