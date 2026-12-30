/**
 * A made-up Claude Code at the made-up desk that asks its user something. As the real one does, it waits in its window, runs the hook of its settings beside
 * that, goes on with whichever answer comes first, writes that into its log, and leaves the hook alone when somebody has answered in the window.
 */
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import type { deskWith } from './desk.ts'

export const QUESTIONS = [
  { question: 'Which first?', header: 'Order', options: [{ label: 'the boxes', description: 'they are in the way' }, { label: 'the shelf', description: 'it is empty' }], multiSelect: false },
  { question: 'Which colours?', header: 'Colours', options: [{ label: 'red' }, { label: 'green', preview: 'a green wall' }, { label: 'blue' }], multiSelect: true },
]

/**
 * @param more.waits - since when its state file says that it waits; undefined for a session that is at work as far as that says.
 * @param more.deaf - it takes no answer from the hook.
 * @param more.first - a folder that stands first on the hook's PATH.
 * @param more.hook - which deployed hook to run: POSIX `sh` (default) or cross-platform Node `mjs`.
 * @param more.userProfileOnly - when running `mjs`, pass `USERPROFILE` without `HOME` to simulate Windows.
 * @param more.tickMs - optional poll interval in ms passed to `hook.mjs` for fast deterministic tests.
 * @param more.sessionId - Claude Code session id (defaults to `'one'`).
 */
export function asks(desk: ReturnType<typeof deskWith>, { questions = QUESTIONS, waits = Date.now(), deaf = false, first, hook: kind = 'sh', userProfileOnly = false, tickMs, sessionId = 'one' }: { questions?: object[]; waits?: number | null; deaf?: boolean; first?: string; hook?: 'sh' | 'mjs'; userProfileOnly?: boolean; tickMs?: number; sessionId?: string } = {}) {
  let out = '', over = false
  desk.session(waits === null ? { status: 'busy', statusUpdatedAt: Date.now() } : { status: 'waiting', waitingFor: 'input needed', statusUpdatedAt: waits })
  const takes = (toolUseResult: object | string): void => {
    if (over) return
    over = true; desk.log({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'x' }] }, toolUseResult, timestamp: new Date().toISOString() }); desk.session({ status: 'busy', statusUpdatedAt: Date.now() })
  }
  const hook = kind === 'mjs'
    ? spawn(process.execPath, [join(desk.home, '.a2a', 'asking', 'hook.mjs'), ...(tickMs === undefined ? [] : [String(tickMs)])], {
      env: userProfileOnly ? { USERPROFILE: desk.home, PATH: process.env.PATH ?? '' } : { HOME: desk.home, PATH: process.env.PATH ?? '' },
    })
    : spawn('/bin/sh', [join(desk.home, '.a2a', 'asking', 'hook.sh')], { env: { HOME: desk.home, PATH: `${first === undefined ? '' : `${first}:`}/usr/bin:/bin` } })
  hook.stdout.on('data', chunk => { out += String(chunk) }); hook.stdin.on('error', () => {})
  hook.stdin.end(JSON.stringify({ session_id: sessionId, hook_event_name: 'PermissionRequest', tool_name: 'AskUserQuestion', tool_input: { questions } }))
  return {
    /** What the hook has said when it is over. */
    over: once(hook, 'close').then(([code]) => { if (out !== '' && !deaf) takes({ questions, answers: JSON.parse(out).hookSpecificOutput.decision.updatedInput.answers }); return { code: code as number, out } }),
    pid: hook.pid!,
    inWindow: (answers: object) => { takes({ questions, answers }) },
    turnedAway: () => { takes('User rejected tool use'); hook.kill() },
    end: () => { hook.kill('SIGKILL') },
  }
}
