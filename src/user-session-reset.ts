/**
 * A session emptied in place, at its owner's word (#951): the same id goes on with a short account of its last turns.
 * The host's plugin for resets does that. What hangs on the session is seen to here: its schedules stay as they are, what comes
 * for it meanwhile waits, and its model, what it may do, its plan mode, its goal and the words that waited for it are put back.
 * What could not be put back is named, with what it was.
 * @module @nelsonlongxiang/dsh-open-a2a-net/user-session-reset
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { KeptWord, KeptWords } from './kept-words.ts'
import { TRANSCRIPT_PAGE_CHARS_MAX, within } from './session-transcript.ts'
import { keptKey, shownText, wordsFor, type QueuedWords } from './user-session-queue.ts'
import type { NotWoken } from './wake-guard.ts'

export interface ModelChoice { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }
interface Goal { readonly objective: string; readonly phase: string; readonly maxGoalRounds: number; readonly blockedReason?: unknown }
type Message = { readonly id: string } & Record<string, unknown>

/** What is lost with a session's log. */
export interface Hanging {
  readonly model?: ModelChoice | undefined
  /** What it may do, by the host's name for it. */
  readonly permission?: string | undefined
  /** It only plans, until its plan is approved. */
  readonly plans: boolean
  readonly goal?: Goal | undefined
  /** The goal goes on by itself. Only a loaded session knows. */
  readonly armed: boolean
  /** Somebody stopped it: nobody but whoever has something new to say sets it going. */
  readonly stopped: boolean
  /** The words that wait, by the host: for a turn of their own, and for the next step. */
  readonly nextTurn: readonly Message[]
  readonly nextStep: readonly Message[]
}

/** One reset, for the owner: how far it is, and how it came out. What the one before left on record (`backup`, `missing`) stays until this one has emptied the log. */
export interface SessionReset {
  readonly operation: string
  readonly at: number
  readonly endedAt?: number | undefined
  /** Taking the waiting words back, emptying the log, putting back what hung on it; then over, or broken off. */
  readonly step: 'words' | 'log' | 'back' | 'done' | 'failed'
  /** The session that got the log as it was: another one than before says that the log was emptied. */
  readonly backup?: string
  /** The host's plugin has deleted that session again (it does from 0.13.11 on): the log as it was is in the plugin's own folder alone. */
  readonly backupDeleted?: true | undefined
  /** The log was too large for that: the backup has only its beginning, and the host's plugin keeps the whole in its own folder. */
  readonly backupCut?: true | undefined
  /** Somebody had stopped it: it rests since then, until something new is said to it. */
  readonly restsSince?: number | undefined
  /** What is not back, with what it was. What is seen there later is left out. */
  readonly missing?: readonly Missing[]
  /** Nothing is said to the session as this left it: what comes for it is kept. */
  readonly shut?: true | undefined
  readonly error?: string | undefined
}
/** `cut`: there was more of it. `key`: of words, the one they have where they wait. */
export interface Missing { readonly what: 'model' | 'permission' | 'plan' | 'goal' | 'words'; readonly was: string; readonly cut?: true; readonly key?: string; readonly why?: string }

export interface ResetPlugin {
  sessionResetDryRun(id: string): Promise<{ readonly canReset?: unknown; readonly blockedReason?: unknown; readonly totalTurns?: unknown; readonly messages?: unknown; readonly k?: unknown }>
  sessionResetExecute(asked: { readonly sessionId: string; readonly confirmShortId: string }): Promise<{ readonly forkId?: unknown; readonly backupTrimmedToSeq?: unknown; readonly backupDeleted?: unknown; readonly releaseWarning?: unknown }>
  /** The resets of a session that it did not end, and putting the log back as it was before one of them. */
  sessionResetRecoveryStatus(id: string): Unfinished | Promise<Unfinished>
  sessionResetResume(asked: { readonly sessionId: string; readonly confirmShortId: string; readonly operationId: string }): Promise<unknown>
}
/** The host's schedules, as far as a reset has to do with them. */
export interface HostSchedules {
  catalog(...asked: readonly unknown[]): Promise<ReadonlyArray<{ readonly id?: unknown; readonly title?: unknown; readonly status?: unknown; readonly scheduledAt?: unknown; readonly updatedAt?: unknown; readonly target?: { readonly sessionId?: unknown } }>>
  edit(change: object, by: string): Promise<unknown>
}
interface Unfinished { readonly operations?: ReadonlyArray<{ readonly operationId: string }>; readonly issues?: readonly unknown[] }
/** The slice of a loaded session this needs. */
export interface ResetAgent {
  readonly status: string
  readonly session: unknown
  readonly inbox: { readonly nextTurn: readonly { readonly id: unknown }[]; readonly nextStep: readonly { readonly id: unknown }[] }
  readonly model: { current(): ModelChoice; select(choice: ModelChoice): unknown }
  followup(message: Message): unknown
  inject(message: Message): unknown
}
interface GoalRef { readonly id: unknown; readonly revision: unknown }
export interface ResetGoals {
  get(agent: ResetAgent): (GoalRef & { readonly phase: string; readonly activation?: string }) | undefined
  create(agent: ResetAgent, goal: { readonly objective: string; readonly maxGoalRounds: number }): GoalRef
  pause(agent: ResetAgent, goal: GoalRef): unknown
  block(agent: ResetAgent, goal: GoalRef, reason: unknown): unknown
  disarm(agent: ResetAgent): unknown
  resume(agent: ResetAgent, goal: GoalRef): unknown
}

