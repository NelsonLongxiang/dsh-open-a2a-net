/** Pick up a session's active goal after a transient model error or a restart of the host disarmed it, or when the time is over for which it rests. */
import { createHash } from 'node:crypto'
import { isScheduledPrompt, NEUTRAL_SOURCES } from './node-self.ts'
import { brokeOff } from './session-events-page.ts'
import { rootTargetOf } from './superagent/host/progressive-wiring.ts'

/** Minutes from one break to the next try (~7 h total, enough to ride out an overnight outage). */
export const AFTER = [2, 5, 15, 30, 60, 60, 60, 60, 60, 60].map(minutes => minutes * 60_000)
/** Two sessions of one host are not taken up at the same moment: the line has only just come back. */
export const APART_MS = 30_000
/** Re-check delay when the session is busy at pickup time; does not count as an attempt. */
export const BUSY_MS = 60_000
/** Short pause before picking up after an unrelated turn finishes cleanly. */
export const AFTER_TURN_MS = 1_000
/** For how many minutes a goal may rest at a time. */
export const REST_MIN = 5
export const REST_MAX = 60
/** So many rounds of a goal in a row that end in one and the same tool error, and it rests: something is missing that another round does not bring. For how long, and for how long after each further round of that kind. */
export const SAME_ERROR = 3
export const SAME_ERROR_REST = [15, 30, 60].map(minutes => minutes * 60_000)
/** So many rounds of a goal in a row that only record `waiting` without acting or receiving input, and it rests. */
export const IDLE_WAIT = 2
export const IDLE_REST = [30, 60].map(minutes => minutes * 60_000)
/** So many rounds of a goal in a row that report one and the same checkpoint, and it rests regardless of tool activity. */
export const SAME_MARK = 3
export const SAME_MARK_REST = [15, 30, 60].map(minutes => minutes * 60_000)
const IDLE = 'idle'
/** Restart limits: skip goals older than 6 h, and stop on the 3rd restart within 30 min. */
export const RESTART_MAX_AGE_MS = 6 * 3_600_000
/** How often a goal that is still going on is written down again: a round may last longer than those 6 h. */
export const STILL_MS = 10 * 60_000
export const RESTART_COOLDOWN_MS = 30 * 60_000
export const RESTART_MAX_IN_WINDOW = 2
/** What a model's failure is called when it may be over in some minutes. Not in it: a quota that is used up, and whatever the same request would run into again. */
export const PASSES: ReadonlySet<string> = new Set(['SERVER', 'TIMEOUT', 'TRANSPORT', 'STREAM_CLOSED', 'EMPTY_RESPONSE', 'RATE_LIMIT', 'PI_AI_ERROR'])

/** `rest`: nothing broke off, its model has nothing to do for it until `next`. `same-error`: its last rounds all ended in the same tool error. `same-mark`: its last rounds kept reporting the same checkpoint. */
export type PickupWhy = 'restart' | 'restart-old' | 'restart-twice' | 'rest' | 'same-error' | 'same-mark'
/** Internal reason a goal rested, used once to tell the model why it rested when the next round starts. */
export type RestCause = 'rest' | 'idle' | 'same-error' | 'same-mark'
/** One-shot notice data remembered when a resting goal wakes up for its next round. */
export interface WokeFromRest { readonly goal: string; readonly minutes: number; readonly cause: RestCause }
/** Whether a goal only rests: it goes on at `next`, or once somebody's words have been dealt with. */
export const rests = (why: PickupWhy | undefined): boolean => why === 'rest' || why === 'same-error' || why === 'same-mark'
export interface Pickup { readonly times: number; readonly at?: number; readonly next?: number; readonly over?: true; readonly why?: PickupWhy }
export interface GoalState { readonly id: string; readonly revision: number; readonly phase: string; readonly activation?: string; readonly roundsStarted?: number; readonly maxGoalRounds?: number }
/** Whether a goal has no round left. The host ends such a one itself after its last round, and refuses to take it up again. */
const usedUp = (goal: GoalState | undefined): boolean => (goal?.roundsStarted ?? 0) >= (goal?.maxGoalRounds ?? Infinity)
export interface GoalPickupRecord { readonly goal: string; readonly at: number; readonly resumes?: readonly number[] }
export interface GoalPickupDeps {
  readonly read: (id: string) => { readonly idle: boolean; readonly goal?: GoalState } | undefined
  readonly resume: (id: string, ref: { readonly id: string; readonly revision: number }) => void
  /** Holds the next round of its goal; the goal itself is as it was. */
  readonly disarm: (id: string) => void
  readonly audit: (row: { readonly action: 'goal-resume'; readonly by: 'a2a-net'; readonly session: string; readonly goal: string; readonly attempt: number; readonly ok: boolean; readonly why?: PickupWhy; readonly error?: string }) => void
  readonly wake?: (id: string) => Promise<string | undefined>
  readonly store?: Pick<Map<string, GoalPickupRecord>, 'get' | 'set' | 'delete' | 'entries'>
  readonly run?: (what: string, work: () => void | Promise<void>) => void
  readonly now?: () => number
}
interface Row { goal?: string; armed?: string; times: number; at?: number; heard?: number; next?: number; over?: true; why?: PickupWhy; cause?: RestCause; restedAt?: number; rest?: number; error?: string; mark?: string; waited?: boolean; acted?: boolean; input?: boolean; timer?: ReturnType<typeof setTimeout> }

