/**
 * docs/design/superagent-split.md: which tickets are split parents, their children, and the parents being split right now
 * (by the request they come from, before the engine names the ticket). Persisted beside the executor's state.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'

export interface SplitRecord { readonly children: readonly string[]; readonly asked: string; readonly at: string; failed?: true }

interface SplitCleanup { parent: string; children: string[]; triggers: string[]; error: string; released?: true }

export class SplitBook {
  private parents: Record<string, SplitRecord>
  private cleanups: Record<string, SplitCleanup> = {}
  private childOf = new Map<string, string>()
  /** Requests being split right now: their ticket must not launch on a member. */
  private readonly splitting = new Set<string>()

  constructor(private readonly path: string) {
    this.parents = {}
    try {
      if (existsSync(path)) {
        const raw = JSON.parse(readFileSync(path, 'utf8')) as { parents?: Record<string, SplitRecord>; cleanups?: Record<string, SplitCleanup> }
        this.parents = raw.parents ?? {}
        this.cleanups = raw.cleanups ?? {}
      }
    } catch { this.parents = {} }
    this.index()
  }

  private index(): void {
    this.childOf = new Map()
    for (const [parent, record] of Object.entries(this.parents)) for (const child of record.children) this.childOf.set(child, parent)
    for (const record of Object.values(this.cleanups)) for (const child of record.children) this.childOf.set(child, record.parent)
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true })
    const temporary = `${this.path}.tmp-${randomUUID()}`
    try { writeFileSync(temporary, JSON.stringify({ parents: this.parents, cleanups: this.cleanups }), { mode: 0o600, flag: 'wx' }); renameSync(temporary, this.path) } finally { rmSync(temporary, { force: true }) }
  }

  beginFor(triggerId: string): void { this.splitting.add(triggerId) }
  endFor(triggerId: string): void { this.splitting.delete(triggerId) }
  isSplitting(triggerId: string): boolean { return this.splitting.has(triggerId) }

  record(parent: string, children: readonly string[], asked: string, at: string): void {
    this.parents[parent] = { children: [...children], asked, at }
    this.index()
    this.save()
  }
  markFailed(parent: string): void {
    const record = this.parents[parent]
    if (record === undefined || record.failed) return
    this.parents[parent] = { ...record, failed: true }
    this.save()
  }

  /** Failed attempts retain a journal, separate from successful splits; they never settle a parent as a partial result. */
  cleanupFor(triggerId: string): Readonly<SplitCleanup> | undefined { return this.cleanups[triggerId] }
  cleanup(parent: string, triggerId: string, children: readonly string[], triggers: readonly string[], error: string): void {
    this.cleanups[triggerId] = { parent, children: [...children], triggers: [...triggers], error }
    this.index()
    this.save()
  }
  cleanupReleased(triggerId: string): void {
    const entry = this.cleanups[triggerId]
    if (entry === undefined) throw Error('unknown split cleanup')
    this.cleanups[triggerId] = { ...entry, released: true }
    try { this.save() } catch (error) { this.cleanups[triggerId] = entry; throw error }
  }
  cleanupHeld(ticketId: string, triggerId: string): boolean {
    return Object.values(this.cleanups).some(row => !row.released &&
      (row.parent === ticketId || row.children.includes(ticketId) || row.triggers.includes(triggerId)))
  }
  cleanupTrigger(triggerId: string): boolean { return Object.values(this.cleanups).some(row => row.triggers.includes(triggerId)) }

  isParent(ticketId: string): boolean { return this.parents[ticketId] !== undefined }
  parentOf(ticketId: string): string | undefined { return this.childOf.get(ticketId) }
  children(parent: string): readonly string[] { return this.parents[parent]?.children ?? [] }
  failed(parent: string): boolean { return this.parents[parent]?.failed === true }
  parentIds(): string[] { return Object.keys(this.parents) }
  /**
   * #1505: the tickets this book still needs from the team state, so retention keeps them whatever their age: the parts of
   * a split whose parent is still there (`kept`: the parent settles from them, and what is sent and integrated for it after
   * it ends reads them), and the parts of a cleanup not released yet, while its parent is still there too (a repeat of the
   * split call stops and checks each one, #1008). They go with the parent: a part can name the request (it copies the request's
   * channel, and a workbench request's channel carries the request's own id), so holding the parts for the request would hold
   * both for good. A repeat after they left settles the
   * cleanup all the same (`abandonParts`, #1510), and one nothing reaches any more is settled by the host ({@link unreachable}).
   */
  needed(kept: (ticketId: string) => boolean): Set<string> {
    const out = new Set<string>()
    for (const [parent, record] of Object.entries(this.parents)) if (kept(parent)) for (const child of record.children) out.add(child)
    for (const entry of Object.values(this.cleanups)) if (entry.released !== true && kept(entry.parent)) for (const id of entry.children) out.add(id)
    return out
  }

  /**
   * #1510: the cleanups not released yet that nothing reaches any more: their parent, their parts and their request have all
   * left the live store, so no repeat of the split call finds them (it needs the request). The host ignores their part
   * requests still waiting and releases them; the prune that follows takes them.
   */
  unreachable(keepTicketIds: ReadonlySet<string>, liveTrigger: (triggerId: string) => boolean): Array<readonly [string, Readonly<SplitCleanup>]> {
    return Object.entries(this.cleanups).filter(([triggerId, entry]) => entry.released !== true && !liveTrigger(triggerId) &&
      !keepTicketIds.has(entry.parent) && !entry.children.some(child => keepTicketIds.has(child)))
  }

  /**
   * Review of #1539 (S1): the cleanups already released. A host before #1526 could queue one of their part requests again
   * (a person re-evaluated it, or the owner took its `sender` card); the host decides such a request again on each pass.
   */
  released(): Array<readonly [string, Readonly<SplitCleanup>]> {
    return Object.entries(this.cleanups).filter(([, entry]) => entry.released === true)
  }

  /** #990 P4: diagnostic sizes of in-memory split journal structures. */
  sizes(): { readonly parents: number; readonly cleanups: number; readonly childOf: number } {
    return {
      parents: Object.keys(this.parents).length,
      cleanups: Object.keys(this.cleanups).length,
      childOf: this.childOf.size,
    }
  }

  /**
   * #990 P4: prune split records whose parent and children have all left the live store
   * (e.g. archived by state retention), and prune released cleanup journals whose parent and
   * children are likewise gone, and whose trigger is too: a released journal is what answers a
   * repeat of its split call (#1008). Fail-closed: unreleased cleanups and any split with at least
   * one live ticket are never dropped (the host first releases a cleanup nothing reaches, #1510), nor is
   * a released journal one of whose part requests still waits (review of #1539, S1). `waiting` says
   * which do; it has no default, so each caller states it (review of #1547, N2).
   */
  prune(keepTicketIds: ReadonlySet<string>, liveTrigger: (triggerId: string) => boolean, waiting: (triggerId: string) => boolean): { readonly parentsRemoved: number; readonly cleanupsRemoved: number } {
    let parentsRemoved = 0
    let cleanupsRemoved = 0
    for (const [parent, record] of Object.entries(this.parents)) {
      if (keepTicketIds.has(parent) || record.children.some(child => keepTicketIds.has(child))) continue
      delete this.parents[parent]
      parentsRemoved += 1
    }
    for (const [triggerId, entry] of Object.entries(this.cleanups)) {
      // Review of #1539 (S1): a part request that still waits keeps its journal, which keeps its Eval from the router until a
      // pass decides it.
      if (!entry.released || liveTrigger(triggerId) || entry.triggers.some(waiting)) continue
      if (keepTicketIds.has(entry.parent) || entry.children.some(child => keepTicketIds.has(child))) continue
      delete this.cleanups[triggerId]
      cleanupsRemoved += 1
    }
    if (parentsRemoved > 0 || cleanupsRemoved > 0) {
      this.index()
      this.save()
    }
    return { parentsRemoved, cleanupsRemoved }
  }
}