export interface SessionResetDeps {
  /** The host's plugin for resets, or why it cannot be used. */
  plugin(): ResetPlugin | string
  agent(id: string): ResetAgent | undefined
  /** Whether it is being loaded or unloaded. */
  moving(id: string): boolean
  /** Why one that is not loaded may not be now: to say what hangs on it takes its whole log, as loading it does. */
  mayNotLoad(id: string): NotWoken | undefined
  /** What the host says goes on in a session, the schedules that will wake it among it. */
  activity(id: string): Promise<ReadonlyArray<{ readonly kind: string; readonly items: ReadonlyArray<{ readonly label?: string }> }>>
  /** The host's service of schedules, if it has one: the object itself, not what the host hands out for it. */
  schedules(): HostSchedules | undefined
  /** What the host derives from a session's log, loaded or not, and whether somebody stopped it (`stopped`). */
  projections(id: string, opts?: { readonly allowCache?: boolean }): Promise<Readonly<Record<string, unknown>>>
  /** Called after `look` finishes so cold-read caches populated by the host or reset plugin are dropped right away. */
  afterLook?(id: string): void
  goals(): ResetGoals | undefined
  /** Throws when the host has no such model any more. */
  hasModel(choice: ModelChoice): Promise<unknown>
  /** Whether the host has a permission of this name to give. */
  may(permission: string): boolean
  /** Have a session work under this permission, and in plan mode. Both throw when it does not. */
  permit(agent: ResetAgent, permission: string): void
  plan(agent: ResetAgent): Promise<void>
  /** Do this while nothing is handed to the session: what comes for it is kept, and said when this is over. */
  alone(id: string, work: () => Promise<void>): Promise<void>
  load(id: string): Promise<ResetAgent>
  /** Have it leave memory. @returns whether it has, however that went; the host may have loaded it anew since. */
  letGo(id: string): Promise<boolean>
  /** Its log began anew: a place in the old one means nothing there. */
  emptied(id: string): void
  /** How many words wait for it. */
  waiting(id: string): number
  /** Take these out of where they wait, while it is alone: nothing sets the session going on the way. */
  takeBack(id: string, words: QueuedWords): Promise<unknown>
  /** What was said to it while it slept, and saying one of these to it. */
  readonly kept: Pick<KeptWords, 'of' | 'drop'>
  say(agent: ResetAgent, word: KeptWord): unknown
  /** The last reset of each session, kept over a restart of the host. */
  readonly last: Map<string, SessionReset>
  readonly warn: (message: string) => void
}

export interface ResetLook {
  readonly can: boolean
  /** Why not. */
  readonly code?: string
  readonly error?: string
  readonly why?: NotWoken['why']
  /** The turns in its log; null when it is too large to count them. This and what follows is said when there can be one. */
  readonly turns?: number | null
  /** What the account will have: so many messages, of so many of the last turns at most. */
  readonly messages?: number
  readonly keeps?: number
  readonly queued?: number
  readonly schedules?: readonly string[]
  readonly goal?: { readonly objective: string; readonly phase: string }
  readonly model?: ModelChoice
  readonly permission?: string
  readonly plan?: true
  readonly stopped?: true
  readonly last?: SessionReset
}
export type ResetRefusal = { readonly status: number; readonly code: string; readonly error: string; readonly why?: NotWoken['why'] }

