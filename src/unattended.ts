/** Work nobody waits for: what a timer or a listener starts, and what goes on beside an answer. */
import { inspect } from 'node:util'

/** What was thrown, with the place it came from, for the log. */
export const thrown = (error: unknown): string => inspect(error, { depth: 1 })

/**
 * Do such work. What goes wrong in it has nobody to go to: the log is told.
 * @param log - the log.
 * @param what - names the work there.
 * @param work - begins at once; what it returns is waited for.
 */
export function unattended(log: { warn(format: string, ...args: unknown[]): void }, what: string, work: () => unknown): void {
  void (async () => { await work() })().catch((error: unknown) => { log.warn('%s failed: %s', what, thrown(error)) })
}