export function isOwnerSpoke(source: unknown): boolean {
  if (source === null || typeof source !== 'object') return false
  const s = source as { readonly kind?: unknown; readonly speaker?: { readonly via?: unknown } | null }
  return s.kind === 'user' && !isScheduledPrompt(s) && !s.speaker?.via
}

/** Plugin- and harness-injected prompts, reminders, or context messages that are neither human speech nor inbound mail. */
export const AUTO_INJECTED_SOURCES: ReadonlySet<string> = new Set([
  // dsh-prompt-templates hidden auto-injections (visible ones use `kind: 'user', scheduled: ...`, caught by `isScheduledPrompt`)
  'prompt-template-selfcheck', 'prompt-template-schedule', 'prompt-template-lesson', 'prompt-template-event',
  // deepseek-harness auto-injected context and guard reminders not listed in NEUTRAL_SOURCES
  'agent-instructions', 'tmux-context', 'repeat-tool-reminder', 'tool-goal', 'plan-mode', 'working-directory',
  'hooks-claude-code', 'hooks-codex', 'timeline-priority', 'cordis-host-runner', 'dsh-session-title-llm',
])

/** Whether a `user/message` carries human speech or inbound mail rather than an autonomous goal round, neutral host context, or plugin auto-injection. */
export function isTurnInput(source: unknown): boolean {
  if (source === null || typeof source !== 'object') return false
  if (isScheduledPrompt(source)) return false
  const kind = (source as { readonly kind?: unknown }).kind
  return typeof kind === 'string' && kind !== 'goal' && !NEUTRAL_SOURCES.has(kind) && !AUTO_INJECTED_SOURCES.has(kind)
}

const CHECKPOINT_ANCHOR_RE = /(?:断点|(?<![a-z0-9])checkpoints?(?![a-z0-9]))/gi
const CHECKPOINT_TOKEN_RE = /(?<![a-z0-9])(revision|rev|r)\s*(\d+)(?![a-z0-9])/gi
const CHECKPOINT_WINDOW = 24

/** Extract the last normalized checkpoint token (`r175`, `rev263`, `revision12`) appearing within 24 characters after 「断点」 or `checkpoint`. Compared only in memory; never persisted or logged. */
export function checkpointOf(text: string): string | undefined {
  let found: string | undefined
  CHECKPOINT_ANCHOR_RE.lastIndex = 0
  let anchor: RegExpExecArray | null
  while ((anchor = CHECKPOINT_ANCHOR_RE.exec(text)) !== null) {
    const start = anchor.index + anchor[0].length
    const slice = text.slice(start, start + CHECKPOINT_WINDOW + 24)
    CHECKPOINT_TOKEN_RE.lastIndex = 0
    let tok: RegExpExecArray | null
    while ((tok = CHECKPOINT_TOKEN_RE.exec(slice)) !== null) {
      if (tok.index > CHECKPOINT_WINDOW) break
      found = `${tok[1]!.toLowerCase()}${tok[2]!}`
    }
  }
  return found
}