const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
const RUNNING: ReadonlySet<SessionReset['step']> = new Set(['words', 'log', 'back'])

/** Something to put back after a reset. */
interface Part extends Missing { why?: string; put(agent: ResetAgent): unknown }
const wordsPart = (key: string, text: string, put: Part['put']): Part => { const { text: was, cut } = within(text, TRANSCRIPT_PAGE_CHARS_MAX); return { what: 'words', was, ...(cut ? { cut } : {}), key, put } }

/**
 * The sessions as the plugin built them for a reset, which the host did not let go of, with the plugin's words for it: they do not
 * know what was put into their log since. The host goes on with them when this plugin is started anew, from other files too:
 * so they are remembered for the whole process.
 */
const LEFT = (globalThis as unknown as Record<symbol, WeakMap<ResetAgent, string>>)[Symbol.for('dsh-open-a2a-net.left-by-a-reset')] ??= new WeakMap<ResetAgent, string>()
/** What waited for a session when its owner said that it is not wanted: `queued` in its queue, unless it was not loaded and nothing can have come there since. */
interface Unwanted { readonly kept: readonly KeptWord[]; readonly queued: ReadonlySet<string> | undefined }

export class SessionResets {
  /** The session the plugin works on at our word, for whatever is asked in the course of it. What it began there and left behind goes on with this: `over` says that it no longer counts. */
  private readonly emptying = new AsyncLocalStorage<{ readonly id: string; over?: true }>()
  /** The lists of schedules that resets pass over just now: how many do, and how each is made what it was. */
  private readonly passed = new Map<HostSchedules, { by: number; readonly undo: () => void }>()
  private readonly running = new Map<string, Promise<void>>()

  constructor(private readonly d: SessionResetDeps) {
    for (const [id, last] of d.last) if (RUNNING.has(last.step)) this.note(id, { step: 'failed', error: 'the host stopped before it was over: missing is what hung on the session then and was not seen there since' })
  }

  /** The reset of a session that is under way: what is to wake it waits for this. */
  over(id: string): Promise<void> | undefined { return this.running.get(id) }

  /** Since when a session rests that had been stopped before it was emptied: its new log does not say so. */
  restsSince(id: string): number | undefined { return this.d.last.get(id)?.restsSince }

  /** Whether the plugin is asking what goes on in this session, for a reset of ours: its schedules stay, so they are no obstacle. */
  asks(id: string): boolean { const part = this.emptying.getStore(); return part?.id === id && part.over !== true }

  /** Whether a reset left the session so that nothing is to be said to it. */
  shut(id: string): boolean { return this.d.last.get(id)?.shut === true || this.left(id) !== undefined }

  /** Why the session that is loaded is not the one to speak to. */
  private left(id: string): string | undefined { const agent = this.d.agent(id); return agent && LEFT.get(agent) }

  /** Have a session that is `shut` take words again. Throws while it may not. */
  async whole(id: string): Promise<void> {
    const before = this.d.last.get(id)?.shut === true ? await this.unfinished(id) : undefined, why = before?.error ?? this.left(id)
    if (why !== undefined && (before !== undefined || !await this.d.letGo(id))) throw new Error(`nothing is said to the session as a reset left it: ${why}`)
  }

