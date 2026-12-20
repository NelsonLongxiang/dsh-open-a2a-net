/**
 * superagent design v4, PR-B: durable Repositories for the vendored engine.
 *
 * The engine's Repositories port, with the semantics of upstream's MemoryRepositories (cloned rows, snapshot rollback,
 * tickets newest first) and one JSON document on disk, written atomically after every outermost unit of work. The
 * Outbox's queued messages live in the same document, so a decision and the reply it queued commit together.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/store
 */
import { existsSync, lstatSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import type { ReplyRetry } from './reply-backoff.ts'
import { callerNames, StoreMeter } from './store-meter.ts'
import { streamParseStoreFile } from './store-stream.ts'
import { dirname } from 'node:path'
import { latestAssignment, type Decision, type OutboundMessage, type ReplyStatus, type Repositories, type Thread, type Ticket, type Trigger, type TriggerDisposition } from '../upstream/dsh-superagent/src/core/index.ts'

/** One queued Channel message and what became of it. */
export interface StoredMessage { readonly message: OutboundMessage; status: ReplyStatus; readonly queuedAt: string; sentAt?: string; droppedAt?: string; reason?: string; retry?: ReplyRetry }

/** The on-disk document. Arrays keep insertion order (tickets are listed newest first by reversing it). */
interface Snapshot {
  readonly v: 1
  readonly triggers: Trigger[]
  readonly dispositions: [string, TriggerDisposition][]
  readonly threads: Thread[]
  readonly tickets: Ticket[]
  readonly decisions: Decision[]
  readonly outbox: StoredMessage[]
}

export class JsonRepositories implements Repositories {
  /** #1164: counts and timings of this store's clones, saves and writes; nothing here decides anything from them. */
  readonly meter = new StoreMeter()
  private readonly clone = <T>(value: T): T => this.meter.clone(value)
  /** Bit `i`: the unit of work under way changed map `i`. */
  private dirty = 0
  private triggerRows = new Map<string, Trigger>()
  private dispositionRows = new Map<string, TriggerDisposition>()
  private threadRows = new Map<string, Thread>()
  /** #1270: ticket ids left out of Thread reads for the length of one intake; saves keep their subscriptions. */
  private hidden: ReadonlySet<string> | undefined
  private ticketRows = new Map<string, Ticket>()
  private decisionRows = new Map<string, Decision>()
  private outboxRows = new Map<string, StoredMessage>()
  private depth = 0
  private mutations = 0
  private readonly rollbackStack: Array<Map<number, Map<string, unknown>>> = []
  /** Why the file could not be loaded; the store then refuses every write rather than overwrite what it could not read. */
  readonly loadError: string | undefined

  /** @param path - the JSON document; '' keeps the store in memory (tests). */
  constructor(private readonly path: string) {
    this.loadError = this.load()
  }

  /** Measure the committed history file using metadata only. Missing files have no persisted bytes. */
  historyFileBytes(): number {
    if (this.path === '') return 0
    const stat = lstatSync(this.path, { throwIfNoEntry: false })
    if (stat === undefined) return 0
    if (!stat.isFile()) throw new Error('team history path is not a regular file')
    return stat.size
  }

  private maps(): Map<string, unknown>[] {
    return [this.triggerRows, this.dispositionRows, this.threadRows, this.ticketRows, this.decisionRows, this.outboxRows]
  }

  private load(): string | undefined {
    if (this.path === '' || !existsSync(this.path)) return undefined
    try {
      streamParseStoreFile(this.path, {
        onSection: section => {
          switch (section) {
            case 'triggers': this.triggerRows.clear(); break
            case 'dispositions': this.dispositionRows.clear(); break
            case 'threads': this.threadRows.clear(); break
            case 'tickets': this.ticketRows.clear(); break
            case 'decisions': this.decisionRows.clear(); break
            case 'outbox': this.outboxRows.clear(); break
          }
        },
        onElement: (section, value) => {
          switch (section) {
            case 'triggers': { const row = value as Trigger; this.triggerRows.set(row.id, row); break }
            case 'dispositions': { const [id, row] = value as [string, TriggerDisposition]; this.dispositionRows.set(id, row); break }
            case 'threads': { const row = value as Thread; this.threadRows.set(row.key, row); break }
            case 'tickets': { const row = value as Ticket; this.ticketRows.set(row.id, row); break }
            case 'decisions': { const row = value as Decision; this.decisionRows.set(row.id, row); break }
            case 'outbox': { const row = value as StoredMessage; this.outboxRows.set(row.message.id, row); break }
          }
        },
      })
      return undefined
    } catch (error) {
      for (const map of this.maps()) map.clear()
      return `superagent store unreadable (${String(error)}); refusing writes until it is repaired`
    }
  }

  private persist(source: () => string): void {
    if (this.path === '') return
    const startedAt = this.meter.now()
    const doc: Snapshot = {
      v: 1,
      triggers: [...this.triggerRows.values()],
      dispositions: [...this.dispositionRows.entries()],
      threads: [...this.threadRows.values()],
      tickets: [...this.ticketRows.values()],
      decisions: [...this.decisionRows.values()],
      outbox: [...this.outboxRows.values()],
    }
    mkdirSync(dirname(this.path), { recursive: true })
    const temporary = `${this.path}.tmp-${randomUUID()}`
    let serializedAt = startedAt
    try {
      const text = JSON.stringify(doc)
      serializedAt = this.meter.now()
      writeFileSync(temporary, text, { mode: 0o600, flag: 'wx', flush: true })
      renameSync(temporary, this.path)
    } catch (error) {
      this.meter.writeFailed()
      try { rmSync(temporary, { force: true }) } catch { /* Keep the original failure. */ }
      throw error
    }
    const writtenAt = this.meter.now()
    // The document is on disk: a meter fault must not undo the unit of work that wrote it.
    try {
      this.meter.wrote(source(), this.dirty, { serializeMs: serializedAt - startedAt, writeMs: writtenAt - serializedAt,
        bytes: statSync(this.path, { throwIfNoEntry: false })?.size ?? 0 })
    } catch { /* Not counted. */ }
  }

  private markMutated(mapIndex: number): void {
    const maps = this.maps()
    for (const frame of this.rollbackStack) {
      if (!frame.has(mapIndex)) frame.set(mapIndex, new Map(maps[mapIndex]!))
    }
    this.mutations += 1
    this.dirty |= 1 << mapIndex
  }

  /** One row saved: marked, cloned and compared with what was stored (#1164: the count only; it is stored either way). */
  private put<T>(mapIndex: number, map: Map<string, T>, key: string, value: T): void {
    // A bare save persists on its own (below), so it must refuse first exactly like atomic() does:
    // with loadError set the maps are empty, and persisting them would overwrite the damaged file (#1191 review).
    if (this.loadError !== undefined) throw Error(this.loadError)
    this.markMutated(mapIndex)
    const next = this.clone(value)
    this.meter.saved(mapIndex, map.get(key), next)
    map.set(key, next)
    // #1169 follow-up (defect 2): before #1164 a bare save was persisted because atomic()
    // persisted unconditionally; #1164 made persist conditional on mutated state, so a save
    // outside any atomic() never reached disk (outbox.send/withdraw at index.ts:380-394 are
    // exactly that). A bare save commits on its own — same as the pre-#1164 fallback.
    if (this.depth === 0) this.persist(() => callerNames(this.atomic))
  }

  /** A unit of work: rolled back in memory when it throws, written to disk once the outermost one succeeds and mutated state (#1164). */
  atomic<T>(work: () => T): T {
    if (this.loadError !== undefined) throw Error(this.loadError)
    const frame = new Map<number, Map<string, unknown>>()
    this.rollbackStack.push(frame)
    const beforeMutations = this.mutations
    if (this.depth === 0) this.dirty = 0
    const beforeDirty = this.dirty
    this.depth++
    try {
      const out = work()
      if (this.depth === 1 && this.mutations !== beforeMutations) this.persist(() => callerNames(this.atomic))
      return out
    } catch (error) {
      const maps = this.maps()
      for (const [index, saved] of frame) {
        const map = maps[index]!
        map.clear()
        for (const [id, value] of saved) map.set(id, value)
      }
      this.mutations = beforeMutations
      this.dirty = beforeDirty
      throw error
    } finally {
      this.rollbackStack.pop()
      this.depth--
    }
  }

  readonly triggers = {
    get: (id: string): Trigger | undefined => this.clone(this.triggerRows.get(id)),
    save: (trigger: Trigger): void => { this.put(0, this.triggerRows, trigger.id, trigger) },
    disposition: (id: string): TriggerDisposition | undefined => this.clone(this.dispositionRows.get(id)),
    saveDisposition: (id: string, value: TriggerDisposition): void => { this.put(1, this.dispositionRows, id, value) },
    /** Zero-clone A2A non-human task id lookup for hot receipt passes (#990). */
    a2aTaskOf: (id: string): string | undefined => {
      const trigger = this.triggerRows.get(id)
      return trigger?.source === 'a2a' && trigger.human !== true ? trigger.channel?.address.task : undefined
    },
    /** Zero-clone trigger source lookup for hot receipt passes (#1164). */
    sourceOf: (id: string): string | undefined => this.triggerRows.get(id)?.source,
    /** Zero-clone trigger timestamp lookup for hot receipt horizon checks (#990). */
    atOf: (id: string): string | undefined => this.triggerRows.get(id)?.at,
    /** Zero-clone lookup for hot receipt passes: whether a trigger is a split's part request, the host's copy of a request (#1515). */
    isSplitPart: (id: string): boolean => this.triggerRows.get(id)?.meta?.splitOf !== undefined,
  }
  /** #1270: run `work` with these tickets absent from every Thread it reads; what they subscribe to is unchanged. */
  withoutSubscribers<T>(ticketIds: ReadonlySet<string>, work: () => T): T {
    if (ticketIds.size === 0) return work()
    const before = this.hidden
    this.hidden = ticketIds
    try { return work() } finally { this.hidden = before }
  }
  readonly threads = {
    get: (key: string): Thread | undefined => {
      const thread = this.clone(this.threadRows.get(key))
      if (thread !== undefined && this.hidden !== undefined) thread.subscriptions = thread.subscriptions.filter(id => !this.hidden!.has(id))
      return thread
    },
    save: (thread: Thread): void => {
      const kept = this.hidden === undefined ? undefined : this.threadRows.get(thread.key)?.subscriptions
      // A copy read above lacks the hidden ids: put them back where they were.
      const subscriptions = kept === undefined ? undefined
        : [...kept.filter(id => this.hidden!.has(id) || thread.subscriptions.includes(id)), ...thread.subscriptions.filter(id => !kept.includes(id))]
      this.put(2, this.threadRows, thread.key, subscriptions === undefined ? thread : { ...thread, subscriptions })
    },
    list: (): Thread[] => this.meter.fullClone(() => [...this.threadRows.values()].map(this.clone)),
    /** Filter before cloning so hot callers never deep-clone idle historical threads (#990). */
    where: (predicate: (thread: Readonly<Thread>) => boolean): Thread[] => {
      const out: Thread[] = []
      for (const thread of this.threadRows.values()) if (predicate(thread)) out.push(this.clone(thread))
      return out
    },
    active: (): Thread[] => this.threads.where(thread => thread.pending.length > 0 || thread.evaluating !== undefined),
  }
  readonly tickets = {
    get: (id: string): Ticket | undefined => this.clone(this.ticketRows.get(id)),
    save: (ticket: Ticket): void => { this.put(3, this.ticketRows, ticket.id, ticket) },
    /** Newest first, as upstream's stores order them. */
    list: (): Ticket[] => this.meter.fullClone(() => [...this.ticketRows.values()].reverse().map(this.clone)),
    /** Newest-first filtered clones, optionally capped at `limit`, filtering before `structuredClone` (#990). */
    where: (predicate: (ticket: Readonly<Ticket>) => boolean, limit = Number.POSITIVE_INFINITY): Ticket[] => {
      if (limit <= 0) return []
      const rows = [...this.ticketRows.values()]
      const out: Ticket[] = []
      for (let i = rows.length - 1; i >= 0 && out.length < limit; i -= 1) {
        const ticket = rows[i]!
        if (predicate(ticket)) out.push(this.clone(ticket))
      }
      return out
    },
    /** Read-only newest-first id collection without cloning stored ticket payloads (#1164). */
    idsWhere: (predicate: (ticket: Readonly<Ticket>) => boolean): string[] => {
      const rows = [...this.ticketRows.values()]
      const out: string[] = []
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        const ticket = rows[i]!
        if (predicate(ticket)) out.push(ticket.id)
      }
      return out
    },
    /** Zero-clone newest-first visit (#1164): the callback must not mutate the handed object — use forEachCloned for that. */
    forEach: (visit: (ticket: Readonly<Ticket>) => void): void => {
      const rows = [...this.ticketRows.values()]
      for (let i = rows.length - 1; i >= 0; i -= 1) visit(rows[i]!)
    },
    /** Cloned variant of forEach for callers that need isolation: each visit gets an independent copy (#1169 follow-up, defect 1). */
    forEachCloned: (visit: (ticket: Readonly<Ticket>) => void): void => {
      const rows = [...this.ticketRows.values()]
      for (let i = rows.length - 1; i >= 0; i -= 1) visit(this.clone(rows[i]!))
    },
    /** Newest-first bounded slice: clones at most `limit` newest tickets without cloning older history (#990). */
    recent: (limit: number): Ticket[] => {
      const cap = Math.max(0, Math.floor(limit))
      if (cap === 0) return []
      const rows = [...this.ticketRows.values()]
      const out: Ticket[] = []
      for (let i = rows.length - 1; i >= 0 && out.length < cap; i -= 1) out.push(this.clone(rows[i]!))
      return out
    },
    open: (): Ticket[] => this.tickets.where(ticket => !ticket.ended),
    active: (): Ticket[] => this.tickets.where(ticket => ticket.undelivered.length > 0 || ['pending', 'running'].includes(latestAssignment(ticket)?.state ?? '')),
    /** Read-only newest-first id lookup without cloning stored ticket payloads (#990). */
    findNewestId: (predicate: (ticket: Readonly<Ticket>) => boolean): string | undefined => {
      const rows = [...this.ticketRows.values()]
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        const ticket = rows[i]!
        if (predicate(ticket)) return ticket.id
      }
      return undefined
    },
    /** Read-only count without cloning every stored ticket payload. */
    countWhere: (predicate: (ticket: Readonly<Ticket>) => boolean): number => {
      let count = 0
      for (const ticket of this.ticketRows.values()) if (predicate(ticket)) count += 1
      return count
    },
    /** Read-only existence check without cloning stored ticket payloads (#990). */
    some: (predicate: (ticket: Readonly<Ticket>) => boolean): boolean => {
      for (const ticket of this.ticketRows.values()) if (predicate(ticket)) return true
      return false
    },
  }
  readonly decisions = {
    get: (id: string): Decision | undefined => this.clone(this.decisionRows.get(id)),
    save: (decision: Decision): void => { this.put(4, this.decisionRows, decision.id, decision) },
    byThread: (key: string): Decision[] => [...this.decisionRows.values()].filter(decision => decision.threadKey === key).map(this.clone),
    /** Filter before cloning so hot receipt scans never deep-clone historical decisions (#990). */
    where: (predicate: (decision: Readonly<Decision>) => boolean): Decision[] => {
      const out: Decision[] = []
      for (const decision of this.decisionRows.values()) if (predicate(decision)) out.push(this.clone(decision))
      return out
    },
    list: (): Decision[] => this.meter.fullClone(() => [...this.decisionRows.values()].map(this.clone)),
  }
  /**
   * #990: the rows a retention plan reads, as they are (not cloned). Read-only: a caller must not mutate them.
   */
  retentionInput(): import('./state-retention.ts').RetentionInput {
    return { tickets: [...this.ticketRows.values()], triggers: [...this.triggerRows.values()], dispositions: [...this.dispositionRows.entries()],
      decisions: [...this.decisionRows.values()], outbox: [...this.outboxRows.values()], threads: [...this.threadRows.values()] }
  }

  /** #990: remove what a retention plan names, in one unit of work (one write, rolled back whole on failure). A trigger's disposition goes with it. */
  prune(plan: import('./state-retention.ts').RetentionPlan): void {
    if (this.loadError !== undefined) throw Error(this.loadError)
    const threads = plan.threads ?? []
    // An empty plan rewrites nothing: the document can be megabytes (#1136 review N2).
    if (plan.tickets.length + plan.triggers.length + plan.decisions.length + plan.outbox.length + threads.length === 0) return
    this.atomic(() => {
      if (plan.tickets.length > 0) { this.markMutated(3); for (const id of plan.tickets) this.ticketRows.delete(id) }
      if (plan.decisions.length > 0) { this.markMutated(4); for (const id of plan.decisions) this.decisionRows.delete(id) }
      if (plan.outbox.length > 0) { this.markMutated(5); for (const id of plan.outbox) this.outboxRows.delete(id) }
      if (plan.triggers.length > 0) {
        this.markMutated(0); this.markMutated(1)
        for (const id of plan.triggers) { this.triggerRows.delete(id); this.dispositionRows.delete(id) }
      }
      if (threads.length > 0) { this.markMutated(2); for (const key of threads) this.threadRows.delete(key) }
    })
  }

  /** The Outbox's rows (not part of the engine's Repositories port). */
  readonly messages = {
    get: (id: string): StoredMessage | undefined => this.clone(this.outboxRows.get(id)),
    has: (id: string): boolean => this.outboxRows.has(id),
    save: (row: StoredMessage): void => { this.put(5, this.outboxRows, row.message.id, row) },
    list: (): StoredMessage[] => this.meter.fullClone(() => [...this.outboxRows.values()].map(this.clone)),
    /** Filter before cloning so outbox flushes never deep-clone historical sent/dropped rows (#990). */
    where: (predicate: (row: Readonly<StoredMessage>) => boolean): StoredMessage[] => {
      const out: StoredMessage[] = []
      for (const row of this.outboxRows.values()) if (predicate(row)) out.push(this.clone(row))
      return out
    },
    pending: (): StoredMessage[] => this.messages.where(row => row.status === 'pending'),
    /** Read-only existence check without cloning stored outbox rows (#990). */
    some: (predicate: (row: Readonly<StoredMessage>) => boolean): boolean => {
      for (const row of this.outboxRows.values()) if (predicate(row)) return true
      return false
    },
  }
}
