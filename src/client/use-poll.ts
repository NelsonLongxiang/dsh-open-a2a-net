import { useCallback, useEffect, useRef } from 'react'

/**
 * Reads at once, again every `ms` while the page is in view, and when it comes back into view.
 * @param read - asks the host; a failed read is left to the next one.
 * @param apply - takes the answers. One that was asked for earlier than the last one taken is left out, and so is any that
 *   comes after the component is gone. Both functions must stay the same between renders.
 * @param ms - the time between two reads.
 * @returns reads again now, after something the person did.
 */
export function usePoll<T>(read: () => Promise<T>, apply: (answer: T) => void, ms: number): () => void {
  const turns = useRef({ asked: 0, taken: 0 })
  const again = useCallback((): void => {
    const turn = ++turns.current.asked
    void read().then((answer) => {
      if (turn < turns.current.taken) return
      turns.current.taken = turn
      apply(answer)
    }, () => { /* the next one tries again */ })
  }, [read, apply])
  useEffect(() => {
    const inView = (): void => { if (!document.hidden) again() }
    turns.current.taken = turns.current.asked + 1 // what was asked for before this is left out
    again()
    const timer = setInterval(inView, ms)
    document.addEventListener('visibilitychange', inView)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', inView)
      turns.current.taken = Infinity
    }
  }, [again, ms])
  return again
}