  /** What a reset would do to a session, and whether there can be one now. Changes nothing. */
  async look(id: string): Promise<ResetLook> {
    const { d } = this, told = (): Pick<ResetLook, 'last'> => { const last = d.last.get(id); return last === undefined ? {} : { last: this.shut(id) ? { ...last, shut: true } : last } }
    const not = async ({ code, error, why }: Omit<ResetRefusal, 'status'>): Promise<ResetLook> => {
      // What is back is not missing, whatever stands in the way now. Of one that is not loaded that takes its whole log: there it is told as it was.
      if (d.agent(id) !== undefined && (d.last.get(id)?.missing ?? []).length > 0) await this.looked(id).catch(() => { /* nor when it cannot be read */ })
      return { can: false, code, error, ...(why !== undefined ? { why } : {}), ...told() }
    }
    const before = this.running.has(id) ? undefined : await this.unfinished(id), no = this.obstacle(id) ?? before
    if (no !== undefined) return await not(no)
    const activity = await d.activity(id), plugin = d.plugin() as ResetPlugin
    if (activity.some(({ kind }) => kind !== 'schedule')) return await not(BUSY)
    try {
      // One after the other: for the first the host reads the whole log of a session that is not loaded, and has it for the second.
      const hangs = await this.looked(id), dry = await plugin.sessionResetDryRun(id)
      if (dry.canReset === false) throw new Error(String(dry.blockedReason))
      this.known(hangs)
      return {
        can: true, turns: typeof dry.totalTurns === 'number' ? dry.totalTurns : null, ...(typeof dry.messages === 'number' ? { messages: dry.messages } : {}), ...(typeof dry.k === 'number' ? { keeps: dry.k } : {}), queued: d.waiting(id),
        schedules: activity.flatMap(({ items }) => items.map(({ label }) => String(label))),
        ...(hangs.goal !== undefined ? { goal: { objective: hangs.goal.objective, phase: hangs.goal.phase } } : {}), ...(hangs.model !== undefined ? { model: hangs.model } : {}),
        ...(hangs.permission !== undefined ? { permission: hangs.permission } : {}), ...(hangs.plans ? { plan: true as const } : {}), ...(hangs.stopped ? { stopped: true as const } : {}), ...told(),
      }
    } catch (error) { return await not({ code: 'not-resettable', error: reason(error) }) } finally { d.afterLook?.(id) }
  }

  /** What hangs on it. What is seen there is not missing: a reset that a stop of the host broke off cannot say how far it came, and something may have been put back since. */
  private async looked(id: string): Promise<Hanging> {
    const last = this.d.last.get(id), hangs = await this.hanging(id, true), name = ({ what, was, key }: Missing): string => key ?? `${what} ${was}`
    // What another reset did meanwhile is not told by a log that was read before it.
    if (last?.missing === undefined || RUNNING.has(last.step) || this.d.last.get(id) !== last) return hangs
    const { missing } = last, there = new Set([...this.own(hangs), ...this.words(hangs), ...this.keptWords(this.d.kept.of(id))].map(name)), still = missing.filter(part => !there.has(name(part)))
    if (still.length < missing.length) this.note(id, { missing: still })
    return hangs
  }

  /** Throws when the session may do what no named permission says: that could not be put back, and it would go on under other rules. */
  private known({ permission }: Hanging): void {
    if (permission !== undefined && !this.d.may(permission)) throw new Error(`what the session may do is none of the host's named permissions (${permission}): choose one of them for it first`)
  }

  /** An earlier reset of it that is not over, which may have its log elsewhere: that one is ended first, in the plugin's own page. With none, the session is no longer `shut` for that. */
  private async unfinished(id: string): Promise<{ readonly code: string; readonly error: string } | undefined> {
    const plugin = this.d.plugin()
    if (typeof plugin === 'string') return { code: 'no-reset-plugin', error: plugin }
    const last = this.d.last.get(id), { operations = [], issues = [] } = await plugin.sessionResetRecoveryStatus(id)
    if (operations.length + issues.length > 0) return { code: 'unfinished', error: 'an earlier reset is not over, or its record cannot be read' }
    // Unless another one began while that was asked, whose mark it is now.
    if (last?.shut === true && this.d.last.get(id) === last) this.note(id, { shut: undefined })
    return undefined
  }

  /** What stands in the way of a reset, as far as it can be told without reading anything. */
  private obstacle(id: string): ResetRefusal | undefined {
    const { d } = this, plugin = d.plugin(), agent = d.agent(id)
    if (typeof plugin === 'string') return { status: 501, code: 'no-reset-plugin', error: plugin }
    if (this.running.has(id)) return RESETTING
    if (d.moving(id) || (agent !== undefined && agent.status !== 'idle')) return BUSY
    const asleep = agent === undefined ? d.mayNotLoad(id) : undefined
    return asleep === undefined ? undefined : { status: 409, code: 'not-live', ...asleep }
  }