/** Extract the last checkpoint token from an `assistant/message` content block list (text blocks only). */
export function assistantCheckpoint(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined
  let found: string | undefined
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const b = block as { readonly type?: unknown; readonly text?: unknown }
    if (b.type !== 'text' || typeof b.text !== 'string') continue
    const mark = checkpointOf(b.text)
    if (mark !== undefined) found = mark
  }
  return found
}

/** Extract the last checkpoint token from string values inside tool arguments (e.g. `selfcheck_conclude`). */
export function argsCheckpoint(args: unknown): string | undefined {
  if (typeof args === 'string') return checkpointOf(args)
  if (args === null || typeof args !== 'object') return undefined
  let found: string | undefined
  const stack: unknown[] = [args]
  while (stack.length > 0) {
    const cur = stack.shift()
    if (typeof cur === 'string') {
      const mark = checkpointOf(cur)
      if (mark !== undefined) found = mark
    } else if (Array.isArray(cur)) {
      for (const item of cur) stack.push(item)
    } else if (cur !== null && typeof cur === 'object') {
      for (const val of Object.values(cur)) stack.push(val)
    }
  }
  return found
}

/** Tools that only inspect, read, or record selfcheck/lesson bookkeeping and never count as an action. */
const NON_ACT_TOOLS: ReadonlySet<string> = new Set([
  'lesson_write', 'get_goal', 'skill', 'read', 'grep', 'glob', 'a2a_goal_rest',
  'a2a_whoami', 'a2a_teams', 'a2a_status', 'a2a_tasks', 'a2a_probe', 'a2a_host_quiet', 'a2a_task_read', 'a2a_file_grants',
  'superagent_org_read', 'superagent_rule_templates', 'superagent_net_doctor', 'superagent_read', 'superagent_status', 'a2a_ticket_read',
])

/** Built-in and plugin tools that write state, send messages, or modify tickets/files/rules. */
const ACT_TOOLS: ReadonlySet<string> = new Set([
  'write', 'edit', 'multiedit', 'create_file', 'apply_patch', 'git_commit', 'str_replace_editor', 'present',
  'a2a_exposure', 'a2a_report', 'a2a_route', 'a2a_file_send', 'a2a_file_fetch', 'a2a_file_revoke', 'node_update_self',
  'superagent_blueprint_propose', 'superagent_blueprint_apply', 'superagent_blueprint_withdraw', 'superagent_issue_propose', 'superagent_issue_file',
  'superagent_split', 'superagent_route', 'superagent_reply', 'superagent_note', 'superagent_request', 'superagent_assign',
  'superagent_rules_propose', 'superagent_rules_apply', 'superagent_decision_propose',
  'a2a_ticket_report', 'a2a_ticket_request', 'a2a_ticket_note', 'a2a_ticket_ack', 'a2a_ticket_handback',
  'a2a_member_rules_propose', 'a2a_member_rules_apply', 'a2a_decision_propose', 'a2a_assistant_decision_propose', 'a2a_decision_decide',
  'a2a_card_cast', 'a2a_card_draft', 'a2a_card_queue', 'a2a_tool_request', 'a2a_outbound_request', 'a2a_team_message', 'a2a_user',
])

/** Mutating verbs in MCP and external tool names. */
const ACT_VERB_RE = /(?:^|[_./:-])(create|update|delete|remove|set|send|post|put|submit|approve|upsert|insert|publish|import|cancel|reply)(?:$|[_./:-]|[A-Z])/i

