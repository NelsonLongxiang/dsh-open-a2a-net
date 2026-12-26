/** Pick up a session's active goal after a transient model error or host restart disarms it. */
import { isScheduledPrompt } from './node-self.ts'
import { brokeOff } from './session-events-page.ts'

/** Minutes from one break to the next try (~7 h total, enough to ride out an overnight outage). */
export const AFTER = [2, 5, 15, 30, 60, 60, 60, 60, 60, 60].map(minutes => minutes * 60_000)
/** Two sessions of one host are not taken up at the same moment: the line has only just come back. */
export const APART_MS = 30_000
/** Re-check delay when the session is busy at pickup time; does not count as an attempt. */
export const BUSY_MS = 60_000
/** Short pause before picking up after an unrelated turn finishes cleanly. */
export const AFTER_TURN_MS = 1_000
/** Restart limits: skip goals older than 6 h, and stop on the 3rd restart within 30 min. */
export const RESTART_MAX_AGE_MS = 6 * 3_600_000
export const RESTART_COOLDOWN_MS = 30 * 60_000
export const RESTART_MAX_IN_WINDOW = 2
/** What a model's failure is called when it may be over in some minutes. Not in it: a quota that is used up, and whatever the same request would run into again. */
export const PASSES: ReadonlySet<string> = new Set(['SERVER', 'TIMEOUT', 'TRANSPORT', 'STREAM_CLOSED', 'EMPTY_RESPONSE', 'RATE_LIMIT', 'PI_AI_ERROR'])

export type PickupWhy = 'restart' | 'restart-old' | 'restart-twice'
export interface Pickup { readonly times: number; readonly at?: number; readonly next?: number; readonly over?: true; readonly why?: PickupWhy }
export interface GoalState { readonly id: string; readonly revision: number; readonly phase: string; readonly activation?: string }
export interface GoalPickupRecord { readonly goal: string; readonly at: number; readonly resumes?: readonly number[] }
export interface GoalPickupDeps {
  readonly read: (id: string) => { readonly idle: boolean; readonly goal?: GoalState } | undefined
  readonly resume: (id: string, ref: { readonly id: string; readonly revision: number }) => void
  readonly audit: (row: { readonly action: 'goal-resume'; readonly by: 'a2a-net'; readonly session: string; readonly goal: string; readonly attempt: number; readonly ok: boolean; readonly why?: PickupWhy; readonly error?: string }) => void
  readonly wake?: (id: string) => Promise<string | undefined>
  readonly store?: Pick<Map<string, GoalPickupRecord>, 'get' | 'set' | 'delete' | 'entries'>
  readonly run?: (what: string, work: () => void | Promise<void>) => void
  readonly now?: () => number
}
interface Row { goal?: string; armed?: string; times: number; at?: number; next?: number; over?: true; why?: PickupWhy; timer?: ReturnType<typeof setTimeout> }

export function isOwnerSpoke(source: unknown): boolean {
  if (source === null || typeof source !== 'object') return false
  const s = source as { readonly kind?: unknown; readonly speaker?: { readonly via?: unknown } | null }
  return s.kind === 'user' && !isScheduledPrompt(s) && !s.speaker?.via
}

function reasonOf(reason: unknown): { readonly kind?: unknown; readonly by?: unknown } {
  if (reason === null || typeof reason !== 'object') return {}
  const r = reason as { readonly kind?: unknown; readonly reason?: unknown }
  return { kind: r.kind, by: r.reason !== null && typeof r.reason === 'object' ? (r.reason as { readonly kind?: unknown }).kind : undefined }
}

export class GoalPickup {
  private readonly rows = new Map<string, Row>()
  private closed = false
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
  began(id: string): void { if (!this.closed) { const g = this.deps.read(id)?.goal; if (g?.phase === 'active' && g.activation === 'armed') this.arm(id, g.id) } }
  spoke(id: string): void { const row = this.closed ? undefined : this.rows.get(id); if (row !== undefined && row.armed === undefined) this.forget(id, true) }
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
    const armed = row.armed; row.armed = undefined
    if (armed !== undefined) {
      if (kind === 'completed') { this.forget(id); return }
      const code = kind === 'error' ? brokeOff(reason) : undefined
      if (code === undefined || !PASSES.has(code)) { this.forget(id, true); return }
      const g = this.deps.read(id)?.goal
      if (g !== undefined && (g.id !== armed || g.phase !== 'active')) { this.forget(id, true); return }
      delete row.why
      this.nextOrOver(id, row)
    } else if (row.timer !== undefined || row.over) {
      if (kind === 'completed') { row.times = 0; delete row.over; this.schedule(id, row, AFTER_TURN_MS, false) }
      else if (kind === 'aborted') this.forget(id, true)
    }
  }
  told(id: string): Pickup | undefined {
    const row = this.rows.get(id), live = row === undefined ? undefined : this.deps.read(id)
    if (row === undefined || (row.times === 0 && row.next === undefined && !row.over)) return undefined
    if (live !== undefined && (live.goal === undefined || live.goal.id !== row.goal || live.goal.phase !== 'active')) return undefined
    return { times: row.times, ...(row.at !== undefined ? { at: row.at } : {}), ...(row.next !== undefined ? { next: row.next } : {}), ...(row.over ? { over: true } : {}), ...(row.why !== undefined ? { why: row.why } : {}) }
  }
  forget(id: string, dropStore = false): void { const row = this.rows.get(id); if (row !== undefined) { this.clear(row); this.rows.delete(id) } if (dropStore) this.deps.store?.delete(id) }
  end(): void { this.closed = true; for (const row of this.rows.values()) this.clear(row); this.rows.clear() }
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
    if (g === undefined || g.id !== row.goal || g.phase !== 'active' || g.activation === 'armed') { this.forget(id, g?.activation !== 'armed'); return }
    if (!live!.idle) { this.schedule(id, row, BUSY_MS, false); return }
    const attempt = ++row.times, why = row.why
    row.at = this.now()
    try {
      this.deps.resume(id, { id: g.id, revision: g.revision })
      if (why === 'restart' && this.deps.store?.get(id)?.goal === g.id) this.persist(id, g.id, row.at, true)
      this.deps.audit({ action: 'goal-resume', by: 'a2a-net', session: id, goal: g.id, attempt, ok: true, ...(why !== undefined ? { why } : {}) })
    } catch (error) {
      this.deps.audit({ action: 'goal-resume', by: 'a2a-net', session: id, goal: g.id, attempt, ok: false, ...(why !== undefined ? { why } : {}), error: error instanceof Error ? error.message : String(error) })
      row.over = true
    }
  }
}