  /**
   * Begin a reset; it goes on by itself, and `last` says how far it is.
   * @param words - what becomes of the words that wait: taken back before it, or put back after it.
   * @param commit - told the number of the operation before anything is done; false when it must not be.
   */
  begin(id: string, words: 'drop' | 'keep' | undefined, commit: (operation: string) => boolean): SessionReset | ResetRefusal {
    const { d } = this, queued = d.waiting(id), no = this.obstacle(id)
      ?? (queued > 0 && words === undefined ? { status: 409, code: 'queued', error: `${String(queued)} words wait for this session: say whether they are dropped or kept` } : undefined)
    if (no !== undefined) return no
    const reset: SessionReset = { ...d.last.get(id), operation: randomUUID(), at: Date.now(), endedAt: undefined, step: 'words', error: undefined }
    if (!commit(reset.operation)) return { status: 503, code: 'audit', error: 'nothing was reset: the audit line could not be written' }
    d.last.set(id, reset)
    this.running.set(id, this.run(id, words === 'drop').then(() => { this.note(id, { step: 'done' }) }, (error: unknown) => {
      this.note(id, { step: 'failed', error: reason(error) })
      d.warn(`a2a: the reset ${reset.operation} of a session failed: ${reason(error)}`)
    }).finally(() => {
      this.running.delete(id)
      void this.remind(id).catch((error: unknown) => { d.warn(`a2a: the host was not asked for the reminders that came due during a reset: ${reason(error)}`) })
    }))
    return reset
  }

  private note(id: string, more: Partial<SessionReset>): void {
    const { last } = this.d
    last.set(id, { ...last.get(id)!, ...more, ...(more.step === 'done' || more.step === 'failed' ? { endedAt: Date.now() } : {}) })
  }

  private async run(id: string, drop: boolean): Promise<void> {
    const { d } = this, plugin = d.plugin() as ResetPlugin, inbox = d.agent(id)?.inbox
    // What is not wanted is what waits at this moment: whatever comes from here on is new.
    const unwanted: Unwanted | undefined = drop ? { kept: d.kept.of(id), queued: inbox && new Set([...inbox.nextStep, ...inbox.nextTurn].map(message => String(message.id))) } : undefined
    await d.alone(id, async () => {
      try {
      const before = await this.unfinished(id)
      if (before !== undefined) throw new Error(before.error)
      const found = await this.hanging(id, false)
      this.known(found)
      const hangs = unwanted === undefined ? found : await this.takeBack(id, found, unwanted), was = d.agent(id), kept = d.kept.of(id), waited = this.words(hangs)
      let earlier = d.last.get(id)?.missing ?? [], parts: Part[] = [...this.own(hangs), ...waited]
      const missing = (): void => { this.note(id, { missing: [...earlier, ...parts.map(({ put, ...part }) => part)] }) }
      const rests = (): Partial<SessionReset> => ({ restsSince: hangs.stopped ? Date.now() : undefined })
      // Until it is known what the session is now, nobody says anything to it: not after a stop of the host either.
      this.note(id, { step: 'log', shut: true, ...rests() }); missing()
      const { failed, stays } = await this.unseen(id, () => this.empty(plugin, id, rests))
      this.note(id, { shut: undefined })
      if (failed === undefined) {
        // It gets these from here, or they are named: nothing of before is said to it later by itself.
        earlier = []; parts = [...parts, ...this.keptWords(kept)]; missing()
        for (const word of kept) d.kept.drop(id, other => other === word)
        const built = d.agent(id)
        if (stays !== undefined && built !== undefined) LEFT.set(built, stays)
        await this.whole(id)
      } else {
        // The log is as it was, with all that is in it. What waited is lost with the runtime, and a goal does not go on by itself; with the same runtime nothing is.
        parts = was !== undefined && d.agent(id) === was ? [] : [...this.goesOn(hangs), ...waited]; missing()
      }
      const agent = parts.length === 0 ? undefined : await d.load(id).catch((error: unknown) => { throw failed === undefined ? error : new Error(`${reason(failed.error)}; and it could not be loaded again: ${reason(error)}`) })
      if (agent !== undefined) for (const part of parts) try {
        // It is set to work under the rules it had, or not at all.
        if ((part.what === 'goal' || part.what === 'words') && parts.some(({ what }) => what === 'permission' || what === 'plan')) throw new Error('the session would do it under other rules than it had')
        await part.put(agent); parts = parts.filter(other => other !== part); missing()
      } catch (error) { part.why = reason(error) }
      missing()
      if (failed !== undefined) throw failed.error
      } finally { d.afterLook?.(id) }
    })
  }