/** Write, commit/push, SQL write, outbound, or HTTP-mutation patterns inside command/code tool arguments. */
const ACT_ARGS_RE = /writeFile|write_file|edit_file|\bgit\s+(?:-[^\n"']*?\s+)?(?:commit|push)\b|upsert|INSERT |UPDATE |CREATE TABLE|a2a_send|a2a_reply|deliverables|\bcurl\b[^\n"']*?(?:-X|--request)\s*(?:\\?['"])?(?:POST|PUT|PATCH|DELETE)\b/

/** Whether one tool invocation writes files, sends messages, or changes external state. */
export function acts(name: string, args?: unknown): boolean {
  if (name === 'a2a') {
    const target = rootTargetOf(args)
    return typeof target === 'object' ? acts(target.legacy, target.params) : false
  }
  if (NON_ACT_TOOLS.has(name) || name.startsWith('selfcheck_')) return false
  if (ACT_TOOLS.has(name) || ACT_VERB_RE.test(name)) return true
  if (args === undefined || args === null) return false
  let text = ''
  if (typeof args === 'string') text = args
  else { try { text = JSON.stringify(args) ?? '' } catch { return true } }
  return ACT_ARGS_RE.test(text)
}

/** What a tool call failed with, only to be compared: a hash of all of it but its numbers, as times and counts are others each time. */
export function toolError({ isError, content }: { readonly isError?: boolean; readonly content: readonly { readonly type: string; readonly text?: string }[] }): string | undefined {
  return isError === true ? createHash('sha256').update(content.map(part => part.text ?? part.type).join('\n').replace(/\d+/g, '#')).digest('base64') : undefined
}

function reasonOf(reason: unknown): { readonly kind?: unknown; readonly by?: unknown } {
  if (reason === null || typeof reason !== 'object') return {}
  const r = reason as { readonly kind?: unknown; readonly reason?: unknown }
  return { kind: r.kind, by: r.reason !== null && typeof r.reason === 'object' ? (r.reason as { readonly kind?: unknown }).kind : undefined }
}

export class GoalPickup {
  private readonly rows = new Map<string, Row>()
  /** The repeated end condition of a session's goal rounds (a tool error hash or `idle`), and how many in a row matched. */
  private readonly same = new Map<string, { readonly goal: string; readonly kind: string; readonly times: number }>()
  /** The repeated checkpoint reported by a session's goal rounds, tracked separately from `same` and kept only in memory. */
  private readonly marks = new Map<string, { readonly goal: string; readonly mark: string; readonly times: number }>()
  /** One-shot wake-up hint waiting for the first resumed goal round after a rest. */
  private readonly woke = new Map<string, WokeFromRest>()
  private closed = false
  private still?: ReturnType<typeof setInterval>
  constructor(private readonly deps: GoalPickupDeps) {}
  private now(): number { return (this.deps.now ?? Date.now)() }
  private persist(id: string, goal: string, at: number, addResume = false): void {
    if (this.deps.store === undefined) return
    const prev = this.deps.store.get(id), kept = prev?.goal === goal ? (prev.resumes ?? []).filter(t => at - t < RESTART_COOLDOWN_MS) : []
    const resumes = addResume ? [...kept, at] : kept
    this.deps.store.set(id, { goal, at, ...(resumes.length > 0 ? { resumes } : {}) })
  }
  private arm(id: string, goal: string): void {
    const prev = this.rows.get(id)
    if (prev !== undefined && (prev.timer !== undefined || prev.over || prev.goal !== goal)) { this.clear(prev); this.rows.delete(id) }
    const row = this.rows.get(id) ?? { times: 0 }
    row.goal = goal; row.armed = goal; this.rows.set(id, row); this.persist(id, goal, this.now())
  }
  boot(): void {
    if (this.closed || this.deps.store === undefined) return
    const now = this.now()
    clearInterval(this.still)
    // What only waits to be taken up again is not going on: of that the time it stopped counts.
    this.still = setInterval(() => {
      for (const id of this.rows.keys()) {
        const g = this.deps.read(id)?.goal
        if (g?.phase === 'active' && g.activation === 'armed' && this.deps.store?.get(id)?.goal === g.id) this.persist(id, g.id, this.now())
      }
    }, STILL_MS)
    this.still.unref?.()
    for (const [id, rec] of [...this.deps.store.entries()]) {
      if (this.rows.has(id)) continue
      const recent = (rec.resumes ?? []).filter(t => now - t < RESTART_COOLDOWN_MS)
      const refuse = now - rec.at > RESTART_MAX_AGE_MS ? { why: 'restart-old' as const, at: rec.at }
        : recent.length >= RESTART_MAX_IN_WINDOW ? { why: 'restart-twice' as const, at: recent.at(-1)! } : undefined
      if (refuse !== undefined) {
        this.deps.store.delete(id); this.rows.set(id, { goal: rec.goal, times: 0, at: refuse.at, over: true, why: refuse.why })
        this.deps.audit({ action: 'goal-resume', by: 'a2a-net', session: id, goal: rec.goal, attempt: 0, ok: false, why: refuse.why })
      } else { const row: Row = { goal: rec.goal, times: 0, why: 'restart' }; this.rows.set(id, row); this.schedule(id, row, 0) }
    }
  }
  began(id: string): void {
    if (this.closed) return
    const g = this.deps.read(id)?.goal
    if (g?.phase === 'active' && g.activation === 'armed') this.arm(id, g.id)
    const row = this.rows.get(id)
    if (row !== undefined) { row.waited = undefined; row.acted = undefined; row.input = undefined; row.error = undefined; row.rest = undefined; row.mark = undefined }
  }
  /** Its model gave a whole answer. */
  answered(id: string): void { const row = this.rows.get(id); if (row !== undefined) row.heard = this.now() }
  /** Record the latest checkpoint mentioned by the model in this round (last one wins). */
  marked(id: string, mark: string | undefined): void { const row = this.rows.get(id); if (row !== undefined && mark !== undefined) row.mark = mark }
  /** What the last tool call of a round came to: which error it failed with (`toolError`), none when it went well. */
  result(id: string, error: string | undefined): void { const row = this.rows.get(id); if (row !== undefined) row.error = error }
  /** This round recorded `selfcheck_conclude({ conclusion: 'waiting' })` without error. */
  waited(id: string): void { const row = this.rows.get(id); if (row !== undefined) row.waited = true }
  /** This round changed workspace files or invoked an acting tool. */
  acted(id: string): void { const row = this.rows.get(id); if (row !== undefined) row.acted = true }
  /** This round received human speech or inbound mail. */
  input(id: string): void { this.marks.delete(id); const row = this.rows.get(id); if (row !== undefined) row.input = true }
  /** Inspect the pending one-shot wake-up hint after a rest, without consuming it. */
  peekWoke(id: string): WokeFromRest | undefined { return this.woke.get(id) }
  /** Consume the one-shot wake-up hint once it has been appended to the resumed goal round. */
  consumeWoke(id: string): void { this.woke.delete(id) }
  /** After a break the owner's own words hold the goal. One that only rests goes on once they are answered. */
  spoke(id: string): void { const row = this.closed ? undefined : this.rows.get(id); if (row !== undefined && row.armed === undefined && !rests(row.why)) this.forget(id, true) }
  /**
   * There is nothing to do for its goal for so long: when this turn is over, the next round waits. In a turn that somebody's words began while it rested, it rests on.
   * @returns false when no further round of a goal would follow anyway.
   */
  rest(id: string, ms: number): boolean {
    const row = this.closed ? undefined : this.rows.get(id)
    if (row === undefined || (row.armed === undefined && !rests(row.why)) || usedUp(this.deps.read(id)?.goal)) return false
    row.rest = ms
    return true
  }
  /** For how long a goal rests after repeated identical tool errors or idle waiting rounds; undefined when not yet due. */
  private stuck(id: string, goal: string, kind: string | undefined): number | undefined {
    const last = this.same.get(id), times = last?.goal === goal && last.kind === kind ? last.times + 1 : 1
    if (kind === undefined) { this.same.delete(id); return undefined }
    this.same.set(id, { goal, kind, times })
    const need = kind === IDLE ? IDLE_WAIT : SAME_ERROR, delays = kind === IDLE ? IDLE_REST : SAME_ERROR_REST
    return times < need ? undefined : delays[Math.min(times - need, delays.length - 1)]
  }
  /** For how long a goal rests after repeated identical checkpoints; a round with no checkpoint neither increments nor clears the streak. */
  private stuckMark(id: string, goal: string, mark: string | undefined, hadInput: boolean): number | undefined {
    if (hadInput) { this.marks.delete(id); return undefined }
    const last = this.marks.get(id)
    if (last !== undefined && last.goal !== goal) this.marks.delete(id)
    if (mark === undefined) return undefined
    const times = last?.goal === goal && last.mark === mark ? last.times + 1 : 1
    this.marks.set(id, { goal, mark, times })
    return times < SAME_MARK ? undefined : SAME_MARK_REST[Math.min(times - SAME_MARK, SAME_MARK_REST.length - 1)]
  }
  changed(id: string): void {
    if (this.closed) return
    const g = this.deps.read(id)?.goal
    if (g === undefined || g.phase !== 'active') this.forget(id, true)
    else if (g.activation === 'armed') this.arm(id, g.id)
  }
  ended(id: string, reason: unknown): void {
    if (this.closed) return
    const { kind, by } = reasonOf(reason)
    if (kind === 'interrupted' || (kind === 'aborted' && (by === 'disposed' || by === 'parent'))) return
    const row = this.rows.get(id)
    if (row === undefined) return
    const { armed, rest, error, mark, waited, acted, input } = row
    row.armed = undefined; row.rest = undefined; row.error = undefined; row.mark = undefined; row.waited = undefined; row.acted = undefined; row.input = undefined
    if (armed !== undefined) {
      if (kind === 'completed') {
        this.woke.delete(id)
        const repeat = error ?? (rest === undefined && waited === true && acted !== true && input !== true ? IDLE : undefined)
        const stuck = this.stuck(id, armed, repeat)
        const markHold = this.stuckMark(id, armed, mark, input === true)
        const held = rest ?? stuck ?? markHold
        if (held === undefined || usedUp(this.deps.read(id)?.goal)) { this.drop(id); return }
        // The host begins the next round as soon as the session is idle: held here, before it is.
        this.deps.disarm(id)
        const why: PickupWhy = rest !== undefined ? 'rest' : stuck !== undefined ? (repeat === IDLE ? 'rest' : 'same-error') : 'same-mark'
        const cause: RestCause = rest !== undefined ? 'rest' : stuck !== undefined ? (repeat === IDLE ? 'idle' : 'same-error') : 'same-mark'
        const now = this.now()
        row.why = why; row.cause = cause; row.at = now; row.restedAt = now; row.times = 0
        this.schedule(id, row, held, false)
        return
      }
      const code = kind === 'error' ? brokeOff(reason) : undefined
      if (code === undefined || !PASSES.has(code)) { this.forget(id, true); return }
      const g = this.deps.read(id)?.goal
      if (g !== undefined && (g.id !== armed || g.phase !== 'active' || usedUp(g))) { this.forget(id, true); return }
      delete row.why; delete row.cause; delete row.restedAt
      // It still answered so long after it was taken up: that failure was over, and this is another one.
      if (row.at !== undefined && (row.heard ?? 0) - row.at >= AFTER[0]!) { row.times = 0; delete row.at }
      this.nextOrOver(id, row)
    } else if (row.timer !== undefined || row.over) {
      if (kind === 'completed') {
        // Waking early on speech or mail clears the idle waiting and checkpoint streaks so they restart fresh; error streaks stay.
        if (this.same.get(id)?.kind === IDLE) this.same.delete(id)
        if (input === true) this.marks.delete(id)
        row.times = 0; delete row.over
        if (rest !== undefined) { row.why = 'rest'; row.cause = 'rest'; row.restedAt = this.now() }
        this.schedule(id, row, rest ?? AFTER_TURN_MS, false)
      }
      else if (kind === 'aborted') this.forget(id, true)
    }
  }
  told(id: string): Pickup | undefined {
    const row = this.rows.get(id), live = row === undefined ? undefined : this.deps.read(id)
    if (row === undefined || (row.times === 0 && row.next === undefined && !row.over)) return undefined
    if (live !== undefined && (live.goal === undefined || live.goal.id !== row.goal || live.goal.phase !== 'active')) return undefined
    return { times: row.times, ...(row.at !== undefined ? { at: row.at } : {}), ...(row.next !== undefined ? { next: row.next } : {}), ...(row.over ? { over: true } : {}), ...(row.why !== undefined ? { why: row.why } : {}) }
  }
  forget(id: string, dropStore = false): void { this.drop(id); this.same.delete(id); this.marks.delete(id); this.woke.delete(id); if (dropStore) this.deps.store?.delete(id) }
  end(): void { this.closed = true; clearInterval(this.still); for (const row of this.rows.values()) this.clear(row); this.rows.clear(); this.same.clear(); this.marks.clear(); this.woke.clear() }
  private drop(id: string): void { const row = this.rows.get(id); if (row !== undefined) { this.clear(row); this.rows.delete(id) } }
  private clear(row: Row): void { if (row.timer !== undefined) clearTimeout(row.timer); row.timer = undefined; row.next = undefined }
  private nextOrOver(id: string, row: Row): void { if (row.times >= AFTER.length) { this.clear(row); row.over = true } else this.schedule(id, row, AFTER[row.times]!) }
  private schedule(id: string, row: Row, delayMs: number, stagger = true): void {
    this.clear(row)
    const now = this.now()
    let at = now + delayMs
    if (stagger) {
      const taken = [...this.rows].flatMap(([other, r]) => other !== id && r.next !== undefined ? [r.next] : []).sort((a, b) => a - b)
      for (const when of taken) if (Math.abs(at - when) < APART_MS) at = Math.max(at, when + APART_MS)
    }
    row.next = at
    row.timer = setTimeout(() => { (this.deps.run ?? ((_, work) => { void work() }))('a2a: goal pickup', () => this.fire(id, row)) }, Math.max(0, at - now))
    row.timer.unref?.()
  }
  private async fire(id: string, row: Row): Promise<void> {
    if (this.closed || this.rows.get(id) !== row) return
    row.timer = undefined; row.next = undefined
    let live = this.deps.read(id)
    if (live === undefined && this.deps.wake !== undefined) {
      const fail = await this.deps.wake(id)
      if (this.closed || this.rows.get(id) !== row) return
      if (fail !== undefined) { row.at = this.now(); this.deps.audit({ action: 'goal-resume', by: 'a2a-net', session: id, goal: row.goal!, attempt: ++row.times, ok: false, why: row.why, error: fail }); this.nextOrOver(id, row); return }
      live = this.deps.read(id)
    }
    const g = live?.goal
    if (g === undefined || g.id !== row.goal || g.phase !== 'active' || g.activation === 'armed' || usedUp(g)) { this.forget(id, g?.activation !== 'armed'); return }
    if (!live!.idle) { this.schedule(id, row, BUSY_MS, false); return }
    const attempt = ++row.times, why = row.why, cause = row.cause, restedAt = row.restedAt
    const now = this.now()
    row.at = now
    const wokeRest: WokeFromRest | undefined = rests(why)
      ? { goal: g.id, minutes: Math.max(1, Math.round((now - (restedAt ?? now)) / 60_000)), cause: cause ?? (why === 'same-error' ? 'same-error' : why === 'same-mark' ? 'same-mark' : 'rest') }
      : undefined
    if (wokeRest !== undefined) this.woke.set(id, wokeRest)
    try {
      this.deps.resume(id, { id: g.id, revision: g.revision })
      if (why === 'restart' && this.deps.store?.get(id)?.goal === g.id) this.persist(id, g.id, now, true)
      // It rested, it did not fail: there is nothing to count, and nothing to tell of any more.
      if (rests(why)) { row.times = 0; delete row.at; delete row.why; delete row.cause; delete row.restedAt }
      this.deps.audit({ action: 'goal-resume', by: 'a2a-net', session: id, goal: g.id, attempt, ok: true, ...(why !== undefined ? { why } : {}) })
    } catch (error) {
      if (wokeRest !== undefined) this.woke.delete(id)
      this.deps.audit({ action: 'goal-resume', by: 'a2a-net', session: id, goal: g.id, attempt, ok: false, ...(why !== undefined ? { why } : {}), error: error instanceof Error ? error.message : String(error) })
      row.over = true
    }
  }
}
