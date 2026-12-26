/** Pick up a session's active goal after a transient model error disarmed it. */
import { brokeOff } from './session-events-page.ts'
import type { IndexedEvents } from './session-events.ts'

/** Minutes from one break to the next try. */
export const AFTER = [2, 5, 15].map(minutes => minutes * 60_000)
/** Two sessions of one host are not taken up at the same moment: the line has only just come back. */
export const APART_MS = 30_000
/** What a model's failure is called when it may be over in some minutes. Not in it: a quota that is used up, and whatever the same request would run into again. */
export const PASSES: ReadonlySet<string> = new Set(['SERVER', 'TIMEOUT', 'TRANSPORT', 'STREAM_CLOSED', 'EMPTY_RESPONSE', 'RATE_LIMIT', 'PI_AI_ERROR'])

export interface Pickup { readonly times: number; readonly at?: number; readonly next?: number; readonly over?: true }
export interface GoalState { readonly id: string; readonly revision: number; readonly phase: string; readonly activation?: string }
export interface GoalPickupDeps {
  readonly read: (id: string) => { readonly idle: boolean; readonly goal?: GoalState; readonly events?: IndexedEvents<{ readonly type?: string; readonly seq?: number }> } | undefined
  readonly resume: (id: string, ref: { readonly id: string; readonly revision: number }) => void
  readonly audit: (row: { readonly action: 'goal-resume'; readonly by: 'a2a-net'; readonly session: string; readonly goal: string; readonly attempt: number; readonly ok: boolean; readonly error?: string }) => void
  readonly run?: (what: string, work: () => void) => void
  readonly now?: () => number
}
interface Row { goal?: string; armed?: string; rev?: number; seq?: number; times: number; at?: number; next?: number; over?: true; timer?: ReturnType<typeof setTimeout> }

function stillAt(events: IndexedEvents<{ readonly type?: string; readonly seq?: number }> | undefined, seq: number): boolean {
  for (let i = (events?.length ?? 0) - 1; i >= 0; i--) {
    const e = events!.at(i)
    if (e?.type === 'user/message' || e?.type === 'turn/start') return false
    if (e?.type === 'turn/end') return e.seq === seq
  }
  return false
}

export class GoalPickup {
  private readonly rows = new Map<string, Row>()
  private closed = false
  constructor(private readonly deps: GoalPickupDeps) {}
  began(id: string): void {
    if (this.closed) return
    const g = this.deps.read(id)?.goal, armed = g?.phase === 'active' && g.activation === 'armed' ? g.id : undefined, prev = this.rows.get(id)
    if (prev !== undefined && (prev.timer !== undefined || prev.over || prev.goal !== armed)) this.forget(id)
    if (armed === undefined) return
    const row = this.rows.get(id) ?? { times: 0 }
    row.goal = armed; row.armed = armed; this.rows.set(id, row)
  }
  ended(id: string, seq: number, reason: unknown): void {
    if (this.closed) return
    const row = this.rows.get(id), armed = row?.armed
    if (row !== undefined) row.armed = undefined
    const kind = reason !== null && typeof reason === 'object' ? (reason as { readonly kind?: unknown }).kind : undefined
    const code = kind === 'error' ? brokeOff(reason) : undefined
    if (armed === undefined || code === undefined || !PASSES.has(code)) { this.forget(id); return }
    // Whether it is still the same goal, and still to be taken up, is looked at when it is told of and right before each try.
    row!.rev = this.deps.read(id)?.goal?.revision; row!.seq = seq
    if (row!.times >= AFTER.length) { this.clear(row!); row!.over = true; return }
    this.schedule(id, row!)
  }
  told(id: string): Pickup | undefined {
    const row = this.rows.get(id)
    if (row === undefined || (row.times === 0 && row.next === undefined && !row.over)) return undefined
    const g = this.deps.read(id)?.goal
    if (g === undefined || g.id !== row.goal || g.phase !== 'active' || ((row.next !== undefined || row.over) && g.revision !== row.rev)) return undefined
    return { times: row.times, ...(row.at !== undefined ? { at: row.at } : {}), ...(row.next !== undefined ? { next: row.next } : {}), ...(row.over ? { over: true } : {}) }
  }
  forget(id: string): void { const row = this.rows.get(id); if (row !== undefined) { this.clear(row); this.rows.delete(id) } }
  end(): void { this.closed = true; for (const row of this.rows.values()) this.clear(row); this.rows.clear() }
  private clear(row: Row): void { if (row.timer !== undefined) clearTimeout(row.timer); row.timer = undefined; row.next = undefined }
  private schedule(id: string, row: Row): void {
    this.clear(row)
    const now = (this.deps.now ?? Date.now)(), taken = [...this.rows].flatMap(([other, r]) => other !== id && r.next !== undefined ? [r.next] : []).sort((a, b) => a - b)
    let at = now + AFTER[row.times]!
    for (const when of taken) if (Math.abs(at - when) < APART_MS) at = Math.max(at, when + APART_MS)
    row.next = at
    row.timer = setTimeout(() => { (this.deps.run ?? ((_, work) => { work() }))('a2a: goal pickup', () => { this.fire(id, row) }) }, Math.max(0, at - now))
    row.timer.unref?.()
  }
  private fire(id: string, row: Row): void {
    if (this.closed || this.rows.get(id) !== row) return
    row.timer = undefined; row.next = undefined
    const live = this.deps.read(id), g = live?.goal
    if (!live?.idle || g === undefined || g.id !== row.goal || g.phase !== 'active' || g.activation !== 'disarmed' || g.revision !== row.rev || !stillAt(live.events, row.seq!)) { this.forget(id); return }
    const attempt = ++row.times; row.at = (this.deps.now ?? Date.now)()
    try {
      this.deps.resume(id, { id: g.id, revision: g.revision })
      this.deps.audit({ action: 'goal-resume', by: 'a2a-net', session: id, goal: g.id, attempt, ok: true })
    } catch (error) {
      this.deps.audit({ action: 'goal-resume', by: 'a2a-net', session: id, goal: g.id, attempt, ok: false, error: error instanceof Error ? error.message : String(error) })
      if (row.times >= AFTER.length) row.over = true; else this.schedule(id, row)
    }
  }
}