  /** Take back what is not wanted, but for the words of a ticket. @returns what still hangs on the session. */
  private async takeBack(id: string, hangs: Hanging, { kept, queued }: Unwanted): Promise<Hanging> {
    const { d } = this, gone = new Set<string>(), stays = ({ id: key }: Message): boolean => !gone.has(key), waited = ({ id: key }: Message): boolean => queued?.has(key) !== false
    const waits = wordsFor({ agent: () => undefined, stored: () => ({ nextStep: hangs.nextStep.filter(waited), nextTurn: hangs.nextTurn.filter(waited) }), kept: () => kept }, id) ?? []
    // The last ones, those kept here, go first: a session that is loaded for one of the others is to be told them.
    for (const words of [...waits].reverse()) if (words.ticket === undefined) { await d.takeBack(id, words); gone.add(words.key) }
    return { ...hangs, nextStep: hangs.nextStep.filter(stays), nextTurn: hangs.nextTurn.filter(stays) }
  }

  /**
   * Have the plugin do its part, told of none of the session's schedules: neither by what goes on there (`asks`) nor by the host's list of them.
   * An older one takes any for an obstacle. From 0.13.10 on it would stop them all and start them anew: their next times would be counted from then.
   */
  private async unseen<T>(id: string, work: () => Promise<T>): Promise<T> {
    const part: { readonly id: string; over?: true } = { id }, host = this.d.schedules(), list = host && (this.passed.get(host) ?? this.passOver(host))
    if (list !== undefined) list.by++
    try { return await this.emptying.run(part, work) } finally { part.over = true; if (list !== undefined && --list.by === 0) { this.passed.delete(host!); list.undo() } }
  }

  /** Has the host's list of schedules leave out those of a session for the plugin that resets it, and for nobody else. */
  private passOver(host: HostSchedules): { by: number; readonly undo: () => void } {
    const { catalog } = host, own = Object.hasOwn(host, 'catalog')
    const passes: HostSchedules['catalog'] = async (...asked) => (await catalog.apply(host, [...asked])).filter(({ target }) => !this.asks(String(target?.sessionId)))
    host.catalog = passes
    // Unless somebody has laid another one over it since, which goes on with this one: that passes over nothing by then.
    const list = { by: 0, undo: () => { if (host.catalog !== passes) return; if (own) host.catalog = catalog; else delete (host as Partial<HostSchedules>).catalog } }
    this.passed.set(host, list)
    return list
  }

  /**
   * Have the host give a reminder that came due during the reset. It was refused, and is tried again when the host next looks at its schedules,
   * which may take until another one is due: it looks at once when one is changed, here to the title it has. Whoever has changed it since did the same.
   */
  private async remind(id: string): Promise<void> {
    const host = this.d.schedules(), due = (await host?.catalog())?.find(({ target, status, scheduledAt }) => target?.sessionId === id && status === 'active' && Date.parse(String(scheduledAt)) <= Date.now())
    if (due !== undefined) await host!.edit({ id: due.id, action: 'update', expectedUpdatedAt: due.updatedAt ?? null, patch: { title: due.title } }, id)
  }

  /** Have the plugin empty the log. @returns `failed` when it could not and the log is as it was; `stays` when the host did not let go of the session as it was built for this. Throws when there is no saying what the session is now. */
  private async empty(plugin: ResetPlugin, id: string, rests: () => Partial<SessionReset>): Promise<{ readonly failed?: { readonly error: unknown }; readonly stays?: string }> {
    const asked = { sessionId: id, confirmShortId: id.slice(8, 16) }
    let done: Awaited<ReturnType<ResetPlugin['sessionResetExecute']>>
    try { done = await plugin.sessionResetExecute(asked) } catch (error) {
      // It puts the log back by itself, or leaves that to be asked for.
      const { operations = [] } = await plugin.sessionResetRecoveryStatus(id)
      for (const { operationId } of operations) await plugin.sessionResetResume({ ...asked, operationId })
      return { failed: { error: operations.length > 0 ? new Error(`it did not go through, and the log was put back as it was (operation ${operations[0]!.operationId} of the reset plugin)`) : error } }
    }
    this.d.emptied(id); this.note(id, { step: 'back', backup: String(done.forkId), backupCut: done.backupTrimmedToSeq !== undefined || undefined, backupDeleted: done.backupDeleted === true || undefined, ...rests() })
    return done.releaseWarning !== undefined ? { stays: String(done.releaseWarning) } : {}
  }

