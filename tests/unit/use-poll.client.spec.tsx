// @vitest-environment jsdom
/** How the host's page reads again and again: only while somebody can see it, and never back in time. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import { usePoll } from '../../src/client/use-poll.ts'

let hidden = false
const turnTo = (away: boolean): void => { hidden = away; document.dispatchEvent(new Event('visibilitychange')) }
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
beforeEach(() => { hidden = false; vi.useFakeTimers(); vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden) })
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks() })

describe('usePoll', () => {
  /** A hook whose reads are answered by hand, in any order. */
  function byHand(ms = 1_000) {
    const answers: Array<PromiseWithResolvers<string>> = [], taken: string[] = []
    const read = () => { const next = Promise.withResolvers<string>(); answers.push(next); return next.promise }, apply = (answer: string) => { taken.push(answer) }
    return { answers, taken, ...renderHook((every: number) => usePoll(read, apply, every), { initialProps: ms }) }
  }

  it('reads at once and by the clock; out of view it waits, and back in view it reads at once', async () => {
    const { answers } = byHand()
    expect(answers).toHaveLength(1)
    await pass(1_000); expect(answers).toHaveLength(2)
    turnTo(true); await pass(5_000); expect(answers).toHaveLength(2)
    turnTo(false); expect(answers).toHaveLength(3)
    await pass(1_000); expect(answers).toHaveLength(4)
  })

  it('takes an answer unless a later question was answered before it; a read that fails changes nothing', async () => {
    const { answers, taken, result } = byHand()
    act(() => { result.current(); result.current(); result.current() })
    answers[1]!.resolve('second'); await pass(0)
    answers[0]!.resolve('first'); answers[2]!.reject(new Error('offline')); await pass(0)
    expect(taken).toEqual(['second'])
    answers[3]!.resolve('fourth'); await pass(0)
    expect(taken).toEqual(['second', 'fourth'])
  })

  it('another pace starts anew: read at once, and what was asked before is left out; after the end nothing is read or taken', async () => {
    const { answers, taken, rerender, unmount, result } = byHand()
    rerender(3_000); expect(answers).toHaveLength(2)
    answers[0]!.resolve('old pace'); answers[1]!.resolve('new pace'); await pass(2_900)
    expect([answers.length, taken]).toEqual([2, ['new pace']])
    act(() => { result.current() }); unmount()
    result.current(); turnTo(false); await pass(9_000)
    expect(answers).toHaveLength(4)
    for (const answer of answers.slice(2)) answer.resolve('too late')
    await pass(0); expect(taken).toEqual(['new pace'])
  })
})
