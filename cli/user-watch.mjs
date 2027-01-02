/** #924: GET-only team observation, with the owner's existing userCall transport injected. */
import { setTimeout as delay } from 'node:timers/promises'
import { watchState, watchChanges, watchIdleSweepNote, watchLine } from '../lib/superagent/idle-watch.js'

const WATCH_SECTIONS = 'settings,executor,tickets,health,memberTools'
export const DEFAULT_MAX_RETRIES = 3
export const MAX_RETRIES_LIMIT = 100
export const DEFAULT_RETRY_BASE_MS = 1000
export const MAX_RETRY_DELAY_MS = 30_000
const WATCH_USAGE = 'usage: a2a user watch --team ID [--focus REGEX] [--interval SECONDS (1..86400)] [--max-retries N (0..100)] [--json]'

function parseRetryBaseMs(raw = process.env.A2A_RETRY_BASE_MS) {
  if (raw === undefined || raw === '') return DEFAULT_RETRY_BASE_MS
  const parsed = Number.parseInt(String(raw), 10)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_RETRY_BASE_MS
}

function parseMaxRetries(raw) {
  if (raw === undefined) return DEFAULT_MAX_RETRIES
  if (typeof raw === 'number') {
    if (Number.isInteger(raw) && raw >= 0 && raw <= MAX_RETRIES_LIMIT) return raw
    throw Error(WATCH_USAGE)
  }
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) throw Error(WATCH_USAGE)
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0 || value > MAX_RETRIES_LIMIT) throw Error(WATCH_USAGE)
  return value
}

function isNonRetryable(error) {
  return error?.retryable === false || error?.name === 'RedirectRefused'
}

function failureReason(error) {
  if (error?.message === 'fetch failed') {
    const code = error?.cause?.code ?? error?.code
    return typeof code === 'string' && code.trim() !== '' ? code.trim() : 'network error'
  }
  const text = String(error?.message ?? error ?? 'unknown error')
    .replace(/^user watch:\s*/i, '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
  return text === '' ? 'unknown error' : text
}

export function watchOptions(team, interval = '60', expression, maxRetries = String(DEFAULT_MAX_RETRIES)) {
  const seconds = Number(interval)
  if (typeof team !== 'string' || (team !== '' && team.trim() === '') || !Number.isFinite(seconds) || seconds < 1 || seconds > 86400) {
    throw Error(WATCH_USAGE)
  }
  const retries = parseMaxRetries(maxRetries)
  let focus
  try { if (expression !== undefined) focus = new RegExp(expression) } catch { throw Error('user watch: invalid --focus regular expression') }
  return { team, intervalMs: seconds * 1000, focus, maxRetries: retries }
}

export async function userWatch(read, options, json, emit = console.log, control = {}) {
  const stop = new AbortController(), quit = () => stop.abort()
  const externalSignal = control.signal
  if (externalSignal?.aborted) stop.abort()
  else externalSignal?.addEventListener('abort', quit, { once: true })
  process.once('SIGINT', quit); process.once('SIGTERM', quit)
  const sleep = control.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }))
  const retryBaseMs = typeof control.retryBaseMs === 'number' && Number.isFinite(control.retryBaseMs) && control.retryBaseMs >= 0
    ? control.retryBaseMs : parseRetryBaseMs()
  const retryMaxDelayMs = typeof control.retryMaxDelayMs === 'number' && Number.isFinite(control.retryMaxDelayMs) && control.retryMaxDelayMs >= 0
    ? control.retryMaxDelayMs : MAX_RETRY_DELAY_MS
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES
  let previous = new Map()
  let idleSweepEnabled
  let idleSweepUnreadable = false
  let consecutiveFailures = 0
  try {
    while (!stop.signal.aborted) {
      try {
        const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(30_000)])
        // #1088: it reads only these sections; a host without `only` returns the whole state, which it ignores.
        const snapshot = await read('/__dsh_a2a/superagent?teamId=' + encodeURIComponent(options.team) + '&only=' + WATCH_SECTIONS, signal)
        if (stop.signal.aborted) break
        // Validate snapshot structure before inspecting idleSweep so malformed reads never emit NOTE or alter state.
        const current = watchState(snapshot, options.focus)
        const note = watchIdleSweepNote(snapshot, idleSweepEnabled, idleSweepUnreadable)
        consecutiveFailures = 0
        if (note.event) emit(json ? JSON.stringify(note.event) : watchLine(note.event))
        for (const event of watchChanges(previous, current)) emit(json ? JSON.stringify(event) : watchLine(event))
        idleSweepEnabled = note.enabled
        idleSweepUnreadable = note.unreadable === true
        previous = current
      } catch (error) {
        if (stop.signal.aborted) break
        if (isNonRetryable(error)) throw error
        consecutiveFailures += 1
        if (consecutiveFailures > maxRetries) {
          throw Error(`user watch: read failed after ${String(consecutiveFailures)} consecutive ${consecutiveFailures === 1 ? 'attempt' : 'attempts'} (${failureReason(error)})`)
        }
        const waitMs = Math.min(retryMaxDelayMs, retryBaseMs * 2 ** (consecutiveFailures - 1))
        try { await sleep(waitMs, stop.signal) } catch (sleepError) { if (stop.signal.aborted) break; throw sleepError }
        continue
      }
      if (stop.signal.aborted) break
      await sleep(options.intervalMs, stop.signal)
    }
  } catch (error) { if (!stop.signal.aborted) throw error }
  finally {
    externalSignal?.removeEventListener('abort', quit)
    process.removeListener('SIGINT', quit); process.removeListener('SIGTERM', quit)
  }
}