  private async hanging(id: string, allowCache = false): Promise<Hanging> {
    const agent = this.d.agent(id), { goal, modelSelection, inbox, permissions, plan, stopped } = await this.d.projections(id, { allowCache }) as {
      readonly goal?: { readonly goal?: Goal } | null; readonly modelSelection?: { readonly next?: ModelChoice | null } | null; readonly inbox?: Readonly<Record<string, readonly Message[] | undefined>>
      readonly permissions?: { readonly currentValue: string }; readonly plan?: { readonly active: boolean; readonly pending: boolean }; readonly stopped?: boolean
    }
    return {
      // A switch of the plan mode that is still to come counts as made. A goal that was reached is over.
      model: modelSelection?.next ?? undefined, permission: permissions?.currentValue, plans: plan?.active !== plan?.pending, goal: goal?.goal?.phase === 'complete' ? undefined : goal?.goal, armed: agent !== undefined && this.d.goals()?.get(agent)?.activation === 'armed',
      stopped: stopped === true, nextTurn: inbox?.['next-turn'] ?? [], nextStep: inbox?.['next-step'] ?? [],
    }
  }

  /** The session's model, the rules it works under, and its goal. */
  private own({ model, permission, plans, goal, armed }: Hanging): Part[] {
    const { d } = this
    return [
      ...(model === undefined ? [] : [{ what: 'model' as const, was: [model.provider, model.model, model.reasoningEffort].filter(Boolean).join(' '), put: async (agent: ResetAgent) => {
        await d.hasModel(model); agent.model.select(model)
        const now = agent.model.current()
        if (now.provider !== model.provider || now.model !== model.model) throw new Error('the host kept another one')
      } }]),
      ...(permission === undefined ? [] : [{ what: 'permission' as const, was: permission, put: (agent: ResetAgent) => { d.permit(agent, permission) } }]),
      ...(plans ? [{ what: 'plan' as const, was: 'on', put: (agent: ResetAgent) => d.plan(agent) }] : []),
      ...(goal === undefined ? [] : [{ what: 'goal' as const, was: `${goal.objective} (${goal.phase})`, put: (agent: ResetAgent) => {
        const goals = d.goals()
        if (goals === undefined) throw new Error('the host has no goals now')
        const { id, revision } = goals.create(agent, { objective: goal.objective, maxGoalRounds: goal.maxGoalRounds })
        if (goal.phase === 'paused') goals.pause(agent, { id, revision })
        else if (goal.phase === 'blocked') goals.block(agent, { id, revision }, goal.blockedReason)
        else if (!armed) goals.disarm(agent)
        if (goals.get(agent)?.phase !== goal.phase) throw new Error('the host has it in another phase')
      } }]),
    ]
  }

  /** Its goal, where the log still has it: loading a session has none go on by itself. */
  private goesOn({ goal, armed }: Hanging): Part[] {
    return goal === undefined || !armed ? [] : [{ what: 'goal', was: `${goal.objective} (${goal.phase})`, put: agent => {
      const goals = this.d.goals(), now = goals?.get(agent)
      if (goals === undefined || now === undefined) throw new Error('the host does not have it now')
      goals.resume(agent, { id: now.id, revision: now.revision })
    } }]
  }

  /** The words that waited, in the order the session would have had them. */
  private words({ nextStep, nextTurn }: Hanging): Part[] {
    const waits = (agent: ResetAgent, { id }: Message): boolean => [...agent.inbox.nextStep, ...agent.inbox.nextTurn].some(message => message.id === id)
    const part = (put: (agent: ResetAgent, message: Message) => unknown) => (message: Message): Part => wordsPart(message.id, shownText(message), agent => waits(agent, message) || put(agent, message))
    return [...nextStep.map(part((agent, message) => agent.inject(message))), ...nextTurn.map(part((agent, message) => agent.followup(message)))]
  }

  /** What was said to it while it slept: it would have had these after what its log holds. */
  private keptWords(kept: readonly KeptWord[]): Part[] {
    return kept.map(word => wordsPart(keptKey(word), typeof word === 'string' ? word : shownText({ ...word }), agent => this.d.say(agent, word)))
  }
}

const BUSY: ResetRefusal = { status: 409, code: 'busy', error: 'the session is at work: only an idle one is reset' }
const RESETTING: ResetRefusal = { status: 409, code: 'resetting', error: 'a reset of this session is under way' }
