/** #924: GET-only team observation, with the owner's existing userCall transport injected. */
import { setTimeout as delay } from 'node:timers/promises'
import { watchState, watchChanges, watchLine } from '../lib/superagent/idle-watch.js'

export function watchOptions(team, interval = '60', expression) {
  const seconds = Number(interval)
  if (typeof team !== 'string' || (team !== '' && team.trim() === '') || !Number.isFinite(seconds) || seconds < 1 || seconds > 86400) {
    throw Error('usage: a2a user watch --team ID [--focus REGEX] [--interval SECONDS (1..86400)] [--json]')
  }
  let focus
  try { if (expression !== undefined) focus = new RegExp(expression) } catch { throw Error('user watch: invalid --focus regular expression') }
  return { team, intervalMs: seconds * 1000, focus }
}

export async function userWatch(read, options, json, emit = console.log) {
  const stop = new AbortController(), quit = () => stop.abort()
  process.once('SIGINT', quit); process.once('SIGTERM', quit)
  let previous = new Map()
  try {
    while (!stop.signal.aborted) {
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(30_000)])
      const snapshot = await read('/__dsh_a2a/superagent?teamId=' + encodeURIComponent(options.team), signal)
      const current = watchState(snapshot, options.focus)
      for (const event of watchChanges(previous, current)) emit(json ? JSON.stringify(event) : watchLine(event))
      previous = current
      await delay(options.intervalMs, undefined, { signal: stop.signal })
    }
  } catch (error) { if (!stop.signal.aborted) throw error }
  finally { process.removeListener('SIGINT', quit); process.removeListener('SIGTERM', quit) }
}
