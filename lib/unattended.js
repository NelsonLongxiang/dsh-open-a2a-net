/** Work nobody waits for: what a timer or a listener starts, and what goes on beside an answer. */
import { inspect } from 'node:util';
/** What was thrown, with the place it came from, for the log. */
export const thrown = (error) => inspect(error, { depth: 1 });
/**
 * Do such work. What goes wrong in it has nobody to go to: the log is told.
 * @param log - the log.
 * @param what - names the work there.
 * @param work - begins at once; what it returns is waited for.
 */
export function unattended(log, what, work) {
    void (async () => { await work(); })().catch((error) => { log.warn('%s failed: %s', what, thrown(error)); });
}
